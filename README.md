# 🕵️ Secret Hitler Online Companion (Odds + AI)

> **If this repo helped at game night or saved you from electing Hitler, please consider giving it a ⭐ Star on GitHub!**

A zero-dependency browser userscript for **[secret-hitler.online](https://secret-hitler.online/)** (works in **iOS Safari** and **desktop browsers**) that automatically hooks the game's WebSocket stream, tracks every vote/policy/power, runs an exact **Bayesian lie & role probability engine** locally in your browser, and includes an optional **AI strategy chat overlay**.

<p align="center">
  <img src="./docs/demo.gif" alt="Secret Hitler Online Companion live demo showing automatic WebSocket tracking, 1-tap verbal claims, conflict flagging, and live Bayesian suspicion odds" width="760">
</p>

---

## ✨ Features

- **Zero-effort auto-tracking via WebSocket:** Automatically captures player seating, your own secret role, every **Ja/Nein election vote**, enacted Liberal/Fascist policies, failed elections, chaos top-decks, vetoes, executions, special elections, investigations, peeks, and your own drawn/passed cards.
- **Exact deterministic Bayesian math (runs 100% locally):**
  - **Retrospective hypergeometric draw odds** across each reshuffle round (accounting for chaos top-decks and vetoes).
  - **Hard deck-conservation deductions** (parameter-free): flags `PROVEN FALSE` claims, `IMPOSSIBLE` `1F2L + Conflict` stories, round `minLies` lower bounds, and `≠Hitler` eliminations (any Chancellor who survived election at 3+ Fascist policies, or any non-Hitler execution).
  - **Exact role posteriors (`P(Fascist)` & `P(Hitler)`):** enumerates every valid `(FascistSet, Hitler)` assignment ($\le 840$ for 5–10 players) combining deck conservation, state-dependent push rates, cautious blind-Hitler modeling in 7+ player games, nominations, powers, policy-peek cross-checks, and Ja/Nein vote patterns.
  - **My Role vs. Table Neutral toggle:** Condition the odds on your own known Liberal card — or flip to *Table Neutral* to see how suspicious you look to everyone else.
- **Built-in AI Chat + 1-Tap Snapshot Copy:**
  - Bring your own **Google Gemini** (`gemini-2.5-flash`) or **OpenAI** (`gpt-4o-mini`) API key (stored only in your browser's `localStorage`) to chat directly with an AI strategist that sees the exact live board, Bayesian leaderboard, vote history, and your verbal table-talk notes.
  - **No API key?** Tap **📋 Copy Full Snapshot** to copy a clean Markdown summary of the game + odds + votes to your clipboard and paste it into any AI chat.
- **Mobile-first Shadow DOM HUD:** Collapsible top-right `🕵️` pill that opens a thumb-friendly bottom sheet without clashing with the site's CSS.

> **Fair-play note:** Social deduction games are way more fun when everyone is on the same page. Please check with your group before using probability trackers or AI assistants in a live game (or put it on a shared screen / use it for post-game reviews!).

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
   - Tap the **page menu / puzzle icon** on the left of Safari's address bar → **Userscripts** → make sure **Secret Hitler Online Companion (Odds + AI)** is toggled **ON** (tap **Always Allow** if prompted).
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

1. **Join a lobby on `secret-hitler.online`:** The top-right pill turns **green** once connected and shows a live summary (e.g. `🕵️ 1L·2F · Bob 74%`).
2. **Tap verbal claims (takes 1 second per government):**
   - `secret-hitler.online` tracks public votes, policies, and powers automatically, while card claims are spoken aloud at the table / in voice chat.
   - Whenever a government finishes (or an investigation/peek happens), the pill shows a **yellow dot**. Tap it and hit the button for what the President verbally claimed (`3F`, `2F1L`, `1F2L`, `3L`, plus `⚔ Conflict` if the Chancellor enacted Fascist despite a claimed Liberal).
   - If *you* were President or investigator/peeker, your actual cards/result are auto-filled for you (and still editable if you bluffed!).
3. **Read the 4 tabs:**
   - **Odds:** Live `P(Fascist)` and `P(Hitler)` leaderboard, deck composition (`Draw` + estimated `L`/`F` remaining), round `minLies` warning, and a **View: My Role / Table Neutral** toggle.
   - **Log & Votes:** Full chronological log of every government (tap any row to fix a claim) plus every election's complete **Ja / Nein** vote breakdown.
   - **AI Chat:** Quick 1-tap strategy prompts (*Top suspects?*, *Vote patterns?*, *Best play?*) or custom questions — plus **📋 Copy Snapshot** if you prefer pasting into ChatGPT/Claude/T3 without entering an API key.
   - **Settings:** Optional Gemini/OpenAI API key (stays in `localStorage`, never sent anywhere except the provider you pick), **Table Talk / Verbal Notes** box (injected into AI prompts), vote-modeling toggle, and game reset.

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
  overlay.js   # secret-hitler.online WebSocket hook, Shadow DOM HUD & AI chat client
scripts/
  build.js     # Zero-dep bundler producing dist/secret-hitler-online-companion.user.js
dist/
  secret-hitler-online-companion.user.js   # Single-file ready-to-install userscript
test/
  run-tests.js # Math, brute-force verification, and WebSocket packet simulation tests
```

---

## 🙏 Acknowledgments

- Inspired by the Bayesian probability & honesty modeling ideas explored in [TimothyHadfield/secret-hitler-companion](https://github.com/TimothyHadfield/secret-hitler-companion) (this repository is a clean-room MIT-licensed implementation tailored for live `secret-hitler.online` WebSocket tracking and mobile AI chat).
- Built to integrate with the open-source [ShrimpCryptid/Secret-Hitler-Online](https://github.com/ShrimpCryptid/Secret-Hitler-Online) web client.
- Game-theory & Bayesian deduction references: Helmer Aslaksen (*Secret Hitler and Bayes' Theorem*, MAT4010), Cornell INFO 2040 (*Testing the Chancellor*), and GRAIL (arXiv:2506.17788).
- *Secret Hitler* was designed by Mike Boxleiter, Tommy Maranges, and Max Temkin, illustrated by Mackenzie Schubert.

---

## 📄 License

[MIT](./LICENSE) — free to use, fork, and modify. If you found this useful, **⭐ star the repo** so others can find it too!
