// Use `expo/config-plugins` (direct dep re-export), not standalone
// `@expo/config-plugins` — under pnpm the latter isn't resolvable from /plugins/
// when gradle's createExpoConfig loads this outside the expo-CLI resolver.
const {
  withAndroidManifest,
  withAppBuildGradle,
  withGradleProperties,
  withInfoPlist,
  withSettingsGradle,
} = require("expo/config-plugins");

/**
 * Expo config plugin: the build's
 * distribution channel in the native project, and the APK without the store
 * billing library.
 *
 * 1. The channel is written where the native project can be read for it: the
 *    Info.plist key `AnChatChannel` and the Android manifest meta-data
 *    `io.anchat.channel`. `scripts/check-native-variant.mjs` reads them and
 *    refuses to build a project prebuilt for another channel, as it already does
 *    for another variant: `expo run:*` never re-prebuilds by itself.
 * 2. The pairs are fixed: `appstore` builds iOS only; `play` and `direct` build
 *    Android only. A prebuild of any other pair fails here, before anything is
 *    generated for it.
 * 3. The APK (`direct`, GrapheneOS and direct download) carries no Google Play
 *    Billing: expo-iap is excluded from Expo autolinking in `settings.gradle`
 *    (`expoAutolinking.exclude`, which the settings plugin also hands to the
 *    package-list generation), so neither its classes nor its
 *    `com.android.vending.BILLING` permission reach the APK. Its JavaScript is
 *    already absent: Metro cannot resolve `src/channels/store/` for `direct`.
 *    `scripts/channel-check.mjs --artifact` proves both on the built APK.
 *    The exclusion names ONE package. Under expo-modules-autolinking 3.0.20 it
 *    had to: AutolinkingCommandBuilder.option joined the list with spaces into a
 *    single argument, so a list of two matched nothing and BOTH packages were
 *    linked (run by hand). 57.0.18 emits one `--exclude` per name, so
 *    the refusal of a second name in `settingsGradleFor` is now caution, kept
 *    until a list of two is run and proved. The Play build's
 *    push transport is therefore kept out of the APK the other way round, by
 *    never being on the APK's search path (plugins/withPushChannel.js).
 *    The APK also takes no Google scanner. expo-camera, which stays linked (the
 *    store builds scan with it), declares ML Kit's barcode scanner and Google
 *    Play Services' code scanner as dependencies, ~3,100 classes of
 *    `com.google.android.gms` plus ML Kit and the telemetry transport. The QR
 *    scanner of the APK is its own (modules/anchat-qr: CameraX + ZXing, reached
 *    through `@channel/qr`), so the app's configurations exclude those groups
 *    (`directNoGoogleBlock`): the app build never resolves them, whatever
 *    library brings them. expo-camera's own classes stay in the APK and are
 *    never asked to scan: its module answers "ML Kit unavailable" when
 *    the classes are not there (CameraUtils.isMLKitAvailable, written for
 *    devices without Google Play Services). The exclusion is the app's Gradle,
 *    not autolinking's, because autolinking can exclude ONE name (see above) and
 *    that name is expo-iap. The same block keeps out expo-application's Install
 *    Referrer client (`DIRECT_EXCLUDED_GROUPS`). `scripts/check-native-variant.mjs`
 *    refuses a project prebuilt without the block; `scripts/push-channel-apk-check.mjs`
 *    proves it on the built APK.
 * 3a. No Android build, Play or APK, carries react-native-compressor's MP3
 *    encoder and decoder (`NO_MP3_MODULES`, a block of its own in
 *    app/build.gradle); the same APK check proves it for both channels.
 * 4. The channel written in (1) is what the app reads at startup to refuse a JS
 *    bundle of another channel (`modules/anchat-build-channel`,
 *    `src/infrastructure/buildChannel/`): a Metro of the wrong channel feeding a
 *    build is a crash with the command that fixes it, never a store build
 *    showing the APK's payment words.
 * 5. Each channel has its own Metro port (`METRO_PORTS`, the same as the
 *    `start*` scripts in package.json): the Android build bakes it as its default
 *    dev server port (`reactNativeDevServerPort` in gradle.properties, which the
 *    React Native gradle plugin turns into the `react_native_dev_server_port`
 *    resource the dev launcher falls back to). The iOS build does not bake one:
 *    the dev launcher opens the URL `expo run:ios --port 8082` hands it (then the
 *    last one it opened). (Under React Native 0.81 the port was compiled into the
 *    prebuilt React-Core; the SDK 57 Info.plist carries
 *    `RCTMetroPort = $(RCT_METRO_PORT)`, so it could be set per build now, unused.)
 */

const CHANNELS = ["appstore", "play", "direct"];
const ANDROID_META = "io.anchat.channel";
/** What the APK never links: Play Billing. ONE name (see 3 above). */
const DIRECT_EXCLUDES = ["expo-iap"];
const EXCLUDE_ASSIGNMENT = "expoAutolinking.exclude =";
const USE_EXPO_MODULES = "expoAutolinking.useExpoModules()";
/**
 * What the APK's dependency graph must never hold (the groups
 * scripts/push-channel-scan.cjs judges the built APK for): Google Play Services,
 * ML Kit, the telemetry transport both pull, Firebase, and Google Play's Install
 * Referrer library.
 *
 * The Install Referrer library is expo-application's dependency, used by its
 * `getInstallReferrerAsync` alone, which the app never calls. expo-application
 * stays linked (the app reads its id, name and version constants) and compiles
 * against the library as before: an exclusion in the app's configurations does
 * not touch a library project's own compile classpath (as with expo-camera and
 * ML Kit). Its module names the Install Referrer types only inside that one
 * function, so nothing else of it needs them to load or run.
 */
const DIRECT_EXCLUDED_GROUPS = [
  "com.google.android.gms",
  "com.google.mlkit",
  "com.google.android.datatransport",
  "com.google.firebase",
  "com.android.installreferrer",
];
const DIRECT_GRADLE_BEGIN = "// ANCHAT-DIRECT-NO-GOOGLE-BEGIN";
const DIRECT_GRADLE_END = "// ANCHAT-DIRECT-NO-GOOGLE-END";
/**
 * What no Android build holds: react-native-compressor's MP3 encoder (LAME, a
 * native library, through TAndroidLame) and MP3 decoder (JLayer). Both serve its
 * `Audio.compress` alone; the app uses its `Video` only
 * (src/data/attachments/AttachmentManager.ts). The library compiles against
 * them as before (its own compile classpath), and its classes name them only in
 * `Audio/AudioCompressor.kt`, which nothing but `Audio.compress` reaches. The
 * packaging exclusion keeps LAME's `.so` out even if another path brings it.
 * scripts/push-channel-scan.cjs judges the built APK of both channels for them.
 */
const NO_MP3_MODULES = [
  { group: "com.github.kaushik-naik", module: "TAndroidLame" },
  { group: "javazoom", module: "jlayer" },
];
const NO_MP3_NATIVE_LIBS = ["lib/*/libandroidlame.so"];
const NO_MP3_GRADLE_BEGIN = "// ANCHAT-NO-MP3-BEGIN";
const NO_MP3_GRADLE_END = "// ANCHAT-NO-MP3-END";
/** One Metro per channel, so two can run side by side (package.json `start*`). */
const METRO_PORTS = { direct: 8081, appstore: 8082, play: 8083 };
const DEV_SERVER_PORT_KEY = "reactNativeDevServerPort";

function channelOf(config) {
  const channel = config.extra && config.extra.anchatChannel;
  if (!CHANNELS.includes(channel)) {
    throw new Error(`withChannel: extra.anchatChannel is ${JSON.stringify(channel)}`);
  }
  return channel;
}

/**
 * settings.gradle with the store-only modules excluded from autolinking, or not,
 * for `channel`. Pure. Any exclusion a previous prebuild wrote is dropped first
 * (this plugin is the only writer of that line), so a project prebuilt with an
 * older list is put right.
 */
function settingsGradleFor(contents, channel, excludes = DIRECT_EXCLUDES) {
  if (excludes.length !== 1) {
    throw new Error(
      `withChannel: expoAutolinking.exclude must name exactly one package (got ${JSON.stringify(excludes)}): Expo passes a longer list as one argument and excludes nothing`,
    );
  }
  const excludeLine = `${EXCLUDE_ASSIGNMENT} ["${excludes[0]}"]`;
  const without = contents
    .split("\n")
    .filter(line => !line.trim().startsWith(EXCLUDE_ASSIGNMENT))
    .join("\n");
  if (channel !== "direct") return without;
  if (!without.includes(USE_EXPO_MODULES)) {
    throw new Error(
      `withChannel: settings.gradle has no ${USE_EXPO_MODULES} to exclude ${excludes[0]} from`,
    );
  }
  return without.replace(USE_EXPO_MODULES, `${excludeLine}\n${USE_EXPO_MODULES}`);
}

/** The block the APK's app/build.gradle carries, markers included. Pure. */
function directNoGoogleBlock() {
  return [
    DIRECT_GRADLE_BEGIN,
    "// The APK holds no Google code (plugins/withChannel.js):",
    "// expo-camera's ML Kit scanner, Play Services code scanner and",
    "// expo-application's Install Referrer client are not resolved.",
    "configurations.configureEach {",
    ...DIRECT_EXCLUDED_GROUPS.map(group => `    exclude group: '${group}'`),
    "}",
    DIRECT_GRADLE_END,
  ].join("\n");
}

/** The block every Android build's app/build.gradle carries, markers included. Pure. */
function noMp3Block() {
  const libs = NO_MP3_NATIVE_LIBS.map(lib => `'${lib}'`).join(", ");
  return [
    NO_MP3_GRADLE_BEGIN,
    "// No MP3 encoder or decoder in any Android build (plugins/withChannel.js):",
    "// react-native-compressor's Audio.compress needs them; the app compresses video only.",
    "configurations.configureEach {",
    ...NO_MP3_MODULES.map(m => `    exclude group: '${m.group}', module: '${m.module}'`),
    "}",
    "android {",
    "    packaging {",
    "        jniLibs {",
    `            excludes += [${libs}]`,
    "        }",
    "    }",
    "}",
    NO_MP3_GRADLE_END,
  ].join("\n");
}

/** `contents` without the block between `begin` and `end`, markers included. Pure. */
function withoutBlock(contents, begin, end) {
  const lines = contents.split("\n");
  const from = lines.findIndex(line => line.trim() === begin);
  const to = lines.findIndex(line => line.trim() === end);
  if (from !== -1 && to === -1) {
    throw new Error(`withChannel: app/build.gradle has ${begin} but no end marker`);
  }
  if (from === -1) return contents;
  // What the block leaves behind is its separating blank line: trimmed, so
  // writing and undoing it returns the file it was.
  return [...lines.slice(0, from), ...lines.slice(to + 1)].join("\n").replace(/\n*$/, "\n");
}

/**
 * app/build.gradle with the blocks `channel` takes: every Android build the
 * no-MP3 block, the APK the no-Google block as well. Pure. Blocks a previous
 * prebuild wrote are dropped first (this plugin is their only writer), so a
 * project prebuilt for `direct` and then for another channel without `--clean`
 * ends as the second one.
 */
function appBuildGradleFor(contents, channel) {
  const without = withoutBlock(
    withoutBlock(contents, DIRECT_GRADLE_BEGIN, DIRECT_GRADLE_END),
    NO_MP3_GRADLE_BEGIN,
    NO_MP3_GRADLE_END,
  );
  if (channel !== "direct" && channel !== "play") return without;
  const blocks = channel === "direct" ? [noMp3Block(), directNoGoogleBlock()] : [noMp3Block()];
  return `${without.replace(/\n*$/, "")}\n\n${blocks.join("\n\n")}\n`;
}

/**
 * What the APK's manifest leaves out (held by
 * `push-channel-apk-check`): declarations of Google code that two libraries
 * write into their own manifests whether the code is there or not — expo-camera
 * names ML Kit's barcode model, expo-image-picker a Play Services module
 * service (its photo picker's backport). The code itself is not resolved
 * (`directNoGoogleBlock`); a declaration of it is still a name of Google in the
 * APK, so the merger is told to remove it.
 */
const DIRECT_REMOVED_META = ["com.google.mlkit.vision.DEPENDENCIES"];
const DIRECT_REMOVED_SERVICES = ["com.google.android.gms.metadata.ModuleDependencies"];
const TOOLS_NS = "http://schemas.android.com/tools";
/** Removed from every Android build, whatever the channel. */
const REMOVED_SERVICES = ["com.oney.WebRTCModule.MediaProjectionService"];

/**
 * The manifest (expo's parsed object) with the APK's removals, or without them,
 * for `channel`. Pure apart from the object it is handed. Removals a previous
 * prebuild wrote are dropped first (this plugin is their only writer).
 */
function manifestFor(manifest, channel) {
  const app = manifest.application[0];
  const isRemoval = names => entry =>
    entry.$?.["tools:node"] === "remove" && names.includes(entry.$["android:name"]);
  app["meta-data"] = (app["meta-data"] ?? []).filter(m => !isRemoval(DIRECT_REMOVED_META)(m));
  app.service = (app.service ?? []).filter(
    s => !isRemoval([...DIRECT_REMOVED_SERVICES, ...REMOVED_SERVICES])(s),
  );
  manifest.$ = { ...manifest.$, "xmlns:tools": TOOLS_NS };
  // Every Android build: react-native-webrtc's screen-share service, for a
  // screen share the app does not have.
  for (const name of REMOVED_SERVICES) {
    app.service.push({ $: { "android:name": name, "tools:node": "remove" } });
  }
  if (channel !== "direct") return manifest;
  for (const name of DIRECT_REMOVED_META) {
    app["meta-data"].push({ $: { "android:name": name, "tools:node": "remove" } });
  }
  for (const name of DIRECT_REMOVED_SERVICES) {
    app.service.push({ $: { "android:name": name, "tools:node": "remove" } });
  }
  return manifest;
}

/** gradle.properties (expo's item list) with the channel's Metro port as the default dev server port. Pure. */
function gradlePropertiesFor(items, channel) {
  const port = METRO_PORTS[channel];
  if (!port) throw new Error(`withChannel: no Metro port for ${JSON.stringify(channel)}`);
  const without = items.filter(
    item => !(item.type === "property" && item.key === DEV_SERVER_PORT_KEY),
  );
  return [...without, { type: "property", key: DEV_SERVER_PORT_KEY, value: String(port) }];
}

function withChannelIos(config, channel) {
  return withInfoPlist(config, cfg => {
    if (channel !== "appstore") {
      throw new Error(
        `ANCHAT_CHANNEL=${channel} cannot build iOS: the iOS app is the App Store build (ANCHAT_CHANNEL=appstore).`,
      );
    }
    cfg.modResults.AnChatChannel = channel;
    return cfg;
  });
}

function withChannelAndroid(config, channel) {
  config = withAndroidManifest(config, cfg => {
    if (channel === "appstore") {
      throw new Error(
        "ANCHAT_CHANNEL=appstore cannot build Android: use play (Google Play) or direct (the APK).",
      );
    }
    const app = cfg.modResults.manifest.application[0];
    const meta = (app["meta-data"] ?? []).filter(m => m.$["android:name"] !== ANDROID_META);
    meta.push({ $: { "android:name": ANDROID_META, "android:value": channel } });
    app["meta-data"] = meta;
    cfg.modResults.manifest = manifestFor(cfg.modResults.manifest, channel);
    return cfg;
  });
  config = withGradleProperties(config, cfg => {
    cfg.modResults = gradlePropertiesFor(cfg.modResults, channel);
    return cfg;
  });
  config = withAppBuildGradle(config, cfg => {
    cfg.modResults.contents = appBuildGradleFor(cfg.modResults.contents, channel);
    return cfg;
  });
  return withSettingsGradle(config, cfg => {
    cfg.modResults.contents = settingsGradleFor(cfg.modResults.contents, channel);
    return cfg;
  });
}

module.exports = function withChannel(config) {
  const channel = channelOf(config);
  return withChannelAndroid(withChannelIos(config, channel), channel);
};
module.exports.settingsGradleFor = settingsGradleFor;
module.exports.gradlePropertiesFor = gradlePropertiesFor;
module.exports.appBuildGradleFor = appBuildGradleFor;
module.exports.directNoGoogleBlock = directNoGoogleBlock;
module.exports.noMp3Block = noMp3Block;
module.exports.NO_MP3_MODULES = NO_MP3_MODULES;
module.exports.NO_MP3_NATIVE_LIBS = NO_MP3_NATIVE_LIBS;
module.exports.NO_MP3_GRADLE_BEGIN = NO_MP3_GRADLE_BEGIN;
module.exports.NO_MP3_GRADLE_END = NO_MP3_GRADLE_END;
module.exports.manifestFor = manifestFor;
module.exports.DIRECT_EXCLUDED_GROUPS = DIRECT_EXCLUDED_GROUPS;
module.exports.DIRECT_GRADLE_BEGIN = DIRECT_GRADLE_BEGIN;
module.exports.DIRECT_GRADLE_END = DIRECT_GRADLE_END;
module.exports.METRO_PORTS = METRO_PORTS;
module.exports.ANDROID_META = ANDROID_META;
module.exports.channelOf = channelOf;
module.exports.USE_EXPO_MODULES = USE_EXPO_MODULES;
