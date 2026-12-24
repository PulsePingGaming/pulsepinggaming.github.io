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
