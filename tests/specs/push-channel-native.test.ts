/**
 * Push follows the channel, natively:
 *
 *   - `direct` (the APK): ntfy only. The project links no FCM module, applies no
 *     google-services plugin, holds no google-services.json, and its manifest
 *     takes out every entry that could receive an FCM message.
 *   - `play`: FCM. The project links `modules-play/anchat-fcm`, applies
 *     google-services with the variant's file, and its manifest takes out the
 *     ntfy foreground service, its boot receiver, the specialUse permission and
 *     the battery exemption.
 *   - one dispatch for both transports: neither the composer nor the
 *     notifications read the ntfy service any more.
 *
 * The config plugin's functions run here for real on prebuild-shaped inputs;
 * Kotlin cannot run under Node and is held at the source. What a BUILT APK
 * holds is scripts/push-channel-apk-check.mjs (push-channel-check.test.ts).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withPlugins } = require(require.resolve("expo/config-plugins", { paths: [ROOT] }));

type Entry = { $: Record<string, string> };
interface Manifest {
  manifest: {
    $: Record<string, string>;
    "uses-permission"?: Entry[];
    application: (Record<string, Entry[] | Record<string, string>> & {
      $: Record<string, string>;
    })[];
  };
}

// eslint-disable-next-line @typescript-eslint/no-require-imports -- a config plugin is CommonJS
const withPushChannel = require("../../plugins/withPushChannel.js") as {
  (
    config: unknown,
    props?: { googleServicesConfig?: string },
  ): {
    mods: { android: { manifest(input: unknown): Promise<{ modResults: Manifest }> } };
  };
  settingsGradleFor(contents: string, channel: string): string;
  projectBuildGradleFor(contents: string, channel: string): string;
  appBuildGradleFor(contents: string, channel: string): string;
  manifestFor(manifest: Manifest, channel: string): Manifest;
  assertGoogleServicesFor(json: unknown, packageName: string, file: string): void;
  PLAY_REMOVES: [string, string][];
  DIRECT_REMOVES: [string, string][];
  PLAY_MODULES_DIR: string;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a config plugin is CommonJS
const withChannel = require("../../plugins/withChannel.js") as {
  settingsGradleFor(contents: string, channel: string, excludes?: string[]): string;
};

const SETTINGS = [
  "plugins {",
  '  id("com.facebook.react.settings")',
  '  id("expo-autolinking-settings")',
  "}",
  "expoAutolinking.useExpoModules()",
  "",
  "include ':app'",
  "",
].join("\n");

const PROJECT_GRADLE = [
  "buildscript {",
  "  repositories {",
  "    google()",
  "    mavenCentral()",
  "  }",
  "  dependencies {",
  "    classpath('com.android.tools.build:gradle')",
  "    classpath('com.facebook.react:react-native-gradle-plugin')",
  "    classpath('org.jetbrains.kotlin:kotlin-gradle-plugin')",
  "  }",
  "}",
  "",
  'apply plugin: "expo-root-project"',
  "",
].join("\n");

const APP_GRADLE = [
  'apply plugin: "com.android.application"',
  'apply plugin: "org.jetbrains.kotlin.android"',
  'apply plugin: "com.facebook.react"',
  "",
  "android {",
  "}",
  "",
  "dependencies {",
  '    implementation("com.facebook.react:react-android")',
  "}",
  "",
].join("\n");

/** The app manifest as a prebuild leaves it before this plugin: expo-notifications' FCM meta-data included. */
function appManifest(): Manifest {
  return {
    manifest: {
      $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
      "uses-permission": [{ $: { "android:name": "android.permission.INTERNET" } }],
      application: [
        {
          $: { "android:name": ".MainApplication" },
          "meta-data": [
            { $: { "android:name": "io.anchat.channel", "android:value": "direct" } },
            {
              $: {
                "android:name": "com.google.firebase.messaging.default_notification_color",
                "android:resource": "@color/notification_icon_color",
              },
            },
            {
              $: {
                "android:name": "com.google.firebase.messaging.default_notification_icon",
                "android:resource": "@drawable/notification_icon",
              },
            },
          ],
          activity: [{ $: { "android:name": ".MainActivity" } }],
        },
      ],
    },
  };
}

/** `element android:name` of every `tools:node="remove"` in a manifest. */
function removals(m: Manifest): string[] {
  const app = m.manifest.application[0];
  const out: string[] = [];
  for (const [holder, elements] of [
    [m.manifest, ["uses-permission"]],
    [app, ["service", "receiver", "provider"]],
  ] as const) {
    for (const element of elements) {
      const entries = (holder as Record<string, unknown>)[element] as Entry[] | undefined;
      for (const e of entries ?? []) {
        if (e.$["tools:node"] === "remove") out.push(`${element} ${e.$["android:name"]}`);
      }
    }
  }
  return out;
}

const NTFY_SERVICE = "service expo.modules.anchatntfy.NtfyForegroundService";
const NTFY_BOOT = "receiver expo.modules.anchatntfy.BootReceiver";
const BATTERY = "uses-permission android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS";
const SPECIAL_USE = "uses-permission android.permission.FOREGROUND_SERVICE_SPECIAL_USE";

describe("the direct project holds nothing of FCM", () => {
  it("links no Play-only module: nothing is added to the autolinking search path", () => {
    // MUTATION: the search path written for every channel - the APK links the Firebase module.
    expect(withPushChannel.settingsGradleFor(SETTINGS, "direct")).toBe(SETTINGS);
    expect(withPushChannel.settingsGradleFor(SETTINGS, "direct")).not.toMatch(
      /searchPaths|modules-play/,
    );
  });

  it("applies no google-services plugin and no classpath for it", () => {
    // MUTATION: the plugin applied for every channel - the APK is built with Firebase's configuration.
    expect(withPushChannel.projectBuildGradleFor(PROJECT_GRADLE, "direct")).toBe(PROJECT_GRADLE);
    expect(withPushChannel.appBuildGradleFor(APP_GRADLE, "direct")).toBe(APP_GRADLE);
    for (const out of [
      withPushChannel.projectBuildGradleFor(PROJECT_GRADLE, "direct"),
      withPushChannel.appBuildGradleFor(APP_GRADLE, "direct"),
    ]) {
      expect(out).not.toMatch(/google-services|com\.google\.gms/);
    }
  });

  it("a project prebuilt for Play before is put back, in every file", () => {
    const play = {
      settings: withPushChannel.settingsGradleFor(SETTINGS, "play"),
      project: withPushChannel.projectBuildGradleFor(PROJECT_GRADLE, "play"),
      app: withPushChannel.appBuildGradleFor(APP_GRADLE, "play"),
    };
    // MUTATION: the direct branch returning its input - a prebuild without --clean ships Play's Firebase in the APK.
    expect(withPushChannel.settingsGradleFor(play.settings, "direct")).toBe(SETTINGS);
    expect(withPushChannel.projectBuildGradleFor(play.project, "direct")).toBe(PROJECT_GRADLE);
    expect(withPushChannel.appBuildGradleFor(play.app, "direct").trim()).toBe(APP_GRADLE.trim());
    const manifest = withPushChannel.manifestFor(
      withPushChannel.manifestFor(appManifest(), "play"),
      "direct",
    );
    expect(removals(manifest)).not.toEqual(expect.arrayContaining([NTFY_SERVICE]));
    expect(removals(manifest)).not.toEqual(expect.arrayContaining([BATTERY]));
  });

  it("its manifest declares no Firebase service, receiver, provider, permission or meta-data", () => {
    const manifest = withPushChannel.manifestFor(appManifest(), "direct");
    // MUTATION: DIRECT_REMOVES emptied - the APK's merged manifest can be handed an FCM message.
    expect(removals(manifest)).toEqual([
      "uses-permission com.google.android.c2dm.permission.RECEIVE",
      "service expo.modules.notifications.service.ExpoFirebaseMessagingService",
      "service com.google.firebase.messaging.FirebaseMessagingService",
      "service com.google.firebase.components.ComponentDiscoveryService",
      "receiver com.google.firebase.iid.FirebaseInstanceIdReceiver",
      "provider com.google.firebase.provider.FirebaseInitProvider",
    ]);
    expect(manifest.manifest.$["xmlns:tools"]).toBe("http://schemas.android.com/tools");
    const app = manifest.manifest.application[0];
    const meta = (app["meta-data"] as Entry[]).map(e => e.$["android:name"]);
    // MUTATION: the meta-data filter dropped - the APK's manifest names Firebase.
    expect(meta).toEqual(["io.anchat.channel"]);
    // Everything it declares that is NOT a removal names no Firebase and no FCM module.
    const declared = JSON.stringify(manifest, (_k, v) =>
      v && v.$ && v.$["tools:node"] === "remove" ? undefined : v,
    );
    expect(declared).not.toMatch(/firebase|c2dm|anchatfcm/i);
    // And it keeps the ntfy transport: nothing of it is removed.
    for (const kept of [NTFY_SERVICE, NTFY_BOOT, BATTERY, SPECIAL_USE]) {
      expect(removals(manifest)).not.toContain(kept);
    }
  });

  it("every FCM component the libraries declare is on the removal list", () => {
    // What expo-notifications and firebase-messaging 24.0.1 (25.0.1 at SDK 57: the same library manifest) merge into an app
    // (read from a built APK's manifest): a new one must be added here
    // and to DIRECT_REMOVES, or scripts/push-channel-apk-check.mjs names it.
    expect(withPushChannel.DIRECT_REMOVES.map(([el, name]) => `${el} ${name}`).sort()).toEqual(
      [
        "provider com.google.firebase.provider.FirebaseInitProvider",
        "receiver com.google.firebase.iid.FirebaseInstanceIdReceiver",
        "service com.google.firebase.components.ComponentDiscoveryService",
        "service com.google.firebase.messaging.FirebaseMessagingService",
        "service expo.modules.notifications.service.ExpoFirebaseMessagingService",
        "uses-permission com.google.android.c2dm.permission.RECEIVE",
      ].sort(),
    );
    expect(read("node_modules/expo-notifications/android/src/main/AndroidManifest.xml")).toContain(
      'android:name=".service.ExpoFirebaseMessagingService"',
    );
  });
});

describe("the play project holds FCM and no ntfy transport", () => {
  it("puts the Play-only modules on the autolinking search path, before the modules are linked", () => {
    const out = withPushChannel.settingsGradleFor(SETTINGS, "play");
    // MUTATION: the line after useExpoModules() - the path is set once the modules were already resolved.
    expect(out).toContain(
      'expoAutolinking.searchPaths = ["../modules-play"]\nexpoAutolinking.useExpoModules()',
    );
    // Idempotent: a second prebuild does not add it twice.
    expect(withPushChannel.settingsGradleFor(out, "play").match(/searchPaths/g)).toHaveLength(1);
    expect(() => withPushChannel.settingsGradleFor("include ':app'\n", "play")).toThrow(
      /no expoAutolinking\.useExpoModules\(\)/,
    );
  });

  it("applies the google-services plugin, with its classpath in the buildscript", () => {
    const project = withPushChannel.projectBuildGradleFor(PROJECT_GRADLE, "play");
    expect(project).toContain(
      "    classpath('com.android.tools.build:gradle')\n    classpath('com.google.gms:google-services:4.4.4')\n",
    );
    expect(withPushChannel.projectBuildGradleFor(project, "play")).toBe(project);
    // A template without the line it goes after is refused, never guessed at.
    expect(() => withPushChannel.projectBuildGradleFor("buildscript {}\n", "play")).toThrow(
      /classpath\('com\.android\.tools\.build:gradle'\)/,
    );
    const app = withPushChannel.appBuildGradleFor(APP_GRADLE, "play");
    // MUTATION: the plugin not applied - no google_app_id, Firebase never initialises, no token.
    expect(app.trimEnd().endsWith("apply plugin: 'com.google.gms.google-services'")).toBe(true);
    expect(withPushChannel.appBuildGradleFor(app, "play")).toBe(app);
  });

  it("its manifest declares no ntfy foreground service, boot receiver, specialUse permission or battery exemption", () => {
    const manifest = withPushChannel.manifestFor(appManifest(), "play");
    // MUTATION: PLAY_REMOVES emptied - the Play build declares a specialUse service and asks for the battery exemption.
    expect(removals(manifest)).toEqual([BATTERY, SPECIAL_USE, NTFY_SERVICE, NTFY_BOOT]);
    expect(manifest.manifest.$["xmlns:tools"]).toBe("http://schemas.android.com/tools");
    // Idempotent, and nothing of FCM is removed in the build that needs it.
    const again = withPushChannel.manifestFor(manifest, "play");
    expect(removals(again)).toEqual([BATTERY, SPECIAL_USE, NTFY_SERVICE, NTFY_BOOT]);
    expect(removals(again).join(" ")).not.toMatch(/firebase|c2dm/);
    // What the dispatch needs stays: the removal list names nothing else of the module.
    expect(withPushChannel.PLAY_REMOVES.map(([, name]) => name).join(" ")).not.toMatch(
      /TaskService|CallMedia|CallAction|MessageTap|RECEIVE_BOOT_COMPLETED|WAKE_LOCK|POST_NOTIFICATIONS/,
    );
  });

  it("what it removes is what the ntfy module declares", () => {
    const lib = read("modules/anchat-ntfy/android/src/main/AndroidManifest.xml");
    for (const [, name] of withPushChannel.PLAY_REMOVES) {
      // MUTATION: a class renamed in the module - the removal names nothing and the service ships.
      expect([name, lib.includes(`android:name="${name}"`)]).toEqual([name, true]);
    }
    expect(lib).toMatch(
      /android:name="expo\.modules\.anchatntfy\.NtfyForegroundService"[^>]*android:foregroundServiceType="specialUse"/s,
    );
  });

  it("refuses an app manifest that itself declares what the channel removes", () => {
    const manifest = appManifest();
    manifest.manifest["uses-permission"]!.push({
      $: { "android:name": "android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS" },
    });
    expect(() => withPushChannel.manifestFor(manifest, "play")).toThrow(
      /REQUEST_IGNORE_BATTERY_OPTIMIZATIONS.*play build removes/,
    );
  });

  it("takes the variant's own google-services.json, and refuses another app's", () => {
    const config = read("app.config.js");
    expect(config).toContain(
      'googleServicesFile: deployment.configPath("googleServicesDevelopment"),',
    );
    expect(config).toContain(
      'googleServicesFile: deployment.configPath("googleServicesProduction"),',
    );
    // The real files are the deployment's, in its config overlay, never in the repository:
    // CI has none. The rule is held on files of their shape; the plugin applies it to the
    // real file at every prebuild (`withGoogleServicesFile`).
    const servicesFor = (...packages: string[]) => ({
      project_info: { project_id: "test" },
      client: packages.map(p => ({ client_info: { android_client_info: { package_name: p } } })),
    });
    const dev = servicesFor("com.example.anchat.dev");
    const prod = servicesFor("com.example.anchat");
    withPushChannel.assertGoogleServicesFor(dev, "com.example.anchat.dev", "dev");
    withPushChannel.assertGoogleServicesFor(prod, "com.example.anchat", "prod");
    // MUTATION: no check - the development build registers its tokens with production's Firebase project.
    expect(() =>
      withPushChannel.assertGoogleServicesFor(prod, "com.example.anchat.dev", "prod"),
    ).toThrow(/has no client for com\.example\.anchat\.dev/);
  });
});

describe("the plugin as app.config.js runs it", () => {
  async function manifestOf(channel: string, plugins: unknown[]): Promise<Manifest> {
    jest.spyOn(console, "log").mockImplementation(() => {});
    const composed = withPlugins(
      {
        name: "x",
        slug: "x",
        extra: { anchatChannel: channel },
        android: { package: "com.example.anchat.dev" },
        _internal: { projectRoot: ROOT },
      },
      plugins,
    );
    const out = await composed.mods.android.manifest({
      ...composed,
      modRequest: { projectRoot: ROOT, platformProjectRoot: "/unused", platform: "android" },
      modResults: {
        manifest: { $: {}, application: [{ $: {}, "meta-data": [] }] },
      },
    });
    return out.modResults as Manifest;
  }

  // Stands for the expo-notifications plugin: it writes FCM's meta-data into the app manifest.
  const writesFcmMeta = (config: { mods?: unknown }): unknown => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { withAndroidManifest } = require(
      require.resolve("expo/config-plugins", { paths: [ROOT] }),
    );
    return withAndroidManifest(config, (cfg: { modResults: Manifest }) => {
      (cfg.modResults.manifest.application[0]["meta-data"] as Entry[]).push({
        $: { "android:name": "com.google.firebase.messaging.default_notification_icon" },
      });
      return cfg;
    });
  };

  it("registered ABOVE expo-notifications it runs after it, and the APK keeps no FCM meta-data", async () => {
    const manifest = await manifestOf("direct", [withPushChannel, writesFcmMeta]);
    expect(manifest.manifest.application[0]["meta-data"]).toEqual([]);
    // The other order is the bug this placement avoids: the meta-data is written after the filter ran.
    const wrong = await manifestOf("direct", [writesFcmMeta, withPushChannel]);
    expect(wrong.manifest.application[0]["meta-data"]).toHaveLength(1);
  });

  it("app.config.js registers it above expo-notifications, for every channel, the Firebase file for Play only and by its overlay name", () => {
    const config = read("app.config.js");
    const at = config.indexOf(
      '["./plugins/withPushChannel", { googleServicesConfig: playGoogleServicesConfig() }]',
    );
    // MUTATION: the plugin behind a channel test - the APK's project is never cleaned of a Play prebuild.
    expect(at).toBeGreaterThan(-1);
    expect(at).toBeLessThan(config.indexOf('"expo-notifications",\n      {'));
    // The file only for Play, and relative: the plugin's props are embedded in the app, and an
    // absolute path put the build machine's user name into every 106 build.
    // MUTATION: an absolute path, or the file handed to the APK or App Store build.
    expect(config).toMatch(
      /function playGoogleServicesConfig\(\) \{\s*if \(ANCHAT_CHANNEL !== "play"\) return undefined;\s*return variant\.googleServicesConfig;/,
    );
    // No Expo-managed googleServicesFile: it would apply the plugin for every channel.
    expect(config).not.toMatch(/android:\s*\{[^]*?\n\s+googleServicesFile:/);
  });

  it("a channel that is not one is refused", () => {
    expect(() => withPushChannel({ extra: { anchatChannel: "store" } })).toThrow(/anchatChannel/);
  });
});

describe("the FCM module is the Play build's alone", () => {
  function walkAll(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      if (name === "build" || name === "node_modules" || name.startsWith(".")) return [];
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walkAll(p) : [p];
    });
  }
  const FCM = "modules-play/anchat-fcm";

  it("lives where only a Play build searches, never under modules/", () => {
    // Expo links every directory of modules/ into every build (nativeModulesDir),
    // and its exclude list cannot hold a second name (plugins/withChannel.js, point 3).
    // MUTATION: the module moved to modules/anchat-fcm - the APK links Firebase.
    expect(existsSync(join(ROOT, FCM, "expo-module.config.json"))).toBe(true);
    expect(existsSync(join(ROOT, "modules", "anchat-fcm"))).toBe(false);
    expect(withPushChannel.PLAY_MODULES_DIR).toBe("modules-play");
    expect(JSON.parse(read(`${FCM}/expo-module.config.json`))).toEqual({
      platforms: ["android"],
      android: { modules: ["expo.modules.anchatfcm.AnchatFcmModule"] },
    });
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    // Not a dependency either: a linked package is found by autolinking in every build.
    expect(Object.keys(pkg.dependencies).filter(d => /fcm|firebase/i.test(d))).toEqual([]);
  });

  it("nothing under modules/ names Firebase or Google Play Services: source, gradle or manifest", () => {
    const bad = walkAll(join(ROOT, "modules"))
      .filter(f => /\.(kt|java|gradle|xml|json|ts|tsx|js|swift|m|mm|podspec)$/.test(f))
      .filter(f =>
        /firebase|com\.google\.android\.gms|google-services/i.test(readFileSync(f, "utf8")),
      )
      .map(f => relative(ROOT, f));
    // MUTATION: a FirebaseMessaging call in the ntfy module - Firebase in the APK's own code.
    expect(bad).toEqual([]);
  });

  it("the exclusion that keeps Play Billing out of the APK names one package, and a second is refused", () => {
    expect(withChannel.settingsGradleFor(SETTINGS, "direct")).toContain(
      'expoAutolinking.exclude = ["expo-iap"]\nexpoAutolinking.useExpoModules()',
    );
    // MUTATION: ["expo-iap", "anchat-fcm"] - Expo joins the list into one argument and excludes NEITHER.
    expect(() =>
      withChannel.settingsGradleFor(SETTINGS, "direct", ["expo-iap", "anchat-fcm"]),
    ).toThrow(/exactly one package/);
  });

  it("firebase-messaging is its only Firebase artifact, and there is no analytics", () => {
    const gradle = read(`${FCM}/android/build.gradle`);
    const firebase = [...gradle.matchAll(/['"](com\.google\.[^'"]+)['"]/g)].map(m => m[1]);
    // MUTATION: firebase-analytics or the BoM added - the Play build collects analytics.
    expect(firebase).toEqual(["com.google.firebase:firebase-messaging:25.0.1"]);
    expect(gradle).toContain("implementation project(':anchat-ntfy')");
    // expo-notifications compiles against the same version and PACKAGES none of
    // it (patches/expo-notifications@57.0.25.patch): the Play build's one copy is
    // this module's, and the APK has none.
    const expoNotifications = read("node_modules/expo-notifications/android/build.gradle");
    // MUTATION: the patch dropped or not applied - `implementation` again, and every
    // Android build, the APK included, carries Firebase Cloud Messaging.
    expect(expoNotifications).toContain(
      "compileOnly 'com.google.firebase:firebase-messaging:25.0.1'",
    );
    expect(expoNotifications).not.toMatch(/^\s*(implementation|api)\s+['"]com\.google\.firebase/m);
    const pkg = JSON.parse(read("package.json")) as {
      pnpm: { patchedDependencies: Record<string, string> };
    };
    // The version in the patch's name is the installed one: an upgrade of the
    // library that leaves the patch behind fails here, not in the APK.
    expect(pkg.pnpm.patchedDependencies["expo-notifications@57.0.25"]).toBe(
      "patches/expo-notifications@57.0.25.patch",
    );
    expect(
      (JSON.parse(read("node_modules/expo-notifications/package.json")) as { version: string })
        .version,
    ).toBe("57.0.25");
    const manifest = read(`${FCM}/android/src/main/AndroidManifest.xml`);
    expect(manifest).toMatch(
      /android:name="firebase_analytics_collection_enabled"\s+android:value="false"/,
    );
    expect(manifest).toMatch(
      /android:name="delivery_metrics_exported_to_big_query_enabled"\s+android:value="false"/,
    );
    expect(manifest).toMatch(
      /<service\s+android:name="expo\.modules\.anchatfcm\.AnchatFcmService"\s+android:exported="false">\s*<intent-filter>\s*<action android:name="com\.google\.firebase\.MESSAGING_EVENT" \/>/,
    );
  });

  it("the service hands data.wake to the one dispatch, and drops a message without it by name", () => {
    const service = read(`${FCM}/android/src/main/java/expo/modules/anchatfcm/AnchatFcmService.kt`);
    expect(service).toContain('const val DATA_KEY_WAKE = "wake"');
    expect(service).toContain("val wake = message.data[DATA_KEY_WAKE]");
    // MUTATION: a message without the wake handed on - the dispatch is given null, or renders the map.
    expect(service).toMatch(
      /if \(wake\.isNullOrEmpty\(\)\) \{[^}]*Log\.w\(TAG, "fcm message dropped: its data has no[^\n]*\n\s*return\s*\}/,
    );
    expect(service).toContain(
      'WakeDispatch.handle(this, WakeTransport.FCM, wake, message.messageId ?: "")',
    );
    // It composes nothing itself: no notification, no parsing of the wake.
    expect(service).not.toMatch(/NotificationCompat|NotificationManager|JSONObject|WakeComposer/);
    // A token outlives a logout: with nobody signed in, a wake is nobody's.
    expect(service).toMatch(
      /if \(WakeDispatch\.activeUser\(this\)\.isNullOrBlank\(\)\) \{[^}]*return\s*\}/,
    );
    // The token is a credential: named in no log line.
    expect(service).not.toMatch(/Log\.[a-z]\([^)]*\$token/);
    expect(service).toContain("FcmTokenBus.dispatch(token)");
  });

  it("the module gives JS the token, its replacement and its deletion", () => {
    const module = read(`${FCM}/android/src/main/java/expo/modules/anchatfcm/AnchatFcmModule.kt`);
    expect(module).toContain('Name("AnchatFcm")');
    for (const fn of ['AsyncFunction("getToken")', 'AsyncFunction("deleteToken")']) {
      expect(module).toContain(fn);
    }
    expect(module).toContain('const val EVENT_NEW_TOKEN = "onNewToken"');
    expect(module).toMatch(/OnStartObserving\(EVENT_NEW_TOKEN\) \{\s*FcmTokenBus\.listener = /);
    expect(module).toMatch(/OnStopObserving\(EVENT_NEW_TOKEN\) \{\s*FcmTokenBus\.listener = null/);
    // The names the JS half asks for (src/channels/play/fcm.ts).
    const js = read("src/channels/play/fcm.ts");
    for (const name of ['"AnchatFcm"', "getToken()", "deleteToken()", '"onNewToken"']) {
      expect(js).toContain(name);
    }
  });
});

describe("one dispatch for both transports", () => {
  const NTFY = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
  const kotlin = (name: string) => read(`${NTFY}/${name}`);
  const dispatch = kotlin("WakeDispatch.kt");
  const service = kotlin("NtfyForegroundService.kt");

  it("nothing but the transport's own files reads the ntfy service", () => {
    const readers = readdirSync(join(ROOT, NTFY))
      .filter(f => f.endsWith(".kt") && f !== "NtfyForegroundService.kt")
      .filter(f => /NtfyForegroundService(\.[A-Za-z_]|::)/.test(kotlin(f)));
    // MUTATION: the composer reading NtfyForegroundService.activeUser - a Play build, which never starts the service, composes with no account.
    expect(readers.sort()).toEqual(["AnchatNtfyModule.kt", "BootReceiver.kt"]);
    // And the module reads it only to start, stop and ask whether it runs.
    const module = kotlin("AnchatNtfyModule.kt");
    const uses = [...module.matchAll(/NtfyForegroundService\.([A-Za-z_]+)/g)].map(m => m[1]);
    expect([...new Set(uses)].sort()).toEqual([
      "ACTION_START",
      "ACTION_STOP",
      "EXTRA_APP_NAME",
      "EXTRA_BASE_URL",
      "EXTRA_TOPIC",
      "EXTRA_USER_ID",
      "clearConfig",
      "isRunning",
    ]);
  });

  it("the dispatch holds the account, the foreground state, the channels and the rolling id", () => {
    expect(dispatch).toContain("PhoneRecords.wakeState(ctx)");
    expect(dispatch).toContain("fun setActiveUser(ctx: Context, userId: String?)");
    expect(dispatch).toContain("fun activeUser(ctx: Context): String?");
    expect(dispatch).toMatch(/@Volatile\s+var appForeground: Boolean = false/);
    expect(dispatch).toMatch(/@Volatile\s+var activeConversationId: String\? = null/);
    expect(dispatch).toContain('const val MESSAGE_CHANNEL_ID = "anchat_ntfy_messages"');
    expect(dispatch).toContain('const val MESSAGE_QUIET_CHANNEL_ID = "anchat_ntfy_messages_quiet"');
    expect(dispatch).toContain("private val notifSeq = AtomicInteger(1000)");
    expect(dispatch).toContain("CallNotifications.createCallsChannel(ctx)");
    // The service keeps none of it.
    for (const gone of [
      "appForeground",
      "activeConversationId",
      "MESSAGE_CHANNEL_ID",
      "KEY_ACTIVE_USER",
      "notifSeq",
      "fun activeUser",
      "fun setActiveUser",
    ]) {
      expect([gone, service.includes(gone)]).toEqual([gone, false]);
    }
  });

  it("the account is not the ntfy subscription's to forget: a stop clears the topic, not the account", () => {
    // A stop clears the subscription's record; the account lives in the dispatch's own.
    expect(service).toMatch(
      /fun clearConfig\(ctx: Context\) \{\s*PhoneRecords\.pushSubscription\(ctx\)\.set\(null\)\s*\}/,
    );
    // MUTATION: the account kept in the subscription's record - a Play build has no start to write it, and a stop wipes it.
    expect(dispatch).not.toContain("pushSubscription");
    expect(dispatch).not.toContain('"anchat_ntfy"');
    expect(kotlin("AnchatNtfyModule.kt")).toMatch(
      /AsyncFunction\("setActiveUser"\) \{ userId: String\? ->\s*WakeDispatch\.setActiveUser\(context, userId\)/,
    );
  });

  it("the module's JavaScript-driven posts have their channels before any push arrived", () => {
    expect(kotlin("AnchatNtfyModule.kt")).toMatch(
      /OnCreate \{[^}]*WakeDispatch\.ensureChannels\(app\)/,
    );
  });

  it("the ntfy transport runs in the direct build only", () => {
    const channel = kotlin("BuildChannel.kt");
    expect(channel).toContain('private const val META_KEY = "io.anchat.channel"');
    expect(channel).toContain(
      "fun holdsNtfySubscription(ctx: Context): Boolean = of(ctx) == DIRECT",
    );
    // The same key plugins/withChannel.js writes.
    expect(read("plugins/withChannel.js")).toContain('const ANDROID_META = "io.anchat.channel";');
    // MUTATION: the guard dropped from the service - a Play build started by a stale intent holds a socket and a wake lock.
    expect(service).toMatch(
      /if \(!BuildChannel\.holdsNtfySubscription\(this\)\) \{\s*Log\.e\([^\n]*\n\s*stopSelf\(\)\s*return START_NOT_STICKY/,
    );
    expect(service.indexOf("BuildChannel.holdsNtfySubscription(this)")).toBeLessThan(
      service.indexOf("    startForegroundServiceNotification()\n"),
    );
    expect(kotlin("BootReceiver.kt")).toMatch(
      /if \(!BuildChannel\.holdsNtfySubscription\(context\)\) return\s*\/\/[^\n]*\n\s*\/\/[^\n]*\n\s*if \(!NtfyForegroundService\.hasSavedConfig\(context\)\) return/,
    );
    const module = kotlin("AnchatNtfyModule.kt");
    const start = module.slice(
      module.indexOf('AsyncFunction("start")'),
      module.indexOf('AsyncFunction("stop")'),
    );
    expect(start.indexOf("BuildChannel.holdsNtfySubscription(context)")).toBeGreaterThan(-1);
    expect(start.indexOf("BuildChannel.holdsNtfySubscription(context)")).toBeLessThan(
      start.indexOf("startForegroundService(intent)"),
    );
    const battery = module.slice(
      module.indexOf('AsyncFunction("requestIgnoreBatteryOptimizations")'),
    );
    expect(battery.indexOf("BuildChannel.holdsNtfySubscription(context)")).toBeLessThan(
      battery.indexOf("ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"),
    );
  });

  it("the transports differ only in their label: one says ntfy, the other fcm", () => {
    expect(dispatch).toMatch(/NTFY\("ntfy", "AnchatNtfy"\),\s*FCM\("fcm", "AnchatFcm"\),/);
    expect(service).toContain("WakeDispatch.handle(this, WakeTransport.NTFY, body, msgId)");
  });
});

describe("the ntfy service keeps Android's foreground-service contract", () => {
  const kotlin = (name: string) =>
    read(`modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/${name}`);
  const service = kotlin("NtfyForegroundService.kt");
  const boot = kotlin("BootReceiver.kt");

  it("goes foreground before it can stop for want of a config", () => {
    const start = service.slice(
      service.indexOf("override fun onStartCommand"),
      service.indexOf("override fun onDestroy"),
    );
    const foreground = start.indexOf("startForegroundServiceNotification()");
    const blank = start.indexOf("if (baseUrl.isBlank() || topic.isBlank() || userId.isBlank())");
    // MUTATION: the stop first - a start with no config ends without
    // startForeground and Android kills the app ("did not then call
    // Service.startForeground()", seen on a phone at the first app update).
    expect(foreground).toBeGreaterThan(-1);
    expect(blank).toBeGreaterThan(foreground);
    expect(start.match(/startForegroundServiceNotification\(\)/g)).toHaveLength(1);
  });

  it("the boot receiver starts it under the service's own check, not the topic alone", () => {
    // MUTATION: `savedTopic` alone - a topic saved without its account starts a
    // service that has nothing to subscribe with.
    expect(boot).toContain("if (!NtfyForegroundService.hasSavedConfig(context)) return");
    expect(boot).not.toContain("savedTopic(");
    const check = service.slice(
      service.indexOf("fun hasSavedConfig"),
      service.indexOf("var isRunning"),
    );
    // Both records, the subscription and the account; neither opened on the receiver's main
    // thread (a record that cannot be read now counts as "may be there").
    expect(check).toContain(
      "PhoneRecords.pushSubscription(ctx).mayHold() && PhoneRecords.wakeState(ctx).mayHold()",
    );
    expect(check).not.toContain(".get()");
  });
});
