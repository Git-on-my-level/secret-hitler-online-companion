#!/usr/bin/env node
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const SHMath = require("../src/math.js");
const SHRules = require("../src/rules.js");

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  ok  ${name}`);
}

function approx(a, b, eps = 1e-9) {
  assert(Math.abs(a - b) < eps, `Expected ${a} ≈ ${b} (diff=${Math.abs(a - b)})`);
}

console.log("1. Hypergeometric & retrospective draw probabilities");
test("initial 17-card deck (11F/6L) 3-card draw sums to 1", () => {
  const dist = SHMath.drawDistribution(17, 6);
  approx(dist.reduce((a, b) => a + b, 0), 1);
  // P(3F) = C(11,3)/C(17,3) = 165/680
  approx(dist[0], 165 / 680);
});

test("retrospective probability accounts for chaos top-decks", () => {
  // Pool 7 cards with 2L, 1 gov claiming 1L, 1 chaos L -> 3 unseen cards with 0L
  const p = SHMath.retrospectiveDrawProb(7, 2, [1], 0, 1, 1);
  // Hand + 3 leftover share S = 2 - 1 = 1 liberal -> P(h=1) = C(3,1)*C(3,0) / (C(3,0)*C(3,1) + C(3,1)*C(3,0)) = 3/6 = 0.5
  approx(p, 0.5);
});

console.log("\n2. Conservation hard logic & DP vs brute-force mirror");
test("proven false & proven true from conservation law", () => {
  const round = {
    startN: 8,
    startL: 2,
    chaosLibs: 0,
    chaosFascs: 0,
    govs: [
      { claim: 2, enacted: "L", vetoed: false, conflict: false },
      { claim: 1, enacted: "L", vetoed: false, conflict: false },
    ],
  };
  const res = SHMath.analyzeRound(round);
  assert.strictEqual(res.minLies, 1);
  assert.strictEqual(res.govs[0].provenFalse, true);
  assert.strictEqual(res.govs[1].provenTrue, true);
  approx(res.govs[0].pTrue, 0);
  approx(res.govs[1].pTrue, 1);
});

test("1F2L + conflict flagged as impossible story; 2F1L + conflict is possible", () => {
  assert.strictEqual(SHMath.hasImpossibleConflict({ claim: 2, conflict: true, vetoed: false }), true);
  assert.strictEqual(SHMath.hasImpossibleConflict({ claim: 1, conflict: true, vetoed: false }), false);
  assert.strictEqual(SHMath.hasImpossibleConflict({ claim: 2, conflict: true, vetoed: true }), false);
});

test("forward-backward DP matches independent brute force to < 1e-9", () => {
  const round = {
    startN: 17,
    startL: 6,
    chaosLibs: 1,
    chaosFascs: 0,
    govs: [
      { claim: 0, enacted: "F", vetoed: false, conflict: false },
      { claim: 1, enacted: "L", vetoed: false, conflict: false },
      { claim: 0, enacted: "F", vetoed: false, conflict: false },
      { claim: 1, enacted: null, vetoed: true, conflict: false },
    ],
  };
  const dp = SHMath.analyzeRound(round);
  const prm = SHMath.DEFAULTS;
  const prior = SHMath.drawDistribution(17, 6);
  const T = 5;
  const R = 17 - 12 - 1;
  const bounds = round.govs.map((g) => SHMath.handBounds(g, T));

  const report = (c, h) => {
    if (c === h) return 1 - prm.baseLieRate;
    let tot = 0;
    const w = [0, 0, 0, 0];
    for (let k = 0; k <= 3; k++) {
      if (k === h) continue;
      w[k] =
        (k < h ? 1 : prm.upwardLieWeight) *
        Math.pow(prm.magnitudeDecay, Math.abs(k - h) - 1) *
        Math.pow(Math.max(prior[k], 1e-9), prm.plausibilityExponent);
      tot += w[k];
    }
    return prm.baseLieRate * (w[c] / tot);
  };

  const acc = round.govs.map(() => [0, 0, 0, 0]);
  let Z = 0;
  for (let h0 = bounds[0][0]; h0 <= bounds[0][1]; h0++) {
    for (let h1 = bounds[1][0]; h1 <= bounds[1][1]; h1++) {
      for (let h2 = bounds[2][0]; h2 <= bounds[2][1]; h2++) {
        for (let h3 = bounds[3][0]; h3 <= bounds[3][1]; h3++) {
          const hs = [h0, h1, h2, h3];
          const sum = h0 + h1 + h2 + h3;
          const r = T - sum;
          if (r < 0 || r > R) continue;
          let w = SHMath.binom(R, r);
          for (let j = 0; j < 4; j++) {
            w *= SHMath.binom(3, hs[j]) * report(round.govs[j].claim, hs[j]);
          }
          Z += w;
          for (let j = 0; j < 4; j++) acc[j][hs[j]] += w;
        }
      }
    }
  }
  for (let j = 0; j < 4; j++) {
    for (let h = 0; h < 4; h++) {
      approx(dp.govs[j].handPosterior[h], acc[j][h] / Z, 1e-9);
    }
  }
});

console.log("\n3. Role posteriors, hard deductions, self-role & vote signals");
test("role probabilities conserve fascist count and Hitler probability sums to 1", () => {
  const players = ["P0", "P1", "P2", "P3", "P4", "P5", "P6"].map((name) => ({ name }));
  const derived = SHRules.deriveGameState(
    {
      players,
      firstPres: 0,
      events: [
        { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, conflict: false, vetoed: false },
        { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", claimLibs: 1, conflict: true, vetoed: false },
        { type: "gov", presidentIdx: 2, chancellorIdx: 3, enacted: "F", claimLibs: 0, conflict: false, vetoed: false },
        { type: "gov", presidentIdx: 3, chancellorIdx: 4, enacted: "L", claimLibs: 1, conflict: false, vetoed: false },
      ],
    },
    { forcedLiberal: [0] }
  );
  const sumFac = derived.roleOdds.reduce((a, b) => a + b, 0);
  const sumHit = derived.roleHitler.reduce((a, b) => a + b, 0);
  approx(sumFac, 3, 1e-9); // 7p has 3 fascists incl. Hitler
  approx(sumHit, 1, 1e-9);
  approx(derived.roleOdds[0], 0, 1e-9); // P0 conditioned as Liberal
  approx(derived.roleHitler[4], 0, 1e-9); // P4 elected Chancellor at 3F without game ending -> not Hitler
  assert(derived.notHitler.has(4));
});

test("Ja votes for fascist-heavy government lift voter fascist odds", () => {
  const players = ["P0", "P1", "P2", "P3", "P4", "P5", "P6"].map((name) => ({ name }));
  const baseEvents = [
    {
      type: "gov",
      presidentIdx: 0,
      chancellorIdx: 1,
      enacted: "F",
      claimLibs: 0,
      conflict: false,
      vetoed: false,
      votes: { P0: true, P1: true, P2: true, P3: false, P4: false, P5: false, P6: true },
    },
    {
      type: "gov",
      presidentIdx: 1,
      chancellorIdx: 0,
      enacted: "F",
      claimLibs: 0,
      conflict: false,
      vetoed: false,
      votes: { P0: true, P1: true, P2: true, P3: false, P4: false, P5: false, P6: true },
    },
  ];
  const withVotes = SHRules.deriveGameState({ players, firstPres: 0, events: baseEvents }, { includeVotes: true });
  const withoutVotes = SHRules.deriveGameState({ players, firstPres: 0, events: baseEvents }, { includeVotes: false });
  assert(withVotes.roleOdds[2] > withVotes.roleOdds[3], "Ja-voter P2 should be more suspect than Nein-voter P3");
  approx(withoutVotes.roleOdds[2], withoutVotes.roleOdds[3], 1e-9);
});

console.log("\n4. End-to-end WebSocket simulation against dist/secret-hitler-online-companion.user.js");
test("bundled userscript tracks secret-hitler.online packets cleanly", () => {
  const bundlePath = path.resolve(__dirname, "../dist/secret-hitler-online-companion.user.js");
  const code = fs.readFileSync(bundlePath, "utf8");

  const listeners = {};
  class MockWS {
    constructor(url) {
      this.url = url;
    }
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    }
  }
  const storage = {};
  const sandbox = {
    window: {},
    location: { href: "https://secret-hitler.online/?lobby=TEST" },
    document: { readyState: "loading", addEventListener() {}, body: null },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => {
        storage[k] = String(v);
      },
      removeItem: (k) => {
        delete storage[k];
      },
    },
    URL,
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.window.WebSocket = MockWS;
  vm.runInNewContext(code, sandbox);

  new sandbox.window.WebSocket("wss://secret-hitler-online.fly.dev/game?name=David&lobby=TEST");
  const emit = (obj) => (listeners.message || []).forEach((fn) => fn({ data: JSON.stringify(obj) }));

  const players = {
    David: { alive: true, investigated: false, id: "LIBERAL" },
    Alice: { alive: true, investigated: false },
    Bob: { alive: true, investigated: false },
    Carol: { alive: true, investigated: false },
    Eve: { alive: true, investigated: false },
    Frank: { alive: true, investigated: false },
    Grace: { alive: true, investigated: false },
  };
  const order = Object.keys(players);
  const pkt = (extra) =>
    Object.assign(
      {
        type: "game",
        playerOrder: order,
        players,
        president: "Alice",
        chancellor: "",
        liberalPolicies: 0,
        fascistPolicies: 0,
        electionTracker: 0,
        electionTrackerAdvanced: false,
        drawSize: 17,
        discardSize: 0,
        userVotes: {},
        vetoOccurred: false,
        lastPolicy: "",
      },
      extra
    );

  emit(pkt({ state: "CHANCELLOR_NOMINATION", lastState: "SETUP" }));
  emit(pkt({ state: "CHANCELLOR_VOTING", lastState: "CHANCELLOR_NOMINATION", chancellor: "Bob" }));
  const votes1 = { David: true, Alice: true, Bob: true, Carol: true, Eve: false, Frank: false, Grace: true };
  emit(pkt({ state: "LEGISLATIVE_PRESIDENT", lastState: "CHANCELLOR_VOTING", chancellor: "Bob", userVotes: votes1 }));
  emit(pkt({ state: "LEGISLATIVE_CHANCELLOR", lastState: "LEGISLATIVE_PRESIDENT", chancellor: "Bob", userVotes: votes1, drawSize: 14, discardSize: 2 }));
  emit(pkt({ state: "POST_LEGISLATIVE", lastState: "LEGISLATIVE_CHANCELLOR", chancellor: "Bob", fascistPolicies: 1, lastPolicy: "FASCIST", userVotes: votes1, drawSize: 14, discardSize: 2 }));

  // Failed election
  emit(pkt({ state: "CHANCELLOR_VOTING", lastState: "CHANCELLOR_NOMINATION", president: "Bob", chancellor: "Carol", fascistPolicies: 1, drawSize: 14, discardSize: 2 }));
  const votes2 = { David: false, Alice: true, Bob: true, Carol: true, Eve: false, Frank: false, Grace: false };
  emit(pkt({ state: "POST_LEGISLATIVE", lastState: "CHANCELLOR_VOTING", president: "Bob", chancellor: "Carol", fascistPolicies: 1, electionTracker: 1, electionTrackerAdvanced: true, userVotes: votes2, drawSize: 14, discardSize: 2 }));

  const api = sandbox.window.__SH_COMPANION__;
  api.getStore().events[0].claimLibs = 2;
  api.getStore().events[0].conflict = true;
  api.getStore().events[0].claimEntered = true;

  const analysis = api.getAnalysis();
  assert.strictEqual(api.getStore().events.length, 2);
  assert.strictEqual(api.getStore().voteLog.length, 2);
  approx(analysis.leaderboard.find((p) => p.name === "David").pFascist, 0);
  assert(analysis.leaderboard[0].name === "Alice" || analysis.leaderboard[0].name === "Bob");
  const snap = api.getSnapshot();
  assert(snap.includes("IMPOSSIBLE-STORY"));
  assert(snap.includes("Election Votes (Ja / Nein)"));
});

console.log(`\nAll ${passed} tests passed.`);
