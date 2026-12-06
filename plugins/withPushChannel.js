// `expo/config-plugins`, not `@expo/config-plugins`: see plugins/withChannel.js.
const {
  withAndroidManifest,
  withAppBuildGradle,
  withDangerousMod,
  withProjectBuildGradle,
  withSettingsGradle,
} = require("expo/config-plugins");
const fs = require("fs");
const path = require("path");
const deployment = require("../scripts/deployment-config.cjs");

/**
 * Expo config plugin: push follows the channel the app was built for.
 *
 * - `play` (Google Play): FCM. The build links `modules-play/anchat-fcm`, the
 *   one place Firebase code lives, applies the `google-services` Gradle plugin
 *   with the variant's `google-services.json`, and does NOT declare the ntfy
 *   foreground service, its boot receiver, the `specialUse` foreground-service
 *   permission or the battery-optimization exemption (Play policy; and a second
 *   transport would deliver every wake twice).
 * - `direct` (the APK, GrapheneOS and anyone who wants no Google): ntfy only.
 *   None of the above is in the project: no FCM module on the search path, no
 *   `google-services` plugin, no `google-services.json`, and the FCM entries
 *   that the Firebase library expo-notifications depends on would merge into
 *   the manifest are removed, so the APK declares nothing that could receive an
 *   FCM message.
 * - `appstore` builds iOS only; nothing here applies to it.
 *
 * DEFAULT-DENY. The FCM module is not under `modules/` (which Expo links for
 * every build) but under `modules-play/`, a directory autolinking searches only
 * when this plugin writes it into settings.gradle for `play`. A project that
 * was never prebuilt for `play`, or prebuilt before this plugin existed, links
 * no Firebase module: forgetting this plugin gives a build without FCM, never an
 * APK with it. (An exclusion was not an option: see item 3 of plugins/withChannel.js.)
 *
 * Every function below is pure and is undone as well as done, so a project
 * prebuilt for one channel and prebuilt again for the other without `--clean`
 * ends as the second one. `tests/specs/push-channel-native.test.ts` runs them.
 *
 * Not done here, and said so: the Firebase LIBRARY of expo-notifications is
 * removed by patches/expo-notifications@57.0.25.patch, not by this plugin. The
 * patch makes `firebase-messaging` compileOnly and strips it from the module's
 * pom and Gradle module metadata, so no build gets it through expo-notifications;
 * the Play build gets it from modules-play/anchat-fcm alone. The classes of
 * expo-notifications that name Firebase types stay in every build and are never
 * loaded (their manifest entries are taken out below).
 * scripts/push-channel-apk-check.mjs proves on a built APK that none is there.
 */

const { USE_EXPO_MODULES, channelOf } = require("./withChannel");

/** Where the Play-only native modules live, as settings.gradle (in android/) sees it. */
const PLAY_MODULES_DIR = "modules-play";
const SEARCH_PATHS_ASSIGNMENT = "expoAutolinking.searchPaths =";
const SEARCH_PATHS_LINE = `${SEARCH_PATHS_ASSIGNMENT} ["../${PLAY_MODULES_DIR}"]`;

/**
 * The version Expo's own config plugins apply for `android.googleServicesFile`
 * (@expo/config-plugins 57, build/android/GoogleServices.js `googleServicesVersion`),
 * so it is the one this SDK's Gradle setup is known to take. Read that file again
 * at the next SDK.
 */
const GOOGLE_SERVICES_CLASSPATH = "com.google.gms:google-services";
const GOOGLE_SERVICES_VERSION = "4.4.4";
const GOOGLE_SERVICES_CLASSPATH_LINE = `    classpath('${GOOGLE_SERVICES_CLASSPATH}:${GOOGLE_SERVICES_VERSION}')`;
/** The line of Expo's template the classpath goes after: buildscript's own dependencies. */
const CLASSPATH_ANCHOR = "classpath('com.android.tools.build:gradle')";
const GOOGLE_SERVICES_PLUGIN = "com.google.gms.google-services";
const APPLY_PLUGIN_LINE = `apply plugin: '${GOOGLE_SERVICES_PLUGIN}'`;
const GOOGLE_SERVICES_TARGET = path.join("app", "google-services.json");

const TOOLS_NS = "http://schemas.android.com/tools";

/**
 * What the Play build takes OUT of its merged manifest: the ntfy transport,
 * declared by modules/anchat-ntfy for the APK. `[element, android:name]`.
 * RECEIVE_BOOT_COMPLETED and FOREGROUND_SERVICE stay: the scheduled reminders
 * and the call-media service need them in every build.
 */
const PLAY_REMOVES = [
  ["uses-permission", "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"],
  ["uses-permission", "android.permission.FOREGROUND_SERVICE_SPECIAL_USE"],
  ["service", "expo.modules.anchatntfy.NtfyForegroundService"],
  ["receiver", "expo.modules.anchatntfy.BootReceiver"],
];

/**
 * What the APK takes out: every FCM entry that expo-notifications and the
 * `firebase-messaging` library it depends on declare (their AndroidManifest.xml,
 * firebase-messaging 24.0.1; 25.0.1 declares the same, SDK 57). Without them nothing in the APK can be handed an
 * FCM message, registered for one, or initialise Firebase at start.
 */
const DIRECT_REMOVES = [
  ["uses-permission", "com.google.android.c2dm.permission.RECEIVE"],
  ["service", "expo.modules.notifications.service.ExpoFirebaseMessagingService"],
  ["service", "com.google.firebase.messaging.FirebaseMessagingService"],
  ["receiver", "com.google.firebase.iid.FirebaseInstanceIdReceiver"],
  ["provider", "com.google.firebase.provider.FirebaseInitProvider"],
  // Firebase's own registry of its components (messaging, installations, its
  // telemetry transport), read only when a FirebaseApp is initialised, which
  // the APK never does. (ML Kit's own registry, MlKitComponentDiscoveryService,
  // is not in the APK either: expo-camera's scanner dependencies are excluded
  // from the APK's build, plugins/withChannel.js.)
  ["service", "com.google.firebase.components.ComponentDiscoveryService"],
];

/**
 * The application meta-data the expo-notifications plugin writes for FCM's own
 * notifications (the icon and colour of a `notification` message). The app sends
 * data messages only and composes every notification itself; the APK carries no
 * entry named for Firebase.
 */
const FCM_META_PREFIX = "com.google.firebase.messaging.";

const removesFor = channel =>
  channel === "play" ? PLAY_REMOVES : channel === "direct" ? DIRECT_REMOVES : [];

/** settings.gradle with the Play-only modules on the autolinking search path, or not. Pure. */
function settingsGradleFor(contents, channel) {
  const without = contents
    .split("\n")
    .filter(line => !line.trim().startsWith(SEARCH_PATHS_ASSIGNMENT))
    .join("\n");
  if (channel !== "play") return without;
  if (!without.includes(USE_EXPO_MODULES)) {
    throw new Error(
      `withPushChannel: settings.gradle has no ${USE_EXPO_MODULES} to put the search path before`,
    );
  }
  return without.replace(USE_EXPO_MODULES, `${SEARCH_PATHS_LINE}\n${USE_EXPO_MODULES}`);
}

/** The root build.gradle with the google-services classpath, or without it. Pure. */
function projectBuildGradleFor(contents, channel) {
  const without = contents
    .split("\n")
    .filter(line => !line.includes(GOOGLE_SERVICES_CLASSPATH))
    .join("\n");
  if (channel !== "play") return without;
  if (!without.includes(CLASSPATH_ANCHOR)) {
    throw new Error(
      `withPushChannel: android/build.gradle has no ${CLASSPATH_ANCHOR} to put the google-services classpath after`,
    );
  }
  return without.replace(
    CLASSPATH_ANCHOR,
    `${CLASSPATH_ANCHOR}\n${GOOGLE_SERVICES_CLASSPATH_LINE}`,
  );
}

/** app/build.gradle with the google-services plugin applied, or not. Pure. */
function appBuildGradleFor(contents, channel) {
  const without = contents
    .split("\n")
    .filter(line => !line.includes(GOOGLE_SERVICES_PLUGIN))
    .join("\n");
  if (channel !== "play") return without;
  return `${without.replace(/\n*$/, "")}\n\n${APPLY_PLUGIN_LINE}\n`;
}

const isRemoval = entry => entry && entry.$ && entry.$["tools:node"] === "remove";
const nameOf = entry => entry && entry.$ && entry.$["android:name"];

/**
 * The app's AndroidManifest (the parsed object Expo hands a manifest mod) for
 * `channel`: the other channel's transport removed from the merged manifest
 * (`tools:node="remove"`, which the manifest merger applies to what the
 * libraries declare), and for the APK no FCM meta-data. Pure: returns the same
 * object, changed. Removals this plugin wrote for another channel are dropped
 * first.
 */
function manifestFor(manifest, channel) {
  const root = manifest.manifest;
  const app = root.application && root.application[0];
  if (!app) throw new Error("withPushChannel: the manifest has no <application>");
  const ours = new Set([...PLAY_REMOVES, ...DIRECT_REMOVES].map(([el, name]) => `${el} ${name}`));
  const holderOf = element => (element === "uses-permission" ? root : app);
  for (const element of ["uses-permission", "service", "receiver", "provider"]) {
    const holder = holderOf(element);
    if (!holder[element]) continue;
    holder[element] = holder[element].filter(
      entry => !(isRemoval(entry) && ours.has(`${element} ${nameOf(entry)}`)),
    );
  }
  const removes = removesFor(channel);
  for (const [element, name] of removes) {
    const holder = holderOf(element);
    const declared = (holder[element] ?? []).find(entry => nameOf(entry) === name);
    if (declared) {
      // The app's own manifest declares what this channel must not have: a
      // removal beside it is a merge error, and dropping it quietly would hide
      // whoever added it.
      throw new Error(
        `withPushChannel: the app manifest itself declares <${element} android:name="${name}">, which the ${channel} build removes`,
      );
    }
    holder[element] = [
      ...(holder[element] ?? []),
      { $: { "android:name": name, "tools:node": "remove" } },
    ];
  }
  if (removes.length > 0 && !root.$["xmlns:tools"]) root.$["xmlns:tools"] = TOOLS_NS;
  if (channel === "direct" && app["meta-data"]) {
    app["meta-data"] = app["meta-data"].filter(
      entry => !String(nameOf(entry) ?? "").startsWith(FCM_META_PREFIX),
    );
  }
  return manifest;
}

/**
 * Refuses a `google-services.json` that is not this app's: the Gradle plugin
 * would fail much later with "No matching client found", or worse, a file of the
 * other variant's Firebase project would register this build's tokens there.
 */
function assertGoogleServicesFor(json, packageName, file) {
  const clients = Array.isArray(json && json.client) ? json.client : [];
  const packages = clients.map(
    c => c && c.client_info && c.client_info.android_client_info.package_name,
  );
  if (!packages.includes(packageName)) {
    throw new Error(
      `withPushChannel: ${file} has no client for ${packageName} (it names ${JSON.stringify(packages)})`,
    );
  }
}

function withGoogleServicesFile(config, channel, googleServicesConfig) {
  return withDangerousMod(config, [
    "android",
    cfg => {
      const target = path.join(cfg.modRequest.platformProjectRoot, GOOGLE_SERVICES_TARGET);
      if (channel !== "play") {
        // A project prebuilt for Play before: the APK carries no Firebase config.
        fs.rmSync(target, { force: true });
        return cfg;
      }
      if (!googleServicesConfig) {
        throw new Error(
          "withPushChannel: the play build needs `googleServicesConfig` (app.config.js VARIANTS)",
        );
      }
      // By the overlay's name, never a path: the props are embedded in the app.
      const source = deployment.configPath(googleServicesConfig);
      const googleServicesFile = path.basename(source);
      if (!fs.existsSync(source)) {
        throw new Error(
          `withPushChannel: ${source} is missing: the play build takes the variant's Firebase ` +
            "config from the config overlay (ANCHAT_CONFIG_DIR, docs/run-your-own.md)",
        );
      }
      const json = JSON.parse(fs.readFileSync(source, "utf8"));
      assertGoogleServicesFor(json, cfg.android && cfg.android.package, googleServicesFile);
      fs.copyFileSync(source, target);
      return cfg;
    },
  ]);
}

module.exports = function withPushChannel(config, props = {}) {
  const channel = channelOf(config);
  // iOS (`appstore`) has no Android project: withChannel already refuses the pair.
  config = withSettingsGradle(config, cfg => {
    cfg.modResults.contents = settingsGradleFor(cfg.modResults.contents, channel);
    return cfg;
  });
  config = withProjectBuildGradle(config, cfg => {
    cfg.modResults.contents = projectBuildGradleFor(cfg.modResults.contents, channel);
    return cfg;
  });
  config = withAppBuildGradle(config, cfg => {
    cfg.modResults.contents = appBuildGradleFor(cfg.modResults.contents, channel);
    return cfg;
  });
  config = withAndroidManifest(config, cfg => {
    cfg.modResults = manifestFor(cfg.modResults, channel);
    return cfg;
  });
  return withGoogleServicesFile(config, channel, props.googleServicesConfig);
};
module.exports.settingsGradleFor = settingsGradleFor;
module.exports.projectBuildGradleFor = projectBuildGradleFor;
module.exports.appBuildGradleFor = appBuildGradleFor;
module.exports.manifestFor = manifestFor;
module.exports.assertGoogleServicesFor = assertGoogleServicesFor;
module.exports.PLAY_REMOVES = PLAY_REMOVES;
module.exports.DIRECT_REMOVES = DIRECT_REMOVES;
module.exports.PLAY_MODULES_DIR = PLAY_MODULES_DIR;
module.exports.SEARCH_PATHS_LINE = SEARCH_PATHS_LINE;
module.exports.APPLY_PLUGIN_LINE = APPLY_PLUGIN_LINE;
module.exports.GOOGLE_SERVICES_CLASSPATH_LINE = GOOGLE_SERVICES_CLASSPATH_LINE;
