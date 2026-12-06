// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — see plugins/withAndroidLaunchMode.js.
const { withDangerousMod } = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");

/**
 * Expo config plugin: ship the outgoing-call ringback as the Android raw
 * resource react-native-incall-manager reads.
 *
 * WHY: `startRingback("_DTMF_")` is a ToneGenerator, which plays one cycle and
 * goes silent. `startRingback("_BUNDLE_")` loops a MediaPlayer on the voice
 * communication stream (so it follows the call's route), but it resolves the
 * raw resource `incallmanager_ringback` by name and, when the resource is
 * missing, quietly plays the system ringtone instead. So the asset must be in
 * the build, and a build without it must fail here, never ring wrongly on a
 * phone.
 *
 * The file is the one iOS loops (the AnchatCallAudio module plays it natively, so it
 * ships inside that module), so both platforms ring the same. The resource lookup is by name, not extension.
 * android/ is prebuild-managed (gitignored), hence a plugin.
 */

/** Read by the library: `getIdentifier("incallmanager_ringback", "raw", …)`. */
const RESOURCE_NAME = "incallmanager_ringback";
const SOURCE_RELATIVE = path.join(
  "modules",
  "anchat-call-audio",
  "ios",
  "Resources",
  "ringback.wav",
);
const RAW_RELATIVE = path.join("app", "src", "main", "res", "raw");

/**
 * Copy the ringback into `<androidRoot>/app/src/main/res/raw`. Throws when the
 * source is missing. Returns the destination path.
 */
function copyRingbackAsset(projectRoot, androidRoot) {
  const source = path.join(projectRoot, SOURCE_RELATIVE);
  if (!fs.existsSync(source)) {
    throw new Error(
      `[withCallRingbackAsset] ringback source missing: ${source}. Without it the Android ` +
        "outgoing call would ring the system ringtone instead.",
    );
  }
  const rawDir = path.join(androidRoot, RAW_RELATIVE);
  fs.mkdirSync(rawDir, { recursive: true });
  const destination = path.join(rawDir, RESOURCE_NAME + path.extname(source));
  fs.copyFileSync(source, destination);
  return destination;
}

/** @type {import("@expo/config-plugins").ConfigPlugin} */
function withCallRingbackAsset(config) {
  return withDangerousMod(config, [
    "android",
    async innerConfig => {
      copyRingbackAsset(
        innerConfig.modRequest.projectRoot,
        innerConfig.modRequest.platformProjectRoot,
      );
      return innerConfig;
    },
  ]);
}

module.exports = withCallRingbackAsset;
module.exports.copyRingbackAsset = copyRingbackAsset;
module.exports.RESOURCE_NAME = RESOURCE_NAME;
module.exports.SOURCE_RELATIVE = SOURCE_RELATIVE;
