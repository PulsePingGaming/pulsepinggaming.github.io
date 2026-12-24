"use strict";

const REWARDS = Object.freeze({
  energyMax: 10,
  energyIntervalMs: 2 * 60 * 1000,
  dailyPointCap: 250,
  referralReward: 50,
  phoneClaimIntervalMs: 30 * 24 * 60 * 60 * 1000,
  rates: Object.freeze({
    spin: Object.freeze({ cooldownMs: 1500, dailyLimit: 20 }),
    scratch: Object.freeze({ cooldownMs: 1500, dailyLimit: 20 }),
    daily: Object.freeze({ cooldownMs: 1000, dailyLimit: 1 }),
    dailyChallenge: Object.freeze({ cooldownMs: 1000, dailyLimit: 1 }),
    apkBonus: Object.freeze({ cooldownMs: 1000, dailyLimit: 1 }),
    adEnergy: Object.freeze({ cooldownMs: 30 * 60 * 1000, dailyLimit: 4 }),
    redeem: Object.freeze({ cooldownMs: 3000, dailyLimit: 5 }),
    startGame: Object.freeze({ cooldownMs: 1000, dailyLimit: 30 }),
    finishGame: Object.freeze({ cooldownMs: 1000, dailyLimit: 30 })
  }),
  prizes: Object.freeze({
    spin: Object.freeze([10, 20, 30, 40, 50, 60]),
    scratch: Object.freeze([15, 20, 25, 30, 40, 50]),
    rocket: Object.freeze([3, 4, 5, 6])
  }),
  game: Object.freeze({
    smashMinimumMs: 15000,
    rocketMinimumMs: 10000,
    maximumRunMs: 2 * 60 * 60 * 1000,
    maximumScore: 100
  }),
  redemptionCatalog: Object.freeze({
    dialog100: Object.freeze({ title: "Dialog Rs. 100 Reload", cost: 1000 }),
    mobitel100: Object.freeze({ title: "Mobitel Rs. 100 Reload", cost: 1000 }),
    hutch100: Object.freeze({ title: "Hutch Rs. 100 Reload", cost: 1000 }),
    airtel100: Object.freeze({ title: "Airtel Rs. 100 Reload", cost: 1000 }),
    reload200: Object.freeze({ title: "Rs. 200 Reload", cost: 1900 }),
    freefire100: Object.freeze({ title: "Free Fire 100 Diamonds", cost: 1500, needsPlayerUid: true })
  })
});

module.exports = { REWARDS };
