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
  assert(snap.includes("Analyze this live Secret Hitler game"));
  assert(snap.includes("IMPOSSIBLE-STORY"));
  assert(snap.includes("Election Votes (Ja / Nein)"));
  assert(!code.includes("fetch("), "Simplified userscript must make zero external fetch() calls");
});

test("kebab-case live server packets, anti-cheat card filtering, and Shadow DOM open/render", () => {
  const bundlePath = path.resolve(__dirname, "../dist/secret-hitler-online-companion.user.js");
  const code = fs.readFileSync(bundlePath, "utf8");
  assert(!code.includes("root.getElementById("), "Must never call getElementById on a div Element");

  const listeners = {};
  class MockWS {
    constructor(url) {
      this.url = url;
    }
    addEventListener(type, fn) {
      (listeners[type] = listeners[type] || []).push(fn);
    }
  }
  const storage = {
    sh_online_companion_cfg_v1: JSON.stringify({
      useMyRole: false,
      apiKey: "sk-legacy-secret",
      provider: "openai",
      notes: "old",
    }),
  };
  const byId = {};
  const makeEl = (id) => ({
    id,
    innerHTML: "",
    style: {},
    onclick: null,
    onkeydown: null,
    value: "",
    checked: false,
    querySelectorAll: () => [],
    getAttribute: () => "",
  });
  const appDiv = makeEl("app");
  // Element itself intentionally does NOT have getElementById (matches real browser DOM)
  const fakeShadow = {
    set innerHTML(_v) {},
    getElementById: (id) => {
      if (id === "app") return appDiv;
      if (!byId[id]) byId[id] = makeEl(id);
      return byId[id];
    },
  };
  const sandbox = {
    window: {},
    location: { href: "https://secret-hitler.online/?lobby=LIVE" },
    document: {
      readyState: "complete",
      body: { appendChild() {} },
      createElement: () => ({ style: {}, attachShadow: () => fakeShadow }),
      addEventListener() {},
    },
    localStorage: {
      getItem: (k) => (k in storage ? storage[k] : null),
      setItem: (k, v) => { storage[k] = String(v); },
      removeItem: (k) => { delete storage[k]; },
    },
    URL,
    console,
    setTimeout,
    clearTimeout,
  };
  sandbox.window = sandbox;
  sandbox.window.WebSocket = MockWS;
  vm.runInNewContext(code, sandbox);

  // Clicking the FAB must open the drawer without throwing
  assert.strictEqual(typeof byId["open-fab"].onclick, "function");
  assert.strictEqual(
    storage.sh_online_companion_cfg_v1,
    JSON.stringify({ useMyRole: false }),
    "Legacy apiKey/provider/notes must be scrubbed from localStorage on load"
  );
  byId["open-fab"].onclick();
  assert.strictEqual(typeof byId["close-btn"].onclick, "function");

  new sandbox.window.WebSocket("wss://secret-hitler-online.fly.dev/game?name=David&lobby=LIVE");
  const emit = (obj) => (listeners.message || []).forEach((fn) => fn({ data: JSON.stringify(obj) }));

  const players = {
    David: { alive: true, investigated: false, id: "LIBERAL" },
    Bot1: { alive: true, investigated: false },
    Bot2: { alive: true, investigated: false },
    Bot3: { alive: true, investigated: false },
    Bot4: { alive: true, investigated: false },
  };
  const order = Object.keys(players);
  const kPkt = (extra) =>
    Object.assign(
      {
        type: "game",
        "player-order": order,
        players,
        president: "Bot1",
        chancellor: "Bot2",
        "liberal-policies": 0,
        "fascist-policies": 0,
        "election-tracker": 0,
        "election-tracker-advanced": false,
        "draw-size": 17,
        "discard-size": 0,
        "user-votes": {},
        "veto-occurred": false,
        "last-policy": "",
        "last-state": "SETUP",
      },
      extra
    );

  emit(kPkt({ state: "CHANCELLOR_NOMINATION" }));
  emit(kPkt({ state: "CHANCELLOR_VOTING", "last-state": "CHANCELLOR_NOMINATION" }));
  // Server leaks Bot1's president-choices & Bot2's chancellor-choices; companion MUST ignore them
  emit(
    kPkt({
      state: "LEGISLATIVE_PRESIDENT",
      "last-state": "CHANCELLOR_VOTING",
      "user-votes": { David: true, Bot1: true, Bot2: true, Bot3: false, Bot4: false },
      "president-choices": ["LIBERAL", "LIBERAL", "FASCIST"],
    })
  );
  emit(
    kPkt({
      state: "LEGISLATIVE_CHANCELLOR",
      "last-state": "LEGISLATIVE_PRESIDENT",
      "chancellor-choices": ["LIBERAL", "FASCIST"],
      "draw-size": 14,
      "discard-size": 2,
    })
  );
  emit(
    kPkt({
      state: "PRESIDENTIAL_POWER_PEEK",
      "last-state": "LEGISLATIVE_CHANCELLOR",
      "fascist-policies": 1,
      "last-policy": "FASCIST",
      peek: ["LIBERAL", "FASCIST", "FASCIST"],
      "draw-size": 14,
      "discard-size": 2,
    })
  );
  emit(
    kPkt({
      state: "POST_LEGISLATIVE",
      "last-state": "PRESIDENTIAL_POWER_PEEK",
      "fascist-policies": 1,
      "last-policy": "FASCIST",
      "draw-size": 14,
      "discard-size": 2,
    })
  );

  const api = sandbox.window.__SH_COMPANION__;
  const st = api.getStore();
  assert.strictEqual(st.events.length, 1);
  assert.strictEqual(st.voteLog.length, 1);
  assert.strictEqual(st.events[0].claimEntered, false, "Must NOT auto-fill another player's secret hand");
  assert.strictEqual(st.events[0].actualDraw, null, "Must NOT store another player's secret draw");
  assert.strictEqual(st.events[0].actualPass, null, "Must NOT store another player's secret pass");
  assert.strictEqual(st.events[0].power.type, "peek");
  assert.strictEqual(st.events[0].power.order, null, "Must NOT leak another player's peek cards");
  assert.strictEqual(st.lastRaw.presidentChoices, undefined, "Must sanitize other player's presidentChoices from lastRaw");
  assert.strictEqual(st.lastRaw.chancellorChoices, undefined, "Must sanitize other player's chancellorChoices from lastRaw");
  assert.strictEqual(st.lastRaw.peek, undefined, "Must sanitize other player's peek from lastRaw");

  // Bare `target` field on execution power + Hitler-election vote logging
  emit(
    kPkt({
      state: "PRESIDENTIAL_POWER_EXECUTION",
      "last-state": "LEGISLATIVE_CHANCELLOR",
      "fascist-policies": 4,
      "last-policy": "FASCIST",
      "draw-size": 11,
      "discard-size": 2,
    })
  );
  emit(
    kPkt({
      state: "POST_LEGISLATIVE",
      "last-state": "PRESIDENTIAL_POWER_EXECUTION",
      "fascist-policies": 4,
      target: "Bot4",
      "draw-size": 11,
      "discard-size": 2,
    })
  );
  const lastG = st.events.filter((e) => e.type === "gov").slice(-1)[0];
  assert.strictEqual(lastG.power.type, "kill", "Must resolve execution from bare `target` key");
  assert.strictEqual(lastG.power.killedIdx, 4);

  // Hitler elected Chancellor logs final vote too
  emit(
    kPkt({
      state: "FASCIST_VICTORY_ELECTION",
      "last-state": "CHANCELLOR_VOTING",
      "fascist-policies": 4,
      president: "Bot1",
      chancellor: "Bot3",
      "user-votes": { David: false, Bot1: true, Bot2: true, Bot3: true },
    })
  );
  assert.strictEqual(st.voteLog[st.voteLog.length - 1].enacted, "HITLER", "Final Hitler-election vote must be logged");

  // Switching to a new lobby WITHOUT a ?name= param must clear stale identity ("David")
  // and establish the new sole identified seat ("Bot3") BEFORE sanitizing private hands.
  listeners.message = [];
  new sandbox.window.WebSocket("wss://secret-hitler-online.fly.dev/game?lobby=NEW2");
  const players2 = {
    David: { alive: true, investigated: false },
    Bot1: { alive: true, investigated: false },
    Bot2: { alive: true, investigated: false },
    Bot3: { alive: true, investigated: false, id: "LIBERAL" },
    Bot4: { alive: true, investigated: false },
  };
  emit({
    type: "game",
    state: "LEGISLATIVE_PRESIDENT",
    "last-state": "CHANCELLOR_VOTING",
    "player-order": Object.keys(players2),
    players: players2,
    president: "David",
    chancellor: "Bot1",
    "liberal-policies": 0,
    "fascist-policies": 0,
    "election-tracker": 0,
    "election-tracker-advanced": false,
    "draw-size": 17,
    "discard-size": 0,
    "user-votes": {},
    "veto-occurred": false,
    "last-policy": "",
    "president-choices": ["LIBERAL", "LIBERAL", "FASCIST"],
  });
  const st2 = api.getStore();
  assert.strictEqual(st2.lobby, "NEW2");
  assert.strictEqual(st2.myName, "Bot3", "Must identify new sole-role seat instead of stale prior lobby name");
  assert.strictEqual(st2.pendingActualDraw, null, "Must NOT capture David's private draw when we are Bot3");
  assert.strictEqual(st2.lastRaw.presidentChoices, undefined, "Must sanitize David's private draw from lastRaw");
});

console.log("\n5. Wave 10D regression tests (odds engine, rules & state machine)");

function createBundleHarness(lobby = "W10D", name = "David") {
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
    location: { href: `https://secret-hitler.online/?lobby=${lobby}` },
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
  new sandbox.window.WebSocket(`wss://secret-hitler-online.fly.dev/game?name=${name}&lobby=${lobby}`);
  const emit = (obj) => (listeners.message || []).forEach((fn) => fn({ data: JSON.stringify(obj) }));
  return { api: sandbox.window.__SH_COMPANION__, emit };
}

test("F1: unentered claims stay null in rules/math/deck until entered", () => {
  const players = ["P0", "P1", "P2", "P3", "P4"].map((name) => ({ name }));
  const eventsUnentered = [
    { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: null, vetoed: true, claimLibs: 0, claimEntered: false, conflict: false },
    { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", vetoed: false, claimLibs: 0, claimEntered: false, conflict: false },
  ];
  const d1 = SHRules.deriveGameState({ players, firstPres: 0, events: eventsUnentered });
  assert.strictEqual(d1.gi[0].libs, null);
  assert.strictEqual(d1.gi[1].libs, null);
  assert.strictEqual(d1.gi[0].prob, null);
  assert.strictEqual(d1.gi[1].prob, null);
  assert.strictEqual(d1.gi[0].honesty.pTrue, null);
  assert.strictEqual(d1.gi[1].honesty.pTrue, null);
  assert.strictEqual(d1.gi[0].honesty.provenFalse, null);
  assert.strictEqual(d1.gi[0].honesty.provenTrue, null);
  assert.strictEqual(d1.rounds[0].honesty.minLies, 0);
  assert.strictEqual(d1.drawLibs, null);
  assert.strictEqual(d1.drawFasc, null);

  const eventsOneEntered = [
    eventsUnentered[0],
    Object.assign({}, eventsUnentered[1], { claimEntered: true }),
  ];
  const d2 = SHRules.deriveGameState({ players, firstPres: 0, events: eventsOneEntered });
  assert.strictEqual(d2.gi[0].libs, null);
  assert.strictEqual(d2.gi[0].honesty.pTrue, null);
  assert.strictEqual(d2.gi[1].libs, 0);
  assert.strictEqual(typeof d2.gi[1].honesty.pTrue, "number");
  approx(d2.gi[1].prob, SHMath.hypergeometric(17, 6, 3, 0));
  assert.strictEqual(d2.drawLibs, null);

  const eventsBothEntered = eventsOneEntered.map((e) => Object.assign({}, e, { claimEntered: true }));
  const d3 = SHRules.deriveGameState({ players, firstPres: 0, events: eventsBothEntered });
  assert.strictEqual(d3.drawLibs + d3.drawFasc, d3.draw);
  assert.strictEqual(d3.drawLibs, 6);
});

test("F2: pickNomination ranks P(Hitler) at >=3F and P(Fascist) below 3F", () => {
  const { api } = createBundleHarness("F2");
  const pair = [
    { name: "Lib", pFascist: 0.2, pHitler: 0.15 },
    { name: "KnownF", pFascist: 0.8, pHitler: 0 },
  ];
  const inZone = api.pickNomination(pair, 3);
  assert.strictEqual(inZone.zone, true);
  assert.strictEqual(inZone.best.name, "KnownF");
  assert.strictEqual(inZone.score, 0);

  // Tie-break on pHitler in Hitler zone prefers lower pFascist
  const tiedZone = api.pickNomination(
    [
      { name: "KnownF", pFascist: 0.8, pHitler: 0 },
      { name: "SafeLib", pFascist: 0.1, pHitler: 0 },
    ],
    3
  );
  assert.strictEqual(tiedZone.best.name, "SafeLib");

  const preZone = api.pickNomination(pair, 2);
  assert.strictEqual(preZone.zone, false);
  assert.strictEqual(preZone.best.name, "Lib");
  assert.strictEqual(preZone.score, 0.2);

  const empty = api.pickNomination([], 3);
  assert.strictEqual(empty.best, null);
  assert.strictEqual(empty.zone, true);
  assert.strictEqual(empty.score, null);
});

test("F3: veto top-deck records veto + chaos; normal veto and fail+chaos stay intact", () => {
  const players = {
    David: { alive: true, id: "LIBERAL" },
    Alice: { alive: true },
    Bob: { alive: true },
    Carol: { alive: true },
    Eve: { alive: true },
  };
  const order = Object.keys(players);
  const mk = (extra) =>
    Object.assign(
      {
        type: "game",
        playerOrder: order,
        players,
        president: "Alice",
        chancellor: "Bob",
        liberalPolicies: 0,
        fascistPolicies: 5,
        electionTracker: 2,
        electionTrackerAdvanced: false,
        drawSize: 17,
        discardSize: 0,
        userVotes: {},
        vetoOccurred: false,
        lastPolicy: "",
      },
      extra
    );

  // Veto + chaos top-deck
  const h1 = createBundleHarness("F3A");
  h1.emit(mk({ state: "LEGISLATIVE_PRESIDENT_VETO" }));
  h1.emit(
    mk({
      state: "CHANCELLOR_NOMINATION",
      vetoOccurred: true,
      liberalPolicies: 1,
      electionTracker: 0,
      electionTrackerAdvanced: true,
    })
  );
  const ev1 = h1.api.getStore().events;
  assert.strictEqual(ev1.length, 2);
  assert.strictEqual(ev1[0].type, "gov");
  assert.strictEqual(ev1[0].vetoed, true);
  assert.strictEqual(ev1[0].enacted, null);
  assert.strictEqual(ev1[0].claimEntered, false);
  assert.strictEqual(ev1[1].type, "chaos");
  assert.strictEqual(ev1[1].enacted, "L");
  const d1 = h1.api.getAnalysis().derived;
  assert.strictEqual(d1.draw, 13);
  assert.strictEqual(d1.lib, 1);

  // Normal veto (no policy added)
  const h2 = createBundleHarness("F3B");
  h2.emit(mk({ state: "LEGISLATIVE_PRESIDENT_VETO", electionTracker: 0 }));
  h2.emit(mk({ state: "CHANCELLOR_NOMINATION", vetoOccurred: true, electionTracker: 1, electionTrackerAdvanced: true }));
  const ev2 = h2.api.getStore().events;
  assert.strictEqual(ev2.length, 1);
  assert.strictEqual(ev2[0].type, "gov");
  assert.strictEqual(ev2[0].vetoed, true);

  // Failed election + chaos wrap
  const h3 = createBundleHarness("F3C");
  h3.emit(mk({ state: "CHANCELLOR_VOTING", fascistPolicies: 0, electionTracker: 2 }));
  h3.emit(
    mk({
      state: "CHANCELLOR_NOMINATION",
      fascistPolicies: 0,
      liberalPolicies: 1,
      electionTracker: 0,
      electionTrackerAdvanced: true,
    })
  );
  const ev3 = h3.api.getStore().events;
  assert.strictEqual(ev3.length, 2);
  assert.strictEqual(ev3[0].type, "fail");
  assert.strictEqual(ev3[1].type, "chaos");
  assert.strictEqual(ev3[1].enacted, "L");
});

test("F4: peek follows reshuffle, chaos breaks only immediate link, and trusted peek pins h", () => {
  const players = ["P0", "P1", "P2", "P3", "P4"].map((name) => ({ name }));
  const makeFiveGovs = (peekPower) => [
    { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, claimEntered: true },
    { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", claimLibs: 0, claimEntered: true },
    { type: "gov", presidentIdx: 2, chancellorIdx: 3, enacted: "F", claimLibs: 0, claimEntered: true },
    { type: "gov", presidentIdx: 3, chancellorIdx: 4, enacted: "F", claimLibs: 0, claimEntered: true },
    { type: "gov", presidentIdx: 4, chancellorIdx: 0, enacted: "F", claimLibs: 0, claimEntered: true, power: peekPower },
  ];
  const sixthGov = { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, claimEntered: true };

  // Claimed 3L peek across reshuffle contradicted by F enact -> raises peeker (P4) suspicion
  const withClaimed3L = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [...makeFiveGovs({ type: "peek", order: ["L", "L", "L"], autoFilled: false }), sixthGov],
  });
  const withoutPeek = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [...makeFiveGovs({ type: "peek", order: null, autoFilled: false }), sixthGov],
  });
  assert(
    withClaimed3L.roleOdds[4] > withoutPeek.roleOdds[4],
    "Claimed 3L peek contradicted by post-reshuffle F enact must raise peeker suspicion"
  );

  // Trusted 2L1F peek across reshuffle pins 6th gov h=2 -> raises 6th gov president (P0) suspicion above untrusted peek
  const withTrusted2L = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [...makeFiveGovs({ type: "peek", order: ["L", "L", "F"], autoFilled: true }), sixthGov],
  });
  const withUntrusted2L = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [...makeFiveGovs({ type: "peek", order: ["L", "L", "F"], autoFilled: false }), sixthGov],
  });
  assert(
    withTrusted2L.roleOdds[0] > withUntrusted2L.roleOdds[0] && withTrusted2L.roleOdds[0] > withoutPeek.roleOdds[0],
    "Trusted autoFilled peek must pin next hand exactly and convict contradicting president"
  );

  // Peek on reshuffle boundary with NO 6th gov yet -> round 0 stays feasible, round 1 exists
  const pendingReshuffle = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: makeFiveGovs({ type: "peek", order: ["L", "L", "F"], autoFilled: true }),
  });
  assert.strictEqual(pendingReshuffle.rounds.length, 2);
  assert.strictEqual(pendingReshuffle.rounds[0].honesty.feasible, true);
  assert(Number.isFinite(pendingReshuffle.rounds[0].honesty.minLies));

  // Intervening chaos between peek and next gov drops the link
  const chaosBetweenWithPeek = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [
      { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, claimEntered: true, power: { type: "peek", order: ["L", "L", "L"], autoFilled: false } },
      { type: "chaos", enacted: "L" },
      { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", claimLibs: 0, claimEntered: true },
    ],
  });
  const chaosBetweenNoPeek = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [
      { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, claimEntered: true, power: { type: "peek", order: null, autoFilled: false } },
      { type: "chaos", enacted: "L" },
      { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", claimLibs: 0, claimEntered: true },
    ],
  });
  approx(chaosBetweenWithPeek.roleOdds[0], chaosBetweenNoPeek.roleOdds[0], 1e-9);

  // Chaos AFTER the next gov must NOT break the earlier peek -> next gov link
  const chaosAfterWithPeek = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [
      { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, claimEntered: true, power: { type: "peek", order: ["L", "L", "L"], autoFilled: false } },
      { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", claimLibs: 0, claimEntered: true },
      { type: "chaos", enacted: "L" },
    ],
  });
  const chaosAfterNoPeek = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [
      { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 0, claimEntered: true, power: { type: "peek", order: null, autoFilled: false } },
      { type: "gov", presidentIdx: 1, chancellorIdx: 2, enacted: "F", claimLibs: 0, claimEntered: true },
      { type: "chaos", enacted: "L" },
    ],
  });
  assert(
    chaosAfterWithPeek.roleOdds[0] > chaosAfterNoPeek.roleOdds[0],
    "Later chaos after the peeked hand was already drawn must preserve the peek link"
  );
});

test("F5: actualDraw and actualPass pin likelihood and detect known lies", () => {
  const players = ["P0", "P1", "P2", "P3", "P4", "P5", "P6"].map((name) => ({ name }));
  const baseEv = { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 1, claimEntered: true };

  const noDraw = SHRules.deriveGameState({ players, firstPres: 0, events: [baseEv] });
  const liedDraw = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [Object.assign({}, baseEv, { actualDraw: ["F", "F", "F"] })],
  });
  assert(liedDraw.roleOdds[0] > noDraw.roleOdds[0], "Known lie (actual FFF, claimed 1L) must raise P0 fascist odds");

  const claim2Base = { type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "F", claimLibs: 2, claimEntered: true };
  const noPass = SHRules.deriveGameState({ players, firstPres: 0, events: [claim2Base] });
  const ffPass = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [Object.assign({}, claim2Base, { actualPass: ["F", "F"] })],
  });
  assert(ffPass.roleOdds[0] > noPass.roleOdds[0], "actualPass FF with claim 2L must raise P0 fascist odds");

  const honestDraw = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [Object.assign({}, baseEv, { actualDraw: ["F", "F", "L"] })],
  });
  assert(honestDraw.roleOdds.every(Number.isFinite));
  approx(honestDraw.roleOdds.reduce((a, b) => a + b, 0), 3, 1e-9);
  approx(honestDraw.roleHitler.reduce((a, b) => a + b, 0), 1, 1e-9);
});

test("F6: unmatched player names are skipped instead of clamped to seat 0", () => {
  const { api, emit } = createBundleHarness("F6");
  const players = {
    David: { alive: true, id: "LIBERAL" },
    Alice: { alive: true },
    Bob: { alive: true },
    Carol: { alive: true },
    Eve: { alive: true },
  };
  const order = Object.keys(players);
  const mk = (extra) =>
    Object.assign(
      {
        type: "game",
        playerOrder: order,
        players,
        president: "Alice",
        chancellor: "Bob",
        liberalPolicies: 0,
        fascistPolicies: 3,
        electionTracker: 0,
        electionTrackerAdvanced: false,
        userVotes: {},
        vetoOccurred: false,
        lastPolicy: "",
      },
      extra
    );

  emit(mk({ state: "CHANCELLOR_NOMINATION" }));
  emit(mk({ state: "FASCIST_VICTORY_ELECTION", president: "", chancellor: "NotSeated" }));
  assert.strictEqual(api.getStore().events.filter((e) => e.type === "hitler").length, 0);
  assert.notStrictEqual(api.getAnalysis().derived.roleHitler[0], 1);

  // Corrected Hitler victory packet right after an unmatched one must still be recorded (once)
  emit(mk({ state: "FASCIST_VICTORY_ELECTION", president: "Alice", chancellor: "Bob" }));
  emit(mk({ state: "FASCIST_VICTORY_ELECTION", president: "Alice", chancellor: "Bob" }));
  const hitEvents = api.getStore().events.filter((e) => e.type === "hitler");
  assert.strictEqual(hitEvents.length, 1);
  assert.strictEqual(hitEvents[0].presidentIdx, 1);
  assert.strictEqual(hitEvents[0].chancellorIdx, 2);

  // Unmatched government must clear pending private cards & votes so next valid gov does not inherit them
  const hLeak = createBundleHarness("F6LEAK");
  const mkLeak = (extra) =>
    Object.assign(
      {
        type: "game",
        playerOrder: order,
        players,
        president: "David",
        chancellor: "Ghost",
        liberalPolicies: 0,
        fascistPolicies: 0,
        electionTracker: 0,
        electionTrackerAdvanced: false,
        userVotes: {},
        vetoOccurred: false,
        lastPolicy: "",
      },
      extra
    );
  hLeak.emit(mkLeak({ state: "LEGISLATIVE_PRESIDENT", presidentChoices: ["LIBERAL", "LIBERAL", "LIBERAL"], userVotes: { David: true, Alice: true, Bob: true, Carol: false, Eve: false } }));
  hLeak.emit(mkLeak({ state: "LEGISLATIVE_CHANCELLOR" }));
  hLeak.emit(mkLeak({ state: "POST_LEGISLATIVE", fascistPolicies: 1, lastPolicy: "FASCIST", userVotes: {} }));
  assert.strictEqual(hLeak.api.getStore().events.length, 0, "Unmatched chancellor gov must be skipped");
  assert.strictEqual(hLeak.api.getStore().pendingActualDraw, null, "Skipped unmatched gov must clear pendingActualDraw");
  // Now run a valid Alice -> Bob gov enacting F with no private cards or votes
  hLeak.emit(mkLeak({ state: "LEGISLATIVE_CHANCELLOR", president: "Alice", chancellor: "Bob", fascistPolicies: 1, userVotes: {} }));
  hLeak.emit(mkLeak({ state: "POST_LEGISLATIVE", president: "Alice", chancellor: "Bob", fascistPolicies: 2, lastPolicy: "FASCIST", userVotes: {} }));
  const leakGovs = hLeak.api.getStore().events.filter((e) => e.type === "gov");
  assert.strictEqual(leakGovs.length, 1);
  assert.strictEqual(leakGovs[0].actualDraw, null, "Next valid gov must NOT inherit skipped gov's LLL draw");
  assert.strictEqual(leakGovs[0].votes, null, "Next valid gov must NOT inherit skipped gov's ballot");
  assert.strictEqual(leakGovs[0].claimEntered, false);

  // Unmatched chancellor on failed election must be skipped and clear lastSeenVotes
  const hFail = createBundleHarness("F6FAIL");
  hFail.emit(mkLeak({ state: "CHANCELLOR_VOTING", president: "Alice", chancellor: "Ghost", userVotes: { David: false, Alice: true, Bob: false, Carol: false, Eve: false } }));
  hFail.emit(mkLeak({ state: "CHANCELLOR_NOMINATION", president: "Alice", chancellor: "Ghost", electionTracker: 1, electionTrackerAdvanced: true, userVotes: {} }));
  assert.strictEqual(hFail.api.getStore().events.length, 0, "Failed election with unmatched chancellor must be skipped");
  hFail.emit(mkLeak({ state: "CHANCELLOR_VOTING", president: "Alice", chancellor: "Bob", electionTracker: 1, userVotes: {} }));
  hFail.emit(mkLeak({ state: "CHANCELLOR_NOMINATION", president: "Alice", chancellor: "Bob", electionTracker: 2, electionTrackerAdvanced: true, userVotes: {} }));
  assert.strictEqual(hFail.api.getStore().events.length, 1);
  assert.strictEqual(hFail.api.getStore().events[0].votes, null, "Skipped unmatched fail must clear lastSeenVotes");

  // Defense in SHRules against negative forcedHitler index
  const d = SHRules.deriveGameState({
    players: order.map((name) => ({ name })),
    firstPres: 0,
    events: [{ type: "hitler", presidentIdx: -1, chancellorIdx: -1 }],
  });
  assert.notStrictEqual(d.roleHitler[0], 1);
});

test("F7: server deaths update aliveCount/termLimited/notHitler and fallbacks respect constraints", () => {
  const players = [
    { name: "P0", dead: false },
    { name: "P1", dead: false },
    { name: "P2", dead: false },
    { name: "P3", dead: false },
    { name: "P4", dead: false },
    { name: "P5", dead: true },
  ];
  const d = SHRules.deriveGameState({
    players,
    firstPres: 0,
    events: [{ type: "gov", presidentIdx: 0, chancellorIdx: 1, enacted: "L", claimLibs: 1, claimEntered: true }],
  });
  assert.strictEqual(d.aliveCount, 5);
  assert.strictEqual(d.termLimited.has(0), false, "5 alive -> previous president is not term-limited");
  assert.strictEqual(d.termLimited.has(1), true);
  assert.strictEqual(d.notHitler.has(5), true);
  approx(d.roleHitler[5], 0, 1e-9);

  // Empty legal assignment set -> all zeros
  const empty = SHMath.analyzeGame({
    playerCount: 5,
    fascistCount: 2,
    notHitler: [0, 1, 2, 3, 4],
    rounds: [],
  });
  assert.deepStrictEqual(empty.pHitler, [0, 0, 0, 0, 0]);
  assert.deepStrictEqual(empty.pFascist, [0, 0, 0, 0, 0]);
  assert.strictEqual(empty.assignments, 0);

  // Infeasible round fallback preserves notHitler prior
  const infeas = SHMath.analyzeGame({
    playerCount: 5,
    fascistCount: 2,
    notHitler: [0],
    rounds: [
      {
        startN: 9,
        startL: 1,
        chaosLibs: 0,
        chaosFascs: 0,
        govs: [
          { presIdx: 0, chanIdx: 1, claim: 1, enacted: "L", vetoed: false, conflict: false },
          { presIdx: 1, chanIdx: 2, claim: 1, enacted: "L", vetoed: false, conflict: false },
        ],
      },
    ],
  });
  approx(infeas.pHitler[0], 0, 1e-9);
  approx(infeas.pHitler.reduce((a, b) => a + b, 0), 1, 1e-9);
});

test("F8: Reset clears lastSeenVotes so next empty-vote fail does not reuse stale ballot", () => {
  const { api, emit } = createBundleHarness("F8");
  const players = {
    David: { alive: true, id: "LIBERAL" },
    Alice: { alive: true },
    Bob: { alive: true },
    Carol: { alive: true },
    Eve: { alive: true },
  };
  const order = Object.keys(players);
  const mk = (extra) =>
    Object.assign(
      {
        type: "game",
        playerOrder: order,
        players,
        president: "Alice",
        chancellor: "Bob",
        liberalPolicies: 0,
        fascistPolicies: 0,
        electionTracker: 0,
        electionTrackerAdvanced: false,
        userVotes: {},
        vetoOccurred: false,
        lastPolicy: "",
      },
      extra
    );

  emit(mk({ state: "CHANCELLOR_VOTING", userVotes: { David: true, Alice: true, Bob: false, Carol: false, Eve: false } }));
  api._resetForTests();
  assert.strictEqual(api.getStore().voteLog.length, 0);

  // Re-seat and fail an election with empty userVotes
  emit(mk({ state: "CHANCELLOR_VOTING", userVotes: {} }));
  emit(mk({ state: "CHANCELLOR_NOMINATION", electionTracker: 1, electionTrackerAdvanced: true, userVotes: {} }));
  const st = api.getStore();
  assert.strictEqual(st.events.length, 1);
  assert.strictEqual(st.events[0].type, "fail");
  assert.strictEqual(st.events[0].votes, null);
  assert.strictEqual(st.voteLog.length, 0);
});

console.log(`\nAll ${passed} tests passed.`);
