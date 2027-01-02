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
  const M = typeof SHMath !== "undefined" ? SHMath : require("./math.js");

  function countLibs(arr) {
    if (!Array.isArray(arr)) return null;
    return arr.filter((c) => c === "L" || String(c).toUpperCase() === "LIBERAL").length;
  }

  function buildPeekEnrichedRounds(rounds, govList) {
    const peekByNextGov = Object.create(null);
    const phantomsByRound = Object.create(null);

    rounds.forEach((r) => {
      const marks = r.chaosMarks || [];
      for (let k = 0; k < r.govs.length; k++) {
        const g = govList[r.govs[k]];
        if (!(g.power && g.power.type === "peek" && Array.isArray(g.power.order))) continue;
        const peekLibs = countLibs(g.power.order);
        const trusted = !!g.power.autoFilled;
        if (marks.some((m) => m.afterGovs === k + 1)) continue;

        if (k + 1 < r.govs.length) {
          peekByNextGov[r.govs[k + 1]] = { peekerIdx: g.presidentIdx, peekLibs, trusted };
        } else if (rounds[r.index + 1]) {
          const nextR = rounds[r.index + 1];
          const nextMarks = nextR.chaosMarks || [];
          if (nextMarks.some((m) => m.afterGovs === 0)) continue;
          if (nextR.govs.length > 0) {
            peekByNextGov[nextR.govs[0]] = { peekerIdx: g.presidentIdx, peekLibs, trusted };
          } else {
            if (!phantomsByRound[nextR.index]) phantomsByRound[nextR.index] = [];
            phantomsByRound[nextR.index].push({
              presIdx: g.presidentIdx,
              chanIdx: g.presidentIdx,
              claim: trusted ? null : peekLibs,
              actualLibs: trusted ? peekLibs : null,
              passLibs: null,
              enacted: null,
              vetoed: true,
              conflict: false,
              facBefore: g.facBefore,
              libBefore: g.libBefore,
              phantom: true,
            });
          }
        } else {
          if (!phantomsByRound[r.index]) phantomsByRound[r.index] = [];
          phantomsByRound[r.index].push({
            presIdx: g.presidentIdx,
            chanIdx: g.presidentIdx,
            claim: trusted ? null : peekLibs,
            actualLibs: trusted ? peekLibs : null,
            passLibs: null,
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
            actualLibs: g.actualLibs,
            passLibs: g.passLibs,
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
      chaosMarks: [],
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
      if (p && typeof p === "object" && p.dead) deadSet.add(idx);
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
        rounds[roundIdx].chaosMarks.push({
          afterGovs: rounds[roundIdx].govs.length,
          liberal: ev.enacted === "L",
        });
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

      const hasClaim =
        ev.claimEntered !== false &&
        Number.isInteger(ev.claimLibs) &&
        ev.claimLibs >= 0 &&
        ev.claimLibs <= 3;
      const info = {
        type: "gov",
        n: evIdx,
        round: roundIdx,
        libs: hasClaim ? ev.claimLibs : null,
        actualLibs: Array.isArray(ev.actualDraw) && ev.actualDraw.length === 3 ? countLibs(ev.actualDraw) : null,
        passLibs: Array.isArray(ev.actualPass) && ev.actualPass.length === 2 ? countLibs(ev.actualPass) : null,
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
      const unknownCount = claims.filter((c) => c == null).length;
      const hasUnknownClaim = unknownCount > 0;
      const claimSum = claims.reduce((a, b) => a + (b == null ? 0 : b), 0);
      const chaosTotal = r.chaosLib + r.chaosFac;
      const leftover = Math.max(0, r.startN - 3 * gCount - chaosTotal);
      r.leftover = leftover;
      r.claimSum = claimSum;
      r.hasUnknownClaim = hasUnknownClaim;

      const seenLibs = claimSum + r.chaosLib;
      const unseen = leftover + 3 * unknownCount;
      const physLo = gCount ? Math.max(seenLibs - r.startL, -r.startL) : 0;
      const physHi = gCount ? Math.min(seenLibs - r.startL + unseen, r.startN - r.startL) : 0;
      const rawMod = roundMods[r.index] || 0;
      r.mod = M.clamp(rawMod, physLo, physHi);
      r.effL = M.clamp(r.startL + r.mod, 0, r.startN);

      r.govs.forEach((giIdx, localIdx) => {
        gi[giIdx].prob =
          gi[giIdx].libs == null
            ? null
            : M.retrospectiveDrawProb(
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

    if (
      hitlerElected &&
      Number.isInteger(hitlerElected.chancellorIdx) &&
      hitlerElected.chancellorIdx >= 0 &&
      hitlerElected.chancellorIdx < n
    ) {
      forcedFascist.push(hitlerElected.chancellorIdx);
      forcedHitler = hitlerElected.chancellorIdx;
      notHitler.delete(hitlerElected.chancellorIdx);
    }

    gi.forEach((g) => {
      if (g.facBefore >= 3 && Number.isInteger(g.chancellorIdx) && g.chancellorIdx >= 0 && g.chancellorIdx < n) {
        notHitler.add(g.chancellorIdx);
      }
      const p = g.power;
      if (!p) return;
      if (p.type === "invest" && p.targetIdx != null && p.party) {
        investigations.push({ investIdx: g.presidentIdx, targetIdx: p.targetIdx, party: p.party });
      } else if (p.type === "kill" && p.killedIdx != null) {
        if (p.wasHitler) {
          forcedFascist.push(p.killedIdx);
          forcedHitler = p.killedIdx;
          notHitler.delete(p.killedIdx);
        } else {
          kills.push({ killerIdx: g.presidentIdx, victimIdx: p.killedIdx });
          notHitler.add(p.killedIdx);
        }
      } else if (p.type === "special" && p.chosenIdx != null) {
        specials.push({ chooserIdx: g.presidentIdx, chosenIdx: p.chosenIdx });
      }
    });

    for (const dIdx of deadSet) {
      if (dIdx !== forcedHitler) notHitler.add(dIdx);
    }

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
    const drawLibs = cur.hasUnknownClaim ? null : M.clamp(cur.effL - cur.claimSum - cur.chaosLib, 0, draw);
    const drawFasc = drawLibs == null ? null : draw - drawLibs;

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

if (typeof module !== "undefined" && module.exports) {
  module.exports = SHRules;
}
