"use strict";

const { createHash, randomInt, randomUUID } = require("node:crypto");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { HttpsError, onCall } = require("firebase-functions/v2/https");
const { REWARDS } = require("./config");
const {
  accrueEnergy,
  assertPhoneBinding,
  assertPhoneClaimAvailable,
  assertClaimNotRedeemed,
  assertVerifiedReloadClaim,
  calculateGameReward,
  claimRequiresPhone,
  colomboDay,
  currentWeek,
  hashPhoneNumber,
  isSriLankaPhoneNumber,
  redeemClaimId,
  validateActionData,
  validateGameFinishData,
  validateGameStartData,
  validateRate,
  validateSessionFinish
} = require("./core");

initializeApp();
const db = getFirestore();
const adminAuth = getAuth();
const REGION = "asia-south1";
const callableOptions = { region: REGION, enforceAppCheck: true };
const DAY_MS = 24 * 60 * 60 * 1000;

function requireUser(request) {
  if (!request.auth) {
    throw new HttpsError("unauthenticated", "Sign in with Google to earn or redeem.");
  }
  if (request.auth.token.firebase?.sign_in_provider !== "google.com") {
    throw new HttpsError("permission-denied", "A Google sign-in is required.");
  }
  if (!request.app) {
    throw new HttpsError("failed-precondition", "App Check verification is required.");
  }
  return request.auth.uid;
}

function defaultProfile(authData = {}) {
  const now = Date.now();
  return {
    email: authData.token?.email || "",
    displayName: authData.token?.name || "Player",
    photoURL: authData.token?.picture || "",
    pts: 0,
    smashLevel: 1,
    energy: REWARDS.energyMax,
    lastEnergyUpdate: now,
    lastCheckin: "",
    streak: 0,
    appClaimed: false,
    claims: [],
    badges: [],
    schemaVersion: 1,
    legacyBalanceUnverified: false,
    suspiciousActivity: false,
    createdAt: now,
    updatedAt: now
  };
}

function profileRef(uid) {
  return db.collection("users").doc(uid);
}

function serializableTime(value) {
  return value && typeof value.toMillis === "function" ? value.toMillis() : value;
}

function getProfile(snapshot, authData) {
  if (!snapshot.exists) return defaultProfile(authData);
  const profile = snapshot.data();
  const isLegacy = !profile.schemaVersion;
  return {
    ...defaultProfile(authData),
    ...profile,
    ...(isLegacy ? {
      schemaVersion: 1,
      legacyBalanceUnverified: true,
      suspiciousActivity: true,
      suspiciousReason: "Legacy client-written balance requires manual review.",
      referrerUid: "",
      referralValidated: false,
      referralRewarded: false
    } : {})
  };
}

async function markSuspicious(uid, reason) {
  const ref = profileRef(uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    const profile = getProfile(snapshot, {});
    transaction.set(ref, {
      ...profile,
      suspiciousActivity: true,
      suspiciousReason: reason,
      suspiciousAt: FieldValue.serverTimestamp(),
      suspiciousCount: (Number(profile.suspiciousCount) || 0) + 1,
      updatedAt: Date.now()
    });
  });
}

async function runUserTransaction(uid, callback) {
  try {
    return await db.runTransaction(callback);
  } catch (error) {
    if (error.code === "already-exists" || error.code === "resource-exhausted"
      || (error.code === "failed-precondition" && /game session duration|level result/.test(error.message))) {
      await markSuspicious(uid, error.message);
    }
    throw error;
  }
}

function ledgerRecord(uid, delta, reason, balance, rewardId) {
  return {
    userId: uid,
    delta,
    reason,
    balanceAfter: balance + delta,
    rewardId,
    createdAt: FieldValue.serverTimestamp()
  };
}

function maybeBadge(profile) {
  const badges = new Set(Array.isArray(profile.badges) ? profile.badges : []);
  if (Number(profile.streak) >= 7) badges.add("seven-day-streak");
  if (Number(profile.smashLevel) >= 10) badges.add("smash-level-10");
  if (Number(profile.claims?.length) >= 1) badges.add("first-redeem");
  return [...badges];
}

async function applyPointAward(transaction, uid, profile, amount, reason, day, now, capSnapshot = null) {
  const capRef = profileRef(uid).collection("earningDays").doc(day);
  if (!capSnapshot) capSnapshot = await transaction.get(capRef);
  const total = capSnapshot.exists ? Number(capSnapshot.data().points) || 0 : 0;
  if (total + amount > REWARDS.dailyPointCap) {
    throw new HttpsError("resource-exhausted", "The daily points cap has been reached.");
  }
  const rewardId = randomUUID();
  const ledgerRef = profileRef(uid).collection("ledger").doc(rewardId);
  const currentBalance = Math.max(0, Number(profile.pts) || 0);
  transaction.create(ledgerRef, ledgerRecord(uid, amount, reason, currentBalance, rewardId));
  transaction.set(capRef, { day, points: total + amount, updatedAt: FieldValue.serverTimestamp() });
  const next = {
    ...profile,
    pts: currentBalance + amount,
    updatedAt: now
  };
  transaction.set(profileRef(uid), next);
  return { profile: next, rewardId };
}

async function attachReferral(uid, referrerUid) {
  if (typeof referrerUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(referrerUid)) {
    throw new HttpsError("invalid-argument", "Invalid referral.");
  }
  if (uid === referrerUid) throw new HttpsError("failed-precondition", "Self-referrals are not allowed.");
  const friendRef = profileRef(uid);
  const inviterRef = profileRef(referrerUid);
  await runUserTransaction(uid, async transaction => {
    const [friendSnapshot, inviterSnapshot, playedDays] = await Promise.all([
      transaction.get(friendRef),
      transaction.get(inviterRef),
      transaction.get(friendRef.collection("playDays").limit(1))
    ]);
    if (!inviterSnapshot.exists) throw new HttpsError("not-found", "Referral account was not found.");
    const friend = getProfile(friendSnapshot, {});
    if (friend.referrerUid) throw new HttpsError("already-exists", "A referral has already been attached.");
    if (!playedDays.empty) throw new HttpsError("failed-precondition", "Referral must be attached before playing.");
    transaction.set(friendRef, {
      ...friend,
      referrerUid,
      referralValidated: true,
      referredAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp()
    });
    if (phoneClaimLimitSnapshot?.exists && phoneClaimLimitSnapshot.data().claimId === claimId) {
      transaction.delete(phoneClaimLimitRef);
    }
  });
}

exports.performAction = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  let action;
  try { action = validateActionData(request.data); }
  catch (error) {
    if (request.data && ["amount", "points", "energy", "level", "cost", "phoneNumber"].some(key => Object.hasOwn(request.data, key))) {
      await markSuspicious(uid, "Client attempted to supply a protected reward value.");
    }
    throw error;
  }
  if (action === "redeem" && !request.data.rewardKey) {
    throw new HttpsError("invalid-argument", "Choose a listed reward.");
  }

  if (action === "attachReferral") {
    await attachReferral(uid, request.data.referrerUid);
    return { ok: true };
  }

  const now = Date.now();
  const day = colomboDay(new Date(now));
  let redeemReward;
  let verifiedPhoneNumber = "";
  let phoneHash = "";
  if (action === "redeem") {
    const { rewardKey, playerUid } = request.data;
    if (typeof rewardKey !== "string" || !Object.hasOwn(REWARDS.redemptionCatalog, rewardKey)) {
      throw new HttpsError("invalid-argument", "Choose a listed reward.");
    }
    redeemReward = REWARDS.redemptionCatalog[rewardKey];
    if (redeemReward.needsPlayerUid && (typeof playerUid !== "string" || !/^[0-9]{5,20}$/.test(playerUid))) {
      throw new HttpsError("invalid-argument", "Enter a valid player UID.");
    }
    if (!redeemReward.needsPlayerUid && playerUid !== undefined) {
      throw new HttpsError("invalid-argument", "This reward does not use a player UID.");
    }
    if (!redeemReward.needsPlayerUid) {
      const authUser = await adminAuth.getUser(uid);
      verifiedPhoneNumber = authUser.phoneNumber || "";
      if (!isSriLankaPhoneNumber(verifiedPhoneNumber)) {
        throw new HttpsError("failed-precondition", "Verify a Sri Lankan +94 mobile number before claiming a reload.");
      }
      phoneHash = hashPhoneNumber(verifiedPhoneNumber);
    }
  }
  const userRef = profileRef(uid);
  const isBootstrap = action === "bootstrap";
  const rateRef = isBootstrap ? null : userRef.collection("limits").doc(action);
  const dailyChallengeRef = action === "dailyChallenge" ? userRef.collection("challenges").doc(day) : null;
  const appBonusRef = action === "apkBonus" ? userRef.collection("bonuses").doc("apk") : null;
  const claimRef = action === "redeem"
    ? db.collection("claims").doc(redeemClaimId(uid, day, request.data.rewardKey, request.data.playerUid || ""))
    : null;
  const phoneBindingRef = phoneHash ? db.collection("verifiedPhoneNumbers").doc(phoneHash) : null;
  const phoneClaimLimitRef = phoneHash ? db.collection("phoneClaimLimits").doc(phoneHash) : null;

  let response;
  await runUserTransaction(uid, async transaction => {
    const profileSnapshot = await transaction.get(userRef);
    const profile = getProfile(profileSnapshot, request.auth);
    const rateSnapshot = rateRef ? await transaction.get(rateRef) : null;
    const rateState = rateSnapshot ? validateRate(rateSnapshot, action, day, now) : null;
    let phoneBindingSnapshot = null;
    let phoneClaimLimitSnapshot = null;
    if (phoneBindingRef && phoneClaimLimitRef) {
      [phoneBindingSnapshot, phoneClaimLimitSnapshot] = await Promise.all([
        transaction.get(phoneBindingRef),
        transaction.get(phoneClaimLimitRef)
      ]);
      assertPhoneBinding(phoneBindingSnapshot, uid);
      if (profile.verifiedPhoneHash && profile.verifiedPhoneHash !== phoneHash) {
        throw new HttpsError("failed-precondition", "This account is already bound to another verified phone number.");
      }
      assertPhoneClaimAvailable(phoneClaimLimitSnapshot, now);
    }
    const energy = accrueEnergy(profile, now);
    const next = { ...profile, ...energy, updatedAt: now };

    if (action === "bootstrap") {
      if (!profileSnapshot.exists) {
        transaction.create(userRef, next);
        response = { profile: next };
      } else {
        const storedProfile = profileSnapshot.data();
        const isLegacy = !storedProfile.schemaVersion
          || (storedProfile.legacyBalanceUnverified === true && !storedProfile.legacyOpeningBalanceRecorded);
        if (!isLegacy) {
          transaction.set(userRef, next);
          response = { profile: next };
          return;
        }
        const claims = Array.isArray(profile.claims) ? profile.claims : [];
        const pending = claims.map((claim, index) => ({ claim, index }))
          .filter(({ claim }) => String(claim.status || "pending").toLowerCase() === "pending");
        const migrationRows = pending.map(({ claim, index }) => {
          const legacyId = String(claim.id || `claim-${index}`);
          const id = `legacy-${createHash("sha256").update(`${uid}:${legacyId}`).digest("hex").slice(0, 40)}`;
          const knownReward = Object.values(REWARDS.redemptionCatalog)
            .find(reward => reward.title === String(claim.reward || ""));
          return {
            index,
            ref: db.collection("claims").doc(id),
            data: {
              id,
              userId: uid,
              reward: String(claim.reward || "Legacy reward"),
              cost: Math.max(0, Number(claim.cost) || 0),
              playerUid: String(claim.playerUid || ""),
              requiresPhone: !knownReward || !knownReward.needsPlayerUid,
              status: "pending",
              createdAt: Number.isFinite(Date.parse(claim.createdAt)) ? Date.parse(claim.createdAt) : now,
              legacyUnverified: true,
              legacyReference: legacyId
            }
          };
        });
        const existing = await Promise.all(migrationRows.map(row => transaction.get(row.ref)));
        const updatedClaims = claims.slice();
        migrationRows.forEach((row, index) => {
          if (existing[index].exists) return;
          transaction.create(row.ref, row.data);
          updatedClaims[row.index] = {
            ...updatedClaims[row.index],
            id: row.data.id,
            legacyReference: row.data.legacyReference,
            status: "pending"
          };
        });
        const migratedProfile = {
          ...next,
          claims: updatedClaims,
          schemaVersion: 1,
          legacyBalanceUnverified: true,
          suspiciousActivity: true,
          suspiciousReason: "Legacy client-written balance requires manual review."
        };
        const openingBalance = Math.max(0, Number(profile.pts) || 0);
        if (!profile.legacyOpeningBalanceRecorded && openingBalance > 0) {
          const openingId = randomUUID();
          transaction.create(userRef.collection("ledger").doc(openingId),
            ledgerRecord(uid, openingBalance, "legacy-opening-balance", 0, openingId));
        }
        migratedProfile.legacyOpeningBalanceRecorded = true;
        transaction.set(userRef, migratedProfile, { merge: true });
        response = { profile: migratedProfile };
      }
      return;
    }

    if (action === "spin" || action === "scratch") {
      if (next.energy < 1) throw new HttpsError("failed-precondition", "You need 1 Energy.");
      next.energy -= 1;
      next.lastEnergyUpdate = now;
      const prizeList = REWARDS.prizes[action];
      const amount = prizeList[randomInt(prizeList.length)];
      const awarded = await applyPointAward(transaction, uid, next, amount, action, day, now);
      response = { profile: awarded.profile, amount, rewardId: awarded.rewardId };
    } else if (action === "daily" || action === "dailyChallenge") {
      if (action === "dailyChallenge") {
        const [challengeSnapshot, playedSnapshot] = await Promise.all([
          transaction.get(dailyChallengeRef),
          transaction.get(userRef.collection("playDays").doc(day))
        ]);
        if (challengeSnapshot.exists) throw new HttpsError("already-exists", "Today's challenge is already claimed.");
        if (!playedSnapshot.exists) throw new HttpsError("failed-precondition", "Play a game today to unlock the challenge.");
        next.dailyChallengeOn = day;
      } else {
        if (next.lastCheckin === day) throw new HttpsError("already-exists", "Today's check-in is already claimed.");
        const previousDay = next.lastCheckin;
        const yesterday = colomboDay(new Date(now - DAY_MS));
        next.streak = previousDay === yesterday ? Math.min(7, (Number(next.streak) || 0) + 1) : 1;
        next.lastCheckin = day;
        next.badges = maybeBadge(next);
      }
      const amount = action === "daily" ? 30 : 20;
      const awarded = await applyPointAward(transaction, uid, next, amount, action, day, now);
      response = { profile: awarded.profile, amount, rewardId: awarded.rewardId };
      if (action === "dailyChallenge") transaction.create(dailyChallengeRef, { day, claimedAt: FieldValue.serverTimestamp() });
    } else if (action === "apkBonus" || action === "adEnergy") {
      const bonusRef = action === "apkBonus" ? appBonusRef : null;
      if (bonusRef) {
        const bonusSnapshot = await transaction.get(bonusRef);
        if (bonusSnapshot.exists) throw new HttpsError("already-exists", "This energy bonus has already been claimed.");
        transaction.create(bonusRef, { claimedAt: FieldValue.serverTimestamp(), day });
        next.appClaimed = true;
      }
      next.energy = Math.min(REWARDS.energyMax, next.energy + 5);
      next.lastEnergyUpdate = next.energy === REWARDS.energyMax ? now : next.lastEnergyUpdate;
      transaction.set(userRef, next);
      response = { profile: next, amount: 5 };
    } else if (action === "redeem") {
      const { rewardKey, playerUid } = request.data;
      if (next.legacyBalanceUnverified) {
        throw new HttpsError("failed-precondition", "Your legacy balance must be verified by an administrator before redeeming.");
      }
      const existingClaim = await transaction.get(claimRef);
      assertClaimNotRedeemed(existingClaim);
      const reward = redeemReward;
      if (next.pts < reward.cost) throw new HttpsError("failed-precondition", "Not enough points.");
      next.pts -= reward.cost;
      const rewardId = claimRef.id;
      const currentBalance = Number(profile.pts) || 0;
      const ledgerRef = userRef.collection("ledger").doc(randomUUID());
      const claim = {
        id: rewardId,
        userId: uid,
        reward: reward.title,
        cost: reward.cost,
        playerUid: reward.needsPlayerUid ? playerUid : "",
        requiresPhone: !reward.needsPlayerUid,
        phoneNumber: verifiedPhoneNumber,
        phoneHash,
        status: "pending",
        createdAt: now,
        rewardId
      };
      if (phoneBindingRef && phoneBindingSnapshot && !phoneBindingSnapshot.exists) {
        transaction.create(phoneBindingRef, {
          userId: uid,
          createdAt: FieldValue.serverTimestamp()
        });
      }
      if (phoneClaimLimitRef) {
        transaction.set(phoneClaimLimitRef, {
          userId: uid,
          claimId: rewardId,
          lastClaimAt: now,
          updatedAt: FieldValue.serverTimestamp()
        });
        next.verifiedPhoneHash = phoneHash;
      }
      next.claims = [...(Array.isArray(profile.claims) ? profile.claims : []), claim].slice(-100);
      next.badges = maybeBadge(next);
      transaction.create(ledgerRef, ledgerRecord(uid, -reward.cost, "redeem", currentBalance, rewardId));
      transaction.create(claimRef, claim);
      transaction.set(userRef, next);
      response = { profile: next, claim };
    }
    if (rateRef) transaction.set(rateRef, rateState);
  });

  return response;
});

exports.startGame = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  let game;
  try { game = validateGameStartData(request.data); }
  catch (error) {
    await markSuspicious(uid, "Unexpected or unsupported game start data.");
    throw error;
  }
  const now = Date.now();
  const day = colomboDay(new Date(now));
  const userRef = profileRef(uid);
  const sessionRef = userRef.collection("gameSessions").doc(randomUUID());
  const rateRef = userRef.collection("limits").doc("startGame");
  let level;
  await runUserTransaction(uid, async transaction => {
    const [profileSnapshot, rateSnapshot] = await Promise.all([transaction.get(userRef), transaction.get(rateRef)]);
    const profile = getProfile(profileSnapshot, request.auth);
    const rateState = validateRate(rateSnapshot, "startGame", day, now);
    const energy = accrueEnergy(profile, now);
    if (energy.energy < 1) throw new HttpsError("failed-precondition", "You need 1 Energy.");
    level = Math.max(1, Number(profile.smashLevel) || 1);
    transaction.set(userRef, {
      ...profile,
      ...energy,
      energy: energy.energy - 1,
      lastEnergyUpdate: now,
      updatedAt: FieldValue.serverTimestamp()
    });
    transaction.create(sessionRef, {
      game,
      level,
      startedAt: now,
      status: "active",
      day,
      createdAt: FieldValue.serverTimestamp()
    });
    transaction.set(rateRef, rateState);
  });
  return { sessionId: sessionRef.id, level };
});

exports.finishGame = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  let finishData;
  try { finishData = validateGameFinishData(request.data); }
  catch (error) {
    await markSuspicious(uid, "Unexpected game finish fields.");
    throw error;
  }
  const { sessionId, score } = finishData;
  const now = Date.now();
  const day = colomboDay(new Date(now));
  const userRef = profileRef(uid);
  const sessionRef = userRef.collection("gameSessions").doc(sessionId);
  const rateRef = userRef.collection("limits").doc("finishGame");
  let response;
  await runUserTransaction(uid, async transaction => {
    const [profileSnapshot, sessionSnapshot, rateSnapshot] = await Promise.all([
      transaction.get(userRef),
      transaction.get(sessionRef),
      transaction.get(rateRef)
    ]);
    if (!sessionSnapshot.exists) throw new HttpsError("not-found", "Game session not found.");
    const session = sessionSnapshot.data();
    const elapsed = now - Number(session.startedAt);
    const profile = getProfile(profileSnapshot, request.auth);
    validateSessionFinish(session, profile, score, elapsed);
    const rateState = validateRate(rateSnapshot, "finishGame", day, now);
    const playDaysSnapshot = await transaction.get(userRef.collection("playDays").orderBy("day", "desc").limit(3));
    const playedToday = playDaysSnapshot.docs.some(doc => doc.id === day);
    const distinctPlayDays = playDaysSnapshot.size + (playedToday ? 0 : 1);
    let referrerUid = "";
    let referrerSnapshot;
    let referrerCapSnapshot;
    if (profile.referralValidated && profile.referrerUid && !profile.referralRewarded
      && distinctPlayDays >= 3 && profile.referrerUid !== uid) {
      referrerUid = profile.referrerUid;
      const referrerRef = profileRef(referrerUid);
      const referrerCapRef = referrerRef.collection("earningDays").doc(day);
      [referrerSnapshot, referrerCapSnapshot] = await Promise.all([
        transaction.get(referrerRef),
        transaction.get(referrerCapRef)
      ]);
    }
    const gameReward = calculateGameReward(
      session,
      score,
      () => REWARDS.prizes.rocket[randomInt(REWARDS.prizes.rocket.length)]
    );
    let next = { ...profile };
    if (session.game === "smash") {
      next.smashLevel = Math.min(1000, Number(profile.smashLevel) + 1);
      next.badges = maybeBadge(next);
    }
    let referralPaid = false;
    if (referrerUid && referrerSnapshot?.exists) {
      const referrerPointsToday = referrerCapSnapshot.exists ? Number(referrerCapSnapshot.data().points) || 0 : 0;
      referralPaid = referrerPointsToday + REWARDS.referralReward <= REWARDS.dailyPointCap;
      if (referralPaid) next.referralRewarded = true;
    }
    let rewardId = "";
    let weekRef;
    let weekSnapshot;
    if (gameReward > 0) {
      weekRef = db.collection("weeklyLeaderboards").doc(currentWeek(new Date(now))).collection("entries").doc(uid);
      weekSnapshot = await transaction.get(weekRef);
      const awarded = await applyPointAward(transaction, uid, next, gameReward, `${session.game}-game`, day, now);
      next = awarded.profile;
      rewardId = awarded.rewardId;
    }
    if (referralPaid) {
      await applyPointAward(
        transaction,
        referrerUid,
        referrerSnapshot.data(),
        REWARDS.referralReward,
        "referral",
        day,
        now,
        referrerCapSnapshot
      );
    }
    if (gameReward === 0 && referralPaid) transaction.set(userRef, next);
    transaction.update(sessionRef, {
      status: gameReward > 0 ? "finished" : "failed",
      score,
      finishedAt: FieldValue.serverTimestamp(),
      rewardId
    });
    transaction.set(rateRef, rateState);
    transaction.set(userRef.collection("playDays").doc(day), { day, playedAt: FieldValue.serverTimestamp() }, { merge: true });
    if (gameReward > 0) transaction.set(weekRef, {
        userId: uid,
        displayName: profile.displayName || "Player",
        points: (weekSnapshot.exists ? Number(weekSnapshot.data().points) || 0 : 0) + gameReward,
        updatedAt: FieldValue.serverTimestamp(),
        approvalStatus: "pending"
      });
    response = { profile: next, amount: gameReward, rewardId };
  });
  return response;
});

function isAdmin(uid) {
  const configured = (process.env.ADMIN_UIDS || "").split(",").map(value => value.trim()).filter(Boolean);
  return configured.includes(uid);
}

exports.adminQueue = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  if (!isAdmin(uid)) throw new HttpsError("permission-denied", "Administrator access is required.");
  const [claimsSnapshot, legacySnapshot] = await Promise.all([
    db.collection("claims").where("status", "==", "pending").orderBy("createdAt", "asc").limit(100).get(),
    db.collection("users").where("legacyBalanceUnverified", "==", true).limit(100).get()
  ]);
  const result = await Promise.all(claimsSnapshot.docs.map(async doc => {
    const claim = doc.data();
    const [userSnapshot, ledgerSnapshot] = await Promise.all([
      profileRef(claim.userId).get(),
      profileRef(claim.userId).collection("ledger").orderBy("createdAt", "desc").limit(10).get()
    ]);
    const user = userSnapshot.exists ? userSnapshot.data() : {};
    return {
      claim: {
        ...claim,
        requiresPhone: claimRequiresPhone(claim),
        id: doc.id,
        email: user.email || "",
        displayName: user.displayName || "Player",
        suspiciousActivity: Boolean(user.suspiciousActivity)
      },
      ledger: {
        userId: claim.userId,
        entries: ledgerSnapshot.docs.map(entry => {
          const data = entry.data();
          return { id: entry.id, ...data, createdAt: serializableTime(data.createdAt) };
        })
      }
    };
  }));
  const legacyProfiles = await Promise.all(legacySnapshot.docs.map(async doc => {
    const user = doc.data();
    const ledgerSnapshot = await profileRef(doc.id).collection("ledger").orderBy("createdAt", "desc").limit(20).get();
    return {
      userId: doc.id,
      displayName: user.displayName || "Player",
      email: user.email || "",
      pts: Math.max(0, Number(user.pts) || 0),
      suspiciousActivity: Boolean(user.suspiciousActivity),
      suspiciousReason: user.suspiciousReason || "",
      entries: ledgerSnapshot.docs.map(entry => {
        const data = entry.data();
        return { id: entry.id, ...data, createdAt: serializableTime(data.createdAt) };
      })
    };
  }));
  return {
    claims: result.map(item => item.claim),
    ledger: result.map(item => item.ledger),
    legacyProfiles
  };
});

exports.adminVerifyLegacyBalance = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  if (!isAdmin(uid)) throw new HttpsError("permission-denied", "Administrator access is required.");
  const { userId } = request.data || {};
  if (!request.data || Object.keys(request.data).some(key => key !== "userId")
    || typeof userId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(userId)) {
    throw new HttpsError("invalid-argument", "Choose a valid user profile.");
  }
  const userRef = profileRef(userId);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(userRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "User profile not found.");
    const user = snapshot.data();
    if (user.legacyBalanceUnverified !== true) {
      throw new HttpsError("already-exists", "This balance has already been reviewed.");
    }
    const stillSuspicious = Boolean(user.suspiciousActivity)
      && (Number(user.suspiciousCount) > 0
        || user.suspiciousReason !== "Legacy client-written balance requires manual review.");
    transaction.update(userRef, {
      legacyBalanceUnverified: false,
      legacyBalanceVerifiedBy: uid,
      legacyBalanceVerifiedAt: FieldValue.serverTimestamp(),
      suspiciousActivity: stillSuspicious,
      suspiciousReason: stillSuspicious ? user.suspiciousReason : "",
      updatedAt: Date.now()
    });
  });
  return { ok: true };
});

exports.adminReviewClaim = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  if (!isAdmin(uid)) throw new HttpsError("permission-denied", "Administrator access is required.");
  const { claimId, decision } = request.data || {};
  if (!request.data || Object.keys(request.data).some(key => !["claimId", "decision"].includes(key))
    || typeof claimId !== "string" || !["approve", "reject"].includes(decision)) {
    throw new HttpsError("invalid-argument", "Choose a claim and a valid decision.");
  }
  const claimRef = db.collection("claims").doc(claimId);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(claimRef);
    if (!snapshot.exists) throw new HttpsError("not-found", "Claim not found.");
    const claim = snapshot.data();
    if (claim.status !== "pending") throw new HttpsError("already-exists", "Claim is no longer pending.");
    const userRef = profileRef(claim.userId);
    const userSnapshot = await transaction.get(userRef);
    if (!userSnapshot.exists) throw new HttpsError("not-found", "Claim owner profile not found.");
    const user = userSnapshot.data();
    const requiresPhone = claimRequiresPhone(claim);
    let phoneBindingRef = null;
    if (decision === "approve" && requiresPhone) {
      if (!isSriLankaPhoneNumber(claim.phoneNumber)
        || typeof claim.phoneHash !== "string"
        || hashPhoneNumber(claim.phoneNumber) !== claim.phoneHash) {
        throw new HttpsError("failed-precondition", "This reload claim has no valid server-verified phone number and cannot be approved.");
      }
      phoneBindingRef = db.collection("verifiedPhoneNumbers").doc(claim.phoneHash);
      const phoneBindingSnapshot = await transaction.get(phoneBindingRef);
      assertVerifiedReloadClaim(claim, user, phoneBindingSnapshot);
    }
    const phoneClaimLimitRef = decision === "reject" && requiresPhone && claim.phoneHash
      ? db.collection("phoneClaimLimits").doc(claim.phoneHash)
      : null;
    const phoneClaimLimitSnapshot = phoneClaimLimitRef ? await transaction.get(phoneClaimLimitRef) : null;
    const status = decision === "approve" ? "approved" : "rejected";
    transaction.update(claimRef, {
      status,
      reviewedBy: uid,
      reviewedAt: FieldValue.serverTimestamp()
    });
    const claims = (Array.isArray(user.claims) ? user.claims : []).map(item =>
      item.id === claimId ? { ...item, status } : item);
    if (decision === "reject") {
      const currentBalance = Math.max(0, Number(user.pts) || 0);
      const refund = Number(claim.cost) || 0;
      const ledgerRef = userRef.collection("ledger").doc(randomUUID());
      transaction.create(ledgerRef, ledgerRecord(claim.userId, refund, "redeem-refund", currentBalance, claimId));
      transaction.update(userRef, {
        pts: currentBalance + refund,
        claims,
        updatedAt: FieldValue.serverTimestamp()
      });
    } else {
      transaction.update(userRef, { claims, updatedAt: FieldValue.serverTimestamp() });
    }
  });
  return { ok: true };
});

exports.adminLeaderboard = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  if (!isAdmin(uid)) throw new HttpsError("permission-denied", "Administrator access is required.");
  const weekId = currentWeek();
  const snapshot = await db.collection("weeklyLeaderboards").doc(weekId)
    .collection("entries").orderBy("points", "desc").limit(10).get();
  return {
    weekId,
    entries: snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }))
  };
});

exports.weeklyLeaderboard = onCall(callableOptions, async request => {
  requireUser(request);
  if (request.data && Object.keys(request.data).length > 0) {
    throw new HttpsError("invalid-argument", "No leaderboard parameters are accepted.");
  }
  const weekId = currentWeek();
  const snapshot = await db.collection("weeklyLeaderboards").doc(weekId)
    .collection("entries").orderBy("points", "desc").limit(10).get();
  return {
    weekId,
    entries: snapshot.docs.map(doc => {
      const entry = doc.data();
      return {
        displayName: entry.displayName || "Player",
        points: Math.max(0, Number(entry.points) || 0),
        approvalStatus: entry.approvalStatus === "approved" ? "approved" : "pending"
      };
    })
  };
});

exports.adminApproveLeaderboard = onCall(callableOptions, async request => {
  const uid = requireUser(request);
  if (!isAdmin(uid)) throw new HttpsError("permission-denied", "Administrator access is required.");
  const { weekId, userId } = request.data || {};
  if (typeof weekId !== "string" || typeof userId !== "string") {
    throw new HttpsError("invalid-argument", "Choose a leaderboard entry.");
  }
  const ref = db.collection("weeklyLeaderboards").doc(weekId).collection("entries").doc(userId);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) throw new HttpsError("not-found", "Leaderboard entry not found.");
    transaction.update(ref, { approvalStatus: "approved", approvedBy: uid, approvedAt: FieldValue.serverTimestamp() });
  });
  return { ok: true };
});

