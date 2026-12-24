"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { after, before, test } = require("node:test");
const { assertFails, assertSucceeds, initializeTestEnvironment } = require("@firebase/rules-unit-testing");

let environment;

before(async () => {
  const rules = fs.readFileSync(path.join(__dirname, "../../firestore.rules"), "utf8");
  environment = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT || "demo-pulseplay-rules",
    firestore: { rules }
  });
});

after(async () => {
  await environment?.cleanup();
});

test("direct wallet and energy writes are denied, while the owner can read", async () => {
  await environment.withSecurityRulesDisabled(async context => {
    await context.firestore().doc("users/player-1").set({ pts: 100, energy: 10 });
  });
  const owner = environment.authenticatedContext("player-1").firestore();
  const otherPlayer = environment.authenticatedContext("player-2").firestore();
  await assertSucceeds(owner.doc("users/player-1").get());
  await assertFails(otherPlayer.doc("users/player-1").get());
  await assertFails(owner.doc("users/player-1").set({ pts: 999999, energy: 10 }));
  await assertFails(owner.doc("users/player-2").set({ pts: 999999 }));
  await assertFails(owner.doc("users/player-1").update({ pts: 999999 }));
  await assertFails(owner.doc("users/player-1").update({ energy: 10 }));
});

test("clients cannot write claims, ledgers, game sessions, or leaderboard entries", async () => {
  const owner = environment.authenticatedContext("player-1").firestore();
  await assertFails(owner.doc("claims/fake-claim").set({ userId: "player-1", status: "approved" }));
  await assertFails(owner.doc("users/player-1/ledger/fake-entry").set({ delta: 999999 }));
  await assertFails(owner.doc("users/player-1/gameSessions/fake-session").set({ level: 999 }));
  await assertFails(owner.doc("weeklyLeaderboards/2026-12-21/entries/player-1").set({ points: 999999 }));
});

test("clients cannot read or write verified-phone bindings or reload limits", async () => {
  const owner = environment.authenticatedContext("player-1").firestore();
  await assertFails(owner.doc("verifiedPhoneNumbers/phone-hash").set({ userId: "player-1" }));
  await assertFails(owner.doc("verifiedPhoneNumbers/phone-hash").get());
  await assertFails(owner.doc("phoneClaimLimits/phone-hash").set({ claimId: "fake" }));
  await assertFails(owner.doc("phoneClaimLimits/phone-hash").get());
});
