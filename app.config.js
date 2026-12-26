// APP_VARIANT decides which app THIS build is. Two exist, and both can sit on
// one device at once:
//
//   "development" — AnChat (Dev), <app id>.dev, a development namespace
//   "production"  — AnChat,       <app id>,     the production namespace
//
// The repository names no deployment. The app id, the App Store id, the link
// host, the Apple team and the Firebase projects are the deployment's own, read from the config
// overlay (ANCHAT_CONFIG_DIR, default ./config.local/: app-identity.json,
// scripts/app-identity.cjs, which refuses a missing or malformed one), and so
// are each variant's env file (the namespace it talks to) and the pinned public
// keys the bundle carries (scripts/deployment-config.cjs; docs/run-your-own.md).
//
// ONE VARIANT, ONE NAMESPACE. The variant picks the app AND the gateway it
// talks to; there is no second switch. The local database and the Keychain are
// scoped per bundle id, so an install that could be pointed at a different
// namespace would carry one namespace's rows, cursors and device keys into
// another's — no error, just a device whose view of the world belongs to
// somewhere else. Tying the gateway to the identity makes that unbuildable.
//
// NO DEFAULT. An unset or unknown APP_VARIANT is an error, not "the store
// build": a silent default is how a production identity gets built around a
// development bundle. Every script names its variant, and a bare CLI call says
// it too: `APP_VARIANT=development ANCHAT_CHANNEL=direct npx expo config`.
//
// Every build, development and release, is made on a machine we control
// (`expo run:*`, Gradle, Xcode; scripts/release-build.mjs), never by a hosted
// build service (tests/specs/build-custody.test.ts).
const deployment = require("./scripts/deployment-config.cjs");
const identity = require("./scripts/app-identity.cjs").appIdentity(process.env);

const VARIANTS = {
  development: {
    name: "AnChat (Dev)",
    id: identity.ids.development,
    // ONE source for the custom URL scheme: it feeds `scheme` (iOS and
    // expo-router) and the Android intent filter below, so the two cannot
    // disagree and leave a cold deep link unable to open the app.
    scheme: "anchat-dev",
    envFile: "envDevelopment",
    // The Firebase project the Google Play build of this variant registers its
    // FCM token with (plugins/withPushChannel.js), from the config overlay. Not a
    // secret: the file ships inside the Play app. The APK (`direct`) never takes one.
    googleServicesFile: deployment.configPath("googleServicesDevelopment"),
    googleServicesConfig: "googleServicesDevelopment",
    // The APNs environment the build's device tokens belong to (its
    // `aps-environment` entitlement, `ios.entitlements` below): a
    // development-signed build registers sandbox tokens. Named here, never
    // left to expo-notifications, which writes `development` into every build
    // whose ios/ has none — and keeps whatever an earlier prebuild left there.
    apsEnvironment: "development",
    // Which App Attest environment attests this build: a
    // development-signed build is attested by Apple's development service,
    // which the development namespace's policy admits (`allow_development`).
    appAttestEnvironment: "development",
  },
  production: {
    name: "AnChat",
    id: identity.ids.production,
    scheme: "anchat",
    envFile: "envProduction",
    googleServicesFile: deployment.configPath("googleServicesProduction"),
    googleServicesConfig: "googleServicesProduction",
    apsEnvironment: "production",
    appAttestEnvironment: "production",
    // The app's App Store id (App Store Connect record of the production app,
    // app-identity.json, null where it has none): the update-required banner
    // opens its page (scripts/store-page.cjs), and a production App
    // Store build without one does not build. The development app has no store page.
    appStoreId: identity.appStoreId,
  },
};

// ANCHAT_CHANNEL: where this build is distributed.
// `appstore` and `play` are the stores' builds, `direct` is the APK (GrapheneOS
// and direct download). Like APP_VARIANT it has NO DEFAULT: an unset or unknown
// channel is an error, never "the store build" or "the APK" by guess.
const CHANNELS = ["appstore", "play", "direct"];
const ANCHAT_CHANNEL = process.env.ANCHAT_CHANNEL;
if (!CHANNELS.includes(ANCHAT_CHANNEL)) {
  throw new Error(
    `ANCHAT_CHANNEL must be one of: ${CHANNELS.join(", ")} (got ${JSON.stringify(ANCHAT_CHANNEL)}).`,
  );
}

// The brand teal: the logo mark (assets/brand/build.js) and `primary` in
// src/ui/theme/darkTheme.ts carry the same value.
const BRAND_TEAL = "#00CED1";

const APP_VARIANT = process.env.APP_VARIANT;
const variant = VARIANTS[APP_VARIANT];
if (!variant) {
  throw new Error(
    `APP_VARIANT must be one of: ${Object.keys(VARIANTS).join(", ")} (got ${JSON.stringify(APP_VARIANT)}).`,
  );
}

// The notification directory's shared storage: the names a
// content-free push is composed from are read by the Notification Service
// Extension, a separate process, so they live in an App Group container and are
// sealed under a key in a SHARED keychain access group. Both are named for the
// variant's bundle id by plugins/notifyIds.js, the one place the extension's
// plugin reads them from too (modules/anchat-notify/FORMAT.md). They are defined
// after `variant`: a `const` read before its declaration throws.
const {
  INFO_KEY_APP_GROUP,
  INFO_KEY_KEYCHAIN_GROUP,
  notifyAppGroup: notifyAppGroupOf,
  notifyKeychainGroup: notifyKeychainGroupOf,
} = require("./plugins/notifyIds");
const { shareIntentPluginProps } = require("./plugins/shareIntentConfig");
const { storePageFor } = require("./scripts/store-page.cjs");
const notifyAppGroup = notifyAppGroupOf(variant.id);
const notifyKeychainGroup = notifyKeychainGroupOf(variant.id);

// The variant's gateway, from the config overlay (`.env.dev` / `.env.prod` in
// ANCHAT_CONFIG_DIR), written by `pnpm env:pull` from the operator's source (a
// file outside the repo, or their vault), so a missing file loads nothing, and
// src/config/env.ts refuses a bundle without its EXPO_PUBLIC_* values.
//
// override: true is REQUIRED. dotenv@17 defaults to not-overriding existing
// env vars, and Expo's CLI already pre-populates EXPO_PUBLIC_* placeholders
// in the process — without override, the file's values are silently dropped
// (visible in logs as `injecting env (0) from <file>`).
//
// Only a file `pnpm env:pull` wrote is loaded: one edited by hand, or left over
// from another namespace, would build this variant against values the source
// does not hold — the app would start, pointed somewhere else.
const ENV_PULL_HEADER = "# Written by scripts/env-pull.mjs";
const envPath = deployment.configPath(variant.envFile);
const fs = require("node:fs");
if (fs.existsSync(envPath) && !fs.readFileSync(envPath, "utf8").startsWith(ENV_PULL_HEADER)) {
  throw new Error(
    `${envPath} was not written by \`pnpm env:pull\` — its values come from your source. ` +
      `Run \`pnpm env:pull\` (scripts/env-pull.mjs, docs/run-your-own.md); never edit the file by hand.`,
  );
}
require("dotenv").config({ path: envPath, override: true });

// The variant talks to its own network alone (the config overlay's networks.json
// `variants`, scripts/orama-network.cjs). The same namespace name can exist on
// both networks, and per-device values (the device key alias, the App Attest key
// id, the trial mark, removal evidence) are keyed by that bare name: a build
// pointed at the other network's namespace is refused here, by name, and again
// at launch (src/config/env.ts assertVariantNetwork).
//
// The pinned public keys the bundle carries (metro.config.js resolves
// `@deployment/<name>` to them) are checked here too, by the `<network>/<namespace>`
// this build talks to, so every Expo command names a missing file, or one that
// pins nothing for it, before anything is built.
{
  const oramaNetwork = require("./scripts/orama-network.cjs");
  const gateways = (process.env.EXPO_PUBLIC_GATEWAY_BASE_URL ?? "")
    .split(",")
    .map(url => url.trim())
    .filter(Boolean);
  for (const url of gateways) {
    const problem = oramaNetwork.variantNetworkProblem(
      APP_VARIANT,
      oramaNetwork.oramaNetworkOf(url),
    );
    if (problem) {
      throw new Error(
        `EXPO_PUBLIC_GATEWAY_BASE_URL is wrong for APP_VARIANT=${APP_VARIANT}: ${problem}.`,
      );
    }
  }
  const namespace = process.env.EXPO_PUBLIC_NAMESPACE;
  deployment.requirePinsFor(
    gateways.length > 0 && namespace && oramaNetwork.NAMESPACE_NAME.test(namespace)
      ? oramaNetwork.namespaceIdOfGateway(gateways[0], namespace)
      : undefined,
  );
}

// A production build cannot carry a development override of the signed-prekey
// rotation. Checked AFTER the variant's env file is loaded, so a value that
// file sets counts too.
require("./scripts/dev-overrides-guard.cjs").assertNoDevOverridesInProduction(
  APP_VARIANT,
  process.env,
);

// The build: ONE number for both platforms, raised with every
// build that ships. It is the iOS CFBundleVersion and the Android versionCode —
// what device attestation proves and the namespace's minimum app version is
// held against — so it lives here, in the repository.
const BUILD_NUMBER = 120;

/** The microphone's purpose, said once for Info.plist and the expo-audio plugin. */
const MICROPHONE_USAGE =
  "AnChat uses the microphone to record voice memos and to be heard on voice and video calls.";

/**
 * The Firebase file the push plugin applies, for the Play build only, named by its config
 * overlay name (`googleServicesProduction`); the plugin finds it through deployment-config.
 * The plugin's props are embedded in the app (`assets/app.config`, iOS
 * `EXConstants.bundle/app.config`): a path put the build machine's home directory, and its
 * user name, into every build of 106, and any path differs from one machine to the next, so
 * a verifier's build could never match (release verification audit).
 */
function playGoogleServicesConfig() {
  if (ANCHAT_CHANNEL !== "play") return undefined;
  return variant.googleServicesConfig;
}

const config = {
  name: variant.name,
  slug: "anchat",
  version: "1.1.3",
  orientation: "portrait",
  icon: "./assets/images/icon.png",
  scheme: variant.scheme,
  userInterfaceStyle: "automatic",
  ios: {
    // iPhone only: the app has not been tested on iPad. iPad support can be added
    // in a later version; once a version ships with it, it cannot be removed.
    supportsTablet: false,
    bundleIdentifier: variant.id,
    buildNumber: String(BUILD_NUMBER),
    // The group-link host's universal links (app-identity.json `link_host`),
    // none when the deployment has no link host.
    associatedDomains: identity.linkHost === null ? [] : [`applinks:${identity.linkHost}`],
    entitlements: {
      "aps-environment": variant.apsEnvironment,
      "com.apple.developer.devicecheck.appattest-environment": variant.appAttestEnvironment,
      "com.apple.security.application-groups": [notifyAppGroup],
      // The app's own group FIRST: the first entry is the default group of every
      // keychain item written without one (the wrap key, the seed), and it must
      // stay `<team>.<bundle id>`, where they already are.
      "keychain-access-groups": [`$(AppIdentifierPrefix)${variant.id}`, notifyKeychainGroup],
    },
    icon: {
      light: "./assets/images/icon.png",
      dark: "./assets/images/icon.png",
      tinted: "./assets/images/icon-tinted.png",
    },
    infoPlist: {
      UIBackgroundModes: ["fetch", "processing", "voip", "audio", "remote-notification"],
      // Where the notification directory lives (anchat-notify's Swift store reads
      // these two keys; the Notification Service Extension's Info.plist carries
      // the same pair).
      [INFO_KEY_APP_GROUP]: notifyAppGroup,
      [INFO_KEY_KEYCHAIN_GROUP]: notifyKeychainGroup,
      BGTaskSchedulerPermittedIdentifiers: ["$(PRODUCT_BUNDLE_IDENTIFIER)"],
      // Export compliance, as App Store Connect classified the app: it
      // uses only standard, published algorithms (in its own library, beyond
      // the OS's) and is not distributed in France, so it needs no
      // documentation and is declared exempt. `true` without a documentation
      // code fails validation (ITMS-90592). Revisit if France is ever added.
      ITSAppUsesNonExemptEncryption: false,
      // Tor Browser hand-off. iOS answers `canOpenURL` with false
      // for any scheme NOT listed here, even when the app is installed — so
      // these two entries are what makes the "Open in Tor Browser" option
      // appear at all. Must stay in sync with the scheme constants in
      // src/features/browser/hooks/useLinkHandler.ts.
      // No "App-Prefs": the Keyboard dictation card opens Settings through the
      // public API.
      LSApplicationQueriesSchemes: ["onionhttp", "onionhttps"],
      // Usage strings: each says exactly what the permission is used
      // for, in the app's voice. They are shown in the OS prompt, after the
      // "Set up your phone" step or an action has explained it. A change needs a
      // native rebuild.
      NSFaceIDUsageDescription:
        "AnChat uses Face ID to open the app and to confirm sensitive actions when you turn on App Lock.",
      NSLocalAuthenticationReasonOfUse:
        "AnChat uses Face ID to open the app and to confirm sensitive actions when you turn on App Lock.",
      NSCameraUsageDescription:
        "AnChat uses the camera to take photos to send, to scan a contact's safety code and for video calls.",
      NSMicrophoneUsageDescription: MICROPHONE_USAGE,
      // Saving to Photos asks for add-only access. AnChat never reads your
      // library: the photo picker hands over only the photo you choose, and no
      // code path reads the library, so there is no NSPhotoLibraryUsageDescription
      // of our own.
      NSPhotoLibraryAddUsageDescription:
        "AnChat adds a photo or video to your library only when you choose Save to Photos. It never reads your library.",
    },
  },
  android: {
    // THE source of colour for both task surfaces. Two consumers:
    //   - expo-system-ui writes `android:windowBackground` into AppTheme from
    //     this key (its own plugin props are ignored — see the "expo-system-ui"
    //     entry below);
    //   - plugins/withRecentsPrivacy.js reads it for the recents TaskDescription.
    // One key so the two can never drift apart.
    //
    // TEMPORARY VALUE, part of the measurement — read that plugin's
    // header before touching it. Grey 800 rather than the DayNight dark default
    // (#303030), which is dark enough for a non-technical reporter to call
    // "black" — the one answer the measurement must not blur.
    //
    // Becomes "#000000" once the measurement is settled: black is the correct permanent
    // value, and both surfaces pick it up from here with no other change.
    backgroundColor: "#424242",
    adaptiveIcon: {
      foregroundImage: "./assets/images/adaptive-foreground.png",
      backgroundColor: "#000000",
    },
    // Android Auto Backup is disabled via plugins/withExcludeDbFromBackup.js
    // (a withAndroidManifest mod sets android:allowBackup="false"). NOTE: Expo has
    // NO `android.allowBackup` config key — setting it here is silently ignored, so
    // it MUST be done through the manifest plugin. Keeps files/ (incl.
    // profiles/<id>/db.sqlite, encrypted) + the Keystore SecureStore
    // seed off Google's servers; recovery is the mnemonic (re-login re-syncs the DB).
    package: variant.id,
    versionCode: BUILD_NUMBER,
    // TWO separate filters, deliberately. Inside ONE Android intent filter the
    // scheme/host attributes of all <data> tags pool into sets that CROSS-
    // COMBINE, so a single filter carrying both entries also claimed
    // https://g — and with autoVerify Google then tried (and failed) to verify
    // the nonexistent domain "g", flagging the app's deep links as broken in
    // the Play Console. The custom-scheme filter needs no autoVerify (that
    // mechanism only applies to http/https App Links).
    intentFilters: [
      // The group-link host's App Links (app-identity.json `link_host`), none
      // when the deployment has no link host: autoVerify against a host the
      // deployment does not serve flags every deep link as broken.
      ...(identity.linkHost === null
        ? []
        : [
            {
              action: "VIEW",
              autoVerify: true,
              data: [{ scheme: "https", host: identity.linkHost }],
              category: ["BROWSABLE", "DEFAULT"],
            },
          ]),
      {
        action: "VIEW",
        data: [{ scheme: variant.scheme, host: "g" }],
        category: ["BROWSABLE", "DEFAULT"],
      },
      // A friend QR: `<scheme>://friend?u=…`, opened by a
      // camera app that read the QR. Its own filter for the reason above: its host
      // must not combine with the group links'. iOS opens any host of a
      // registered scheme, so only Android needs this.
      {
        action: "VIEW",
        data: [{ scheme: variant.scheme, host: "friend" }],
        category: ["BROWSABLE", "DEFAULT"],
      },
    ],
    permissions: [
      "RECEIVE_BOOT_COMPLETED",
      "INTERNET",
      "ACCESS_NETWORK_STATE",
      "CAMERA",
      "RECORD_AUDIO",
      "FOREGROUND_SERVICE",
      "FOREGROUND_SERVICE_MICROPHONE",
      "FOREGROUND_SERVICE_CAMERA",
      // A voice memo plays to its end when the user locks the screen: expo-audio's playback service (the expo-audio plugin, below).
      "FOREGROUND_SERVICE_MEDIA_PLAYBACK",
      "USE_FULL_SCREEN_INTENT",
      "WAKE_LOCK",
      "VIBRATE",
    ],
    // AnChat only SAVES to the library; it never reads it (the photo
    // picker needs no permission). The expo-media-library plugin adds the whole
    // read set anyway, so it is removed from the merged manifest. minSdk is 34:
    // on API 33+ the module's save-only path requires no permission at all
    // (`getManifestPermissions(writeOnly = true)` asks for none, `hasWritePermissions`
    // is false), and WRITE_EXTERNAL_STORAGE is only consulted below API 33. Nothing
    // else in the app reads media. Held by tests/specs/android-media-permissions.test.ts.
    blockedPermissions: [
      "android.permission.READ_MEDIA_IMAGES",
      "android.permission.READ_MEDIA_VIDEO",
      "android.permission.READ_MEDIA_AUDIO",
      "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
      "android.permission.READ_EXTERNAL_STORAGE",
      "android.permission.WRITE_EXTERNAL_STORAGE",
      // What nothing in the app uses. react-native-callkeep declares
      // the phone set, and it runs on iOS only (Android calls go through
      // anchat-ntfy, CallKeepService.android.ts); netinfo reads the carrier's name,
      // which needs none of them.
      "android.permission.CALL_PHONE",
      "android.permission.READ_PHONE_STATE",
      "android.permission.READ_PHONE_NUMBERS",
      // MANAGE_OWN_CALLS is not blocked: an answered or placed AnChat call is told to the
      // system's call stack as a self-managed call, so a phone call in progress is put on hold
      // (anchat-ntfy CallTelecom.kt). A normal permission, never asked for. The rest of the
      // phone set stays blocked.
      // The call's service is microphone|camera, deliberately not phoneCall
      // (CallMediaForegroundService.kt).
      "android.permission.FOREGROUND_SERVICE_PHONE_CALL",
      // The PiP overlay is drawn inside the app's own activity, never over others.
      "android.permission.SYSTEM_ALERT_WINDOW",
      // Google Play's install referrer (expo-application); nothing asks for it.
      "com.google.android.finsky.permission.BIND_GET_INSTALL_REFERRER_SERVICE",
      // The floor is API 34: biometrics go through BiometricPrompt (USE_BIOMETRIC).
      "android.permission.USE_FINGERPRINT",
    ],
  },
  web: {
    bundler: "metro",
    output: "static",
    favicon: "./assets/images/notification-icon.png",
  },
  plugins: [
    "expo-router",
    // Background playback: a voice memo goes on to its end with
    // the screen locked, on Android through expo-audio's media-playback service. No
    // background recording. The microphone text is ours, passed so the plugin keeps it.
    [
      "expo-audio",
      {
        microphonePermission: MICROPHONE_USAGE,
        recordAudioAndroid: true,
        enableBackgroundPlayback: true,
        enableBackgroundRecording: false,
      },
    ],
    // The Notification Service Extension that composes each alert push
    // from the notification directory. It copies the iOS minimum from the app target,
    // and expo-build-properties (below) sets that on the app target, so this stays
    // ABOVE it: a mod registered earlier runs later. See
    // plugins/withNotificationServiceExtension.js.
    "./plugins/withNotificationServiceExtension",
    // The app as a target of the system share sheet (photos, videos and
    // files and links from another app). A Share Extension on iOS (its App Group is the
    // notification directory's); the Android half is disabled here and is the
    // trampoline's, below. AFTER the
    // line above, so this one's Xcode mod runs first and the notification
    // extension's, which then places the embed phases of BOTH extensions, runs last
    // (a mod registered earlier runs later). See plugins/shareIntentConfig.js.
    ["expo-share-intent", shareIntentPluginProps(variant.id)],
    // The Android half of the share target. A no-UI trampoline activity
    // owns the share intent filters and forwards into the app's own task; MainActivity
    // has none (a filter there started a second instance in the sharer's task). See plugins/withShareTrampoline.js.
    "./plugins/withShareTrampoline",
    // The Android link target: a no-UI trampoline owns the VIEW filters of the app's
    // scheme and its https link host, holds the link in memory and brings the one
    // MainActivity forward; MainActivity has none (a filter there let a camera start a
    // second instance in its own task). See plugins/withLinkTrampoline.js.
    "./plugins/withLinkTrampoline",
    // Minimum-OS floors (safety cushion — no support below ~2-year-old OS).
    // iOS 18.0 / Android 14 (API 34). Dependency floors are far lower
    // (iOS 15.1 / API 24) so nothing breaks; this is a deliberate device-reach
    // trade. expo-build-properties is the single source of truth — native dirs
    // are regenerated from it on prebuild.
    [
      "expo-build-properties",
      {
        ios: { deploymentTarget: "18.0" },
        // 64-bit only: minSdk 34 has no 32-bit phones that matter, and the native
        // crypto core ships arm64-v8a and x86_64 (the emulator).
        // Without this React Native builds all four ABIs and the two the core
        // does not ship would start without it.
        android: { minSdkVersion: 34, buildArchs: ["arm64-v8a", "x86_64"] },
      },
    ],
    // No props: withSystemUI ignores them entirely (it just composes its four
    // sub-plugins, and every one of them reads `android.backgroundColor` /
    // `backgroundColor` off the config root). The `backgroundColor` that used to
    // sit here was dead config that read as if it were setting something. The
    // Android value lives in `android.backgroundColor` above.
    "expo-system-ui",
    [
      "expo-splash-screen",
      {
        // Its own file: the iOS tinted icon (white on black, read as grayscale)
        // is a different image and cannot double as the splash.
        image: "./assets/images/splash-icon.png",
        backgroundColor: "#000000",
        imageResizeMode: "contain",
      },
    ],
    "expo-web-browser",
    // THE source of the Android notification look. The plugin generates the
    // drawable `notification_icon` and the color `notification_icon_color`,
    // and every notification the app posts reads them — expo-notifications'
    // own and the native ntfy module's (modules/anchat-ntfy NotificationStyle).
    // There is no `android.notification` key in Expo's schema: config placed
    // there is silently ignored, which is how a grey accent survived here.
    // Push follows the channel: the Play build
    // links the FCM module, applies google-services with this variant's file and
    // declares no ntfy foreground service; the APK holds none of it and declares
    // nothing that could receive an FCM message. ABOVE expo-notifications on
    // purpose: a mod registered earlier runs later, and this one removes the FCM
    // meta-data that plugin writes. See plugins/withPushChannel.js.
    ["./plugins/withPushChannel", { googleServicesConfig: playGoogleServicesConfig() }],
    [
      "expo-notifications",
      {
        icon: "./assets/images/notification-icon.png",
        color: BRAND_TEAL,
      },
    ],
    "expo-secure-store",
    // The account database is SQLCipher. The plugin sets
    // `expo.sqlite.useSQLCipher` for Android (gradle.properties) and iOS
    // (Podfile.properties.json), and expo-sqlite then builds its vendored
    // SQLCipher amalgamation instead of plain SQLite. LocalDb keys every
    // connection (src/infrastructure/db/dbKey.ts) and refuses a build whose
    // SQLite is not SQLCipher (`db.cipher_missing`), so dropping this line fails
    // loudly at the first open instead of writing a plaintext database.
    ["expo-sqlite", { useSQLCipher: true }],
    "react-native-compressor",
    // react-native-capture-protection ships Android product flavors (base /
    // callbackTiramisu). This plugin injects the matching
    // `missingDimensionStrategy "...", "base"` into app/build.gradle — without it
    // Gradle can't resolve the variant and fails with a flavor-ambiguity error.
    ["react-native-capture-protection", { captureType: "base" }],
    // Injects PushKit + CallKit native bridging into AppDelegate.swift +
    // bridging header on every prebuild. Without this, iOS VoIP push
    // notifications cannot wake the app from killed state and CallKit
    // background incoming-call ring fails. See plugins/withPushKitAppDelegate.js
    // for context.
    "./plugins/withPushKitAppDelegate",
    // Excludes the iOS Documents directory (holds profiles/<id>/db.sqlite, the
    // SQLCipher database) from iCloud/iTunes backup. Pairs with android
    // allowBackup:false. Recovery is the mnemonic, so nothing that must survive a
    // restore is lost. See plugins/withExcludeDbFromBackup.js.
    "./plugins/withExcludeDbFromBackup",
    // Sets MainActivity launchMode to singleTop. Required so expo-image-picker
    // v17 (New Arch registerForActivityResult) does not throw "unregistered
    // ActivityResultLauncher" on Android — the singleTask default breaks it.
    // See plugins/withAndroidLaunchMode.js.
    "./plugins/withAndroidLaunchMode",
    // Suppresses the Android recents task snapshot, so chat content
    // never shows in the app switcher. Leaves in-app screenshots + the
    // per-screen protection untouched. The card's colour is currently left to
    // the theme while the card's colour is measured — see plugins/withRecentsPrivacy.js.
    "./plugins/withRecentsPrivacy",
    // MainActivity forwards onUserLeaveHint to React only when a React
    // delegate exists (the dev launcher's redirect delegate has none: NPE after an
    // app update restored the task). See plugins/withUserLeaveHintGuard.js.
    "./plugins/withUserLeaveHintGuard",
    // The keyboard learns nothing from what is typed in AnChat.
    // iOS refuses third-party keyboards (AppDelegate); Android registers the
    // private text input first, so every field asks the keyboard not to learn
    // and, unless dictation is allowed, not to show its microphone. See
    // plugins/withPrivateKeyboard.js and src/ui/PrivateTextInput.
    "./plugins/withPrivateKeyboard",
    // Every Android build is signed as scripts/android-keystore.mjs
    // chooses: the keystore it hands the build (the shared dev key, the APK's own
    // key or the Play upload key, its certificate checked first against the
    // config overlay), or — named, for a development build only — Expo's debug
    // keystore (`pnpm android:direct`). See plugins/withSigningKeystore.js.
    "./plugins/withSigningKeystore",
    // Xcode 27 refuses pods whose deployment target is below iOS 15
    // (RNSVG, SDWebImage, RNCAsyncStorage); every pod is raised to the app's
    // own target in the Podfile's post_install. See plugins/withPodsDeploymentTarget.js.
    "./plugins/withPodsDeploymentTarget",
    // The Android outgoing-call ringback loops only from the
    // `incallmanager_ringback` raw resource; this ships the iOS asset under that
    // name and fails the prebuild when the source is missing. See
    // plugins/withCallRingbackAsset.js.
    "./plugins/withCallRingbackAsset",
    // The channel in the native project (Info.plist / manifest), the
    // fixed channel-platform pairs, and the APK without Play Billing (expo-iap
    // excluded from autolinking for `direct`). See plugins/withChannel.js.
    "./plugins/withChannel",
    // The Expo SDK the native project was generated for (Info.plist / manifest), which
    // scripts/check-native-variant.mjs holds to the installed expo major: an old SDK's
    // ios/ or android/ is refused instead of built. See plugins/withExpoSdkStamp.js.
    "./plugins/withExpoSdkStamp",
    // No git commit in the release APK/AAB (AGP's vcsInfo), so the
    // public repository rebuilds it byte for byte. See plugins/withReproducibleBuild.js.
    "./plugins/withReproducibleBuild",
    // The Gradle daemon's memory: prebuild's 2 GB / 512 MB metaspace let a release
    // build's Android lint die out of memory. See plugins/withGradleMemory.js.
    "./plugins/withGradleMemory",
    // Store billing (StoreKit 2 / Play Billing 9) for the store
    // builds only. The APK gets neither the plugin nor the native module.
    // expo-iap 6 resolves the Android store at BUILD time (a task flavor, or a
    // connected Quest / Fire device on a debug build) unless it is pinned; the
    // Google Play build pins Play (`openiapStore=play` in gradle.properties).
    // iOS ignores the Android option.
    ...(ANCHAT_CHANNEL === "direct" ? [] : [["expo-iap", { android: { store: "play" } }]]),
  ],
  extra: {
    // Which app this build is, for the JS that runs in it (src/config/env.ts
    // APP_VARIANT): what only the development build shows — the tier switch
    // for testing — is gated on it, never on a guess.
    appVariant: APP_VARIANT,
    // Where this build is distributed (src/config/env.ts CHANNEL).
    anchatChannel: ANCHAT_CHANNEL,
    // The https host of group links (app-identity.json `link_host`), or null for
    // none: src/config/env.ts LINK_HOST, the links the app makes and opens.
    linkHost: identity.linkHost,
    // The page an update comes from, or null where the build has
    // none (the APK, the development app): src/config/env.ts STORE_PAGE. A
    // production App Store build without its App Store id throws here.
    storePage: storePageFor({
      variant: APP_VARIANT,
      channel: ANCHAT_CHANNEL,
      appStoreId: variant.appStoreId,
      androidPackage: variant.id,
    }),
    // The App Group the share extension writes to: the JS finds its container
    // by this name (src/features/share/shareFileOps.ts).
    shareAppGroup: notifyAppGroup,
    router: {},
  },
  experiments: {
    typedRoutes: true,
  },
};

module.exports = config;
