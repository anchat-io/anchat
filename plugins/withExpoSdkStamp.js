/**
 * Stamps the Expo SDK a native project was generated for into the project
 * (Expo SDK 57 upgrade): the Info.plist key `AnChatExpoSdk`
 * and the manifest meta-data `io.anchat.expo_sdk`, the installed `expo` major.
 *
 * `expo run:*` builds whatever is in ios/ and android/ and does not prebuild
 * when they exist, so after an SDK upgrade the first build compiled a project the
 * old SDK generated (its AppDelegate, MainApplication and Gradle wrapper) against
 * the new packages. scripts/check-native-variant.mjs refuses a project whose
 * stamp is missing or is not the installed major, and names the prebuild that
 * regenerates it.
 */
const { withAndroidManifest, withInfoPlist } = require("expo/config-plugins");

const IOS_KEY = "AnChatExpoSdk";
const ANDROID_META = "io.anchat.expo_sdk";

/** The installed expo major, as a string ("57"). */
function installedExpoSdk() {
  const { version } = require("expo/package.json");
  const major = String(version).split(".")[0];
  if (!/^\d+$/.test(major))
    throw new Error(`[withExpoSdkStamp] unreadable expo version ${version}`);
  return major;
}

module.exports = function withExpoSdkStamp(config) {
  const sdk = installedExpoSdk();
  config = withInfoPlist(config, cfg => {
    cfg.modResults[IOS_KEY] = sdk;
    return cfg;
  });
  return withAndroidManifest(config, cfg => {
    const app = cfg.modResults.manifest.application[0];
    const meta = (app["meta-data"] ?? []).filter(m => m.$["android:name"] !== ANDROID_META);
    meta.push({ $: { "android:name": ANDROID_META, "android:value": sdk } });
    app["meta-data"] = meta;
    return cfg;
  });
};
module.exports.IOS_KEY = IOS_KEY;
module.exports.ANDROID_META = ANDROID_META;
module.exports.installedExpoSdk = installedExpoSdk;
