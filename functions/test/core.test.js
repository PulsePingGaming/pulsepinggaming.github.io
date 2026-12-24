"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  accrueEnergy,
  assertClaimNotRedeemed,
  calculateGameReward,
  colomboDay,
  currentWeek,
  redeemClaimId,
  validateActionData,
  validateGameFinishData,
  validateGameStartData,
  validateRate,
  validateSessionFinish
} = require("../src/core");

test("daily keys and week boundaries use Colombo calendar dates", () => {
  assert.equal(colomboDay(new Date("2026-12-23T19:00:00.000Z")), "2026-12-24");
  assert.equal(currentWeek(new Date("2026-12-23T19:00:00.000Z")), "2026-12-21");
});

test("energy regeneration is bounded and uses supplied server time", () => {
  assert.deepEqual(accrueEnergy({ energy: 7, lastEnergyUpdate: 1000 }, 361000), {
    energy: 10,
    lastEnergyUpdate: 361000
  });
  assert.deepEqual(accrueEnergy({ energy: 3, lastEnergyUpdate: 1000 }, 120001), {
    energy: 3,
    lastEnergyUpdate: 1000
  });
});

test("rate limit rejects too-fast repeats and exhausted daily quota", () => {
  assert.throws(() => validateRate({
    exists: true,
    data: () => ({ day: "2026-12-24", count: 1, lastAt: 9000 })
  }, "spin", "2026-12-24", 10000), error => error.code === "resource-exhausted");
  assert.throws(() => validateRate({
    exists: true,
    data: () => ({ day: "2026-12-24", count: 20, lastAt: 0 })
  }, "spin", "2026-12-24", 10000), error => error.code === "resource-exhausted");
});

test("reward actions reject caller-supplied amounts", () => {
  assert.equal(validateActionData({ action: "spin" }), "spin");
  assert.throws(() => validateActionData({ action: "spin", amount: 999999 }), error => error.code === "invalid-argument");
  assert.throws(() => validateActionData({ action: "daily", points: 999999 }), error => error.code === "invalid-argument");
  assert.throws(() => validateActionData({ action: "__proto__" }), error => error.code === "invalid-argument");
});

test("game sessions reject fake levels, scores, and repeated finishes", () => {
  assert.equal(validateGameStartData({ game: "smash" }), "smash");
  assert.equal(validateGameStartData({ game: "smash-practice" }), "smash-practice");
  assert.throws(() => validateGameStartData({ game: "smash", level: 99 }), error => error.code === "invalid-argument");
  assert.throws(() => validateGameFinishData({ sessionId: "123e4567-e89b-12d3-a456-426614174000", score: 2, level: 99 }), error => error.code === "invalid-argument");
  assert.throws(() => validateGameFinishData({ sessionId: "123e4567-e89b-12d3-a456-426614174000", score: 101 }), error => error.code === "invalid-argument");
  assert.throws(() => validateSessionFinish(
    { status: "active", game: "smash", level: 2 },
    { smashLevel: 1 },
    1,
    20000
  ), error => error.code === "failed-precondition");
  assert.throws(() => validateSessionFinish(
    { status: "active", game: "smash", level: 1 },
    { smashLevel: 1 },
    1,
    1000
  ), error => error.code === "failed-precondition");
  assert.throws(() => validateSessionFinish(
    { status: "finished", game: "smash", level: 1 },
    { smashLevel: 1 },
    1,
    20000
  ), error => error.code === "already-exists");
});

test("old-level practice sessions never earn points or advance level rewards", () => {
  const practice = { status: "active", game: "smash-practice", level: 8 };
  assert.equal(calculateGameReward(practice, 3, () => 6), 0);
  assert.doesNotThrow(() => validateSessionFinish(practice, { smashLevel: 10 }, 3, 20000));
  assert.equal(calculateGameReward({ game: "smash", level: 10 }, 1, () => 6), 15);
});

test("a same-day repeat redemption resolves to the same claim ID and is rejected", () => {
  const first = redeemClaimId("user-1", "2026-12-24", "dialog100");
  const retry = redeemClaimId("user-1", "2026-12-24", "dialog100");
  assert.equal(retry, first);
  assert.notEqual(redeemClaimId("user-1", "2026-12-25", "dialog100"), first);
  assert.throws(() => assertClaimNotRedeemed({ exists: true }), error => error.code === "already-exists");
});
