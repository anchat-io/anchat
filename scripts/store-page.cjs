/**
 * Where an update comes from, per build: the link the
 * update-required banner opens (src/providers/AppRefusalBanner.tsx), decided
 * HERE from the build's own variant and channel, never from the server.
 *
 * - App Store (`appstore`, production): the app's App Store page,
 *   `itms-apps://apps.apple.com/app/id<appStoreId>`. A production App Store
 *   build without the id does not build.
 * - Google Play (`play`, production): the app's Play page,
 *   `market://details?id=<package>`. No in-app update flow.
 * - The APK (`direct`): none. Obtainium updates it.
 * - The development app (`<app id>.dev`): none. It has no store page.
 *
 * "None" is the string `"none"` (NO_STORE_PAGE), never null: Expo serializes
 * the config with `typeof val === 'object'` (@expo/config Serialize.js), so a
 * null in `extra` reaches the app as `{}`, and every development and APK build
 * failed at launch.
 *
 * Plain CommonJS because `app.config.js` is, and a test can load it as it is.
 */

const APP_STORE_ID = /^[0-9]+$/;
const NO_STORE_PAGE = "none";
const ANDROID_PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/**
 * The store page of one build, or NO_STORE_PAGE where the build has none.
 *
 * @param {{ variant: string, channel: string, appStoreId?: string, androidPackage: string }} build
 * @returns {string}
 */
function storePageFor({ variant, channel, appStoreId, androidPackage }) {
  if (variant !== "production" && variant !== "development") {
    throw new Error(`storePageFor: unknown variant ${JSON.stringify(variant)}`);
  }
  if (channel !== "appstore" && channel !== "play" && channel !== "direct") {
    throw new Error(`storePageFor: unknown channel ${JSON.stringify(channel)}`);
  }
  if (variant !== "production" || channel === "direct") return NO_STORE_PAGE;
  if (channel === "appstore") {
    if (typeof appStoreId !== "string" || !APP_STORE_ID.test(appStoreId)) {
      throw new Error(
        `A production App Store build needs the app's App Store id (app.config.js ` +
          `VARIANTS.production.appStoreId, digits only), got ${JSON.stringify(appStoreId)}.`,
      );
    }
    return `itms-apps://apps.apple.com/app/id${appStoreId}`;
  }
  if (typeof androidPackage !== "string" || !ANDROID_PACKAGE.test(androidPackage)) {
    throw new Error(
      `A production Google Play build needs its Android package, got ${JSON.stringify(androidPackage)}.`,
    );
  }
  return `market://details?id=${androidPackage}`;
}

module.exports = { storePageFor, NO_STORE_PAGE };
