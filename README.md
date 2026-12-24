# PulsePlay LK

Static GitHub Pages frontend with Firebase Authentication, Firestore, and
second-generation Cloud Functions. Wallet writes are server-only. Browser
Firebase configuration is public client configuration; do not commit service
account keys, signing keys, or other credentials.

## Data and trust boundaries

- `users/{uid}`: private wallet/profile document; readable only by its signed-in
  owner. All client writes are denied by `firestore.rules`.
- `users/{uid}/ledger/{rewardId}`: server-written append-only point history.
- `users/{uid}/gameSessions/{sessionId}`: server-issued, one-finish game runs.
- The saved Smash level is sent to the game iframe. Retries and iframe reopen
  reuse the active session; replaying a non-current level uses a no-points
  practice session. Embedded play waits for a valid session, while guests play
  without rewards.
- `users/{uid}/earningDays/{YYYY-MM-DD}`: server-side daily points-cap counters.
- `claims/{claimId}`: server-created redemption requests, initially `pending`.
- `verifiedPhoneNumbers/{sha256}`: permanent server-only binding from a
  verified Sri Lankan phone number to one account.
- `phoneClaimLimits/{sha256}`: server-only 30-day reload-claim limit, shared
  across accounts using that phone number. Rejected reload claims release the
  matching limit; approved claims remain bound to the verified number.
- `weeklyLeaderboards/{weekStart}/entries/{uid}`: server-maintained weekly
  score and approval status.
- Cloud Functions require Google Authentication and Firebase App Check.

The rate limits, point cap, game timing/score bounds, reward tables, and
redemption catalog live in `functions/src/config.js`.

## One-time Firebase setup

1. In Firebase Console, enable Google and Phone Authentication, add
   `pulsepinggaming.github.io` to Authentication's authorized domains, restrict
   phone-auth SMS to Sri Lanka, and create/enable Firestore. Cloud Functions
   deployment requires the Blaze billing plan; Firebase phone-auth SMS usage
   may also incur charges and is subject to project quotas.
2. Register Firebase App Check for the web app with reCAPTCHA v3. Add
   `pulsepinggaming.github.io` to the allowed domain list. Replace
   `CONFIGURE_FIREBASE_APPCHECK_RECAPTCHA_V3_SITE_KEY` in `index.html` and
   `admin.html` with the public reCAPTCHA v3 site key. This is
   a site key, not a secret key.
3. Sign in once with Google, then copy your UID from Firebase Authentication
   (or from the identity line on `/admin.html`). Create the ignored local file
   `functions/.env.pulseplay-lk` with:

   ```text
   ADMIN_UIDS=your-firebase-uid
   ```

   Multiple administrator UIDs can be comma-separated. Never add this file to
   Git.
4. Install a supported Node.js 22 runtime and Firebase CLI, then install
   function dependencies and deploy:

   ```sh
   npm --prefix functions install
   firebase deploy --only firestore:rules,firestore:indexes,functions
   ```

5. Publish the static site changes through the repository's normal GitHub Pages
   workflow. Verify Google sign-in, App Check, Cloud Functions, and Firestore
   rules in the live project before allowing real redemptions.
6. Open `/admin.html` with the configured Google account to review legacy
   balances, inspect the claimant's recent ledger, approve/reject claims
   (rejections refund points), and approve weekly leaderboard winners.
   Reload claims show the server-verified +94 destination; legacy reload claims
   without a verified phone cannot be approved.

App Check enforcement is enabled in the callable functions. Configure the
client key and register the site before deploying those functions; without a
valid App Check token, earning and redemption calls intentionally fail.

## Existing accounts and operational notes

Pre-existing profiles keep their balances and claim history. Their old
client-written balances are unverified: the first server bootstrap flags them
for review and migrates pending legacy claims into the admin queue. Redemption
stays locked until an administrator reviews the user's displayed balance and
ledger in `/admin.html` and explicitly verifies it. Review legacy claims
separately before approving them.

GitHub Pages hosting is static and has no hosting fee. Cloud Functions,
Firestore, and phone-auth SMS require billing-enabled Firebase and may incur
usage-based charges; this repository does not set a billing budget or estimate
usage. reCAPTCHA/App Check, Google Authentication, and the Phone provider are
configured in Firebase Console.

Run the local server validation and full dependency audit from the repository
root, then run Firestore rules tests with:

```sh
npm test && npm audit
npx firebase-tools emulators:exec --project demo-pulseplay-rules --only firestore "npm --prefix functions run test:rules"
```

## Limits that remain

- Browser gameplay cannot prove the true physics outcome. The server validates
  session ownership, server-measured duration, level order, score bounds,
  per-action rates, and the per-user daily point cap, but a modified client can
  still claim a plausible in-range game result. Rewards are intentionally
  small and server-decided.
- Sponsored-preview completion and APK installation are not independently
  verifiable. Those paths grant energy only, never points.
- Admin approval records the weekly winner decision; no separate weekly prize
  fulfillment workflow is configured.
- No production deployment or real-project emulator test has been performed
  from this checkout.
