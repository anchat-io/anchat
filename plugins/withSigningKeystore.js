// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — see plugins/withAndroidLaunchMode.js.
const { withAppBuildGradle } = require("expo/config-plugins");

/**
 * Expo config plugin: how every Android build is signed is CHOSEN, never left
 * to the per-Mac debug key. Two choices, each by name:
 *
 *   - a keystore scripts/android-keystore.mjs hands the build: the development
 *     variant's shared keystore, the production app's own key (the APK) or the
 *     Play upload key (the AAB), as scripts/release-lib.cjs `signingExpectation`
 *     names them from the config overlay (attestation-policy.json,
 *     release-signing.json). Gradle reads ANCHAT_KEYSTORE_PROPERTIES: the path
 *     of a 0600 properties file scripts/android-keystore.mjs writes beside the
 *     keystore (storeFile, storePassword, keyAlias, keyPassword). The password is
 *     never in an environment variable, where Gradle's and Kotlin's daemons
 *     (which outlive the build by hours) and every child (Metro, hermesc, cmake)
 *     would hold it.
 *   - Expo's debug keystore, for a DEVELOPMENT build only:
 *     `scripts/android-keystore.mjs --debug` (`pnpm android:direct`,
 *     `android:play`) sets ANCHAT_DEBUG_KEYSTORE=1 and the debug signing config
 *     prebuild wrote is used as it is. React Native's public key, which anyone
 *     holds: fine for a namespace that does not enforce attestation, refused by
 *     one that does.
 *
 * Gradle refuses to build with neither, or both. The template's release build
 * type signs with the `debug` signing config, so replacing that one config signs
 * the debug and the release builds alike; a production release left to the
 * template would carry React Native's public debug key. A production build
 * refuses the debug keystore.
 *
 * WHY: device attestation names the app by its signing certificate. Every Mac
 * generates its own `debug.keystore`, so each one built an app the namespace's
 * attestation policy did not know.
 *
 * Lives as a config plugin because android/ is prebuild-managed (gitignored).
 */
const DEBUG_BLOCK = /signingConfigs\s*\{\s*debug\s*\{([^}]*)\}\s*\}/;

const signing = (debugBody, variant) => `signingConfigs {
        // How this build is signed is chosen by name
        // (plugins/withSigningKeystore.js, scripts/android-keystore.mjs).
        debug {
            def anchatSigning = System.getenv("ANCHAT_KEYSTORE_PROPERTIES")
            def anchatDebugKeystore = System.getenv("ANCHAT_DEBUG_KEYSTORE") == "1"
            if (anchatSigning && anchatDebugKeystore) {
                throw new GradleException("ANCHAT_KEYSTORE_PROPERTIES and ANCHAT_DEBUG_KEYSTORE are both set: choose one")
            }
            if (anchatSigning) {
                def anchatProps = new Properties()
                file(anchatSigning).withInputStream { anchatProps.load(it) }
                storeFile file(anchatProps.getProperty("storeFile"))
                storePassword anchatProps.getProperty("storePassword")
                keyAlias anchatProps.getProperty("keyAlias")
                keyPassword anchatProps.getProperty("keyPassword")
            } else if (anchatDebugKeystore) {
${
  variant === "development"
    ? debugBody
        .split("\n")
        .map(l => l.trim())
        .filter(Boolean)
        .map(l => `                ${l}`)
        .join("\n")
    : `                throw new GradleException("The production app is never signed with the debug keystore")`
}
            } else {
                throw new GradleException("No signing chosen: build through scripts/android-keystore.mjs (\`pnpm android:direct\` for Expo's debug keystore, \`pnpm android:signed:*\` or \`pnpm release:android:*\` for a keystore)")
            }
        }
    }`;

module.exports = function withSigningKeystore(config) {
  const variant = process.env.APP_VARIANT;
  return withAppBuildGradle(config, cfg => {
    const gradle = cfg.modResults.contents;
    if (gradle.includes("ANCHAT_KEYSTORE_PROPERTIES")) return cfg;
    if (!DEBUG_BLOCK.test(gradle)) {
      throw new Error(
        "withSigningKeystore: app/build.gradle has no debug signingConfig to replace",
      );
    }
    cfg.modResults.contents = gradle.replace(DEBUG_BLOCK, (_, body) => signing(body, variant));
    return cfg;
  });
};
