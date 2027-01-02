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
    if (leftover < 0 || claims[idx] == null) return NaN;

    let otherLibs = 0;
    let unknownOthers = 0;
    for (let j = 0; j < g; j++) {
      if (j === idx) continue;
      if (claims[j] == null) unknownOthers++;
      else otherLibs += claims[j];
    }
    const unseen = leftover + 3 * unknownOthers;
    const target = startL - otherLibs - chaosLibs;
    const num = binom(3, claims[idx]) * binom(unseen, target - claims[idx]);
    let den = 0;
    for (let h = 0; h <= 3; h++) {
      den += binom(3, h) * binom(unseen, target - h);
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
      if (govs[j].claim == null) return 0;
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
    if (claimed == null) return 1;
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

      if (g.claim == null) {
        return {
          claim: null,
          provenFalse: null,
          provenTrue: null,
          extraLiesIfHonest: null,
          impossibleStory: false,
          handPosterior: norm > 0 ? post : null,
          pTrue: null,
        };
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
    if (gov.actualLibs != null && h !== gov.actualLibs) return 0;

    let rep = 1;
    if (gov.claim != null) {
      if (gov.actualLibs != null) {
        rep = gov.claim === gov.actualLibs ? 1 - bhvP.lie : bhvP.lie;
      } else {
        rep = reportProb(gov.claim, h, bhvP.lie, priorDist, prm);
      }
    }

    const passes = h === 0 ? [0] : h === 3 ? [2] : [h, h - 1];
    if (gov.vetoed || gov.enacted == null) {
      if (gov.passLibs == null) return rep;
      if (!passes.includes(gov.passLibs)) return 0;
      const pPass = h === 0 || h === 3 ? 1 : gov.passLibs === h - 1 ? bhvP.bury : 1 - bhvP.bury;
      return rep * pPass;
    }

    let chain = 0;
    for (const p of passes) {
      if (gov.passLibs != null && p !== gov.passLibs) continue;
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

  function uniformOverAssignments(n, assignments) {
    const pFascist = new Array(n).fill(0);
    const pHitler = new Array(n).fill(0);
    const count = assignments.length;
    if (!count) {
      return { pFascist, pHitler, assignments: 0 };
    }
    const w = 1 / count;
    for (const a of assignments) {
      for (const seat of a.facSet) pFascist[seat] += w;
      pHitler[a.hitler] += w;
    }
    return { pFascist, pHitler, assignments: count };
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
      return uniformOverAssignments(n, allAssignments);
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
            if (g.peek.trusted) {
              w *= h === g.peek.peekLibs ? 1 : 0;
            } else {
              const pkBhv = getBhv(g.peek.peekerIdx, g);
              w *= reportProb(g.peek.peekLibs, h, pkBhv.lie, r.priorDist, prm);
            }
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
      return uniformOverAssignments(n, allAssignments);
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

if (typeof module !== "undefined" && module.exports) {
  module.exports = SHMath;
}
