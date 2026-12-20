/**
 * The native half: the build that makes AnChat a target of the system
 * share sheet — an iOS Share Extension and Android intent filters, from the
 * `expo-share-intent` config plugin.
 *
 * Swift and Kotlin cannot run under Node, so this runs what can: THE PLUGINS,
 * FOR REAL, in the order app.config.js lists them, on an Expo-generated Xcode
 * project, for both variants. What it holds:
 *
 *   1. ONE App Group. The share extension's group is the Notification Service
 *      Extension's (`notifyAppGroup`, plugins/notifyIds.js): the same string in
 *      the plugin's options, the app's entitlements, the share extension's
 *      entitlements and Info.plist, and the JS's `extra.shareAppGroup`. The share
 *      plugin (8.x) prepends its group to the app's `application-groups`; the
 *      notification extension's plugin, whose mod runs after, leaves it ONCE and
 *      refuses any other group (SDK 57 upgrade).
 *   2. NEITHER EXTENSION CLOBBERS THE OTHER. Both targets exist, both appex files
 *      are embedded, and the embed phases sit after Resources and before the
 *      script phases whichever extension's mod ran first.
 *   3. THE OFFER: photos, videos, files, one link and text on iOS (file counts =
 *      what a message holds); SEND and SEND_MULTIPLE for image, video and any
 *      file, and SEND for text/plain, on Android.
 *   3b. ONE APP INSTANCE: on Android a no-UI trampoline
 *      activity owns the share intent filters and MainActivity has none (a filter
 *      there started a second MainActivity in the sharer's task); the trampoline
 *      is its own task, never in recents, and forwards into the app's task with
 *      the single-instance flags and the read grant. The launch mode stays
 *      singleTop (the image picker needs it).
 *   4. THE ANDROID COPY is written into a directory of its own under a name of
 *      ours (the vendored module patch), and the dependency is pinned.
 *
 * RULE FOR THIS FILE: every case traces to that end state.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The door `+native-intent` reads the deployment's link host; none here.
jest.mock("@/config/env", () => ({ ENV: { LINK_HOST: null } }));
// The door clears the native launch address after each hand-over (iOS).
jest.mock("expo-linking", () => ({ clearInitialURL: () => {} }));

const ROOT = resolve(__dirname, "..", "..");

/**
 * The project root the plugins run against: the repository, seen through links, with the native
 * core's xcframework where the extension plugin looks for it. That xcframework is a build product
 * (`pnpm crypto-core:build`, .gitignore) and CI holds none; the plugin refuses a missing
 * one, which is its own spec's business (notification-service-core-link.test.ts), not this one's.
 */
const XCFRAMEWORK = join("modules", "anchat-crypto-core", "AnchatCryptoCoreFramework.xcframework");
const PROJECT_ROOT = (() => {
  const root = mkdtempSync(join(tmpdir(), "share-intent-root-"));
  const mirror = (from: string, to: string, keep: string[]) => {
    for (const name of readdirSync(from)) {
      if (keep[0] === name && keep.length > 1) {
        mkdirSync(join(to, name));
        mirror(join(from, name), join(to, name), keep.slice(1));
      } else if (!(keep.length === 1 && keep[0] === name)) {
        symlinkSync(join(from, name), join(to, name));
      }
    }
  };
  const parts = XCFRAMEWORK.split("/");
  mirror(ROOT, root, parts);
  mkdirSync(join(root, XCFRAMEWORK), { recursive: true });
  return root;
})();
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withPlugins } = require(require.resolve("expo/config-plugins", { paths: [ROOT] }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const xcode = require(
  require.resolve("xcode", {
    paths: [
      require.resolve("@expo/config-plugins", { paths: [require.resolve("expo/package.json")] }),
    ],
  }),
);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ids = require(join(ROOT, "plugins", "notifyIds.js"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const {
  MAX_SHARED_ITEMS,
  ANDROID_SEND_MIME_TYPES,
  ANDROID_SEND_MULTIPLE_MIME_TYPES,
  shareIntentPluginProps,
} = require(join(ROOT, "plugins", "shareIntentConfig.js"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const withShareTrampoline = require(join(ROOT, "plugins", "withShareTrampoline.js"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const wireSizes = require(join(ROOT, "src", "data", "crypto", "v2", "wireSizes.json"));

// The plugins talk (console.warn / log) on every run.
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterAll(() => {
  jest.restoreAllMocks();
  rmSync(PROJECT_ROOT, { recursive: true, force: true });
});

type Variant = "development" | "production";
const VARIANTS: Variant[] = ["development", "production"];
const BUNDLE: Record<Variant, string> = {
  development: "com.example.anchat.dev",
  production: "com.example.anchat",
};
const FIXTURE = join(ROOT, "tests", "fixtures", "expo-app.pbxproj");

function appConfig(variant: Variant) {
  const saved = process.env.APP_VARIANT;
  const savedChannel = process.env.ANCHAT_CHANNEL;
  const savedGateway = process.env.EXPO_PUBLIC_GATEWAY_BASE_URL;
  process.env.APP_VARIANT = variant;
  process.env.ANCHAT_CHANNEL = "direct";
  // Each variant's own network (app.config.js refuses the other's).
  process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = `https://ns-example-ns.${
    variant === "production" ? "testnet" : "devnet"
  }.orama.test`;
  try {
    let config: any;
    // The registry is Jest's: a variant's config is read fresh, not remembered.
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      config = require(join(ROOT, "app.config.js"));
    });
    return config;
  } finally {
    if (saved === undefined) delete process.env.APP_VARIANT;
    else process.env.APP_VARIANT = saved;
    if (savedChannel === undefined) delete process.env.ANCHAT_CHANNEL;
    else process.env.ANCHAT_CHANNEL = savedChannel;
    if (savedGateway === undefined) delete process.env.EXPO_PUBLIC_GATEWAY_BASE_URL;
    else process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = savedGateway;
  }
}

type Section = Record<string, any>;
const unquote = (s: unknown) => String(s).replace(/^"|"$/g, "");

/**
 * The config with ONLY the two extension plugins, in the order app.config.js
 * lists them (everything else is irrelevant to them), compiled the way Expo
 * does: plugin evaluation first, mods after.
 */
function withBothExtensions(variant: Variant, order?: "as-listed" | "share-first") {
  const config = appConfig(variant);
  const listed: any[] = config.plugins;
  const nse = listed.find(p => p === "./plugins/withNotificationServiceExtension");
  const share = listed.find(p => Array.isArray(p) && p[0] === "expo-share-intent");
  expect(nse).toBeDefined();
  expect(share).toBeDefined();
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const nsePlugin = require(join(ROOT, "plugins", "withNotificationServiceExtension.js"));
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const sharePlugin = require(
    join(ROOT, "node_modules", "expo-share-intent", "plugin", "build"),
  ).default;
  expect(listed).toContain("./plugins/withShareTrampoline");
  const pair: any[] =
    order === "share-first"
      ? [[sharePlugin, share[1]], nsePlugin, withShareTrampoline]
      : [nsePlugin, [sharePlugin, share[1]], withShareTrampoline];
  const base = {
    name: config.name,
    slug: config.slug,
    version: config.version,
    scheme: config.scheme,
    _internal: { projectRoot: PROJECT_ROOT },
    ios: config.ios,
    android: config.android,
    extra: JSON.parse(JSON.stringify(config.extra)),
  };
  return { config, composed: withPlugins(base, pair) };
}

async function runMod(
  composed: any,
  platform: string,
  mod: string,
  modResults: unknown,
  platformRoot: string,
) {
  const run = composed.mods[platform][mod];
  const out = await run({
    ...composed,
    modRequest: {
      projectRoot: PROJECT_ROOT,
      platformProjectRoot: platformRoot,
      platform,
      modName: mod,
    },
    modResults,
  });
  return out.modResults;
}

/** The Android manifest after the three Android-relevant plugins, from a prebuild-like start. */
async function androidManifestAfterPlugins() {
  const { composed, config } = withBothExtensions("development");
  const manifest = {
    manifest: {
      application: [
        {
          $: { "android:name": ".MainApplication" },
          activity: [
            {
              $: { "android:name": ".MainActivity", "android:launchMode": "singleTop" },
              "intent-filter": [
                { action: [{ $: { "android:name": "android.intent.action.VIEW" } }] },
              ],
            },
          ],
        },
      ],
    },
  };
  const out = await runMod(composed, "android", "manifest", manifest, "/unused");
  const activities = out.manifest.application[0].activity as any[];
  return {
    manifest: out,
    config,
    activity: {
      main: activities.find(a => a.$["android:name"] === ".MainActivity"),
      trampoline: activities.find(
        a => a.$["android:name"] === "expo.modules.anchatntfy.ShareReceiveActivity",
      ),
    },
  };
}

describe("one App Group for both extensions", () => {
  it("the app's App Groups are the notification group once, and nothing else", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { singleAppGroup } = require(
      join(ROOT, "plugins", "withNotificationServiceExtension.js"),
    );
    const g = ids.notifyAppGroup(BUNDLE.development);
    expect(singleAppGroup([g, g], g)).toEqual([g]);
    expect(singleAppGroup([g], g)).toEqual([g]);
    // MUTATION: a second group let through - a capability nobody provisioned.
    expect(() => singleAppGroup([g, "group.other"], g)).toThrow(/one group only/);
    expect(() => singleAppGroup(undefined, g)).toThrow(/missing/);
  });

  it.each(VARIANTS)(
    "%s: the share plugin's group IS notifyAppGroup, everywhere it appears",
    async variant => {
      const group = ids.notifyAppGroup(BUNDLE[variant]);
      const { config, composed } = withBothExtensions(variant);

      expect(shareIntentPluginProps(BUNDLE[variant]).iosAppGroupIdentifier).toBe(group);
      expect(config.extra.shareAppGroup).toBe(group);
      expect(config.ios.entitlements["com.apple.security.application-groups"]).toEqual([group]);
      expect(
        ids.extensionEntitlements(BUNDLE[variant])["com.apple.security.application-groups"],
      ).toEqual([group]);

      // The app's entitlements AFTER both plugins, against a copy taken BEFORE the
      // mods: `withEntitlementsPlist` writes its result back into config.ios, so the
      // config itself is no witness. The group appears once.
      // MUTATION: the de-duplicating mod dropped from withNotificationServiceExtension
      //   — expo-share-intent 8 prepends its group: [group, group].
      const before = JSON.parse(JSON.stringify(config.ios.entitlements));
      const entitlements = await runMod(
        composed,
        "ios",
        "entitlements",
        JSON.parse(JSON.stringify(before)),
        "/unused",
      );
      expect(entitlements).toEqual({ ...before, "com.apple.security.application-groups": [group] });

      // The Info.plist keeps the notification keys and gains the share module's one.
      const plist = await runMod(
        composed,
        "ios",
        "infoPlist",
        JSON.parse(JSON.stringify(config.ios.infoPlist)),
        "/unused",
      );
      expect(plist.AppGroupIdentifier).toBe(group);
      expect(plist[ids.INFO_KEY_APP_GROUP]).toBe(group);
      expect(plist[ids.INFO_KEY_KEYCHAIN_GROUP]).toBe(ids.notifyKeychainGroup(BUNDLE[variant]));
    },
  );

  it("the extension's files are written with that group", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-ext-"));
    try {
      const { composed } = withBothExtensions("development");
      const project = xcode.project(FIXTURE);
      project.parseSync();
      await runMod(composed, "ios", "xcodeproj", project, dir);
      const entitlements = readFileSync(
        join(dir, "ShareExtension", "ShareExtension.entitlements"),
        "utf8",
      );
      const info = readFileSync(join(dir, "ShareExtension", "ShareExtension-Info.plist"), "utf8");
      expect(entitlements).toContain("<string>group.com.example.anchat.dev</string>");
      expect(info).toContain("<string>group.com.example.anchat.dev</string>");
      const controller = readFileSync(
        join(dir, "ShareExtension", "ShareViewController.swift"),
        "utf8",
      );
      expect(controller).toContain("group.com.example.anchat.dev");
      // The sheet is shown while the files are copied (as 5.1.1 did; 8.x hides it by
      // default, and a large video then copies with nothing on screen).
      // MUTATION: `iosHideView` dropped from shareIntentConfig.js - 8.x's default, hidden.
      expect(controller).toContain("let hideView: Bool = false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("neither extension clobbers the other", () => {
  async function build(order: "as-listed" | "share-first") {
    const dir = mkdtempSync(join(tmpdir(), "share-ext-"));
    const { composed } = withBothExtensions("development", order);
    const project = xcode.project(FIXTURE);
    project.parseSync();
    try {
      await runMod(composed, "ios", "xcodeproj", project, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return project;
  }

  it("both targets exist, both appex files are embedded, and the app depends on both", async () => {
    const project = await build("as-listed");
    const targets = Object.values(project.pbxNativeTargetSection() as Section)
      .filter(t => typeof t === "object")
      .map(t => unquote(t.name));
    expect(targets).toEqual(expect.arrayContaining(["NotificationService", "ShareExtension"]));

    const embedded = Object.values(project.hash.project.objects.PBXCopyFilesBuildPhase as Section)
      .filter(p => typeof p === "object")
      .flatMap(p => (p.files ?? []).map((f: { comment: string }) => f.comment));
    expect(embedded).toEqual(
      expect.arrayContaining([
        "NotificationService.appex in Copy Files",
        "ShareExtension.appex in Copy Files",
      ]),
    );

    const app = project.getTarget("com.apple.product-type.application");
    const depended = app.target.dependencies.map(
      (d: { value: string }) =>
        (project.hash.project.objects.PBXTargetDependency as Section)[d.value].target,
    );
    for (const name of ["NotificationService", "ShareExtension"]) {
      const [key] = Object.entries(project.pbxNativeTargetSection() as Section).find(
        ([, t]) => typeof t === "object" && unquote(t.name) === name,
      ) as [string, unknown];
      expect(depended).toContain(key);
    }
  });

  it("every extension-embed phase sits after Resources and before the script phases, in the order app.config.js lists the plugins", async () => {
    const project = await build("as-listed");
    const app = project.getTarget("com.apple.product-type.application");
    const names: string[] = app.target.buildPhases.map((p: { comment: string }) => p.comment);
    const resources = names.indexOf("Resources");
    const script = names.indexOf("Bundle React Native code and images");
    const embeds = names.flatMap((n, i) => (n === "Copy Files" ? [i] : []));
    expect(embeds.length).toBeGreaterThanOrEqual(1);
    for (const at of embeds) {
      expect(at).toBeGreaterThan(resources);
      expect(at).toBeLessThan(script);
    }
  });

  it("the notification extension is listed first, so its mod runs last and places both embed phases", () => {
    const listed: any[] = appConfig("development").plugins;
    const nseAt = listed.indexOf("./plugins/withNotificationServiceExtension");
    const shareAt = listed.findIndex(p => Array.isArray(p) && p[0] === "expo-share-intent");
    // A mod registered earlier runs later: the notification extension's mod,
    // which places both embed phases, must run LAST.
    expect(nseAt).toBeGreaterThanOrEqual(0);
    expect(shareAt).toBeGreaterThan(nseAt);
  });

  it("the placement does not depend on which plugin ran first", async () => {
    const project = await build("share-first");
    const app = project.getTarget("com.apple.product-type.application");
    const names: string[] = app.target.buildPhases.map((p: { comment: string }) => p.comment);
    const script = names.indexOf("Bundle React Native code and images");
    const filled = Object.entries(project.hash.project.objects.PBXCopyFilesBuildPhase as Section)
      .filter(([, p]) => typeof p === "object" && (p.files ?? []).length > 0)
      .map(([key]) => key);
    const phaseIndex = app.target.buildPhases.findIndex((p: { value: string }) =>
      filled.includes(p.value),
    );
    expect(phaseIndex).toBeGreaterThan(names.indexOf("Resources"));
    expect(phaseIndex).toBeLessThan(script);
  });
});

describe("what the share sheet offers", () => {
  it.each(VARIANTS)("%s: photos, videos, files, a link and text on iOS", variant => {
    const { config } = withBothExtensions(variant);
    const props = config.plugins.find(
      (p: unknown) => Array.isArray(p) && p[0] === "expo-share-intent",
    )[1];
    expect(MAX_SHARED_ITEMS).toBe(wireSizes.messageMaxAttachments);
    expect(props.iosActivationRules).toEqual({
      NSExtensionActivationSupportsImageWithMaxCount: MAX_SHARED_ITEMS,
      NSExtensionActivationSupportsMovieWithMaxCount: MAX_SHARED_ITEMS,
      NSExtensionActivationSupportsFileWithMaxCount: MAX_SHARED_ITEMS,
      NSExtensionActivationSupportsWebURLWithMaxCount: 1,
      NSExtensionActivationSupportsText: true,
    });
    // A link and text go to a composer, unsent; a whole web page (a PDF of it) is not offered.
    expect(Object.keys(props.iosActivationRules).join()).not.toMatch(/WebPage/);
  });

  it("the Share Extension's Info.plist carries that rule", async () => {
    const dir = mkdtempSync(join(tmpdir(), "share-ext-"));
    try {
      const { composed } = withBothExtensions("production");
      const project = xcode.project(FIXTURE);
      project.parseSync();
      await runMod(composed, "ios", "xcodeproj", project, dir);
      const info = readFileSync(join(dir, "ShareExtension", "ShareExtension-Info.plist"), "utf8");
      for (const key of ["Image", "Movie", "File"]) {
        expect(info).toMatch(
          new RegExp(
            `NSExtensionActivationSupports${key}WithMaxCount</key>\\s*<integer>${MAX_SHARED_ITEMS}</integer>`,
          ),
        );
      }
      expect(info).toMatch(
        /NSExtensionActivationSupportsWebURLWithMaxCount<\/key>\s*<integer>1<\/integer>/,
      );
      expect(info).toMatch(/NSExtensionActivationSupportsText<\/key>\s*<true\/>/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Android: the trampoline takes SEND (files, text/plain) and SEND_MULTIPLE (files)", async () => {
    const { activity } = await androidManifestAfterPlugins();
    const filters = activity.trampoline["intent-filter"] as any[];
    const byAction = (action: string) =>
      filters
        .filter(f => f.action[0].$["android:name"] === action)
        .flatMap(f => f.data.map((d: any) => d.$["android:mimeType"]))
        .sort();
    expect(byAction("android.intent.action.SEND")).toEqual([...ANDROID_SEND_MIME_TYPES].sort());
    expect(byAction("android.intent.action.SEND")).toEqual(
      ["*/*", "image/*", "text/plain", "video/*"].sort(),
    );
    expect(byAction("android.intent.action.SEND_MULTIPLE")).toEqual(
      [...ANDROID_SEND_MULTIPLE_MIME_TYPES].sort(),
    );
    expect(byAction("android.intent.action.SEND_MULTIPLE")).toEqual(["*/*", "image/*", "video/*"]);
    for (const f of filters) {
      expect(f.category[0].$["android:name"]).toBe("android.intent.category.DEFAULT");
    }
  });

  it("Android: MainActivity has NO share filter (a second instance in the sharer's task) and stays singleTop", async () => {
    const { activity, config } = await androidManifestAfterPlugins();
    const main = activity.main;
    const actions = (main["intent-filter"] as any[]).map(f => f.action[0].$["android:name"]);
    expect(actions).toEqual(["android.intent.action.VIEW"]);
    expect(main.$["android:launchMode"]).toBe("singleTop");
    // The share plugin's own Android half (filters on MainActivity, singleTask) is off.
    const props = config.plugins.find(
      (p: unknown) => Array.isArray(p) && p[0] === "expo-share-intent",
    )[1];
    expect(props.disableAndroid).toBe(true);
    expect(props.androidIntentFilters).toBeUndefined();
    expect(props.androidMultiIntentFilters).toBeUndefined();
    // The same mode plugins/withAndroidLaunchMode.js sets.
    expect(read("plugins", "withAndroidLaunchMode.js")).toContain("singleTop");
    expect(config.plugins).toContain("./plugins/withAndroidLaunchMode");
  });

  it("Android: the trampoline is exported, never displayed, never in recents, and in a task of its own", async () => {
    const { activity } = await androidManifestAfterPlugins();
    const a = activity.trampoline.$;
    expect(a["android:name"]).toBe("expo.modules.anchatntfy.ShareReceiveActivity");
    expect(a["android:exported"]).toBe("true");
    expect(a["android:theme"]).toBe("@android:style/Theme.NoDisplay");
    expect(a["android:excludeFromRecents"]).toBe("true");
    expect(a["android:noHistory"]).toBe("true");
    expect(a["android:taskAffinity"]).toBe(`${BUNDLE.development}.share`);
    expect(a["android:taskAffinity"]).not.toBe(activity.main.$["android:taskAffinity"]);
  });

  it("the plugin is idempotent: a second run leaves one trampoline with its filters once", async () => {
    const { manifest } = await androidManifestAfterPlugins();
    const { composed } = withBothExtensions("development");
    const again = await runMod(composed, "android", "manifest", manifest, "/unused");
    const found = again.manifest.application[0].activity.filter(
      (a: any) => a.$["android:name"] === "expo.modules.anchatntfy.ShareReceiveActivity",
    );
    expect(found).toHaveLength(1);
    expect(found[0]["intent-filter"]).toHaveLength(2);
  });

  it("the trampoline forwards into the app's own task: explicit target, single-instance flags, the read grant, and finishes at once", () => {
    const activity = read(
      "modules",
      "anchat-ntfy",
      "android",
      "src",
      "main",
      "java",
      "expo",
      "modules",
      "anchatntfy",
      "ShareReceiveActivity.kt",
    );
    const launch = read(
      "modules",
      "anchat-ntfy",
      "android",
      "src",
      "main",
      "java",
      "expo",
      "modules",
      "anchatntfy",
      "AppLaunch.kt",
    );
    expect(activity).toContain("startActivity(AppLaunch.forwardedShare(this, intent))");
    expect(activity).toMatch(/finally\s*\{\s*finish\(\)/);
    const forwarded = launch.slice(launch.indexOf("fun forwardedShare"));
    expect(forwarded).toContain("Intent(shared)"); // action, type, extras, ClipData travel with the copy
    expect(forwarded).toContain("component = launch.component");
    for (const flag of [
      "FLAG_ACTIVITY_NEW_TASK",
      "FLAG_ACTIVITY_CLEAR_TOP",
      "FLAG_ACTIVITY_SINGLE_TOP",
      "FLAG_GRANT_READ_URI_PERMISSION",
    ]) {
      expect(forwarded).toContain(flag);
    }
    // The sharer's own launch flags (a chooser's MULTIPLE_TASK | NEW_DOCUMENT) are
    // replaced, never kept: kept, they started MainActivity in a second task of
    // ours.
    expect(forwarded).toMatch(/\bflags = Intent\.FLAG_ACTIVITY_NEW_TASK/);
    expect(forwarded).not.toContain("addFlags(");
  });

  it("the runtime reads the share where the trampoline delivers it: MainActivity's launch intent and onNewIntent", () => {
    const lib = (f: string) =>
      readFileSync(
        join(
          ROOT,
          "node_modules",
          "expo-share-intent",
          "android",
          "src",
          "main",
          "java",
          "expo",
          "modules",
          "shareintent",
          f,
        ),
        "utf8",
      );
    expect(lib("ExpoShareIntentReactActivityLifecycleListener.kt")).toContain(
      "activity?.intent?.type",
    );
    expect(lib("ExpoShareIntentModule.kt")).toMatch(/OnNewIntent\s*\{\s*handleShareIntent\(it\)/);
  });
});

describe("the dependency and its patch", () => {
  it("is pinned to the version for Expo SDK 57, with a patch that keeps the Android copy in its own directory under our name", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.dependencies["expo-share-intent"]).toBe("8.0.1");
    expect(pkg.pnpm.patchedDependencies["expo-share-intent@8.0.1"]).toBe(
      "patches/expo-share-intent@8.0.1.patch",
    );
    const patch = read("patches", "expo-share-intent@8.0.1.patch");
    // Its own directory, swept by the app and erased with it...
    expect(patch).toContain('File(context.cacheDir, "ShareIntent")');
    // ...a name of ours, with the sender's display name reduced to a file name:
    // `../databases/x` as a path walked out of the cache directory.
    expect(patch).toContain("${UUID.randomUUID()}_${File(fileName).name}");
    expect(patch).not.toMatch(/^\+.*File\(context\.cacheDir, fileName\)/m);
  });

  it("the JS and the native directory name agree", () => {
    expect(read("src", "features", "share", "shareFileOps.ts")).toContain("ShareIntent/");
    expect(read("src", "shared", "mediaPaths.ts")).toContain("`${dir}ShareIntent/`");
  });

  it("the share URL the extension opens the app with is not routed as a screen", () => {
    // A group link below is parked with its 30-minute timer: fake, so none is left running.
    jest.useFakeTimers();
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { redirectSystemPath } = require(join(ROOT, "src", "app", "+native-intent.tsx"));
    // A cold start has to start somewhere: the home route, as any launch.
    expect(
      redirectSystemPath({ path: "anchat-dev://dataUrl=anchat-devShareKey#media", initial: true }),
    ).toBe("/");
    expect(
      redirectSystemPath({
        path: "anchat://dataUrl=anchatShareKey?nonce=3F2A#media",
        initial: true,
      }),
    ).toBe("/");
    // Warm, it is no navigation at all (null: Expo Router dispatches nothing). Routed
    // to "/", it pushed the root index over the open screen and that index replaced
    // itself with a second chat list, an open chat left mounted beneath it: the
    // composer beneath took the share and the chat the picker pushed on top had
    // nothing (iPhone XR).
    expect(
      redirectSystemPath({ path: "anchat://dataUrl=anchatShareKey#media", initial: false }),
    ).toBeNull();
    expect(
      redirectSystemPath({
        path: "anchat-dev://dataUrl=anchat-devShareKey?nonce=3F2A#media",
        initial: false,
      }),
    ).toBeNull();
    // No other outside address is routed either: a group link is parked for the
    // host, anything else is ignored (opened-link.test.ts holds the gate).
    expect(redirectSystemPath({ path: "anchat://chat/abc", initial: false })).toBeNull();
    expect(redirectSystemPath({ path: "anchat://g/some-slug", initial: false })).toBeNull();
    jest.useRealTimers();
  });
});

describe("the share is read once and its failure is named (vendor patch)", () => {
  const patch = read("patches", "expo-share-intent@8.0.1.patch");

  it("the hook handles the native promise: a rejection becomes the hook's named error", () => {
    expect(patch).toContain("getShareIntent(value).catch(");
    expect(patch).toContain('setError(`share_unreadable: ${e?.code ?? e?.name ?? "Error"}`)');
  });

  it("the native read takes the stored intent BEFORE reading it, and a failed read is notified by name", () => {
    expect(patch).toMatch(
      /val pending = ExpoShareIntentSingleton\.intent\n\+\s+ExpoShareIntentSingleton\.intent = null/,
    );
    expect(patch).toContain('notifyError("share_unreadable: " + e.javaClass.simpleName)');
    expect(patch).toContain("handleShareIntent(pending)");
  });

  it("the activity's own intent is cleared once the share is stored", () => {
    expect(patch).toContain("activity?.intent = Intent()");
  });
});
