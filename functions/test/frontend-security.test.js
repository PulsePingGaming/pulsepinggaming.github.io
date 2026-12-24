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

test("the saved level handshake is same-origin and the game gates embedded input", () => {
  const game = fs.readFileSync(path.join(root, "pulse-smash.html"), "utf8");
  const site = fs.readFileSync(path.join(root, "index.html"), "utf8");
  assert.ok(site.includes('type: "set-level"'));
  assert.ok(site.includes("level: Number(profile.smashLevel)"));
  assert.ok(site.includes('pathname.endsWith("/pulse-smash.html")'));
  assert.ok(game.includes("event.origin !== location.origin || event.source !== window.parent"));
  assert.ok(game.includes("level = event.data.level;"));
  assert.ok(game.includes("levelStartScore = score;\n            build();"));
  assert.ok(game.includes("if (!sitePlayReady || ended || totalAmmo() <= 0) return;"));
  assert.ok(game.includes("session-blocked"));
});

test("reload phone OTP is claim-triggered and the browser cannot choose the reload destination", () => {
  const site = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const functions = fs.readFileSync(path.join(root, "functions/src/index.js"), "utf8");
  const admin = fs.readFileSync(path.join(root, "admin.html"), "utf8");
  const redeemCall = 'performCloudAction("redeem", { rewardKey, ...(isFreeFire ? { playerUid } : {}) })';
  assert.ok(site.includes(redeemCall));
  assert.doesNotMatch(redeemCall, /\bphoneNumber\b/);
  assert.match(site, /if \(!isFreeFire && !normalizeSriLankaPhone\(currentUser\.phoneNumber\)\) \{\s*openPhoneVerification\(button\)/);
  assert.ok(site.includes("new PhoneAuthProvider(auth).verifyPhoneNumber(phone, phoneRecaptcha)"));
  assert.ok(site.includes("linkWithCredential(user, credential)"));
  assert.ok(site.includes("updatePhoneNumber(user, credential)"));
  assert.ok(functions.includes("adminAuth.getUser(uid)"));
  assert.ok(functions.includes("verifiedPhoneNumbers"));
  assert.ok(functions.includes("phoneClaimLimits"));
  assert.match(functions, /claim\.phoneNumber/);
  assert.ok(functions.includes("assertVerifiedReloadClaim(claim, user, phoneBindingSnapshot)"));
  assert.ok(admin.includes("Verified reload number:"));
  assert.ok(admin.includes("No verified reload number; approval is blocked."));
});

test("game session controller reuses sessions, blocks failures, and grants guests no rewards", async () => {
  const { createSmashSessionController } = await import("../../smash-session.mjs");
  const messages = [];
  let profile = { smashLevel: 2 };
  let starts = 0;
  let finishes = 0;
  const controller = createSmashSessionController({
    startGame: async ({ game }) => {
      starts++;
      assert.equal(game, "smash");
      return { data: { sessionId: "session-1", level: 5 } };
    },
    finishGame: async () => {
      finishes++;
      return { data: { profile: { smashLevel: 6 }, amount: 10 } };
    },
    getProfile: () => profile,
    getUserId: () => "player-1",
    isGuest: () => false,
    sendToGame: message => messages.push(message),
    onResult: ({ data }) => { profile = data.profile; }
  });

  await Promise.all([controller.startLevel(2), controller.startLevel(2)]);
  assert.deepEqual(messages.at(-1), { type: "set-level", level: 5 });
  await controller.startLevel(5);
  await controller.startLevel(5);
  assert.equal(starts, 1, "retry and iframe reopen reuse the active session");
  assert.equal(messages.at(-1).type, "session-ready");
  await Promise.all([controller.finishLevel(5, 2), controller.finishLevel(5, 2)]);
  assert.equal(finishes, 1, "duplicate wins finish the session only once");
});

test("missing energy or session blocks signed-in play while guests can play unrewarded", async () => {
  const { createSmashSessionController } = await import("../../smash-session.mjs");
  const messages = [];
  const makeController = (startGame, guest = false) => createSmashSessionController({
    startGame,
    finishGame: async () => ({ data: { amount: 0 } }),
    getProfile: () => ({ smashLevel: 1 }),
    getUserId: () => guest ? "" : "player-1",
    isGuest: () => guest,
    sendToGame: message => messages.push(message)
  });

  await makeController(async () => { throw new Error("You need 1 Energy."); }).startLevel(1);
  assert.match(messages.at(-1).reason, /Energy/);
  assert.equal(messages.at(-1).type, "session-blocked");
  await makeController(async () => ({ data: { level: 1 } })).startLevel(1);
  assert.equal(messages.at(-1).type, "session-blocked");
  await makeController(async () => assert.fail("guests must not request a server session"), true).startLevel(7);
  assert.deepEqual(messages.at(-1), { type: "play-ready", level: 7, mode: "guest" });
});

test("old-level replay uses a no-reward practice session", async () => {
  const { createSmashSessionController } = await import("../../smash-session.mjs");
  const messages = [];
  let startedGame;
  let finished;
  let resultMode;
  const controller = createSmashSessionController({
    startGame: async ({ game }) => {
      startedGame = game;
      return { data: { sessionId: "practice-1", level: 8 } };
    },
    finishGame: async data => {
      finished = data;
      return { data: { profile: { smashLevel: 8 }, amount: 0 } };
    },
    getProfile: () => ({ smashLevel: 8 }),
    getUserId: () => "player-1",
    isGuest: () => false,
    sendToGame: message => messages.push(message),
    onResult: ({ mode }) => { resultMode = mode; }
  });

  await controller.startLevel(3);
  assert.equal(startedGame, "smash-practice");
  assert.equal(messages.at(-1).mode, "practice");
  await controller.finishLevel(3, 3);
  assert.deepEqual(finished, { sessionId: "practice-1", score: 3 });
  assert.equal(resultMode, "practice");
});
