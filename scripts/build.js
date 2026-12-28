#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const root = path.resolve(__dirname, "..");
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

const mathSrc = fs.readFileSync(path.join(root, "src/math.js"), "utf8");
const rulesSrc = fs.readFileSync(path.join(root, "src/rules.js"), "utf8");
const overlaySrc = fs.readFileSync(path.join(root, "src/overlay.js"), "utf8");

const stripNodeGlue = (src) =>
  src
    .replace(/const M = typeof SHMath !== "undefined" \? SHMath : require\("\.\/math\.js"\);/, "const M = SHMath;")
    .replace(/\nif \(typeof module !== "undefined" && module\.exports\) \{\n\s*module\.exports = \w+;\n\}\n?/g, "\n");

const rawBase = "https://raw.githubusercontent.com/Git-on-my-level/secret-hitler-online-companion/main/dist/secret-hitler-online-companion.user.js";

const header = `// ==UserScript==
// @name         Secret Hitler Online Companion (Odds + AI)
// @namespace    https://github.com/Git-on-my-level/secret-hitler-online-companion
// @version      ${pkg.version}
// @description  Auto-tracks secret-hitler.online WebSocket state, Ja/Nein votes & powers; runs exact Bayesian lie/role odds + built-in AI chat overlay for iOS Safari & desktop browsers.
// @author       David Zhang
// @license      MIT
// @homepageURL  https://github.com/Git-on-my-level/secret-hitler-online-companion
// @supportURL   https://github.com/Git-on-my-level/secret-hitler-online-companion/issues
// @downloadURL  ${rawBase}
// @updateURL    ${rawBase}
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
`;

const distDir = path.join(root, "dist");
fs.mkdirSync(distDir, { recursive: true });
const outPath = path.join(distDir, "secret-hitler-online-companion.user.js");

const bundle = [
  header,
  stripNodeGlue(mathSrc),
  stripNodeGlue(rulesSrc),
  overlaySrc,
].join("\n");

fs.writeFileSync(outPath, bundle, "utf8");
console.log(`Built ${path.relative(root, outPath)} (${(bundle.length / 1024).toFixed(1)} KB)`);
