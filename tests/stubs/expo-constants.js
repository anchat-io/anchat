/**
 * expo-constants for Node. `polyfills.ts` reads `appOwnership` at
 * load (`isExpoGo`); several specs mock this module per file with the same
 * value, and mapping it once spares the rest.
 */
// `expoConfig.extra.appVariant` is what app.config.js writes from APP_VARIANT;
// src/config/env.ts refuses to load without it. The suite runs as the
// development build, distributed as the APK (`anchatChannel`, from ANCHAT_CHANNEL),
// which has no store page (`storePage`).
module.exports = {
  __esModule: true,
  default: {
    appOwnership: "expo",
    expoConfig: { extra: { appVariant: "development", anchatChannel: "direct", storePage: "none" } },
  },
};
