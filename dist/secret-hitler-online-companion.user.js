// ==UserScript==
// @name         Secret Hitler Online Companion (Odds + AI)
// @namespace    https://github.com/Git-on-my-level/secret-hitler-online-companion
// @version      1.0.0
// @description  Auto-tracks secret-hitler.online WebSocket state, Ja/Nein votes & powers; runs exact Bayesian lie/role odds + built-in AI chat overlay for iOS Safari & desktop browsers.
// @author       David Zhang
// @license      MIT
// @homepageURL  https://github.com/Git-on-my-level/secret-hitler-online-companion
// @supportURL   https://github.com/Git-on-my-level/secret-hitler-online-companion/issues
// @downloadURL  https://raw.githubusercontent.com/Git-on-my-level/secret-hitler-online-companion/main/dist/secret-hitler-online-companion.user.js
// @updateURL    https://raw.githubusercontent.com/Git-on-my-level/secret-hitler-online-companion/main/dist/secret-hitler-online-companion.user.js
// @match        https://secret-hitler.online/*
// @match        http://secret-hitler.online/*
// @match        https://www.secret-hitler.online/*
// @run-at       document-start
// @inject-into  page
// @grant        none
// ==/UserScript==

(function () {
  "use strict";
  if (window.__SH_COMPANION_LOADED__) return;
  window.__SH_COMPANION_LOADED__ = true;

  // ==========================================================================
  // 1. DETERMINISTIC BAYESIAN ENGINE (src/math.js + src/rules.js)
  // ==========================================================================

/* ============================================================================
 * math.js — Clean-room deterministic probability & Bayesian inference engine
 * for Secret Hitler (MIT License).
 *
 * Implements:
 *  1. Hypergeometric & retrospective draw probabilities (with chaos accounting).
 *  2. Exact deck-conservation dynamic programming (min-lie hard logic +
 *     forward-backward hand posteriors).
 *  3. Exact Bayesian enumeration over role assignments (<=840 for 5-10 players)
 *     combining card conservation, state-dependent push rates, cautious Hitler
 *     modeling (7+ players), nominations, powers, policy-peek cross-checks,
 *     and optional Ja/Nein vote signals.
 *
 * Pure JS, zero dependencies — runs in both browsers and Node.js.
 * ========================================================================== */

const SHMath = (() => {
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

  const binomCache = new Map();
  function binom(n, k) {
    if (k < 0 || n < 0 || k > n) return 0;
    const m = Math.min(k, n - k);
    const key = n * 64 + m;
    if (binomCache.has(key)) return binomCache.get(key);
    let res = 1;
    for (let i = 1; i <= m; i++) {
      res = (res * (n - m + i)) / i;
    }
    res = Math.round(res);
    binomCache.set(key, res);
    return res;
  }

  function hypergeometric(poolSize, poolLibs, drawSize, kLibs) {
    const denom = binom(poolSize, drawSize);
    if (denom === 0) return NaN;
    return (binom(poolLibs, kLibs) * binom(poolSize - poolLibs, drawSize - kLibs)) / denom;
  }

  function drawDistribution(poolSize, poolLibs) {
    return [0, 1, 2, 3].map((k) => hypergeometric(poolSize, poolLibs, 3, k));
  }

  /**
   * Retrospective probability that government `idx` drew `claims[idx]` liberals,
   * conditioned on every other government's claim and any public chaos top-decks
   * in the same reshuffle round.
   */
  function retrospectiveDrawProb(startN, startL, claims, idx, chaosCount = 0, chaosLibs = 0) {
    const g = claims.length;
    const leftover = startN - 3 * g - chaosCount;
    if (leftover < 0) return NaN;

    let otherLibs = 0;
    for (let j = 0; j < g; j++) {
      if (j !== idx) otherLibs += claims[j];
    }
    const target = startL - otherLibs - chaosLibs;
    const num = binom(3, claims[idx]) * binom(leftover, target - claims[idx]);
    let den = 0;
    for (let h = 0; h <= 3; h++) {
      den += binom(3, h) * binom(leftover, target - h);
    }
    return den === 0 ? NaN : num / den;
  }

  /**
   * Default Bayesian priors (documented game-theory priors, not hard-coded
   * guarantees — all hard conservation deductions are parameter-free).
   */
  const DEFAULTS = {
    // Marginal reporting model (per-round honesty audit)
    baseLieRate: 0.22,
    upwardLieWeight: 0.15,
    magnitudeDecay: 0.35,
    plausibilityExponent: 0.5,

    // Role-conditioned card & reporting behavior
    libLieRate: 0.04,
    facLieRate: 0.50,
    hitlerCautiousLieRate: 0.10,

    facBuryBase: 0.70, // Fascist President discards L from mixed hand
    facEnactBase: 0.85, // Fascist Chancellor enacts F from 1L1F pass
    hitlerCautiousBury: 0.15,
    hitlerCautiousEnact: 0.25,
    mistakeFloor: 0.025,

    pushPerFascist: 0.06,
    pushPerLibUrgency: 0.05,
    pushMin: 0.05,
    pushMax: 0.96,

    // Pairwise fascist coordination (only when acting seat knows allies)
    allyCoordBonus: 0.08,
    falseConflictFasc: 0.30,
    falseConflictAlly: 0.05,
    falseConflictLib: 0.02,

    // Social & power action likelihood ratios
    nominationAllyRatio: 2.1,
    specialElectionAllyRatio: 2.4,
    executeAllyPenalty: 0.20,
    fascistInvestLieRate: 0.45,

    // Conservative Ja/Nein voting likelihoods (applied only in meaningful contexts)
    voteJaAllyGovRatio: 1.30, // Knowing fascist voting Ja when both P & C are allies
    voteJaHitlerZoneRatio: 1.45, // Knowing fascist voting Ja when Hitler is nominated at >=3F
    voteNeinLibGovUrgentRatio: 1.25, // Knowing fascist voting Nein late when both P & C are Liberal
  };

  /**
   * Hard bounds [lo, hi] on true liberals in a government's 3-card hand from
   * public enacted policy alone. Vetoed governments enact nothing -> [0, 3].
   */
  function handBounds(gov, maxPoolLibs) {
    let lo = 0;
    let hi = 3;
    if (!gov.vetoed) {
      if (gov.enacted === "L") lo = 1;
      else if (gov.enacted === "F") hi = 2;
    }
    hi = Math.min(hi, Math.max(0, maxPoolLibs));
    return [lo, hi];
  }

  /**
   * Claiming 1F2L (passed LL) while claiming conflict on an enacted Fascist
   * policy is physically impossible — the Chancellor could not enact F from LL.
   */
  function hasImpossibleConflict(gov) {
    return !gov.vetoed && gov.conflict === true && gov.claim === 2;
  }

  /**
   * Forward DP over governments j = 0..G tracking cumulative liberals s = 0..T.
   */
  function runForwardDP(govs, targetLibs, stepFn, isMinPlus) {
    const zero = isMinPlus ? Infinity : 0;
    const one = isMinPlus ? 0 : 1;
    const table = [];
    let cur = new Array(targetLibs + 1).fill(zero);
    cur[0] = one;
    table.push(cur);

    for (let j = 0; j < govs.length; j++) {
      const next = new Array(targetLibs + 1).fill(zero);
      const [lo, hi] = govs[j].bounds;
      for (let s = 0; s <= targetLibs; s++) {
        if (cur[s] === zero) continue;
        for (let h = lo; h <= hi; h++) {
          if (s + h > targetLibs) break;
          const step = stepFn(j, h);
          if (step === zero) continue;
          if (isMinPlus) {
            const v = cur[s] + step;
            if (v < next[s + h]) next[s + h] = v;
          } else {
            next[s + h] += cur[s] * step;
          }
        }
      }
      cur = next;
      table.push(cur);
    }
    return table;
  }

  /**
   * Backward sum-product DP including leftover card combinatorics C(R, T - s).
   */
  function runBackwardSumProd(govs, targetLibs, leftover, weightFn) {
    const g = govs.length;
    const table = new Array(g + 1);
    let cur = new Array(targetLibs + 1).fill(0);
    for (let s = 0; s <= targetLibs; s++) {
      const r = targetLibs - s;
      if (r >= 0 && r <= leftover) cur[s] = binom(leftover, r);
    }
    table[g] = cur;

    for (let j = g - 1; j >= 0; j--) {
      const next = new Array(targetLibs + 1).fill(0);
      const [lo, hi] = govs[j].bounds;
      for (let s = 0; s <= targetLibs; s++) {
        for (let h = lo; h <= hi; h++) {
          if (s + h > targetLibs) break;
          const tail = cur[s + h];
          if (tail === 0) continue;
          const w = weightFn(j, h);
          if (w === 0) continue;
          next[s] += tail * w;
        }
      }
      cur = next;
      table[j] = cur;
    }
    return table;
  }

  function computeMinLies(govs, targetLibs, leftover, pin) {
    const costFn = (j, h) => {
      const matches = h === govs[j].claim;
      if (pin && pin.idx === j) {
        if (pin.mustMatch && !matches) return Infinity;
        if (!pin.mustMatch && matches) return Infinity;
      }
      return matches ? 0 : 1;
    };
    const fwd = runForwardDP(govs, targetLibs, costFn, true);
    const last = fwd[govs.length];
    let best = Infinity;
    for (let s = 0; s <= targetLibs; s++) {
      const r = targetLibs - s;
      if (r >= 0 && r <= leftover && last[s] < best) best = last[s];
    }
    return best;
  }

  function reportProb(claimed, actual, lieRate, priorDist, prm) {
    if (claimed === actual) return 1 - lieRate;
    let total = 0;
    const weights = [0, 0, 0, 0];
    for (let k = 0; k <= 3; k++) {
      if (k === actual) continue;
      const dir = k < actual ? 1 : prm.upwardLieWeight;
      const mag = Math.pow(prm.magnitudeDecay, Math.abs(k - actual) - 1);
      const plaus = Math.pow(Math.max(priorDist[k] || 0, 1e-9), prm.plausibilityExponent);
      weights[k] = dir * mag * plaus;
      total += weights[k];
    }
    return total > 0 ? lieRate * (weights[claimed] / total) : 0;
  }

  /**
   * Analyze all claims within a single reshuffle round.
   * Returns both hard conservation deductions and per-claim posterior odds.
   */
  function analyzeRound(round, params) {
    const prm = Object.assign({}, DEFAULTS, params || {});
    const rawGovs = round.govs || [];
    const gCount = rawGovs.length;
    const chaosLibs = round.chaosLibs || 0;
    const chaosTotal = chaosLibs + (round.chaosFascs || 0);
    const leftover = Math.max(0, round.startN - 3 * gCount - chaosTotal);
    const targetLibs = round.startL - chaosLibs;

    if (gCount === 0 || targetLibs < 0) {
      return {
        minLies: 0,
        feasible: true,
        leftover,
        targetLibs,
        evidence: "none",
        govs: [],
      };
    }

    const govs = rawGovs.map((g) => ({
      claim: g.claim,
      vetoed: !!g.vetoed,
      conflict: !!g.conflict,
      bounds: handBounds(g, targetLibs),
    }));

    const baseMin = computeMinLies(govs, targetLibs, leftover, null);
    const feasible = baseMin !== Infinity;

    const priorDist = drawDistribution(round.startN, round.startL);
    const weightFn = (j, h) => binom(3, h) * reportProb(govs[j].claim, h, prm.baseLieRate, priorDist, prm);

    const fwd = runForwardDP(govs, targetLibs, weightFn, false);
    const bwd = runBackwardSumProd(govs, targetLibs, leftover, weightFn);

    const govResults = govs.map((g, j) => {
      const post = [0, 0, 0, 0];
      let norm = 0;
      const [lo, hi] = g.bounds;
      for (let s = 0; s <= targetLibs; s++) {
        if (fwd[j][s] === 0) continue;
        for (let h = lo; h <= hi; h++) {
          if (s + h > targetLibs) break;
          const w = fwd[j][s] * weightFn(j, h) * bwd[j + 1][s + h];
          post[h] += w;
          norm += w;
        }
      }
      if (norm > 0) {
        for (let h = 0; h < 4; h++) post[h] /= norm;
      }

      const costIfTrue = feasible ? computeMinLies(govs, targetLibs, leftover, { idx: j, mustMatch: true }) : Infinity;
      const costIfFalse = feasible ? computeMinLies(govs, targetLibs, leftover, { idx: j, mustMatch: false }) : Infinity;

      return {
        claim: g.claim,
        provenFalse: feasible && costIfTrue === Infinity,
        provenTrue: feasible && costIfFalse === Infinity,
        extraLiesIfHonest: feasible && costIfTrue !== Infinity ? costIfTrue - baseMin : null,
        impossibleStory: hasImpossibleConflict(rawGovs[j]),
        handPosterior: norm > 0 ? post : null,
        pTrue: norm > 0 ? post[g.claim] : null,
      };
    });

    return {
      minLies: feasible ? baseMin : Infinity,
      feasible,
      leftover,
      targetLibs,
      evidence: leftover === 0 ? "exact" : leftover <= 2 ? "strong" : leftover <= 5 ? "moderate" : "weak",
      govs: govResults,
    };
  }

  // ---- Role-assignment enumeration & Bayesian posterior ---------------------

  function combinations(n, k) {
    const results = [];
    const cur = [];
    function rec(start, remain) {
      if (remain === 0) {
        results.push(new Set(cur));
        return;
      }
      for (let i = start; i <= n - remain; i++) {
        cur.push(i);
        rec(i + 1, remain - 1);
        cur.pop();
      }
    }
    rec(0, k);
    return results;
  }

  function enumerateAssignments(n, f, opts) {
    const forcedFac = new Set(opts.forcedFascist || []);
    const forcedLib = new Set(opts.forcedLiberal || []);
    const notHitler = new Set(opts.notHitler || []);
    const forcedHitler = opts.forcedHitler;

    const list = [];
    for (const facSet of combinations(n, f)) {
      let valid = true;
      for (const x of forcedFac) if (!facSet.has(x)) { valid = false; break; }
      if (valid) for (const x of forcedLib) if (facSet.has(x)) { valid = false; break; }
      if (!valid) continue;

      for (const hIdx of facSet) {
        if (forcedHitler != null && hIdx !== forcedHitler) continue;
        if (notHitler.has(hIdx)) continue;
        list.push({ facSet, hitler: hIdx });
      }
    }
    return list;
  }

  function seatBehaviour(role, facCount, libCount, prm, cautiousHitler) {
    if (role === "L") {
      return {
        lie: prm.libLieRate,
        bury: prm.mistakeFloor,
        enactF: prm.mistakeFloor,
        falseConflict: prm.falseConflictLib,
      };
    }
    if (role === "H" && cautiousHitler) {
      return {
        lie: prm.hitlerCautiousLieRate,
        bury: prm.hitlerCautiousBury,
        enactF: prm.hitlerCautiousEnact,
        falseConflict: prm.falseConflictLib,
      };
    }
    const shift = prm.pushPerFascist * facCount + prm.pushPerLibUrgency * Math.max(0, libCount - 2);
    return {
      lie: prm.facLieRate,
      bury: clamp(prm.facBuryBase + shift, prm.pushMin, prm.pushMax),
      enactF: clamp(prm.facEnactBase + shift, prm.pushMin, prm.pushMax),
      falseConflict: prm.falseConflictFasc,
    };
  }

  function govCardLikelihood(gov, h, bhvP, bhvC, priorDist, prm, rel) {
    const rep = reportProb(gov.claim, h, bhvP.lie, priorDist, prm);
    if (gov.vetoed || gov.enacted == null) return rep;

    const passes = h === 0 ? [0] : h === 3 ? [2] : [h, h - 1];
    let chain = 0;
    for (const p of passes) {
      const pPass = h === 0 || h === 3 ? 1 : p === h - 1 ? bhvP.bury : 1 - bhvP.bury;
      if (pPass <= 0) continue;

      let pEnact = 0;
      if (p === 2) pEnact = gov.enacted === "L" ? 1 : 0;
      else if (p === 0) pEnact = gov.enacted === "F" ? 1 : 0;
      else {
        const effGamma = rel.chanKnowsPresAlly
          ? clamp(bhvC.enactF + prm.allyCoordBonus, prm.pushMin, prm.pushMax)
          : bhvC.enactF;
        pEnact = gov.enacted === "F" ? effGamma : 1 - effGamma;
      }
      if (pEnact <= 0) continue;

      let pConflict = 1;
      if (gov.conflict) {
        pConflict = p >= 1 ? 1 : rel.presKnowsChanAlly ? prm.falseConflictAlly : bhvP.falseConflict;
      }
      chain += pPass * pEnact * pConflict;
    }
    return rep * chain;
  }

  function roundLikelihoodMass(govs, targetLibs, leftover, weightFn) {
    if (targetLibs < 0) return 0;
    if (!govs.length) return 1;
    const fwd = runForwardDP(govs, targetLibs, weightFn, false);
    const last = fwd[govs.length];
    let total = 0;
    for (let s = 0; s <= targetLibs; s++) {
      const r = targetLibs - s;
      if (r >= 0 && r <= leftover) total += last[s] * binom(leftover, r);
    }
    return total;
  }

  /**
   * Exact Bayesian role posterior across all valid (Fascist set, Hitler) pairs.
   */
  function analyzeGame(game, params) {
    const prm = Object.assign({}, DEFAULTS, params || {});
    const n = game.playerCount;
    const f = game.fascistCount;
    if (!n || f == null || f < 0 || f > n) {
      return { pFascist: new Array(n || 0).fill(null), pHitler: new Array(n || 0).fill(null), assignments: 0 };
    }
    const cautious = game.cautiousHitler != null ? game.cautiousHitler : n >= 7;

    const preparedRounds = (game.rounds || []).map((r) => {
      const targetLibs = r.startL - (r.chaosLibs || 0);
      const chaosTotal = (r.chaosLibs || 0) + (r.chaosFascs || 0);
      const leftover = Math.max(0, r.startN - 3 * r.govs.length - chaosTotal);
      const govs = r.govs.map((g) => Object.assign({}, g, { bounds: handBounds(g, targetLibs) }));
      return { govs, targetLibs, leftover, priorDist: drawDistribution(r.startN, r.startL) };
    });

    const allAssignments = enumerateAssignments(n, f, game);
    if (!allAssignments.length) {
      return {
        pFascist: new Array(n).fill(f / n),
        pHitler: new Array(n).fill(1 / n),
        assignments: 0,
      };
    }

    const roleOf = (a, idx) => (idx === a.hitler ? "H" : a.facSet.has(idx) ? "F" : "L");
    const knowsTeam = (role) => role === "F" || (role === "H" && !cautious);

    const logScores = allAssignments.map((a) => {
      let logL = 0;

      for (const r of preparedRounds) {
        if (!r.govs.length) continue;
        const cache = Object.create(null);
        const getBhv = (seat, g) => {
          const key = `${seat}:${g.facBefore || 0}:${g.libBefore || 0}`;
          if (!cache[key]) {
            cache[key] = seatBehaviour(roleOf(a, seat), g.facBefore || 0, g.libBefore || 0, prm, cautious);
          }
          return cache[key];
        };

        const weightFn = (j, h) => {
          const g = r.govs[j];
          const rel = {
            chanKnowsPresAlly: knowsTeam(roleOf(a, g.chanIdx)) && a.facSet.has(g.presIdx),
            presKnowsChanAlly: knowsTeam(roleOf(a, g.presIdx)) && a.facSet.has(g.chanIdx),
          };
          let w = binom(3, h) * govCardLikelihood(g, h, getBhv(g.presIdx, g), getBhv(g.chanIdx, g), r.priorDist, prm, rel);
          if (g.peek) {
            const pkBhv = getBhv(g.peek.peekerIdx, g);
            w *= reportProb(g.peek.peekLibs, h, pkBhv.lie, r.priorDist, prm);
          }
          return w;
        };

        const mass = roundLikelihoodMass(r.govs, r.targetLibs, r.leftover, weightFn);
        if (mass <= 0) return -Infinity;
        logL += Math.log(mass);

        // Nomination affinity for real governments
        for (const g of r.govs) {
          if (g.phantom) continue;
          if (knowsTeam(roleOf(a, g.presIdx)) && a.facSet.has(g.chanIdx)) {
            logL += Math.log(prm.nominationAllyRatio);
          }
        }
      }

      // Investigations
      for (const iv of game.investigations || []) {
        const trueParty = a.facSet.has(iv.targetIdx) ? "F" : "L";
        const invRole = roleOf(a, iv.investIdx);
        const truthful = iv.party === trueParty;
        const p =
          invRole === "L"
            ? truthful
              ? 1 - prm.mistakeFloor
              : prm.mistakeFloor
            : truthful
            ? 1 - prm.fascistInvestLieRate
            : prm.fascistInvestLieRate;
        logL += Math.log(p);
      }

      // Non-Hitler executions
      for (const kill of game.kills || []) {
        if (knowsTeam(roleOf(a, kill.killerIdx)) && a.facSet.has(kill.victimIdx)) {
          logL += Math.log(prm.executeAllyPenalty);
        }
      }

      // Special elections
      for (const sp of game.specials || []) {
        if (knowsTeam(roleOf(a, sp.chooserIdx)) && a.facSet.has(sp.chosenIdx)) {
          logL += Math.log(prm.specialElectionAllyRatio);
        }
      }

      // Optional Ja/Nein vote signals (mild, well-calibrated)
      for (const v of game.votes || []) {
        if (!v || !v.ballots) continue;
        const presFac = a.facSet.has(v.presIdx);
        const chanFac = a.facSet.has(v.chanIdx);
        const chanIsHitler = v.chanIdx === a.hitler;
        const hitlerZone = (v.facBefore || 0) >= 3;
        const libUrgent = (v.libBefore || 0) >= 3;

        for (const [seatStr, votedJa] of Object.entries(v.ballots)) {
          const seat = Number(seatStr);
          if (seat === v.presIdx || seat === v.chanIdx) continue;
          if (!knowsTeam(roleOf(a, seat))) continue;

          if (hitlerZone && chanIsHitler && votedJa) {
            logL += Math.log(prm.voteJaHitlerZoneRatio);
          } else if (presFac && chanFac && votedJa) {
            logL += Math.log(prm.voteJaAllyGovRatio);
          } else if (libUrgent && !presFac && !chanFac && !votedJa) {
            logL += Math.log(prm.voteNeinLibGovUrgentRatio);
          }
        }
      }

      return logL;
    });

    const maxLog = Math.max(...logScores);
    if (!isFinite(maxLog)) {
      return {
        pFascist: new Array(n).fill(f / n),
        pHitler: new Array(n).fill(1 / n),
        assignments: allAssignments.length,
      };
    }

    let sumW = 0;
    const weights = logScores.map((s) => {
      const w = Math.exp(s - maxLog);
      sumW += w;
      return w;
    });

    const pFascist = new Array(n).fill(0);
    const pHitler = new Array(n).fill(0);
    allAssignments.forEach((a, i) => {
      const p = weights[i] / sumW;
      for (const seat of a.facSet) pFascist[seat] += p;
      pHitler[a.hitler] += p;
    });

    return { pFascist, pHitler, assignments: allAssignments.length };
  }

  return {
    DEFAULTS,
    clamp,
    binom,
    hypergeometric,
    drawDistribution,
    retrospectiveDrawProb,
    handBounds,
    hasImpossibleConflict,
    analyzeRound,
    analyzeGame,
  };
})();


/* ============================================================================
 * rules.js — Clean-room Secret Hitler game-state reducer (MIT License).
 *
 * Walks an append-only event log once and derives:
 *  - Enacted Liberal/Fascist policy counts & 17-card deck / reshuffle rounds
 *  - Presidential rotation (including nested special elections & executions)
 *  - Term-limited seats (with 5-alive exception and chaos reset)
 *  - Per-round retrospective draw odds & hard-logic / Bayesian honesty audit
 *  - Full-game Bayesian role posteriors P(Fascist) and P(Hitler)
 * ========================================================================== */

const SHRules = (() => {
  const M = SHMath;

  function buildPeekEnrichedRounds(rounds, govList) {
    const peekByNextGov = Object.create(null);
    const phantomsByRound = Object.create(null);

    rounds.forEach((r) => {
      for (let k = 0; k < r.govs.length; k++) {
        const g = govList[r.govs[k]];
        if (!(g.power && g.power.type === "peek" && Array.isArray(g.power.order))) continue;
        const peekLibs = g.power.order.filter((c) => c === "L").length;
        if (k + 1 < r.govs.length) {
          peekByNextGov[r.govs[k + 1]] = { peekerIdx: g.presidentIdx, peekLibs };
        } else {
          if (!phantomsByRound[r.index]) phantomsByRound[r.index] = [];
          phantomsByRound[r.index].push({
            presIdx: g.presidentIdx,
            chanIdx: g.presidentIdx,
            claim: peekLibs,
            enacted: null,
            vetoed: true,
            conflict: false,
            facBefore: g.facBefore,
            libBefore: g.libBefore,
            phantom: true,
          });
        }
      }
    });

    return rounds.map((r) => ({
      startN: r.startN,
      startL: r.startL,
      chaosLibs: r.chaosLib,
      chaosFascs: r.chaosFac,
      govs: r.govs
        .map((giIdx) => {
          const g = govList[giIdx];
          return {
            presIdx: g.presidentIdx,
            chanIdx: g.chancellorIdx,
            claim: g.libs,
            enacted: g.enacted,
            vetoed: g.vetoed,
            conflict: g.conflict,
            facBefore: g.facBefore,
            libBefore: g.libBefore,
            peek: peekByNextGov[giIdx] || undefined,
          };
        })
        .concat(phantomsByRound[r.index] || []),
    }));
  }

  /**
   * Derive complete board state, claim audit, and Bayesian role posteriors.
   *
   * @param {object} state  { players:[{name,dead?}], firstPres, events:[], roundMods?:{} }
   * @param {object} [opts] { forcedLiberal?:number[], forcedFascist?:number[], forcedHitler?:number|null, notHitler?:number[], includeVotes?:boolean, mathParams?:object }
   */
  function deriveGameState(state, opts) {
    const options = opts || {};
    const n = (state.players || []).length;
    const roundMods = Object.assign({}, state.roundMods || {});

    let fac = 0;
    let lib = 0;
    let draw = 17;
    let roundIdx = 0;
    let tracker = 0;

    const makeRound = (index, startN, startL) => ({
      index,
      startN,
      startL,
      govs: [],
      chaosLib: 0,
      chaosFac: 0,
    });

    const rounds = [makeRound(0, 17, 6)];
    const gi = [];
    const deadSet = new Set();
    const investigated = new Set();
    const voteSignals = [];

    let pointer = state.firstPres || 0;
    let resumePointer = null;
    let lastElectedPres = null;
    let lastElectedChan = null;
    let hitlerElected = null;

    const nextAlive = (seat) => {
      for (let step = 1; step <= n; step++) {
        const cand = (seat + step) % n;
        if (!deadSet.has(cand)) return cand;
      }
      return seat;
    };

    const advancePresident = (presIdx, ev) => {
      if (ev && ev.power && ev.power.type === "special" && ev.power.chosenIdx != null) {
        if (resumePointer === null) resumePointer = nextAlive(presIdx);
        pointer = ev.power.chosenIdx;
      } else if (resumePointer !== null) {
        pointer = deadSet.has(resumePointer) ? nextAlive(resumePointer) : resumePointer;
        resumePointer = null;
      } else {
        pointer = nextAlive(presIdx);
      }
    };

    const maybeReshuffle = () => {
      const remaining = 17 - fac - lib;
      if (draw < 3 && remaining > draw) {
        roundIdx++;
        draw = remaining;
        rounds.push(makeRound(roundIdx, draw, 6 - lib));
      }
    };

    const nameToIdx = Object.create(null);
    (state.players || []).forEach((p, idx) => {
      nameToIdx[typeof p === "string" ? p : p.name] = idx;
    });

    const extractBallots = (votesMap) => {
      if (!votesMap || typeof votesMap !== "object") return null;
      const ballots = {};
      let count = 0;
      for (const [k, v] of Object.entries(votesMap)) {
        const idx = nameToIdx[k] !== undefined ? nameToIdx[k] : Number(k);
        if (Number.isInteger(idx) && idx >= 0 && idx < n) {
          ballots[idx] = !!v;
          count++;
        }
      }
      return count > 0 ? ballots : null;
    };

    (state.events || []).forEach((ev, evIdx) => {
      if (ev.type === "fail") {
        if (ev.votes && ev.chancellorIdx != null && ev.chancellorIdx >= 0) {
          const ballots = extractBallots(ev.votes);
          if (ballots) {
            voteSignals.push({
              presIdx: ev.presidentIdx,
              chanIdx: ev.chancellorIdx,
              facBefore: fac,
              libBefore: lib,
              passed: false,
              ballots,
            });
          }
        }
        tracker++;
        advancePresident(ev.presidentIdx, null);
        return;
      }

      if (ev.type === "chaos") {
        draw -= 1;
        if (ev.enacted === "L") {
          lib++;
          rounds[roundIdx].chaosLib++;
        } else {
          fac++;
          rounds[roundIdx].chaosFac++;
        }
        tracker = 0;
        lastElectedPres = null;
        lastElectedChan = null;
        maybeReshuffle();
        return;
      }

      if (ev.type === "hitler") {
        hitlerElected = { presidentIdx: ev.presidentIdx, chancellorIdx: ev.chancellorIdx };
        return;
      }

      // Legislative government
      maybeReshuffle();
      const vetoed = !!ev.vetoed;
      const enacted = vetoed ? null : ev.enacted;
      if (ev.power && ev.power.type === "kill" && ev.power.killedIdx != null && !ev.power.wasHitler) {
        deadSet.add(ev.power.killedIdx);
      }

      if (ev.votes) {
        const ballots = extractBallots(ev.votes);
        if (ballots) {
          voteSignals.push({
            presIdx: ev.presidentIdx,
            chanIdx: ev.chancellorIdx,
            facBefore: fac,
            libBefore: lib,
            passed: true,
            ballots,
          });
        }
      }

      const info = {
        type: "gov",
        n: evIdx,
        round: roundIdx,
        libs: ev.claimLibs,
        conflict: !!ev.conflict,
        enacted,
        vetoed,
        presidentIdx: ev.presidentIdx,
        chancellorIdx: ev.chancellorIdx,
        power: ev.power || null,
        prob: null,
        honesty: null,
        facBefore: fac,
        libBefore: lib,
      };
      const giIdx = gi.push(info) - 1;
      rounds[roundIdx].govs.push(giIdx);

      draw -= 3;
      if (enacted === "L") lib++;
      else if (enacted === "F") fac++;
      tracker = vetoed ? tracker + 1 : 0;

      if (ev.power && ev.power.type === "invest" && ev.power.targetIdx != null) {
        investigated.add(ev.power.targetIdx);
      }

      lastElectedPres = ev.presidentIdx;
      lastElectedChan = ev.chancellorIdx;
      advancePresident(ev.presidentIdx, ev);
      maybeReshuffle();
    });

    const aliveCount = n - deadSet.size;
    const termLimited = new Set();
    if (lastElectedChan !== null && !deadSet.has(lastElectedChan)) termLimited.add(lastElectedChan);
    if (aliveCount > 5 && lastElectedPres !== null && !deadSet.has(lastElectedPres)) {
      termLimited.add(lastElectedPres);
    }

    // Per-round retrospective draw odds & claim honesty audit
    rounds.forEach((r) => {
      const gCount = r.govs.length;
      const claims = r.govs.map((idx) => gi[idx].libs);
      const claimSum = claims.reduce((a, b) => a + b, 0);
      const chaosTotal = r.chaosLib + r.chaosFac;
      const leftover = Math.max(0, r.startN - 3 * gCount - chaosTotal);
      r.leftover = leftover;
      r.claimSum = claimSum;

      const seenLibs = claimSum + r.chaosLib;
      const physLo = gCount ? Math.max(seenLibs - r.startL, -r.startL) : 0;
      const physHi = gCount ? Math.min(seenLibs - r.startL + leftover, r.startN - r.startL) : 0;
      const rawMod = roundMods[r.index] || 0;
      r.mod = M.clamp(rawMod, physLo, physHi);
      r.effL = M.clamp(r.startL + r.mod, 0, r.startN);

      r.govs.forEach((giIdx, localIdx) => {
        gi[giIdx].prob = M.retrospectiveDrawProb(
          r.startN,
          r.effL,
          claims,
          localIdx,
          chaosTotal,
          r.chaosLib
        );
      });

      if (gCount > 0) {
        r.honesty = M.analyzeRound(
          {
            startN: r.startN,
            startL: r.startL,
            chaosLibs: r.chaosLib,
            chaosFascs: r.chaosFac,
            govs: r.govs.map((giIdx) => ({
              claim: gi[giIdx].libs,
              enacted: gi[giIdx].enacted,
              vetoed: gi[giIdx].vetoed,
              conflict: gi[giIdx].conflict,
            })),
          },
          options.mathParams
        );
        r.govs.forEach((giIdx, k) => {
          gi[giIdx].honesty = r.honesty.govs[k];
        });
      }
    });

    // Full-game role posterior
    const forcedFascist = [...(options.forcedFascist || [])];
    const forcedLiberal = [...(options.forcedLiberal || [])];
    let forcedHitler = options.forcedHitler != null ? options.forcedHitler : null;
    const notHitler = new Set(options.notHitler || []);
    const investigations = [];
    const kills = [];
    const specials = [];

    if (hitlerElected && hitlerElected.chancellorIdx != null) {
      forcedFascist.push(hitlerElected.chancellorIdx);
      forcedHitler = hitlerElected.chancellorIdx;
    }

    gi.forEach((g) => {
      if (g.facBefore >= 3 && g.chancellorIdx != null) notHitler.add(g.chancellorIdx);
      const p = g.power;
      if (!p) return;
      if (p.type === "invest" && p.targetIdx != null && p.party) {
        investigations.push({ investIdx: g.presidentIdx, targetIdx: p.targetIdx, party: p.party });
      } else if (p.type === "kill" && p.killedIdx != null) {
        if (p.wasHitler) {
          forcedFascist.push(p.killedIdx);
          forcedHitler = p.killedIdx;
        } else {
          kills.push({ killerIdx: g.presidentIdx, victimIdx: p.killedIdx });
          notHitler.add(p.killedIdx);
        }
      } else if (p.type === "special" && p.chosenIdx != null) {
        specials.push({ chooserIdx: g.presidentIdx, chosenIdx: p.chosenIdx });
      }
    });

    const roleResult =
      n >= 5
        ? M.analyzeGame(
            {
              playerCount: n,
              fascistCount: Math.ceil(n / 2) - 1,
              cautiousHitler: n >= 7,
              forcedFascist,
              forcedLiberal,
              forcedHitler,
              notHitler: [...notHitler],
              investigations,
              kills,
              specials,
              votes: options.includeVotes === false ? [] : voteSignals,
              rounds: buildPeekEnrichedRounds(rounds, gi),
            },
            options.mathParams
          )
        : null;

    const cur = rounds[roundIdx];
    const drawLibs = M.clamp(cur.effL - cur.claimSum - cur.chaosLib, 0, draw);
    const drawFasc = draw - drawLibs;

    return {
      fac,
      lib,
      draw,
      drawLibs,
      drawFasc,
      round: roundIdx,
      tracker,
      rounds,
      gi,
      presIdx: pointer,
      deadSet,
      termLimited,
      aliveCount,
      investigated,
      hitlerElected,
      notHitler,
      roleOdds: roleResult ? roleResult.pFascist : null,
      roleHitler: roleResult ? roleResult.pHitler : null,
      assignments: roleResult ? roleResult.assignments : 0,
    };
  }

  return { deriveGameState };
})();


  // ==========================================================================
  // 2. SECRET-HITLER.ONLINE WEBSOCKET TRACKER & STATE MACHINE
  // ==========================================================================
  const fmtPct = (v) => (v == null || Number.isNaN(v) ? "—" : (v * 100).toFixed(0) + "%");
  const handLabel = (k) => (k == null ? "?" : (3 - k) + "F" + k + "L");
  const STORAGE_PREFIX = "sh_online_companion_v1_";
  const CFG_KEY = "sh_online_companion_cfg_v1";
  const REPO_URL = "https://github.com/Git-on-my-level/secret-hitler-online-companion";

  const defaultConfig = {
    provider: "gemini", // "gemini" | "openai"
    apiKey: "",
    model: "",
    useMyRole: true,
    includeVotes: true,
    notes: "",
  };

  function loadConfig() {
    try {
      return Object.assign({}, defaultConfig, JSON.parse(localStorage.getItem(CFG_KEY) || "{}"));
    } catch (_) {
      return Object.assign({}, defaultConfig);
    }
  }
  function saveConfig(cfg) {
    try {
      localStorage.setItem(CFG_KEY, JSON.stringify(cfg));
    } catch (_) {}
  }

  let config = loadConfig();

  function emptyStore() {
    return {
      lobby: "",
      myName: "",
      myRole: null, // "LIBERAL" | "FASCIST" | "HITLER"
      players: [], // [{name, dead}]
      firstPres: 0,
      roundMods: {},
      events: [],
      voteLog: [],
      chat: [],
      wsPackets: 0,
      wsConnected: false,
      lastRaw: null,
      pendingActualDraw: null,
      pendingActualPass: null,
      pendingPeek: null,
      pendingInvestigation: null,
      gameStartedAt: Date.now(),
    };
  }

  let store = emptyStore();

  function saveStore() {
    if (!store.lobby) return;
    try {
      const toSave = {
        lobby: store.lobby,
        myName: store.myName,
        myRole: store.myRole,
        players: store.players,
        firstPres: store.firstPres,
        roundMods: store.roundMods,
        events: store.events,
        voteLog: store.voteLog,
        chat: store.chat.slice(-30),
        gameStartedAt: store.gameStartedAt,
      };
      localStorage.setItem(STORAGE_PREFIX + store.lobby, JSON.stringify(toSave));
    } catch (_) {}
  }

  function tryLoadLobby(lobby) {
    if (!lobby) return false;
    try {
      const raw = localStorage.getItem(STORAGE_PREFIX + lobby);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.lobby === lobby) {
        Object.assign(store, emptyStore(), parsed, {
          wsConnected: store.wsConnected,
          wsPackets: store.wsPackets,
          lastRaw: store.lastRaw,
        });
        return true;
      }
    } catch (_) {}
    return false;
  }

  function playerIdx(name) {
    if (!name) return -1;
    return store.players.findIndex((p) => p.name === name);
  }

  function countLibs(arr) {
    if (!Array.isArray(arr)) return null;
    return arr.filter((c) => String(c).toUpperCase() === "LIBERAL" || c === "L").length;
  }

  function policyShort(pol) {
    if (!pol) return null;
    const u = String(pol).toUpperCase();
    if (u.startsWith("LIB") || u === "L") return "L";
    if (u.startsWith("FAS") || u === "F") return "F";
    return null;
  }

  function lastGovEvent() {
    for (let i = store.events.length - 1; i >= 0; i--) {
      if (store.events[i].type === "gov") return store.events[i];
    }
    return null;
  }

  let lastLoggedSignature = "";
  let prevRaw = null;
  let lastSeenVotes = null;

  function resetGameForOrder(order, presName) {
    store.players = order.map((name) => ({ name, dead: false }));
    store.firstPres = Math.max(0, order.indexOf(presName));
    store.roundMods = {};
    store.events = [];
    store.voteLog = [];
    store.pendingActualDraw = null;
    store.pendingActualPass = null;
    store.pendingPeek = null;
    store.pendingInvestigation = null;
    store.gameStartedAt = Date.now();
    lastLoggedSignature = "";
    lastSeenVotes = null;
    saveStore();
  }

  function sanitizePacket(msg) {
    const clean = Object.assign({}, msg);
    if (!store.myName || clean.president !== store.myName) {
      delete clean.presidentChoices;
      delete clean.peek;
    }
    if (!store.myName || clean.chancellor !== store.myName) {
      delete clean.chancellorChoices;
    }
    return clean;
  }

  function handlePacket(msg) {
    if (!msg || typeof msg !== "object") return;
    // Live secret-hitler.online server sends kebab-case keys ("player-order", "user-votes", "target");
    // normalize top-level keys to camelCase so both live and upstream formats work identically.
    msg = Object.fromEntries(
      Object.entries(msg).map(([k, v]) => [k.replace(/-([a-z])/g, (_, c) => c.toUpperCase()), v])
    );
    store.wsPackets++;

    if (msg.type === "investigation") {
      // Only auto-accept private investigation packets when we are confirmed as the investigating President.
      const isInvestigator = !!(store.myName && prevRaw && prevRaw.president === store.myName);
      if (!isInvestigator) return;
      const targetName = msg.targetUser || msg.target;
      store.pendingInvestigation = {
        target: targetName,
        party: policyShort(msg.investigation),
      };
      const lg = lastGovEvent();
      if (lg && lg.power && lg.power.type === "invest" && !lg.power.party) {
        const ti = playerIdx(targetName);
        if (ti >= 0) lg.power.targetIdx = ti;
        lg.power.party = policyShort(msg.investigation);
        lg.power.autoFilled = true;
        saveStore();
      }
      renderUI();
      return;
    }

    if (msg.type !== "game") return;

    const order = Array.isArray(msg.playerOrder) ? msg.playerOrder : [];
    if (!order.length) return;

    // Establish & validate our own seat identity BEFORE sanitizing private packet fields.
    if (store.myName && !order.includes(store.myName)) {
      store.myName = "";
      store.myRole = null;
    }
    if (msg.players) {
      const withId = Object.keys(msg.players).filter((k) => msg.players[k] && msg.players[k].id);
      if (withId.length === 1) {
        // Sole identified seat in this packet is unambiguously us.
        store.myName = withId[0];
        store.myRole = String(msg.players[withId[0]].id).toUpperCase();
      } else if (store.myName && msg.players[store.myName] && msg.players[store.myName].id) {
        store.myRole = String(msg.players[store.myName].id).toUpperCase();
      }
    }

    msg = sanitizePacket(msg);

    const orderChanged =
      store.players.length !== order.length ||
      order.some((n, i) => !store.players[i] || store.players[i].name !== n);
    const prevPolicies = prevRaw ? (prevRaw.liberalPolicies || 0) + (prevRaw.fascistPolicies || 0) : 0;
    const curPolicies = (msg.liberalPolicies || 0) + (msg.fascistPolicies || 0);
    const freshReset =
      prevRaw &&
      prevPolicies > 0 &&
      curPolicies === 0 &&
      (msg.electionTracker || 0) === 0 &&
      msg.state === "CHANCELLOR_NOMINATION";

    if (!store.players.length || orderChanged || freshReset) {
      resetGameForOrder(order, msg.president);
    }

    if (msg.players) {
      store.players.forEach((p) => {
        if (msg.players[p.name]) p.dead = !msg.players[p.name].alive;
      });
    }

    // Only ever read private hands/peeks belonging to our own positively identified seat.
    if (store.myName && msg.president === store.myName && Array.isArray(msg.presidentChoices) && msg.presidentChoices.length === 3) {
      store.pendingActualDraw = msg.presidentChoices.map(policyShort);
    }
    if (store.myName && msg.chancellor === store.myName && Array.isArray(msg.chancellorChoices) && msg.chancellorChoices.length === 2) {
      store.pendingActualPass = msg.chancellorChoices.map(policyShort);
    }
    if (store.myName && msg.president === store.myName && Array.isArray(msg.peek) && msg.peek.length === 3) {
      store.pendingPeek = msg.peek.map(policyShort);
    }

    const votesObj = msg.userVotes && typeof msg.userVotes === "object" ? msg.userVotes : {};
    const voteKeys = Object.keys(votesObj);
    if (
      voteKeys.length > 0 &&
      (msg.state === "LEGISLATIVE_PRESIDENT" ||
        msg.state === "POST_LEGISLATIVE" ||
        msg.state === "CHANCELLOR_VOTING" ||
        msg.state === "FASCIST_VICTORY_ELECTION")
    ) {
      lastSeenVotes = Object.assign({}, votesObj);
    }

    const oldState = prevRaw ? prevRaw.state : null;
    const newState = msg.state;
    const oldLib = prevRaw ? prevRaw.liberalPolicies || 0 : 0;
    const oldFac = prevRaw ? prevRaw.fascistPolicies || 0 : 0;
    const newLib = msg.liberalPolicies || 0;
    const newFac = msg.fascistPolicies || 0;
    const policyAdded = newLib > oldLib || newFac > oldFac;
    const enactedPol = newLib > oldLib ? "L" : newFac > oldFac ? "F" : policyShort(msg.lastPolicy);

    const oldTracker = prevRaw ? prevRaw.electionTracker || 0 : 0;
    const newTracker = msg.electionTracker || 0;
    const trackerHitThree = newTracker === 0 && !!msg.electionTrackerAdvanced;
    const trackerMoved = newTracker > oldTracker || trackerHitThree;

    // 1. Failed election
    if (
      prevRaw &&
      oldState === "CHANCELLOR_VOTING" &&
      newState !== "CHANCELLOR_VOTING" &&
      newState !== "LEGISLATIVE_PRESIDENT" &&
      newState !== "FASCIST_VICTORY_ELECTION" &&
      trackerMoved
    ) {
      const presName = prevRaw.president || msg.president;
      const chanName = prevRaw.chancellor || msg.chancellor;
      const sig = `fail:${curPolicies}:${newTracker}:${oldTracker}:${presName}:${chanName}:${newState}`;
      if (sig !== lastLoggedSignature) {
        lastLoggedSignature = sig;
        const pIdx = Math.max(0, playerIdx(presName));
        store.events.push({
          type: "fail",
          presidentIdx: pIdx,
          chancellorIdx: playerIdx(chanName),
          votes: lastSeenVotes ? Object.assign({}, lastSeenVotes) : null,
        });
        if (lastSeenVotes) {
          store.voteLog.push({
            turn: store.voteLog.length + 1,
            pres: presName,
            chan: chanName,
            passed: false,
            votes: Object.assign({}, lastSeenVotes),
          });
        }
        if (trackerHitThree && policyAdded && enactedPol) {
          store.events.push({ type: "chaos", enacted: enactedPol });
        }
        lastSeenVotes = null;
        saveStore();
      }
    }
    // 2. Successful Veto
    else if (
      prevRaw &&
      msg.vetoOccurred &&
      !prevRaw.vetoOccurred &&
      !policyAdded &&
      (oldState === "LEGISLATIVE_PRESIDENT_VETO" || oldState === "LEGISLATIVE_CHANCELLOR")
    ) {
      const presName = prevRaw.president || msg.president;
      const chanName = prevRaw.chancellor || msg.chancellor;
      const sig = `veto:${curPolicies}:${newTracker}:${presName}:${chanName}`;
      if (sig !== lastLoggedSignature) {
        lastLoggedSignature = sig;
        const pIdx = Math.max(0, playerIdx(presName));
        const cIdx = Math.max(0, playerIdx(chanName));
        const myDrawLibs = store.pendingActualDraw ? countLibs(store.pendingActualDraw) : null;
          store.events.push({
            type: "gov",
            presidentIdx: pIdx,
            chancellorIdx: cIdx,
            enacted: null,
            vetoed: true,
            claimLibs: myDrawLibs != null ? myDrawLibs : 0,
            claimEntered: myDrawLibs != null,
            claimDismissed: myDrawLibs != null,
            conflict: false,
            chanClaim: null,
            actualDraw: store.pendingActualDraw,
            actualPass: store.pendingActualPass,
            votes: lastSeenVotes ? Object.assign({}, lastSeenVotes) : null,
          });
        if (lastSeenVotes) {
          store.voteLog.push({
            turn: store.voteLog.length + 1,
            pres: presName,
            chan: chanName,
            passed: true,
            enacted: "VETO",
            votes: Object.assign({}, lastSeenVotes),
          });
        }
        if (trackerHitThree && policyAdded && enactedPol) {
          store.events.push({ type: "chaos", enacted: enactedPol });
        }
        store.pendingActualDraw = null;
        store.pendingActualPass = null;
        lastSeenVotes = null;
        saveStore();
      }
    }
    // 3. Legislative Government Enacted a Policy
    else if (prevRaw && policyAdded && enactedPol) {
      const fromLeg =
        oldState === "LEGISLATIVE_CHANCELLOR" ||
        oldState === "LEGISLATIVE_PRESIDENT" ||
        oldState === "LEGISLATIVE_PRESIDENT_VETO";
      if (fromLeg) {
        const presName = prevRaw.president || msg.lastPresident || msg.president;
        const chanName = prevRaw.chancellor || msg.lastChancellor || msg.chancellor;
        const sig = `gov:${newLib}:${newFac}:${presName}:${chanName}`;
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          const pIdx = Math.max(0, playerIdx(presName));
          const cIdx = Math.max(0, playerIdx(chanName));
          const myDrawLibs = store.pendingActualDraw ? countLibs(store.pendingActualDraw) : null;
          const defaultClaim = myDrawLibs != null ? myDrawLibs : enactedPol === "L" ? 1 : 0;
          store.events.push({
            type: "gov",
            presidentIdx: pIdx,
            chancellorIdx: cIdx,
            enacted: enactedPol,
            vetoed: false,
            claimLibs: defaultClaim,
            claimEntered: myDrawLibs != null,
            claimDismissed: myDrawLibs != null,
            conflict: false,
            chanClaim: null,
            actualDraw: store.pendingActualDraw,
            actualPass: store.pendingActualPass,
            votes: lastSeenVotes ? Object.assign({}, lastSeenVotes) : null,
            power: null,
          });
          if (lastSeenVotes) {
            store.voteLog.push({
              turn: store.voteLog.length + 1,
              pres: presName,
              chan: chanName,
              passed: true,
              enacted: enactedPol,
              votes: Object.assign({}, lastSeenVotes),
            });
          }
          store.pendingActualDraw = null;
          store.pendingActualPass = null;
          lastSeenVotes = null;
          saveStore();
        }
      } else if (trackerHitThree) {
        const sig = `chaos:${newLib}:${newFac}`;
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          store.events.push({ type: "chaos", enacted: enactedPol });
          saveStore();
        }
      }
    }

    // 4. Vote passed into legislative session
    if (prevRaw && oldState === "CHANCELLOR_VOTING" && newState === "LEGISLATIVE_PRESIDENT" && voteKeys.length) {
      lastSeenVotes = Object.assign({}, votesObj);
    }

    // 5. Hitler elected Chancellor victory
    if (newState === "FASCIST_VICTORY_ELECTION" && oldState !== "FASCIST_VICTORY_ELECTION") {
      const pIdx = Math.max(0, playerIdx(msg.president));
      const cIdx = Math.max(0, playerIdx(msg.chancellor));
      const sig = `hitler:${pIdx}:${cIdx}`;
      if (sig !== lastLoggedSignature) {
        lastLoggedSignature = sig;
        store.events.push({
          type: "hitler",
          presidentIdx: pIdx,
          chancellorIdx: cIdx,
          votes: lastSeenVotes ? Object.assign({}, lastSeenVotes) : null,
        });
        if (lastSeenVotes) {
          store.voteLog.push({
            turn: store.voteLog.length + 1,
            pres: msg.president,
            chan: msg.chancellor,
            passed: true,
            enacted: "HITLER",
            votes: Object.assign({}, lastSeenVotes),
          });
          lastSeenVotes = null;
        }
        saveStore();
      }
    }

    // 6. Presidential Powers resolution
    const lg = lastGovEvent();
    const targetName = msg.targetUser || msg.target;
    if (lg && prevRaw && oldState !== newState) {
      if (oldState === "PRESIDENTIAL_POWER_EXECUTION" && targetName) {
        const ki = playerIdx(targetName);
        if (ki >= 0) {
          lg.power = {
            type: "kill",
            killedIdx: ki,
            wasHitler: newState === "LIBERAL_VICTORY_EXECUTION",
          };
          saveStore();
        }
      } else if (oldState === "PRESIDENTIAL_POWER_ELECTION" && targetName) {
        const ci = playerIdx(targetName);
        if (ci >= 0) {
          lg.power = { type: "special", chosenIdx: ci };
          saveStore();
        }
      } else if (oldState === "PRESIDENTIAL_POWER_INVESTIGATE" && targetName) {
        const ti = playerIdx(targetName);
        if (ti >= 0) {
          const autoParty =
            store.pendingInvestigation && store.pendingInvestigation.target === targetName
              ? store.pendingInvestigation.party
              : null;
          lg.power = {
            type: "invest",
            targetIdx: ti,
            party: autoParty,
            autoFilled: !!autoParty,
          };
          store.pendingInvestigation = null;
          saveStore();
        }
      } else if (oldState === "PRESIDENTIAL_POWER_PEEK") {
        lg.power = {
          type: "peek",
          order: store.pendingPeek || null,
          autoFilled: !!store.pendingPeek,
        };
        store.pendingPeek = null;
        saveStore();
      }
    }

    store.lastRaw = msg;
    prevRaw = msg;
    renderUI();
  }

  // Hook window.WebSocket at document-start BEFORE React creates its socket
  const NativeWS = window.WebSocket;
  if (typeof NativeWS === "function") {
    const PatchedWS = function (url, protocols) {
      const ws = protocols !== undefined ? new NativeWS(url, protocols) : new NativeWS(url);
      try {
        const u = new URL(String(url), location.href);
        if (u.pathname.includes("/game") || u.searchParams.has("lobby")) {
          const lobby = u.searchParams.get("lobby") || "";
          const name = u.searchParams.get("name") || "";
          if (lobby && lobby !== store.lobby) {
            store = emptyStore();
            prevRaw = null;
            lastLoggedSignature = "";
            lastSeenVotes = null;
            if (!tryLoadLobby(lobby)) {
              store.lobby = lobby;
            }
            store.myName = name || store.myName || "";
          } else if (name) {
            store.myName = name;
          }
          store.wsConnected = true;
          ws.addEventListener("open", () => {
            store.wsConnected = true;
            renderUI();
          });
          ws.addEventListener("close", () => {
            store.wsConnected = false;
            renderUI();
          });
          ws.addEventListener("message", (ev) => {
            try {
              const parsed = JSON.parse(ev.data);
              handlePacket(parsed);
            } catch (_) {}
          });
        }
      } catch (_) {}
      return ws;
    };
    PatchedWS.prototype = NativeWS.prototype;
    PatchedWS.CONNECTING = NativeWS.CONNECTING;
    PatchedWS.OPEN = NativeWS.OPEN;
    PatchedWS.CLOSING = NativeWS.CLOSING;
    PatchedWS.CLOSED = NativeWS.CLOSED;
    window.WebSocket = PatchedWS;
  }

  // ==========================================================================
  // 3. DETERMINISTIC BAYESIAN ANALYSIS (via bundled SHMath + SHRules)
  // ==========================================================================
  function computeAnalysis() {
    const n = store.players.length;
    if (n < 5) return null;

    const forcedLiberal = [];
    const forcedFascist = [];
    const notHitler = [];
    let forcedHitler = null;

    if (config.useMyRole && store.myName && store.myRole) {
      const me = playerIdx(store.myName);
      if (me >= 0) {
        if (store.myRole === "LIBERAL") {
          forcedLiberal.push(me);
        } else if (store.myRole === "HITLER") {
          forcedFascist.push(me);
          forcedHitler = me;
        } else if (store.myRole === "FASCIST") {
          forcedFascist.push(me);
          notHitler.push(me);
        }
      }
    }

    const derived = SHRules.deriveGameState(
      {
        players: store.players.map((p) => ({ name: p.name, dead: !!p.dead })),
        firstPres: store.firstPres || 0,
        roundMods: Object.assign({}, store.roundMods || {}),
        events: store.events.map((e) => Object.assign({}, e)),
      },
      {
        forcedLiberal,
        forcedFascist,
        forcedHitler,
        notHitler,
        includeVotes: config.includeVotes !== false,
      }
    );

    const baseFac = (Math.ceil(n / 2) - 1) / n;
    const baseHit = 1 / n;

    const leaderboard = store.players
      .map((p, idx) => ({
        idx,
        name: p.name,
        dead: !!p.dead || derived.deadSet.has(idx),
        isMe: p.name === store.myName,
        notHitler: derived.notHitler.has(idx),
        pFascist: derived.roleOdds ? derived.roleOdds[idx] : baseFac,
        pHitler: derived.roleHitler ? derived.roleHitler[idx] : baseHit,
      }))
      .sort((a, b) => b.pFascist - a.pFascist);

    return { derived, leaderboard, baseFac, baseHit };
  }

  // ==========================================================================
  // 4. SNAPSHOT BUILDER (for AI Chat & 1-Tap Copy to Clipboard)
  // ==========================================================================
  function buildTextSnapshot(analysis) {
    const lines = [];
    const n = store.players.length;
    const d = analysis ? analysis.derived : null;
    const raw = store.lastRaw;

    lines.push(`# Secret Hitler Live Game Snapshot (Lobby ${store.lobby || "?"})`);
    lines.push(
      `Players (${n}): ${store.players.map((p) => p.name + (p.dead ? " [DEAD]" : "")).join(", ")}`
    );
    if (store.myName) {
      lines.push(
        `My seat: ${store.myName} (${store.myRole || "unknown"})${config.useMyRole ? " [conditioned]" : " [neutral table view]"}`
      );
    }
    if (d) {
      lines.push(
        `Board: Liberal ${d.lib}/5 | Fascist ${d.fac}/6 | Election Tracker ${d.tracker}/3 | Draw ${d.draw} (est. ${d.drawLibs}L/${d.drawFasc}F) | Round ${d.round + 1}`
      );
    }
    if (raw) {
      lines.push(`Live phase: ${raw.state} | Pres: ${raw.president || "-"} | Chanc: ${raw.chancellor || "-"}`);
    }

    if (analysis) {
      lines.push("");
      lines.push("## Deterministic Bayesian Leaderboard");
      analysis.leaderboard.forEach((p, i) => {
        const tags = [];
        if (p.isMe) tags.push("ME");
        if (p.dead) tags.push("DEAD");
        if (p.notHitler) tags.push("NOT-HITLER");
        lines.push(
          `${i + 1}. ${p.name}: P(Fascist)=${fmtPct(p.pFascist)}, P(Hitler)=${fmtPct(p.pHitler)}${tags.length ? " [" + tags.join(", ") + "]" : ""}`
        );
      });

      lines.push("");
      lines.push("## Governments & Claims");
      d.rounds.forEach((r) => {
        if (!r.govs.length) return;
        const h = r.honesty;
        lines.push(
          `Round ${r.index + 1} (${r.startN} cards, ${r.startL}L, leftover=${r.leftover}, minLies=${h ? h.minLies : "?"}):`
        );
        r.govs.forEach((giIdx) => {
          const g = d.gi[giIdx];
          const ev = store.events[g.n];
          const gh = g.honesty;
          const pres = store.players[g.presidentIdx]?.name || "?";
          const chan = store.players[g.chancellorIdx]?.name || "?";
          const flags = [];
          if (!ev?.claimEntered) flags.push("CLAIM-UNENTERED");
          if (g.conflict) flags.push("CONFLICT");
          if (g.vetoed) flags.push("VETO");
          if (gh?.provenFalse) flags.push("PROVEN-FALSE");
          if (gh?.impossibleStory) flags.push("IMPOSSIBLE-STORY");
          if (ev?.chanClaim) flags.push("ChancClaim=" + ev.chanClaim);
          if (g.power) {
            if (g.power.type === "invest")
              flags.push(`Investigated ${store.players[g.power.targetIdx]?.name}=${g.power.party || "?"}`);
            if (g.power.type === "kill")
              flags.push(`Executed ${store.players[g.power.killedIdx]?.name}`);
            if (g.power.type === "special")
              flags.push(`SpecialElec->${store.players[g.power.chosenIdx]?.name}`);
            if (g.power.type === "peek")
              flags.push(`Peek=${g.power.order ? g.power.order.join("") : "?"}`);
          }
          lines.push(
            `- G${giIdx + 1}: P=${pres} C=${chan} | P-claim=${handLabel(g.libs)} -> Enacted=${g.enacted || "VETO"} | drawOdds=${fmtPct(g.prob)} | pTrue=${fmtPct(gh?.pTrue)}${flags.length ? " | " + flags.join(", ") : ""}`
          );
        });
      });
    }

    if (store.voteLog.length) {
      lines.push("");
      lines.push("## Election Votes (Ja / Nein)");
      store.voteLog.forEach((v) => {
        const ja = Object.entries(v.votes || {})
          .filter(([, val]) => val)
          .map(([k]) => k);
        const nein = Object.entries(v.votes || {})
          .filter(([, val]) => !val)
          .map(([k]) => k);
        lines.push(
          `- E${v.turn}: P=${v.pres} C=${v.chan} -> ${v.passed ? "PASSED (" + (v.enacted || "?") + ")" : "FAILED"} | Ja: [${ja.join(", ")}] | Nein: [${nein.join(", ")}]`
        );
      });
    }

    if (config.notes && config.notes.trim()) {
      lines.push("");
      lines.push("## Table Talk / Verbal Notes");
      lines.push(config.notes.trim());
    }

    return lines.join("\n");
  }

  // ==========================================================================
  // 5. BUILT-IN AI CHAT CLIENT (Gemini / OpenAI direct browser CORS)
  // ==========================================================================
  async function askAgent(userQuestion) {
    if (!config.apiKey.trim()) {
      throw new Error(
        "Add a Gemini or OpenAI API key in the Settings tab — or tap 'Copy Snapshot' to paste into your favorite AI chat!"
      );
    }
    const analysis = computeAnalysis();
    const snapshot = buildTextSnapshot(analysis);
    const systemPrompt =
      "You are a sharp, concise Secret Hitler strategist advising a live player on their phone. " +
      "Use BOTH the deterministic Bayesian odds below AND the Ja/Nein vote history + verbal notes. " +
      "Keep answers punchy, mobile-readable, and actionable.\n\n" +
      snapshot;

    const history = store.chat.slice(-8);

    if (config.provider === "openai") {
      const model = config.model.trim() || "gpt-4o-mini";
      const messages = [
        { role: "system", content: systemPrompt },
        ...history.map((m) => ({ role: m.role, content: m.text })),
        { role: "user", content: userQuestion },
      ];
      const resp = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + config.apiKey.trim(),
        },
        body: JSON.stringify({ model, messages, temperature: 0.3 }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "OpenAI HTTP " + resp.status);
      return data.choices?.[0]?.message?.content?.trim() || "(empty reply)";
    } else {
      const model = config.model.trim() || "gemini-2.5-flash";
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey.trim())}`;
      const contents = [
        ...history.map((m) => ({
          role: m.role === "assistant" ? "model" : "user",
          parts: [{ text: m.text }],
        })),
        { role: "user", parts: [{ text: userQuestion }] },
      ];
      const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: { temperature: 0.3 },
        }),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error?.message || "Gemini HTTP " + resp.status);
      return data.candidates?.[0]?.content?.parts?.map((p) => p.text).join("")?.trim() || "(empty reply)";
    }
  }

  // ==========================================================================
  // 6. MOBILE-FIRST SHADOW DOM UI OVERLAY (iOS Safari + Desktop friendly)
  // ==========================================================================
  let uiOpen = false;
  let activeTab = "odds";
  let chatBusy = false;
  let toastMsg = "";
  let toastTimer = null;
  let shadowRoot = null;

  function showToast(msg) {
    toastMsg = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastMsg = "";
      renderUI();
    }, 2200);
    renderUI();
  }

  function escapeHtml(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function pendingClaimEvent() {
    for (let i = store.events.length - 1; i >= 0; i--) {
      const e = store.events[i];
      const dismissed = e.claimDismissed === true || (e.claimDismissed === undefined && e.claimEntered === true);
      if (e.type === "gov" && !dismissed) return { ev: e, idx: i };
      if (e.type === "gov" && e.power && e.power.type === "invest" && !e.power.party)
        return { ev: e, idx: i, needPower: "invest" };
      if (e.type === "gov" && e.power && e.power.type === "peek" && !e.power.order)
        return { ev: e, idx: i, needPower: "peek" };
    }
    return null;
  }

  function mountUI() {
    if (shadowRoot || !document.body) return;
    const host = document.createElement("div");
    host.id = "sh-companion-root";
    host.style.cssText = "position:fixed;z-index:2147483647;top:0;left:0;width:0;height:0;";
    document.body.appendChild(host);
    shadowRoot = host.attachShadow({ mode: "open" });
    shadowRoot.innerHTML = `<style>
      :host { font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif; color: #f4efe6; }
      * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
      a { color: #ff8c5a; }
      .fab {
        position: fixed; right: 10px; top: max(10px, env(safe-area-inset-top));
        background: rgba(24, 21, 20, 0.94); color: #f7f1e3;
        border: 1.5px solid #e05b2b; border-radius: 999px;
        padding: 7px 12px; font-size: 12px; font-weight: 700;
        display: flex; align-items: center; gap: 6px;
        box-shadow: 0 4px 16px rgba(0,0,0,0.45); cursor: pointer;
        user-select: none; max-width: 240px; white-space: nowrap;
      }
      .fab .dot { width: 8px; height: 8px; border-radius: 50%; background: #4ade80; flex-shrink: 0; }
      .fab .dot.warn { background: #facc15; animation: pulse 1.2s infinite; }
      .fab .dot.off { background: #888; }
      @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.35; } }
      .backdrop {
        position: fixed; inset: 0; background: rgba(0,0,0,0.55);
        display: flex; align-items: flex-end; justify-content: center;
      }
      .sheet {
        width: 100%; max-width: 520px; height: 82vh; max-height: 82dvh;
        background: #171514; border-top: 2px solid #e05b2b;
        border-radius: 16px 16px 0 0; display: flex; flex-direction: column;
        overflow: hidden; box-shadow: 0 -8px 32px rgba(0,0,0,0.65);
      }
      .hdr {
        display: flex; align-items: center; justify-content: space-between;
        padding: 10px 14px; background: #201c1a; border-bottom: 1px solid #332d2a;
      }
      .hdr-title { font-weight: 800; font-size: 14px; letter-spacing: 0.3px; }
      .hdr-sub { font-size: 11px; color: #b7aca0; }
      .close-btn {
        background: #332d2a; color: #fff; border: none; border-radius: 8px;
        padding: 6px 11px; font-size: 13px; font-weight: 700; cursor: pointer;
      }
      .tabs { display: flex; background: #1d1a18; border-bottom: 1px solid #332d2a; }
      .tab {
        flex: 1; padding: 10px 4px; text-align: center; font-size: 12px; font-weight: 700;
        color: #9f9488; background: none; border: none; border-bottom: 2px solid transparent; cursor: pointer;
      }
      .tab.active { color: #ff7a45; border-bottom-color: #e05b2b; }
      .body { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 12px; }
      .card {
        background: #221e1c; border: 1px solid #342e2b; border-radius: 10px;
        padding: 10px 12px; margin-bottom: 10px;
      }
      .card.alert { border-color: #eab308; background: #2a2417; }
      .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .stat-bar { display: flex; gap: 8px; flex-wrap: wrap; font-size: 12px; margin-bottom: 10px; }
      .pill {
        display: inline-flex; align-items: center; gap: 4px;
        padding: 3px 8px; border-radius: 999px; font-size: 11px; font-weight: 700;
        background: #2b2623; color: #e5ddd2;
      }
      .pill.lib { background: #16374b; color: #7dd3fc; }
      .pill.fac { background: #4a1c17; color: #fca5a5; }
      .pill.warn { background: #4b3812; color: #fde047; }
      .pill.ok { background: #143a27; color: #86efac; }
      .btn-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
      .btn {
        background: #322c29; color: #f7f1e3; border: 1px solid #4a413c;
        border-radius: 8px; padding: 7px 11px; font-size: 12px; font-weight: 700; cursor: pointer;
      }
      .btn.primary { background: #e05b2b; border-color: #e05b2b; color: #fff; }
      .btn.lib { background: #1c5373; border-color: #2b759f; }
      .btn.fac { background: #7f261d; border-color: #a93226; }
      .btn.active { outline: 2px solid #facc15; }
      .btn.sm { padding: 4px 8px; font-size: 11px; }
      .player-row { margin-bottom: 9px; }
      .p-top { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 3px; }
      .p-name { font-weight: 700; }
      .p-name.dead { text-decoration: line-through; color: #8c8279; }
      .bar-bg { height: 7px; background: #2f2a27; border-radius: 4px; overflow: hidden; }
      .bar-fill { height: 100%; border-radius: 4px; transition: width 0.2s; }
      .muted { color: #a79c90; font-size: 11px; }
      input, select, textarea {
        width: 100%; background: #141211; color: #f7f1e3;
        border: 1px solid #3f3834; border-radius: 8px; padding: 8px 10px;
        font-size: 14px; font-family: inherit;
      }
      .chat-msg { padding: 8px 10px; border-radius: 10px; margin-bottom: 8px; font-size: 13px; line-height: 1.4; white-space: pre-wrap; }
      .chat-msg.user { background: #2d2520; margin-left: 24px; border: 1px solid #483b34; }
      .chat-msg.assistant { background: #1f2428; margin-right: 12px; border: 1px solid #303a42; }
      .chat-input-bar { display: flex; gap: 6px; padding: 8px 10px; background: #201c1a; border-top: 1px solid #332d2a; padding-bottom: max(8px, env(safe-area-inset-bottom)); }
      .toast {
        position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
        background: #e05b2b; color: #fff; padding: 8px 14px; border-radius: 999px;
        font-size: 12px; font-weight: 700; box-shadow: 0 4px 16px rgba(0,0,0,0.4);
      }
      label.chk { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; margin-bottom: 6px; }
      label.chk input { width: auto; }
    </style><div id="app"></div>`;
    renderUI();
  }

  function renderUI() {
    if (!shadowRoot) {
      if (document.body) mountUI();
      return;
    }
    const root = shadowRoot.getElementById("app");
    if (!root) return;

    const analysis = computeAnalysis();
    const pending = pendingClaimEvent();
    const topSuspect = analysis && analysis.leaderboard.find((p) => !p.isMe && !p.dead);

    if (!uiOpen) {
      const dotCls = !store.wsConnected ? "off" : pending ? "warn" : "";
      const summary = analysis
        ? `${analysis.derived.lib}L·${analysis.derived.fac}F${topSuspect ? " · " + topSuspect.name + " " + fmtPct(topSuspect.pFascist) : ""}`
        : store.lobby
        ? `Lobby ${store.lobby}`
        : "SH Odds";
      root.innerHTML = `
        <button class="fab" id="open-fab">
          <span class="dot ${dotCls}"></span>
          <span>🕵️ ${escapeHtml(summary)}</span>
        </button>
        ${toastMsg ? `<div class="toast">${escapeHtml(toastMsg)}</div>` : ""}
      `;
      shadowRoot.getElementById("open-fab").onclick = () => {
        uiOpen = true;
        renderUI();
      };
      return;
    }

    let bodyHtml = "";

    if (activeTab === "odds") {
      if (pending) {
        const ev = pending.ev;
        const pres = store.players[ev.presidentIdx]?.name || "?";
        const chan = store.players[ev.chancellorIdx]?.name || "?";
        if (pending.needPower === "invest") {
          const tgt = store.players[ev.power.targetIdx]?.name || "?";
          bodyHtml += `
            <div class="card alert">
              <div style="font-weight:700;font-size:13px;">🔍 Investigation claim: ${escapeHtml(pres)} checked ${escapeHtml(tgt)}</div>
              <div class="muted">What party did ${escapeHtml(pres)} publicly report?</div>
              <div class="btn-row">
                <button class="btn lib" data-set-inv="${pending.idx}:L">Liberal</button>
                <button class="btn fac" data-set-inv="${pending.idx}:F">Fascist</button>
              </div>
            </div>`;
        } else if (pending.needPower === "peek") {
          bodyHtml += `
            <div class="card alert">
              <div style="font-weight:700;font-size:13px;">👁️ Policy Peek claim: ${escapeHtml(pres)}</div>
              <div class="muted">What top 3 cards did ${escapeHtml(pres)} claim to see?</div>
              <div class="btn-row">
                <button class="btn" data-set-peek="${pending.idx}:0">3F</button>
                <button class="btn" data-set-peek="${pending.idx}:1">2F1L</button>
                <button class="btn" data-set-peek="${pending.idx}:2">1F2L</button>
                <button class="btn" data-set-peek="${pending.idx}:3">3L</button>
              </div>
            </div>`;
        } else {
          bodyHtml += `
            <div class="card alert">
              <div class="row">
                <div style="font-weight:700;font-size:13px;">🗣️ Verbal claim: ${escapeHtml(pres)} (P) + ${escapeHtml(chan)} (C)</div>
                ${ev.claimEntered ? `<button class="btn sm primary" data-dismiss-claim="${pending.idx}">Done ✓</button>` : ""}
              </div>
              <div class="muted">Enacted: <b>${ev.vetoed ? "VETO" : ev.enacted === "L" ? "LIBERAL" : "FASCIST"}</b>. Tap claimed hand (and ⚔ Conflict if Chancellor disagreed):</div>
              <div class="btn-row">
                ${[0, 1, 2, 3]
                  .map(
                    (k) =>
                      `<button class="btn ${ev.claimEntered && ev.claimLibs === k ? "active" : ""}" data-claim="${pending.idx}:${k}">${handLabel(k)}</button>`
                  )
                  .join("")}
                <button class="btn fac ${ev.conflict ? "active" : ""}" data-conflict="${pending.idx}">⚔ Conflict</button>
              </div>
            </div>`;
        }
      }

      if (!analysis) {
        bodyHtml += `
          <div class="card">
            <div style="font-weight:700;margin-bottom:4px;">Waiting for game state…</div>
            <div class="muted">
              ${store.wsConnected ? `Connected to lobby <b>${escapeHtml(store.lobby || "?")}</b> (${store.wsPackets} packets).` : "Join or refresh a game on secret-hitler.online and this will auto-track votes, policies, powers & deck odds."}
            </div>
          </div>`;
      } else {
        const d = analysis.derived;
        const curRound = d.rounds[d.round];
        const minLies = curRound?.honesty?.minLies ?? 0;
        bodyHtml += `
          <div class="stat-bar">
            <span class="pill lib">Lib ${d.lib}/5</span>
            <span class="pill fac">Fac ${d.fac}/6</span>
            <span class="pill">Deck ${d.draw} (~${d.drawLibs}L/${d.drawFasc}F)</span>
            <span class="pill">Tracker ${d.tracker}/3</span>
            ${minLies > 0 ? `<span class="pill warn">≥${minLies} Lie${minLies > 1 ? "s" : ""} this round!</span>` : ""}
          </div>
          <div class="card">
            <div class="row" style="margin-bottom:8px;">
              <div style="font-weight:800;font-size:13px;">Suspicion Leaderboard</div>
              <button class="btn sm" id="toggle-view">${config.useMyRole && store.myRole ? "View: My Role (" + store.myRole[0] + ")" : "View: Table Neutral"}</button>
            </div>
            ${analysis.leaderboard
              .map((p) => {
                const pct = Math.round((p.pFascist || 0) * 100);
                const color = pct >= 60 ? "#ef4444" : pct >= 42 ? "#f59e0b" : "#38bdf8";
                const tags = [];
                if (p.isMe) tags.push(`<span class="pill ok">YOU</span>`);
                if (p.notHitler) tags.push(`<span class="pill lib">≠Hitler</span>`);
                return `
                  <div class="player-row">
                    <div class="p-top">
                      <span class="p-name ${p.dead ? "dead" : ""}">${escapeHtml(p.name)} ${tags.join(" ")}</span>
                      <span><b>${fmtPct(p.pFascist)}</b> Fac · <span class="muted">${fmtPct(p.pHitler)} Hit</span></span>
                    </div>
                    <div class="bar-bg"><div class="bar-fill" style="width:${pct}%;background:${color};"></div></div>
                  </div>`;
              })
              .join("")}
            <div class="muted" style="margin-top:6px;">
              Base odds: Fac ${fmtPct(analysis.baseFac)} · Hitler ${fmtPct(analysis.baseHit)}.
              Scores card conservation, claims, conflicts, nominations, powers${config.includeVotes !== false ? " & votes" : ""}.
            </div>
          </div>
          <div class="btn-row">
            <button class="btn primary" id="copy-snap-btn">📋 Copy Full Snapshot for Chat</button>
          </div>
        `;
      }
    } else if (activeTab === "log") {
      if (!analysis || !store.events.length) {
        bodyHtml += `<div class="card muted">No governments or failed elections recorded yet.</div>`;
      } else {
        const d = analysis.derived;
        bodyHtml += `<div class="card"><div style="font-weight:800;font-size:13px;margin-bottom:8px;">Governments & Claims (tap to edit)</div>`;
        d.gi.forEach((g, idx) => {
          const ev = store.events[g.n];
          const gh = g.honesty;
          const pres = store.players[g.presidentIdx]?.name || "?";
          const chan = store.players[g.chancellorIdx]?.name || "?";
          const badges = [];
          if (!ev.claimEntered) badges.push(`<span class="pill warn">Unclaimed</span>`);
          if (g.conflict) badges.push(`<span class="pill fac">CONFLICT</span>`);
          if (gh?.provenFalse) badges.push(`<span class="pill fac">PROVEN FALSE</span>`);
          if (gh?.impossibleStory) badges.push(`<span class="pill fac">IMPOSSIBLE</span>`);
          bodyHtml += `
            <div style="border-top:1px solid #332d2a;padding:8px 0;">
              <div class="row">
                <div style="font-weight:700;font-size:12px;">G${idx + 1}: ${escapeHtml(pres)} → ${escapeHtml(chan)}</div>
                <span class="pill ${g.enacted === "L" ? "lib" : g.enacted === "F" ? "fac" : ""}">${g.vetoed ? "VETO" : g.enacted === "L" ? "LIB" : "FASC"}</span>
              </div>
              <div class="muted" style="margin-top:2px;">
                Claim: <b>${handLabel(g.libs)}</b> · Draw odds: ${fmtPct(g.prob)} · pTrue: ${fmtPct(gh?.pTrue)} ${badges.join(" ")}
              </div>
              <div class="btn-row" style="margin-top:5px;">
                ${[0, 1, 2, 3]
                  .map(
                    (k) =>
                      `<button class="btn sm ${ev.claimEntered && ev.claimLibs === k ? "active" : ""}" data-claim="${g.n}:${k}">${handLabel(k)}</button>`
                  )
                  .join("")}
                <button class="btn sm fac ${ev.conflict ? "active" : ""}" data-conflict="${g.n}">⚔</button>
              </div>
            </div>`;
        });
        bodyHtml += `</div>`;
      }

      if (store.voteLog.length) {
        bodyHtml += `<div class="card"><div style="font-weight:800;font-size:13px;margin-bottom:6px;">Election Votes (Ja / Nein)</div>`;
        store.voteLog.forEach((v) => {
          const ja = Object.entries(v.votes || {})
            .filter(([, val]) => val)
            .map(([k]) => k);
          const nein = Object.entries(v.votes || {})
            .filter(([, val]) => !val)
            .map(([k]) => k);
          bodyHtml += `
            <div style="border-top:1px solid #332d2a;padding:6px 0;font-size:12px;">
              <div><b>E${v.turn}:</b> ${escapeHtml(v.pres)} + ${escapeHtml(v.chan)} → ${v.passed ? `<span class="pill ok">PASS (${v.enacted || "?"})</span>` : `<span class="pill warn">FAIL</span>`}</div>
              <div class="muted" style="margin-top:3px;">Ja: ${escapeHtml(ja.join(", ") || "none")}</div>
              <div class="muted">Nein: ${escapeHtml(nein.join(", ") || "none")}</div>
            </div>`;
        });
        bodyHtml += `</div>`;
      }
    } else if (activeTab === "chat") {
      bodyHtml += `
        <div class="btn-row" style="margin-top:0;margin-bottom:10px;">
          <button class="btn sm primary" id="copy-snap-btn">📋 Copy Snapshot</button>
          <button class="btn sm" data-quick-ask="Who are the top 2 suspects right now and why?">Top suspects?</button>
          <button class="btn sm" data-quick-ask="Analyze the Ja/Nein vote patterns so far.">Vote patterns?</button>
          <button class="btn sm" data-quick-ask="What is the best play for me next turn?">Best play?</button>
        </div>
        <div id="chat-log">
          ${
            store.chat.length
              ? store.chat
                  .map((m) => `<div class="chat-msg ${m.role}">${escapeHtml(m.text)}</div>`)
                  .join("")
              : `<div class="card muted">Ask anything about the live board, odds, votes, or table talk. Add a Gemini or OpenAI API key in <b>Settings</b> — or tap <b>Copy Snapshot</b> above to paste into any AI chat!</div>`
          }
          ${chatBusy ? `<div class="chat-msg assistant">Thinking…</div>` : ""}
        </div>`;
    } else if (activeTab === "settings") {
      bodyHtml += `
        <div class="card">
          <div style="font-weight:800;font-size:13px;margin-bottom:8px;">Model & AI Settings (stored locally)</div>
          <div class="muted" style="margin-bottom:4px;">Provider</div>
          <select id="cfg-provider">
            <option value="gemini" ${config.provider === "gemini" ? "selected" : ""}>Google Gemini (gemini-2.5-flash)</option>
            <option value="openai" ${config.provider === "openai" ? "selected" : ""}>OpenAI (gpt-4o-mini)</option>
          </select>
          <div class="muted" style="margin:8px 0 4px;">API Key</div>
          <input id="cfg-key" type="password" placeholder="AIza... or sk-..." value="${escapeHtml(config.apiKey)}" />
          <div class="muted" style="margin:8px 0 4px;">Model override (optional)</div>
          <input id="cfg-model" type="text" placeholder="Leave blank for default" value="${escapeHtml(config.model)}" />
          <div style="margin-top:10px;">
            <label class="chk"><input type="checkbox" id="cfg-role" ${config.useMyRole ? "checked" : ""} /> Condition odds on my own secret role</label>
            <label class="chk"><input type="checkbox" id="cfg-votes" ${config.includeVotes !== false ? "checked" : ""} /> Factor Ja/Nein votes into role odds</label>
          </div>
          <div class="btn-row">
            <button class="btn primary" id="cfg-save">Save Settings</button>
          </div>
        </div>
        <div class="card">
          <div style="font-weight:800;font-size:13px;margin-bottom:6px;">Table Talk / Verbal Notes (sent to AI)</div>
          <textarea id="cfg-notes" rows="4" placeholder="Paste transcript snippets or notes (e.g. 'Alex hesitated before claiming 3F, Sam defended Alex hard')...">${escapeHtml(config.notes)}</textarea>
          <div class="btn-row">
            <button class="btn" id="notes-save">Save Notes</button>
          </div>
        </div>
        <div class="card">
          <div style="font-weight:800;font-size:13px;margin-bottom:6px;">Debug / About</div>
          <div class="muted">WS: ${store.wsConnected ? "Connected" : "Idle"} · Packets: ${store.wsPackets} · Lobby: ${escapeHtml(store.lobby || "—")} · Me: ${escapeHtml(store.myName || "—")} (${escapeHtml(store.myRole || "?")})</div>
          <div class="muted" style="margin-top:6px;">Open source (MIT) — helpful at game night? <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">⭐ Star on GitHub</a></div>
          <div class="btn-row">
            <button class="btn fac" id="reset-game">Reset Tracked Game</button>
            <button class="btn" id="clear-chat">Clear Chat</button>
          </div>
        </div>`;
    }

    root.innerHTML = `
      <div class="backdrop" id="backdrop">
        <div class="sheet" id="sheet">
          <div class="hdr">
            <div>
              <div class="hdr-title">🕵️ Secret Hitler Companion</div>
              <div class="hdr-sub">Lobby ${escapeHtml(store.lobby || "—")} · ${store.players.length || 0} players${store.myRole ? " · You: " + store.myRole : ""}</div>
            </div>
            <button class="close-btn" id="close-btn">✕</button>
          </div>
          <div class="tabs">
            <button class="tab ${activeTab === "odds" ? "active" : ""}" data-tab="odds">Odds${pending ? " ●" : ""}</button>
            <button class="tab ${activeTab === "log" ? "active" : ""}" data-tab="log">Log & Votes</button>
            <button class="tab ${activeTab === "chat" ? "active" : ""}" data-tab="chat">AI Chat</button>
            <button class="tab ${activeTab === "settings" ? "active" : ""}" data-tab="settings">Settings</button>
          </div>
          <div class="body" id="sheet-body">${bodyHtml}</div>
          ${
            activeTab === "chat"
              ? `<div class="chat-input-bar">
                  <input id="chat-input" type="text" placeholder="Ask about odds, votes, or table talk..." ${chatBusy ? "disabled" : ""} />
                  <button class="btn primary" id="chat-send" ${chatBusy ? "disabled" : ""}>Send</button>
                </div>`
              : ""
          }
        </div>
      </div>
      ${toastMsg ? `<div class="toast">${escapeHtml(toastMsg)}</div>` : ""}
    `;

    shadowRoot.getElementById("close-btn").onclick = () => {
      uiOpen = false;
      renderUI();
    };
    shadowRoot.getElementById("backdrop").onclick = (e) => {
      if (e.target.id === "backdrop") {
        uiOpen = false;
        renderUI();
      }
    };
    root.querySelectorAll("[data-tab]").forEach((el) => {
      el.onclick = () => {
        activeTab = el.getAttribute("data-tab");
        renderUI();
      };
    });
    root.querySelectorAll("[data-claim]").forEach((el) => {
      el.onclick = () => {
        const [idxStr, kStr] = el.getAttribute("data-claim").split(":");
        const ev = store.events[Number(idxStr)];
        if (ev) {
          ev.claimLibs = Number(kStr);
          ev.claimEntered = true;
          saveStore();
          renderUI();
        }
      };
    });
    root.querySelectorAll("[data-conflict]").forEach((el) => {
      el.onclick = () => {
        const ev = store.events[Number(el.getAttribute("data-conflict"))];
        if (ev) {
          ev.conflict = !ev.conflict;
          saveStore();
          renderUI();
        }
      };
    });
    root.querySelectorAll("[data-dismiss-claim]").forEach((el) => {
      el.onclick = () => {
        const ev = store.events[Number(el.getAttribute("data-dismiss-claim"))];
        if (ev) {
          ev.claimDismissed = true;
          saveStore();
          renderUI();
        }
      };
    });
    root.querySelectorAll("[data-set-inv]").forEach((el) => {
      el.onclick = () => {
        const [idxStr, party] = el.getAttribute("data-set-inv").split(":");
        const ev = store.events[Number(idxStr)];
        if (ev && ev.power) {
          ev.power.party = party;
          saveStore();
          renderUI();
        }
      };
    });
    root.querySelectorAll("[data-set-peek]").forEach((el) => {
      el.onclick = () => {
        const [idxStr, kStr] = el.getAttribute("data-set-peek").split(":");
        const ev = store.events[Number(idxStr)];
        const k = Number(kStr);
        if (ev && ev.power) {
          ev.power.order = [...Array(k).fill("L"), ...Array(3 - k).fill("F")];
          saveStore();
          renderUI();
        }
      };
    });

    const toggleView = shadowRoot.getElementById("toggle-view");
    if (toggleView) {
      toggleView.onclick = () => {
        config.useMyRole = !config.useMyRole;
        saveConfig(config);
        renderUI();
      };
    }

    const copyBtn = shadowRoot.getElementById("copy-snap-btn");
    if (copyBtn) {
      copyBtn.onclick = async () => {
        const txt = buildTextSnapshot(computeAnalysis());
        try {
          await navigator.clipboard.writeText(txt);
          showToast("Copied snapshot to clipboard!");
        } catch (_) {
          const ta = document.createElement("textarea");
          ta.value = txt;
          document.body.appendChild(ta);
          ta.select();
          const copied = document.execCommand("copy");
          ta.remove();
          showToast(copied ? "Copied snapshot!" : "Copy blocked — select manually");
        }
      };
    }

    async function sendChat(q) {
      const text = (q || "").trim();
      if (!text || chatBusy) return;
      store.chat.push({ role: "user", text });
      chatBusy = true;
      renderUI();
      try {
        const reply = await askAgent(text);
        store.chat.push({ role: "assistant", text: reply });
      } catch (err) {
        store.chat.push({ role: "assistant", text: "⚠️ " + (err.message || String(err)) });
      } finally {
        chatBusy = false;
        saveStore();
        renderUI();
        const sb = shadowRoot && shadowRoot.getElementById("sheet-body");
        if (sb) sb.scrollTop = sb.scrollHeight;
      }
    }

    root.querySelectorAll("[data-quick-ask]").forEach((el) => {
      el.onclick = () => sendChat(el.getAttribute("data-quick-ask"));
    });
    const chatSend = shadowRoot.getElementById("chat-send");
    const chatInput = shadowRoot.getElementById("chat-input");
    if (chatSend && chatInput) {
      chatSend.onclick = () => sendChat(chatInput.value);
      chatInput.onkeydown = (e) => {
        if (e.key === "Enter") sendChat(chatInput.value);
      };
    }

    const cfgSave = shadowRoot.getElementById("cfg-save");
    if (cfgSave) {
      cfgSave.onclick = () => {
        config.provider = shadowRoot.getElementById("cfg-provider").value;
        config.apiKey = shadowRoot.getElementById("cfg-key").value;
        config.model = shadowRoot.getElementById("cfg-model").value;
        config.useMyRole = shadowRoot.getElementById("cfg-role").checked;
        config.includeVotes = shadowRoot.getElementById("cfg-votes").checked;
        saveConfig(config);
        showToast("Settings saved!");
      };
    }
    const notesSave = shadowRoot.getElementById("notes-save");
    if (notesSave) {
      notesSave.onclick = () => {
        config.notes = shadowRoot.getElementById("cfg-notes").value;
        saveConfig(config);
        showToast("Notes saved!");
      };
    }
    const resetBtn = shadowRoot.getElementById("reset-game");
    if (resetBtn) {
      resetBtn.onclick = () => {
        if (store.lobby) localStorage.removeItem(STORAGE_PREFIX + store.lobby);
        const keep = { lobby: store.lobby, myName: store.myName, myRole: store.myRole, wsConnected: store.wsConnected };
        store = Object.assign(emptyStore(), keep);
        prevRaw = null;
        lastLoggedSignature = "";
        showToast("Tracked game reset!");
      };
    }
    const clearChat = shadowRoot.getElementById("clear-chat");
    if (clearChat) {
      clearChat.onclick = () => {
        store.chat = [];
        saveStore();
        showToast("Chat cleared!");
      };
    }
  }

  window.__SH_COMPANION__ = {
    getStore: () => store,
    getAnalysis: computeAnalysis,
    getSnapshot: () => buildTextSnapshot(computeAnalysis()),
    _handlePacket: handlePacket,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountUI, { once: true });
  } else {
    mountUI();
  }
})();
