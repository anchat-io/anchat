/**
 * A production build cannot carry a development override.
 *
 * `EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS` and `EXPO_PUBLIC_DEV_SPK_GRACE_MS`
 * lower the signed prekey's daily rotation and 24-hour grace so the owner can
 * force a rotation on a device (`src/config/signedPrekeyPolicy.ts`). Expo
 * inlines every `EXPO_PUBLIC_*` it finds when it builds, from the variant's env
 * file or the build's own environment. So the refusal is made HERE, where the variant
 * is known: a `production` build that finds either set does not build, and
 * the setting never reaches a store binary.
 *
 * Plain CommonJS because `app.config.js` is, and a test can load it as it is.
 */

const PRODUCTION_FORBIDDEN = [
  "EXPO_PUBLIC_DEV_SPK_ROTATION_PERIOD_MS",
  "EXPO_PUBLIC_DEV_SPK_GRACE_MS",
  // Group sender keys rotate after this many messages instead of 1000 (`src/config/senderKeyRotation.ts`).
  "EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES",
  // A shorter lifetime of this device's credentials (`src/config/env.ts`, `credentialPolicy.ts`).
  "EXPO_PUBLIC_DEV_CREDENTIAL_LIFETIME_MS",
];

/**
 * Throws if `variantName` is the production variant and any development
 * override is present in `env` (even empty: a variable that is there at all is
 * a configuration that was meant to take effect).
 */
function assertNoDevOverridesInProduction(variantName, env) {
  if (variantName !== "production") return;
  const present = PRODUCTION_FORBIDDEN.filter(name =>
    Object.prototype.hasOwnProperty.call(env, name),
  );
  if (present.length > 0) {
    throw new Error(
      `A production build cannot set ${present.join(", ")}: those are development overrides of the ` +
        `signed-prekey rotation, the group sender keys or the credentials' lifetime. Remove them from the production env file and the build's environment.`,
    );
  }
}

module.exports = { assertNoDevOverridesInProduction, PRODUCTION_FORBIDDEN };
