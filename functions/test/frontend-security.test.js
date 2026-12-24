"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const root = path.join(__dirname, "../..");

for (const filename of ["index.html", "smash.html", "pulse-smash.html", "admin.html"]) {
  test(`${filename} does not expose a browser Firestore write path`, () => {
    const source = fs.readFileSync(path.join(root, filename), "utf8");
    const scripts = [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
    assert.ok(scripts.length, "expected a browser script");
    const browserCode = scripts.join("\n");
    assert.doesNotMatch(browserCode, /\b(runTransaction|setDoc|updateDoc|addDoc|deleteDoc)\b/);
    assert.doesNotMatch(browserCode, /\b(?:profile|state)\.(?:pts|energy|smashLevel)\s*(?:\+\+|--|\+=|-=|=(?!=))/);
  });
}

test("pulse-smash reward messages are restricted to its same-origin iframe", () => {
  const game = fs.readFileSync(path.join(root, "pulse-smash.html"), "utf8");
  const site = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.ok(game.includes("window.parent.postMessage({ source: 'pulseplay-smash'"));
  assert.ok(game.includes("window.parent.postMessage({ source: 'pulseplay-smash', type, ...details }, location.origin)"));
  assert.ok(game.includes("event.origin !== location.origin || event.source !== window.parent"));
  assert.ok(site.includes("event.origin !== location.origin || event.source !== el(\"smashFrame\").contentWindow"));
  assert.ok(site.includes('senderPath.endsWith("/pulse-smash.html")'));
});
