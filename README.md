# 🕵️ Secret Hitler Online Companion

> **If this repo helped at game night or saved you from electing Hitler, please consider giving it a ⭐ Star on GitHub!**

A lightweight, zero-dependency browser userscript for **[secret-hitler.online](https://secret-hitler.online/)** (works in **iOS Safari** and **desktop browsers**). It automatically hooks the game's WebSocket stream, tracks every vote/policy/power, runs an exact **Bayesian lie & role probability engine 100% locally** (zero network requests, zero API keys), and gives you a **1-tap Copy Prompt** button to paste into ChatGPT, Claude, or Gemini whenever you want a second opinion.

<p align="center">
  <img src="./docs/demo.gif" alt="Secret Hitler Online Companion live demo showing automatic WebSocket tracking, 1-tap verbal claims, conflict flagging, and live Bayesian suspicion odds" width="760">
</p>

---

## ✨ Features

- **Zero-effort WebSocket tracking:** Automatically captures seating, your own secret role, every **Ja/Nein election vote**, enacted policies, failed elections, chaos top-decks, vetoes, executions, special elections, investigations, peeks, and your own drawn/passed cards. Never peeks at other players' hidden cards.
- **Exact deterministic Bayesian math (100% local JS, zero network calls):**
  - **Retrospective hypergeometric draw odds** across each reshuffle round (accounting for chaos top-decks and vetoes).
  - **Hard deck-conservation deductions** (parameter-free): flags `PROVEN FALSE` claims, `IMPOSSIBLE` `1F2L + Conflict` stories, round `minLies` lower bounds, and `≠Hitler` eliminations.
  - **Exact role posteriors (`P(Fascist)` & `P(Hitler)`):** enumerates every valid `(FascistSet, Hitler)` assignment ($\le 840$ for 5–10 players) combining deck conservation, state-dependent push rates, cautious blind-Hitler modeling in 7+ player games, nominations, powers, policy-peek cross-checks, and Ja/Nein votes.
  - **Instant decision cues:** Highlights **Lowest Odds** (preferring eligible non-term-limited players) and **Most Suspect** right above the leaderboard, plus a 1-tap **My Role / Table Neutral** toggle.
- **1-Tap Copy Prompt:** Copies a ready-to-paste Markdown prompt with the live board, Bayesian leaderboard, claims, and full Ja/Nein vote log so you can drop it into ChatGPT, Claude, or Gemini without managing API keys.
- **Minimal 2-tab mobile HUD (`Odds` + `Log`):** Collapsible top-right `🕵️` pill shows the headline read without pulling your eyes away from the table.

> **Fair-play note:** Social deduction games are way more fun when everyone is on the same page. Please check with your group before using probability trackers in a live game (or put it on a shared screen / use it for post-game reviews!).

---

## 📱 Install on iPhone / iPad (iOS Safari — no Xcode)

1. Install the free, open-source **[Userscripts](https://apps.apple.com/us/app/userscripts/id1463298887)** app from the iOS App Store.
2. Download **[`secret-hitler-online-companion.user.js`](https://raw.githubusercontent.com/Git-on-my-level/secret-hitler-online-companion/main/dist/secret-hitler-online-companion.user.js)** to your iPhone (tap the link → Share → **Save to Files**).
   - *Important:* Check the filename in the **Files** app — iOS sometimes appends `.txt` (making it `.user.js.txt`). If so, long-press → **Rename** and remove `.txt` so it ends in `.user.js`.
3. Open the **Userscripts** app → tap **Set Userscripts Directory** → select the folder where you saved the `.user.js` file (e.g. `On My iPhone/Downloads` or `iCloud Drive/Userscripts`).
4. Enable the extension in iOS **Settings → Apps → Safari → Extensions → Userscripts**:
   - Turn **Allow Extension** **ON**.
   - Set **All Websites** (or `secret-hitler.online`) to **Allow** (not *Ask*).
5. Open **[secret-hitler.online](https://secret-hitler.online/)** in Safari:
   - Tap the **page menu / puzzle icon** on the left of Safari's address bar → **Userscripts** → make sure **Secret Hitler Online Companion** is toggled **ON** (tap **Always Allow** if prompted).
   - **Reload the page** — the **🕵️ pill** will appear in the top-right corner.

---

## 💻 Install on Desktop (Chrome, Firefox, Edge, Arc, Brave, Safari)

1. Install a userscript manager:
   - **Chrome / Edge / Brave / Arc:** [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/)
   - **Firefox:** [Violentmonkey](https://addons.mozilla.org/en-US/firefox/addon/violentmonkey/)
   - **macOS Safari:** [Userscripts](https://apps.apple.com/us/app/userscripts/id1463298887)
2. Click **[Install `secret-hitler-online-companion.user.js`](https://raw.githubusercontent.com/Git-on-my-level/secret-hitler-online-companion/main/dist/secret-hitler-online-companion.user.js)** — your userscript manager will prompt to install it in one click (and keep it updated automatically).
3. Open or reload **[secret-hitler.online](https://secret-hitler.online/)** and click the **🕵️ pill** in the top-right corner.

---

## 🎮 How to Use During a Game

1. **Join a lobby on `secret-hitler.online`:** The top-right pill turns **green** once connected and shows the live headline (`🕵️ 2L·3F · Sam 86%`).
2. **Tap verbal claims (takes 1 second per government):**
   - Votes, policies, deck count, and powers track automatically. When a government finishes (or an investigation/peek happens), the pill shows a **yellow dot**.
   - Tap the pill → tap the President's claimed hand (`3F`, `2F1L`, `1F2L`, `3L`) and optional **`⚔ Conflict`** → watch the odds update immediately → tap **`Done ✓`**.
   - If *you* were President or investigator/peeker, your actual cards/result are auto-filled (and editable in **Log** if you bluffed).
3. **Two clean tabs:**
   - **Odds:** **Lowest Odds** / **Most Suspect** decision cards, live `P(Fascist)` & `P(Hitler)` leaderboard, **My Role / Table Neutral** toggle, deck composition, and **📋 Copy Prompt for AI**.
   - **Log:** Chronological list of governments (tap to edit any claim or conflict), full **Ja / Nein** vote history for every election, and a **Reset** button.

---

## 🧠 How the Math Works

1. **Deck Conservation Law:** Every reshuffle round starts with a known pool $(N, L)$ derived from the 17-card deck (11F / 6L) minus enacted policies. Each government removes 3 cards and each chaos top-deck removes 1 public card, leaving $R = N - 3G - C \in \{0, 1, 2\}$ unseen cards at reshuffle:
   $$\sum_{j=1}^{G} h_j + \text{chaos}_L + r = L, \qquad r \in [0, R]$$
   A dynamic program computes both the **minimum number of claims that must be false** (min-plus semiring, parameter-free) and the **exact marginal hand posteriors** (sum-product semiring).
2. **Exact Role Enumeration:** Because 5–10 player Secret Hitler has $f = \lceil n/2 \rceil - 1 \le 4$ fascists (including Hitler), there are at most $\binom{10}{4} \cdot 4 = 840$ valid `(FascistSet, Hitler)` assignments. Enumerating all of them takes only a few milliseconds in JS — no sampling or MCMC approximations required.

---

## 🛠️ Local Development

Zero external npm packages — only Node.js is needed:

```bash
# Bundle src/math.js + src/rules.js + src/overlay.js -> dist/secret-hitler-online-companion.user.js
npm run build

# Run unit tests (hypergeometric, DP vs brute-force mirror, role invariants) + WebSocket simulation
npm test
```

### Project layout
```text
src/
  math.js      # Clean-room hypergeometric, conservation DP, and Bayesian role engine
  rules.js     # Secret Hitler deck, reshuffle, rotation, term-limit & power reducer
  overlay.js   # secret-hitler.online WebSocket hook & minimal 2-tab Shadow DOM HUD
scripts/
  build.js     # Zero-dep bundler producing dist/secret-hitler-online-companion.user.js
dist/
  secret-hitler-online-companion.user.js   # Single-file ready-to-install userscript
test/
  run-tests.js # Math, brute-force verification, and WebSocket packet simulation tests
```

---

## 🙏 Acknowledgments

- Inspired by the Bayesian probability & honesty modeling ideas explored in [TimothyHadfield/secret-hitler-companion](https://github.com/TimothyHadfield/secret-hitler-companion) (this repository is a clean-room MIT-licensed implementation tailored for live `secret-hitler.online` WebSocket tracking).
- Built to integrate with the open-source [ShrimpCryptid/Secret-Hitler-Online](https://github.com/ShrimpCryptid/Secret-Hitler-Online) web client.
- Game-theory & Bayesian deduction references: Helmer Aslaksen (*Secret Hitler and Bayes' Theorem*, MAT4010), Cornell INFO 2040 (*Testing the Chancellor*), and GRAIL (arXiv:2506.17788).
- *Secret Hitler* was designed by Mike Boxleiter, Tommy Maranges, and Max Temkin, illustrated by Mackenzie Schubert.

---

## 📄 License

[MIT](./LICENSE) — free to use, fork, and modify. If you found this useful, **⭐ star the repo** so others can find it too!
