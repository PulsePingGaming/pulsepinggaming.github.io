"use strict";

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const root = path.join(__dirname, "../..");

for (const filename of ["index.html", "smash.html", "admin.html"]) {
  test(`${filename} does not expose a browser Firestore write path`, () => {
    const source = fs.readFileSync(path.join(root, filename), "utf8");
    const moduleScript = source.match(/<script type="module">([\s\S]*?)<\/script>/)?.[1] || "";
    assert.ok(moduleScript, "expected a browser module");
    assert.doesNotMatch(moduleScript, /\b(runTransaction|setDoc|updateDoc|addDoc|deleteDoc)\b/);
    assert.doesNotMatch(moduleScript, /\b(?:profile|state)\.(?:pts|energy|smashLevel)\s*(?:\+\+|--|\+=|-=|=(?!=))/);
  });
}
