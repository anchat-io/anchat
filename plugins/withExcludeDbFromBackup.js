/**
 * Expo config plugin: exclude the app's iOS Documents directory from iCloud /
 * iTunes backup.
 *
 * The local database lives at `Documents/profiles/<accountId>/db.sqlite`. It is
 * encrypted (SQLCipher), and it still holds the account's whole social graph,
 * group membership, receipts, reactions and call history. Under the default iOS behavior everything in Documents is uploaded to
 * the user's iCloud backup, which contradicts the product's "Apple learns
 * nothing" promise. Setting NSURLIsExcludedFromBackupKey on the Documents
 * directory keeps the DB (and any other app data there) out of the backup.
 *
 * Recovery is the mnemonic (re-login re-syncs the DB from the network), so
 * nothing that must survive a device restore is lost by excluding it — this
 * mirrors the Android `allowBackup: false` config and the mnemonic's
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY keychain accessibility.
 *
 * The mutation is injected into AppDelegate.swift on every prebuild (ios/ is
 * gitignored), idempotent via a marker guard. It FAILS the prebuild when the
 * Expo template's anchor is gone (Expo SDK 57 upgrade): it used to log a warning
 * and leave AppDelegate untouched, and a warning in a prebuild log is a privacy
 * regression nobody reads — the database backed up to iCloud with a green build.
 * Sibling pattern: plugins/withPushKitAppDelegate.js.
 */

/** @typedef {import("@expo/config-plugins").ConfigPlugin} ConfigPlugin */
// Import via `expo/config-plugins` (re-export from the direct `expo` dep), NOT the
// standalone `@expo/config-plugins`: under pnpm the latter is not hoisted, so a
// bare require from this /plugins/ file fails when gradle loads it outside the
// expo-CLI resolver. Matches withPushKitAppDelegate.
const {
  withAppDelegate,
  withAndroidManifest,
  withDangerousMod,
  AndroidConfig,
} = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");

// Anchor on the `return super.application(...didFinishLaunchingWithOptions...)`
// line and inject ABOVE it (keeping the anchor line intact, so a sibling plugin
// that anchors on the same line still matches).
const ANCHOR =
  "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)";
const MARKER = "isExcludedFromBackup = true";
const INJECTION = `    // Keep the app's Documents directory — which holds
    // profiles/<accountId>/db.sqlite (plaintext metadata) — out of iCloud /
    // iTunes backup. Recovery is the mnemonic (a restored device re-syncs), so
    // nothing that must survive a restore lives only in the backup.
    if var documentsURL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
      var resourceValues = URLResourceValues()
      resourceValues.isExcludedFromBackup = true
      try? documentsURL.setResourceValues(resourceValues)
    }

    return super.application(application, didFinishLaunchingWithOptions: launchOptions)`;

/**
 * Android: set android:allowBackup="false" on the <application> node. Expo has NO
 * `android.allowBackup` config key (setting it in app.config.js is silently
 * ignored), so this manifest mod is the ONLY way to disable Android Auto Backup —
 * which otherwise uploads files/ (incl. profiles/<id>/db.sqlite plaintext
 * metadata) + the Keystore SecureStore seed to the user's Google account.
 * Recovery is the mnemonic, so nothing that must survive a device swap is lost.
 *
 * @type {ConfigPlugin}
 */
const withAndroidNoBackup = config =>
  withAndroidManifest(config, innerConfig => {
    const manifest = innerConfig.modResults;
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(manifest);
    app.$["android:allowBackup"] = "false";
    // Android 12+ reads its own rules for cloud backup AND device-to-device transfer (a new
    // phone set up from this one), and allowBackup=false does not stop the transfer: every
    // domain is excluded from both (`DATA_EXTRACTION_RULES`).
    app.$["android:dataExtractionRules"] = "@xml/data_extraction_rules";
    // A dependency (react-native-lame / TAndroidLame, used for voice-memo MP3
    // encoding) declares android:allowBackup="true" in its own manifest, so the
    // merger FAILS on the conflicting value unless we explicitly take precedence.
    // Add android:allowBackup to tools:replace (merging with any existing value).
    const existingReplace = app.$["tools:replace"];
    app.$["tools:replace"] = existingReplace
      ? Array.from(
          new Set(
            existingReplace.split(",").concat("android:allowBackup", "android:dataExtractionRules"),
          ),
        ).join(",")
      : "android:allowBackup,android:dataExtractionRules";
    // tools:replace requires the tools namespace on <manifest>.
    manifest.manifest.$ = manifest.manifest.$ || {};
    if (!manifest.manifest.$["xmlns:tools"]) {
      manifest.manifest.$["xmlns:tools"] = "http://schemas.android.com/tools";
    }
    return innerConfig;
  });

/** Every domain, out of the cloud backup and out of a device-to-device transfer. */
const EXCLUDED_DOMAINS = [
  "root",
  "file",
  "database",
  "sharedpref",
  "external",
  "device_root",
  "device_file",
  "device_database",
  "device_sharedpref",
];
const excludeAll = EXCLUDED_DOMAINS.map(d => `    <exclude domain="${d}" path="." />`).join("\n");
const DATA_EXTRACTION_RULES = `<?xml version="1.0" encoding="utf-8"?>
<!-- Written by plugins/withExcludeDbFromBackup.js: nothing of the app leaves this phone in a
     backup or a transfer to a new one. Recovery is the mnemonic. -->
<data-extraction-rules>
  <cloud-backup>
${excludeAll}
  </cloud-backup>
  <device-transfer>
${excludeAll}
  </device-transfer>
</data-extraction-rules>
`;

/** @type {ConfigPlugin} */
const withAndroidDataExtractionRules = config =>
  withDangerousMod(config, [
    "android",
    async innerConfig => {
      const dir = path.join(
        innerConfig.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "res",
        "xml",
      );
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "data_extraction_rules.xml"), DATA_EXTRACTION_RULES);
      return innerConfig;
    },
  ]);

/** @type {ConfigPlugin} */
const withIosExcludeFromBackup = config =>
  withAppDelegate(config, innerConfig => {
    if (innerConfig.modResults.language !== "swift") {
      throw new Error(
        "[withExcludeDbFromBackup] AppDelegate is not Swift: the Documents backup exclusion cannot be applied.",
      );
    }
    const contents = innerConfig.modResults.contents;
    if (contents.includes(MARKER)) {
      return innerConfig; // already injected
    }
    if (!contents.includes(ANCHOR)) {
      throw new Error(
        "[withExcludeDbFromBackup] anchor 'return super.application(...didFinishLaunchingWithOptions...)' not found — Expo template changed?",
      );
    }
    innerConfig.modResults.contents = contents.replace(ANCHOR, INJECTION);
    return innerConfig;
  });

/**
 * Compose both platforms: Android manifest allowBackup=false + iOS Documents
 * excluded from iCloud/iTunes backup.
 * @type {ConfigPlugin}
 */
const withExcludeDbFromBackup = config =>
  withAndroidDataExtractionRules(withAndroidNoBackup(withIosExcludeFromBackup(config)));

module.exports = withExcludeDbFromBackup;
module.exports.DATA_EXTRACTION_RULES = DATA_EXTRACTION_RULES;
