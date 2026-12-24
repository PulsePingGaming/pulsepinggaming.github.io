"use strict";

const { createHash } = require("node:crypto");
const { REWARDS } = require("./config");
const { HttpsError } = require("firebase-functions/v2/https");

const ACTION_FIELDS = Object.freeze({
  bootstrap: ["action"],
  spin: ["action"],
  scratch: ["action"],
  daily: ["action"],
  dailyChallenge: ["action"],
  apkBonus: ["action"],
  adEnergy: ["action"],
  redeem: ["action", "rewardKey", "playerUid"],
  attachReferral: ["action", "referrerUid"]
});

function validateActionData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.action !== "string"
    || !Object.hasOwn(ACTION_FIELDS, data.action)) {
    throw new HttpsError("invalid-argument", "Provide a supported action.");
  }
  if (Object.keys(data).some(key => !ACTION_FIELDS[data.action].includes(key))) {
    throw new HttpsError("invalid-argument", "Unexpected action data was supplied.");
  }
  return data.action;
}

function validateGameStartData(data) {
  if (!data || typeof data !== "object" || Object.keys(data).some(key => key !== "game")
    || !["smash", "smash-practice", "rocket"].includes(data.game)) {
    throw new HttpsError("invalid-argument", "Only a supported game identifier is accepted.");
  }
  return data.game;
}

function validateGameFinishData(data) {
  if (!data || typeof data !== "object" || Object.keys(data).some(key => !["sessionId", "score"].includes(key))) {
    throw new HttpsError("invalid-argument", "Only the server-issued session and score are accepted.");
  }
  const { sessionId, score } = data;
  if (typeof sessionId !== "string" || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
    throw new HttpsError("invalid-argument", "Invalid game session.");
  }
  if (!Number.isInteger(score) || score < 0 || score > REWARDS.game.maximumScore) {
    throw new HttpsError("invalid-argument", "The submitted score is not valid.");
  }
  return { sessionId, score };
}

function validateSessionFinish(session, profile, score, elapsed) {
  if (session.status !== "active") throw new HttpsError("already-exists", "This game session was already finished.");
  const isSmashGame = session.game === "smash" || session.game === "smash-practice";
  const minimumMs = isSmashGame ? REWARDS.game.smashMinimumMs : REWARDS.game.rocketMinimumMs;
  if (elapsed < minimumMs || elapsed > REWARDS.game.maximumRunMs) {
    throw new HttpsError("failed-precondition", "The game session duration is invalid.");
  }
  if (session.game === "smash" && (session.level !== Number(profile.smashLevel) || score < 1)) {
    throw new HttpsError("failed-precondition", "The level result does not match your current level.");
  }
}

function calculateGameReward(session, score, chooseRocketReward) {
  if (session.game === "smash") return Math.min(20, 5 + session.level);
  if (session.game === "smash-practice") return 0;
  return score === 0 ? 0 : chooseRocketReward();
}

function redeemClaimId(uid, day, rewardKey, playerUid = "") {
  return createHash("sha256").update(`${uid}\n${day}\n${rewardKey}\n${playerUid}`).digest("hex");
}

function assertClaimNotRedeemed(snapshot) {
  if (snapshot.exists) throw new HttpsError("already-exists", "This reward has already been requested today.");
}

function isSriLankaPhoneNumber(phoneNumber) {
  return typeof phoneNumber === "string" && /^\+947\d{8}$/.test(phoneNumber);
}

function hashPhoneNumber(phoneNumber) {
  return createHash("sha256").update(phoneNumber).digest("hex");
}

function assertPhoneBinding(snapshot, uid) {
  if (snapshot.exists && snapshot.data().userId !== uid) {
    throw new HttpsError("already-exists", "This phone number is already linked to another account.");
  }
}

function claimRequiresPhone(claim) {
  if (typeof claim.requiresPhone === "boolean") return claim.requiresPhone;
  const reward = Object.values(REWARDS.redemptionCatalog).find(item => item.title === claim.reward);
  return !reward || !reward.needsPlayerUid;
}

function assertVerifiedReloadClaim(claim, user, bindingSnapshot) {
  if (!bindingSnapshot?.exists
    || bindingSnapshot.data().userId !== claim.userId
    || user.verifiedPhoneHash !== claim.phoneHash) {
    throw new HttpsError("failed-precondition", "The verified reload number is not bound to this account.");
  }
}

function assertPhoneClaimAvailable(snapshot, now) {
  if (!snapshot.exists) return;
  const lastClaimAt = Number(snapshot.data().lastClaimAt) || 0;
  if (now - lastClaimAt < REWARDS.phoneClaimIntervalMs) {
    throw new HttpsError("resource-exhausted", "This phone number can claim a reload once every 30 days.");
  }
}

function colomboDay(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Colombo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function currentWeek(date = new Date()) {
  const [year, month, day] = colomboDay(date).split("-").map(Number);
  const localDay = new Date(Date.UTC(year, month - 1, day));
  localDay.setUTCDate(localDay.getUTCDate() - ((localDay.getUTCDay() + 6) % 7));
  return localDay.toISOString().slice(0, 10);
}

function accrueEnergy(profile, now) {
  const currentEnergy = Math.max(0, Math.min(REWARDS.energyMax, Math.floor(Number(profile.energy) || 0)));
  if (currentEnergy >= REWARDS.energyMax) {
    return { energy: REWARDS.energyMax, lastEnergyUpdate: now };
  }
  const last = Number(profile.lastEnergyUpdate) || now;
  const gained = Math.floor(Math.max(0, now - last) / REWARDS.energyIntervalMs);
  return {
    energy: Math.min(REWARDS.energyMax, currentEnergy + gained),
    lastEnergyUpdate: currentEnergy + gained >= REWARDS.energyMax
      ? now
      : last + gained * REWARDS.energyIntervalMs
  };
}

function validateRate(snapshot, action, day, now) {
  const limits = REWARDS.rates[action];
  if (!limits) throw new HttpsError("invalid-argument", "Unsupported action.");
  const previous = snapshot.exists ? snapshot.data() : {};
  const lastAt = Number(previous.lastAt) || 0;
  const count = previous.day === day ? Number(previous.count) || 0 : 0;
  if (now - lastAt < limits.cooldownMs) {
    throw new HttpsError("resource-exhausted", "Please wait before repeating this action.");
  }
  if (count >= limits.dailyLimit) {
    throw new HttpsError("resource-exhausted", "The daily limit for this action has been reached.");
  }
  return { day, count: count + 1, lastAt: now };
}

module.exports = {
  accrueEnergy,
  assertClaimNotRedeemed,
  assertVerifiedReloadClaim,
  claimRequiresPhone,
  calculateGameReward,
  colomboDay,
  currentWeek,
  assertPhoneBinding,
  assertPhoneClaimAvailable,
  hashPhoneNumber,
  isSriLankaPhoneNumber,
  redeemClaimId,
  validateActionData,
  validateGameFinishData,
  validateGameStartData,
  validateRate,
  validateSessionFinish
};
