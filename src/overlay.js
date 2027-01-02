  // ==========================================================================
  // 2. SECRET-HITLER.ONLINE WEBSOCKET TRACKER & STATE MACHINE
  // ==========================================================================
  const fmtPct = (v) => (v == null || Number.isNaN(v) ? "—" : (v * 100).toFixed(0) + "%");
  const handLabel = (k) => (k == null ? "?" : (3 - k) + "F" + k + "L");
  const STORAGE_PREFIX = "sh_online_companion_v1_";
  const CFG_KEY = "sh_online_companion_cfg_v1";
  const REPO_URL = "https://github.com/Git-on-my-level/secret-hitler-online-companion";

  const defaultConfig = {
    useMyRole: true,
  };

  function loadConfig() {
    try {
      const raw = JSON.parse(localStorage.getItem(CFG_KEY) || "{}");
      const clean = {
        useMyRole: typeof raw.useMyRole === "boolean" ? raw.useMyRole : defaultConfig.useMyRole,
      };
      // Scrub any legacy v1.0 keys (e.g. apiKey/provider/model/notes) from localStorage.
      if (raw && Object.keys(raw).some((k) => k !== "useMyRole")) {
        saveConfig(clean);
      }
      return clean;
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
      const pIdx = playerIdx(presName);
      const cIdx = playerIdx(chanName);
      if (pIdx >= 0 && cIdx >= 0) {
        const sig = `fail:${curPolicies}:${newTracker}:${oldTracker}:${presName}:${chanName}:${newState}`;
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          store.events.push({
            type: "fail",
            presidentIdx: pIdx,
            chancellorIdx: cIdx,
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
      } else {
        lastSeenVotes = null;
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
      const pIdx = playerIdx(presName);
      const cIdx = playerIdx(chanName);
      if (pIdx >= 0 && cIdx >= 0) {
        const sig = `veto:${curPolicies}:${newTracker}:${presName}:${chanName}`;
        if (sig !== lastLoggedSignature) {
          lastLoggedSignature = sig;
          const myDrawLibs = store.pendingActualDraw ? countLibs(store.pendingActualDraw) : null;
          store.events.push({
            type: "gov",
            presidentIdx: pIdx,
            chancellorIdx: cIdx,
            enacted: null,
            vetoed: true,
            claimLibs: myDrawLibs != null ? myDrawLibs : null,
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
          store.pendingActualDraw = null;
          store.pendingActualPass = null;
          lastSeenVotes = null;
          saveStore();
        }
      } else {
        store.pendingActualDraw = null;
        store.pendingActualPass = null;
        lastSeenVotes = null;
      }
    }
    // 3. Legislative Government Enacted a Policy (or Veto that triggered Chaos top-deck)
    else if (prevRaw && policyAdded && enactedPol) {
      const vetoChaos =
        msg.vetoOccurred &&
        !prevRaw.vetoOccurred &&
        trackerHitThree &&
        (oldState === "LEGISLATIVE_PRESIDENT_VETO" || oldState === "LEGISLATIVE_CHANCELLOR");
      const fromLeg =
        oldState === "LEGISLATIVE_CHANCELLOR" ||
        oldState === "LEGISLATIVE_PRESIDENT" ||
        oldState === "LEGISLATIVE_PRESIDENT_VETO";
      if (vetoChaos) {
        const presName = prevRaw.president || msg.lastPresident || msg.president;
        const chanName = prevRaw.chancellor || msg.lastChancellor || msg.chancellor;
        const pIdx = playerIdx(presName);
        const cIdx = playerIdx(chanName);
        if (pIdx >= 0 && cIdx >= 0) {
          const sig = `veto-chaos:${newLib}:${newFac}:${presName}:${chanName}`;
          if (sig !== lastLoggedSignature) {
            lastLoggedSignature = sig;
            const myDrawLibs = store.pendingActualDraw ? countLibs(store.pendingActualDraw) : null;
            store.events.push({
              type: "gov",
              presidentIdx: pIdx,
              chancellorIdx: cIdx,
              enacted: null,
              vetoed: true,
              claimLibs: myDrawLibs != null ? myDrawLibs : null,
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
            store.events.push({ type: "chaos", enacted: enactedPol });
            store.pendingActualDraw = null;
            store.pendingActualPass = null;
            lastSeenVotes = null;
            saveStore();
          }
        } else {
          store.pendingActualDraw = null;
          store.pendingActualPass = null;
          lastSeenVotes = null;
        }
      } else if (fromLeg) {
        const presName = prevRaw.president || msg.lastPresident || msg.president;
        const chanName = prevRaw.chancellor || msg.lastChancellor || msg.chancellor;
        const pIdx = playerIdx(presName);
        const cIdx = playerIdx(chanName);
        if (pIdx >= 0 && cIdx >= 0) {
          const sig = `gov:${newLib}:${newFac}:${presName}:${chanName}`;
          if (sig !== lastLoggedSignature) {
            lastLoggedSignature = sig;
            const myDrawLibs = store.pendingActualDraw ? countLibs(store.pendingActualDraw) : null;
            store.events.push({
              type: "gov",
              presidentIdx: pIdx,
              chancellorIdx: cIdx,
              enacted: enactedPol,
              vetoed: false,
              claimLibs: myDrawLibs != null ? myDrawLibs : null,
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
        } else {
          store.pendingActualDraw = null;
          store.pendingActualPass = null;
          lastSeenVotes = null;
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
    if (newState === "FASCIST_VICTORY_ELECTION" && !store.events.some((e) => e.type === "hitler")) {
      const pIdx = playerIdx(msg.president);
      const cIdx = playerIdx(msg.chancellor);
      if (pIdx >= 0 && cIdx >= 0) {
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
        includeVotes: true,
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
        termLimited: derived.termLimited.has(idx),
        pFascist: derived.roleOdds ? derived.roleOdds[idx] : baseFac,
        pHitler: derived.roleHitler ? derived.roleHitler[idx] : baseHit,
      }))
      .sort((a, b) => b.pFascist - a.pFascist);

    return { derived, leaderboard, baseFac, baseHit };
  }

  // ==========================================================================
  // 4. COPY-READY PROMPT BUILDER (1-tap paste into ChatGPT / Claude / Gemini)
  // ==========================================================================
  function buildTextSnapshot(analysis) {
    const lines = [];
    const n = store.players.length;
    const d = analysis ? analysis.derived : null;
    const raw = store.lastRaw;

    lines.push(
      "Analyze this live Secret Hitler game (deterministic Bayesian odds + Ja/Nein votes). Who are the top suspects, who is the safest nomination, and what is the best next move?"
    );
    lines.push("");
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
      const deckText =
        d.drawLibs == null ? `Draw ${d.draw}` : `Draw ${d.draw} (est. ${d.drawLibs}L/${d.drawFasc}F)`;
      lines.push(
        `Board: Liberal ${d.lib}/5 | Fascist ${d.fac}/6 | Election Tracker ${d.tracker}/3 | ${deckText} | Round ${d.round + 1}`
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
        if (p.termLimited) tags.push("TERM-LIMITED");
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

    return lines.join("\n");
  }

  // ==========================================================================
  // 5. MINIMAL 2-TAB SHADOW DOM OVERLAY (Odds + Log)
  // ==========================================================================
  let uiOpen = false;
  let activeTab = "odds"; // "odds" | "log"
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
        width: 100%; max-width: 520px; max-height: 82dvh;
        background: #171514; border-top: 2px solid #e05b2b;
        border-radius: 16px 16px 0 0; display: flex; flex-direction: column;
        overflow: hidden; box-shadow: 0 -8px 32px rgba(0,0,0,0.65);
      }
      .hdr {
        display: flex; align-items: center; justify-content: space-between;
        padding: 10px 14px; background: #201c1a; border-bottom: 1px solid #332d2a;
      }
      .hdr-title { font-weight: 800; font-size: 14px; letter-spacing: 0.2px; }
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
      .body { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 12px; padding-bottom: max(14px, env(safe-area-inset-bottom)); }
      .card {
        background: #221e1c; border: 1px solid #342e2b; border-radius: 10px;
        padding: 10px 12px; margin-bottom: 10px;
      }
      .card.alert { border-color: #eab308; background: #2a2417; }
      .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .decision-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 10px; }
      .decision-box {
        background: #221e1c; border: 1px solid #342e2b; border-radius: 10px;
        padding: 9px 11px;
      }
      .decision-box.low { border-color: #1e4b66; background: #152530; }
      .decision-box.high { border-color: #6b251c; background: #291816; }
      .decision-lbl { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #a79c90; }
      .decision-val { font-size: 14px; font-weight: 800; margin-top: 2px; }
      .stat-bar { display: flex; gap: 6px; flex-wrap: wrap; font-size: 12px; margin-bottom: 10px; }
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
      .btn.full { width: 100%; padding: 10px 12px; font-size: 13px; text-align: center; }
      .btn.lib { background: #1c5373; border-color: #2b759f; }
      .btn.fac { background: #7f261d; border-color: #a93226; }
      .btn.active { outline: 2px solid #facc15; }
      .btn.sm { padding: 4px 8px; font-size: 11px; }
      .player-row { margin-bottom: 9px; }
      .player-row:last-child { margin-bottom: 0; }
      .p-top { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 3px; }
      .p-name { font-weight: 700; }
      .p-name.dead { text-decoration: line-through; color: #8c8279; }
      .bar-bg { height: 7px; background: #2f2a27; border-radius: 4px; overflow: hidden; }
      .bar-fill { height: 100%; border-radius: 4px; transition: width 0.2s; }
      .muted { color: #a79c90; font-size: 11px; }
      .toast {
        position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%);
        background: #e05b2b; color: #fff; padding: 8px 14px; border-radius: 999px;
        font-size: 12px; font-weight: 700; box-shadow: 0 4px 16px rgba(0,0,0,0.4);
      }
    </style><div id="app"></div>`;
    renderUI();
  }

  function pickNomination(candidates, fascistPolicies) {
    const zone = fascistPolicies >= 3;
    const primary = (p) => (zone ? p.pHitler : p.pFascist);
    const secondary = (p) => (zone ? p.pFascist : p.pHitler);
    let best = candidates[0] || null;
    for (const p of candidates) {
      if (
        primary(p) < primary(best) ||
        (primary(p) === primary(best) && secondary(p) < secondary(best))
      ) {
        best = p;
      }
    }
    return { best, zone, score: best ? primary(best) : null };
  }

  function resetTrackedGame() {
    if (store.lobby) localStorage.removeItem(STORAGE_PREFIX + store.lobby);
    const keep = {
      lobby: store.lobby,
      myName: store.myName,
      myRole: store.myRole,
      wsConnected: store.wsConnected,
    };
    store = Object.assign(emptyStore(), keep);
    prevRaw = null;
    lastLoggedSignature = "";
    lastSeenVotes = null;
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
              <div style="font-weight:700;font-size:13px;">🔍 ${escapeHtml(pres)} investigated ${escapeHtml(tgt)}</div>
              <div class="muted">Reported party:</div>
              <div class="btn-row">
                <button class="btn lib" data-set-inv="${pending.idx}:L">Liberal</button>
                <button class="btn fac" data-set-inv="${pending.idx}:F">Fascist</button>
              </div>
            </div>`;
        } else if (pending.needPower === "peek") {
          bodyHtml += `
            <div class="card alert">
              <div style="font-weight:700;font-size:13px;">👁️ ${escapeHtml(pres)} peeked top 3</div>
              <div class="muted">Claimed cards:</div>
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
                <div style="font-weight:700;font-size:13px;">🗣️ ${escapeHtml(pres)} (P) → ${escapeHtml(chan)} (C) · ${ev.vetoed ? "VETO" : ev.enacted === "L" ? "LIB" : "FASC"}</div>
                ${ev.claimEntered ? `<button class="btn sm primary" data-dismiss-claim="${pending.idx}">Done ✓</button>` : ""}
              </div>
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
              ${store.wsConnected ? `Connected to lobby <b>${escapeHtml(store.lobby || "?")}</b> (${store.wsPackets} packets).` : "Join or start a game on secret-hitler.online — votes, policies, powers & deck odds track automatically."}
            </div>
          </div>`;
      } else {
        const d = analysis.derived;
        const curRound = d.rounds[d.round];
        const minLies = curRound?.honesty?.minLies ?? 0;
        const othersAlive = analysis.leaderboard.filter((p) => !p.isMe && !p.dead);
        const eligibleAlive = othersAlive.filter((p) => !p.termLimited);
        const nomPick = pickNomination(eligibleAlive.length ? eligibleAlive : othersAlive, d.fac);
        const bestPick = nomPick.best;
        const worstPick = othersAlive[0];

        bodyHtml += `
          <div class="stat-bar">
            <span class="pill lib">Lib ${d.lib}/5</span>
            <span class="pill fac">Fac ${d.fac}/6</span>
            <span class="pill">${d.drawLibs == null ? `Deck ${d.draw}` : `Deck ${d.draw} (~${d.drawLibs}L/${d.drawFasc}F)`}</span>
            <span class="pill">Tracker ${d.tracker}/3</span>
            ${minLies > 0 ? `<span class="pill warn">≥${minLies} Lie${minLies > 1 ? "s" : ""}</span>` : ""}
          </div>
          ${
            store.events.length > 0 && bestPick && worstPick
              ? `<div class="decision-grid">
                  <div class="decision-box low">
                    <div class="decision-lbl">${nomPick.zone ? "Safest Chancellor" : "Lowest Odds"}</div>
                    <div class="decision-val" style="color:#7dd3fc;">${escapeHtml(bestPick.name)} · ${fmtPct(nomPick.score)}</div>
                  </div>
                  <div class="decision-box high">
                    <div class="decision-lbl">Most Suspect</div>
                    <div class="decision-val" style="color:#fca5a5;">${escapeHtml(worstPick.name)} · ${fmtPct(worstPick.pFascist)}</div>
                  </div>
                </div>`
              : ""
          }
          <div class="card">
            <div class="row" style="margin-bottom:8px;">
              <div style="font-weight:800;font-size:13px;">Suspicion Odds</div>
              <button class="btn sm" id="toggle-view">${config.useMyRole && store.myRole ? "My Role (" + store.myRole[0] + ")" : "Table Neutral"}</button>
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
          </div>
          <button class="btn primary full" id="copy-snap-btn">📋 Copy Prompt for AI</button>
        `;
      }
    } else if (activeTab === "log") {
      if (!analysis || !store.events.length) {
        bodyHtml += `<div class="card muted">No governments or votes recorded yet.</div>`;
      } else {
        const d = analysis.derived;
        bodyHtml += `<div class="card"><div style="font-weight:800;font-size:13px;margin-bottom:6px;">Governments & Claims</div>`;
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
                Claim: <b>${handLabel(g.libs)}</b> · Draw: ${fmtPct(g.prob)} · pTrue: ${fmtPct(gh?.pTrue)} ${badges.join(" ")}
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
        bodyHtml += `<div class="card"><div style="font-weight:800;font-size:13px;margin-bottom:6px;">Election Votes</div>`;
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

      bodyHtml += `
        <div class="card">
          <div class="row">
            <div class="muted">Lobby ${escapeHtml(store.lobby || "—")} · ${store.wsPackets} pkts · <a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">⭐ GitHub</a></div>
            <button class="btn sm fac" id="reset-game">Reset</button>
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
            <button class="tab ${activeTab === "log" ? "active" : ""}" data-tab="log">Log (${store.voteLog.length})</button>
          </div>
          <div class="body" id="sheet-body">${bodyHtml}</div>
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
          showToast("Prompt copied!");
        } catch (_) {
          const ta = document.createElement("textarea");
          ta.value = txt;
          document.body.appendChild(ta);
          ta.select();
          const copied = document.execCommand("copy");
          ta.remove();
          showToast(copied ? "Prompt copied!" : "Copy blocked — select manually");
        }
      };
    }

    const resetBtn = shadowRoot.getElementById("reset-game");
    if (resetBtn) {
      resetBtn.onclick = () => {
        resetTrackedGame();
        showToast("Tracked game reset!");
      };
    }
  }

  window.__SH_COMPANION__ = {
    getStore: () => store,
    getAnalysis: computeAnalysis,
    getSnapshot: () => buildTextSnapshot(computeAnalysis()),
    pickNomination,
    _handlePacket: handlePacket,
    _resetForTests: resetTrackedGame,
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountUI, { once: true });
  } else {
    mountUI();
  }
})();
