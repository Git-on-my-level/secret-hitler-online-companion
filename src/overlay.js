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
