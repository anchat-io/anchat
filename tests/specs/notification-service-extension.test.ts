/**
 * The Notification Service Extension that composes each alert
 * push from the notification directory.
 *
 * Swift cannot run under Node, so this holds what can be held here:
 *
 *   1. THE PLUGIN, RUN FOR REAL on an Expo-generated Xcode project (the xcode library
 *      the prebuild uses): the target, its bundle id, deployment target, embedding,
 *      dependency, sources, and the entitlements / Info.plist written from ONE source
 *      (plugins/notifyIds.js) that app.config.js also feeds the app;
 *   2. THE SWIFT SOURCES at the source: reads `body`, keys the directory by the
 *      account the wake's tag `t` maps to (no wake names an account),
 *      keeps userInfo / badge / sound, never logs a name, delivers
 *      the best attempt once and on expiry;
 *   3. THE PUSHKIT DELEGATE the plugin injects, rendered: reads hasVideo and
 *      callerUserId and names the caller from the directory;
 *   4. THE TITLE RULES from ONE table, modules/anchat-notify/wake-composition.json,
 *      the table the Android composer is held to as well: the plugin embeds it in the
 *      extension, the Swift spells none of its strings, and every row of
 *      tests/fixtures/wake-compose-table.json (the cases) follows from it. The Swift
 *      composer is also RUN against those rows by tests/harness/ios-nse/run.sh.
 */
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

// The xcode library is the one expo's config-plugins uses; it is not a direct dependency.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const xcode = require(
  require.resolve("xcode", {
    paths: [
      require.resolve("@expo/config-plugins", { paths: [require.resolve("expo/package.json")] }),
    ],
  }),
);
// eslint-disable-next-line @typescript-eslint/no-require-imports
const plugin = require(join(ROOT, "plugins", "withNotificationServiceExtension.js"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ids = require(join(ROOT, "plugins", "notifyIds.js"));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const pushKit = require(join(ROOT, "plugins", "withPushKitAppDelegate.js"));

const FIXTURE = join(ROOT, "tests", "fixtures", "expo-app.pbxproj");
const PLATFORM_ROOT = join(ROOT, "ios");
const APP_BUNDLE = "com.example.anchat.dev";

type Section = Record<string, any>;

function parseProject() {
  const project = xcode.project(FIXTURE);
  project.parseSync();
  return project;
}

function addTarget(project: any) {
  plugin.addExtensionTarget(project, {
    appBundleId: APP_BUNDLE,
    projectRoot: ROOT,
    platformProjectRoot: PLATFORM_ROOT,
  });
}

const unquote = (s: unknown) => String(s).replace(/^"|"$/g, "");
const isItem = ([key]: [string, unknown]) => !key.endsWith("_comment");

function targetsNamed(project: any, name: string): Array<[string, Section]> {
  return Object.entries(project.pbxNativeTargetSection() as Section)
    .filter(isItem)
    .filter(([, t]) => unquote(t.name) === name) as Array<[string, Section]>;
}

function configsOf(project: any, target: Section): Section[] {
  const list = (project.pbxXCConfigurationList() as Section)[target.buildConfigurationList];
  return list.buildConfigurations.map(
    (c: { value: string }) => (project.pbxXCBuildConfigurationSection() as Section)[c.value],
  );
}

/** `<key>K</key><string>V</string>` pairs of an XML plist, flat. */
function plistStrings(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of xml.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g))
    out[m[1]] = m[2];
  return out;
}

/** `<key>K</key><array><string>…` of an XML plist. */
function plistArrays(xml: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const m of xml.matchAll(/<key>([^<]+)<\/key>\s*<array>([\s\S]*?)<\/array>/g)) {
    out[m[1]] = [...m[2].matchAll(/<string>([^<]*)<\/string>/g)].map(s => s[1]);
  }
  return out;
}

function appConfig(variant: "development" | "production") {
  const saved = process.env.APP_VARIANT;
  const savedChannel = process.env.ANCHAT_CHANNEL;
  process.env.APP_VARIANT = variant;
  process.env.ANCHAT_CHANNEL = "direct";
  try {
    const path = join(ROOT, "app.config.js");
    delete require.cache[path];
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(path);
  } finally {
    if (saved === undefined) delete process.env.APP_VARIANT;
    else process.env.APP_VARIANT = saved;
    if (savedChannel === undefined) delete process.env.ANCHAT_CHANNEL;
    else process.env.ANCHAT_CHANNEL = savedChannel;
    delete require.cache[join(ROOT, "app.config.js")];
  }
}

describe("the plugin adds the extension target to an Expo-generated Xcode project", () => {
  it("adds exactly one app-extension target with the app's bundle id as prefix", () => {
    const project = parseProject();
    addTarget(project);
    const found = targetsNamed(project, "NotificationService");
    expect(found).toHaveLength(1);
    const [, target] = found[0];
    expect(unquote(target.productType)).toBe("com.apple.product-type.app-extension");
    for (const config of configsOf(project, target)) {
      expect(unquote(config.buildSettings.PRODUCT_BUNDLE_IDENTIFIER)).toBe(
        `${APP_BUNDLE}.NotificationService`,
      );
    }
  });

  it("takes the app's deployment target, Swift version and device family", () => {
    const project = parseProject();
    const app = project.getTarget("com.apple.product-type.application");
    const appSettings = configsOf(project, app.target)[0].buildSettings;
    addTarget(project);
    const [, target] = targetsNamed(project, "NotificationService")[0];
    for (const { buildSettings } of configsOf(project, target)) {
      expect(buildSettings.IPHONEOS_DEPLOYMENT_TARGET).toBe(appSettings.IPHONEOS_DEPLOYMENT_TARGET);
      expect(buildSettings.SWIFT_VERSION).toBe(appSettings.SWIFT_VERSION);
      expect(buildSettings.TARGETED_DEVICE_FAMILY).toBe(appSettings.TARGETED_DEVICE_FAMILY);
      expect(buildSettings.CODE_SIGN_ENTITLEMENTS).toBe(
        "NotificationService/NotificationService.entitlements",
      );
      expect(buildSettings.INFOPLIST_FILE).toBe(
        "NotificationService/NotificationService-Info.plist",
      );
      expect(buildSettings.APPLICATION_EXTENSION_API_ONLY).toBe("YES");
    }
  });

  it("refuses to guess a deployment target the app does not name", () => {
    const project = parseProject();
    const app = project.getTarget("com.apple.product-type.application");
    for (const { buildSettings } of configsOf(project, app.target))
      delete buildSettings.IPHONEOS_DEPLOYMENT_TARGET;
    expect(() => addTarget(project)).toThrow(/IPHONEOS_DEPLOYMENT_TARGET/);
  });

  it("passes the app's development team on when it names one, and invents none when it does not", () => {
    const without = parseProject();
    addTarget(without);
    const [, plain] = targetsNamed(without, "NotificationService")[0];
    for (const { buildSettings } of configsOf(without, plain)) {
      expect(buildSettings.DEVELOPMENT_TEAM).toBeUndefined();
    }

    const withTeam = parseProject();
    const app = withTeam.getTarget("com.apple.product-type.application");
    for (const { buildSettings } of configsOf(withTeam, app.target))
      buildSettings.DEVELOPMENT_TEAM = "ABCDE12345";
    addTarget(withTeam);
    const [, signed] = targetsNamed(withTeam, "NotificationService")[0];
    for (const { buildSettings } of configsOf(withTeam, signed)) {
      expect(buildSettings.DEVELOPMENT_TEAM).toBe("ABCDE12345");
    }
  });

  it("embeds the extension in the app, after Resources and before the script phases, and makes the app depend on it", () => {
    const project = parseProject();
    addTarget(project);
    const app = project.getTarget("com.apple.product-type.application");
    const phases: Array<{ comment: string; value: string }> = app.target.buildPhases;
    const names = phases.map(p => p.comment);
    const embedAt = names.indexOf("Copy Files");
    expect(embedAt).toBeGreaterThan(names.indexOf("Resources"));
    expect(embedAt).toBeLessThan(names.indexOf("Bundle React Native code and images"));

    const embed = (project.hash.project.objects.PBXCopyFilesBuildPhase as Section)[
      phases[embedAt].value
    ];
    expect(embed.dstSubfolderSpec).toBe(13); // PlugIns
    const embedded = embed.files.map((f: { comment: string }) => f.comment);
    expect(embedded).toEqual(["NotificationService.appex in Copy Files"]);

    const [extensionKey] = targetsNamed(project, "NotificationService")[0];
    const dependencies = app.target.dependencies.map(
      (d: { value: string }) =>
        (project.hash.project.objects.PBXTargetDependency as Section)[d.value].target,
    );
    expect(dependencies).toContain(extensionKey);
  });

  it("compiles its own files, the generated table and the module's two Swift files, referenced in place", () => {
    const project = parseProject();
    addTarget(project);
    const [, target] = targetsNamed(project, "NotificationService")[0];
    const objects = project.hash.project.objects as Section;
    const sourcesPhase = target.buildPhases
      .map((p: { value: string }) => objects.PBXSourcesBuildPhase[p.value])
      .find(Boolean);
    const compiled = sourcesPhase.files.map((f: { comment: string }) =>
      unquote(f.comment.split(" in ")[0]),
    );
    expect(compiled.sort()).toEqual(
      [
        "CoreDepositPeek.swift",
        "DepositTeller.swift",
        "DepositTelling.swift",
        "MailboxPeek.swift",
        "NotificationDirectory.swift",
        "NotificationDirectoryStore.swift",
        "NotificationService.swift",
        "PeekShare.swift",
        "PeekShareStore.swift",
        // The phone's push tag table, read for a deposit's `t`.
        "PushTagStore.swift",
        "WakeCompositionTable.swift",
        "WakeComposer.swift",
      ].sort(),
    );

    // The shared group is rooted at the module folder, relative to ios/: it resolves to the real files.
    const group = Object.values(objects.PBXGroup as Section).find(
      g => typeof g === "object" && String(g.name).startsWith("AnchatNotify"),
    ) as Section;
    expect(unquote(group.sourceTree)).toBe("SOURCE_ROOT");
    for (const child of group.children) {
      expect(existsSync(join(PLATFORM_ROOT, unquote(group.path), child.comment))).toBe(true);
    }
  });

  it("writes every group name as a plain OpenStep identifier or a quoted string", () => {
    const project = parseProject();
    addTarget(project);
    const names = [...project.writeSync().matchAll(/^\s*name = (.*);$/gm)].map(m => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(/^(?:[A-Za-z0-9_./$-]+|".*")$/);
  });

  it("is idempotent: a second run, and a run on the written project, add nothing", () => {
    const project = parseProject();
    addTarget(project);
    const once = project.writeSync();
    addTarget(project);
    expect(project.writeSync()).toBe(once);

    const dir = mkdtempSync(join(tmpdir(), "nse-pbx-"));
    try {
      const written = join(dir, "project.pbxproj");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("node:fs").writeFileSync(written, once);
      const reparsed = xcode.project(written);
      reparsed.parseSync();
      addTarget(reparsed);
      expect(targetsNamed(reparsed, "NotificationService")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails loudly when the Expo config lacks what the extension needs", () => {
    expect(() => plugin({ ios: { bundleIdentifier: APP_BUNDLE } })).toThrow(/buildNumber/);
    expect(() => plugin({})).toThrow(/bundleIdentifier/);
  });
});

describe("the entitlements and Info.plist come from ONE source, shared with the app", () => {
  it.each(["development", "production"] as const)(
    "%s: the extension's files carry exactly the app's ids",
    variant => {
      const config = appConfig(variant);
      const bundle: string = config.ios.bundleIdentifier;
      const dir = mkdtempSync(join(tmpdir(), "nse-files-"));
      try {
        plugin.writeExtensionFiles({
          projectRoot: ROOT,
          platformProjectRoot: dir,
          appBundleId: bundle,
          version: config.version,
          buildNumber: String(config.ios.buildNumber),
        });
        const infoXml = readFileSync(
          join(dir, "NotificationService", "NotificationService-Info.plist"),
          "utf8",
        );
        const entXml = readFileSync(
          join(dir, "NotificationService", "NotificationService.entitlements"),
          "utf8",
        );
        expect(infoXml + entXml).not.toContain("{{");
        expect(existsSync(join(dir, "NotificationService", "WakeCompositionTable.swift"))).toBe(
          true,
        );

        const info = plistStrings(infoXml);
        expect(info.AnchatNotifyAppGroup).toBe(config.ios.infoPlist.AnchatNotifyAppGroup);
        expect(info.AnchatNotifyKeychainGroup).toBe(config.ios.infoPlist.AnchatNotifyKeychainGroup);
        expect(info.AnchatNotifyAppGroup).toBe(`group.${bundle}`);
        expect(info.AnchatNotifyKeychainGroup).toBe(`$(AppIdentifierPrefix)${bundle}.notify`);
        expect(info.CFBundleShortVersionString).toBe(config.version);
        expect(info.CFBundleVersion).toBe(String(config.ios.buildNumber));
        expect(info.NSExtensionPointIdentifier).toBe("com.apple.usernotifications.service");
        expect(info.NSExtensionPrincipalClass).toBe("$(PRODUCT_MODULE_NAME).NotificationService");

        const ent = plistArrays(entXml);
        const appEnt = config.ios.entitlements;
        expect(ent["com.apple.security.application-groups"]).toEqual(
          appEnt["com.apple.security.application-groups"],
        );
        expect(ent["keychain-access-groups"]).toEqual([appEnt["keychain-access-groups"][1]]);
        // The ids module's account of the extension is what the file says.
        expect(ids.EXTENSION_TARGET_NAME).toBe("NotificationService");
        expect(ids.extensionBundleId(bundle)).toBe(`${bundle}.NotificationService`);
        expect(ids.extensionEntitlements(bundle)).toEqual(ent2obj(ent));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("neither app.config.js nor the plugin spells an id of its own", () => {
    for (const file of ["app.config.js", "plugins/withNotificationServiceExtension.js"]) {
      const src = read(file);
      expect(src).toContain("notifyIds");
      expect(src).not.toMatch(/`group\./);
      expect(src).not.toMatch(/"group\./);
      expect(src).not.toMatch(/\.notify`/);
    }
  });

  it("registers the plugin above expo-build-properties, whose deployment target it copies", () => {
    const src = read("app.config.js");
    const at = src.indexOf('"./plugins/withNotificationServiceExtension"');
    expect(at).toBeGreaterThan(-1);
    // A mod registered earlier runs later (withMod wraps the previous one).
    expect(at).toBeLessThan(src.indexOf('"expo-build-properties"'));
    expect(ids.extensionBundleId("x")).toBe("x.NotificationService");
  });
});

function ent2obj(ent: Record<string, string[]>) {
  return {
    "com.apple.security.application-groups": ent["com.apple.security.application-groups"],
    "keychain-access-groups": ent["keychain-access-groups"],
  };
}

describe("NotificationService.swift", () => {
  const src = read("native", "ios-nse", "NotificationService.swift");

  it('reads the wake from userInfo["body"], where the APNs provider nests it', () => {
    expect(src).toMatch(/wakeKey = "body"/);
    expect(src).toContain("userInfo[wakeKey] as? [String: Any]");
    expect(read("native", "ios-nse", "NotificationService.swift")).not.toMatch(
      /userInfo\["(type|recipientUserId)"\]/,
    );
  });

  it("opens the directory of the account the wake's tag maps to, through the shared store", () => {
    // MUTATION: `wake["recipientUserId"]` read — no wake names an account.
    expect(src).toContain(
      "guard let recipient = wakeAccount(wake, onNote: { tagProblem = $0 }) else {",
    );
    expect(src).not.toMatch(/wake\["recipientUserId"\]/);
    expect(src).toContain("NotificationDirectory.load(accountId: recipient)");
    expect(read("modules", "anchat-notify", "ios", "NotificationDirectory.swift")).toContain(
      "NotificationDirectoryStore.read(accountId: accountId)",
    );
    // No second copy of the store's logic in the extension.
    expect(src).not.toMatch(/SecItem|AES\.GCM|containerURL/);
  });

  it("sets title, body and thread, and leaves userInfo and sound as they came", () => {
    expect(src).toMatch(/content\.title = title/);
    expect(src).toMatch(/content\.body = body/);
    expect(src).toMatch(/content\.threadIdentifier = thread/);
    // The wake types composed from the directory change none of them. (A `deposit` push is the one
    // that carries a conversation for its tap, in `tellDeposit`: tests/specs/deposit-telling-source.test.ts;
    // a wake read at its position has the ids it read merged in, in `merge`, below;
    // and a catch-up's own requests are new contents carrying their wakes, in `post`.)
    const withoutDeposit = src
      .replace(/private func tellDeposit[\s\S]*?\n {4}}\n/, "")
      .replace(/private func merge\([\s\S]*?\n {4}}\n/, "")
      .replace(/private func post\([\s\S]*?\n {4}}\n/, "");
    expect(withoutDeposit).not.toMatch(
      /\.(userInfo|sound|categoryIdentifier|interruptionLevel)\s*=[^=]/,
    );
    // The badge is the device's, never the server's count: dropped, then composed from the
    // directory's base (tests/specs/notification-directory-wiring.test.ts).
    expect(withoutDeposit.match(/content\.badge = \S+/g)).toEqual([
      "content.badge = nil",
      "content.badge = Self.badge(of:",
      "content.badge = Self.badge(of:",
    ]);
  });

  it("a muted conversation's message or pin is an EMPTY content, logged", () => {
    // MUTATION: `.quiet` handled like a kept placeholder — the muted group's push shows as it came.
    expect(src).toMatch(
      /case \.quiet\(let reason\):\s*(\/\/[^\n]*\s*)*setBestAttempt\(UNMutableNotificationContent\(\)\)\s*Self\.log\.notice\("nothing to tell: \\\(reason, privacy: \.public\)"\)/,
    );
    const composer = read("native", "ios-nse", "WakeComposer.swift");
    expect(composer).toContain(
      'static let mutableTypes: Set<String> = ["message.new", "message.pinned"]',
    );
    // The mute is read BEFORE anything is composed, from the directory, with the room's id.
    const compose = composer.slice(composer.indexOf("static func compose("));
    const muted = compose.indexOf("directory.isMuted(");
    expect(muted).toBeGreaterThan(-1);
    expect(muted).toBeLessThan(compose.indexOf("switch Source.parse(rule.title"));
    expect(compose.slice(muted, muted + 200)).toContain('wake["roomConversationId"]');
    // The wake's own `mention` flag is not read: a server wake cannot know one.
    expect(compose.slice(0, compose.indexOf("let title: String"))).not.toMatch(/wake\["mention"\]/);
    // The directory's rule: a room is muted with its parent group, from `groups` and the entries.
    const directory = read("modules", "anchat-notify", "ios", "NotificationDirectory.swift");
    const isMuted = directory.slice(directory.indexOf("public func isMuted(conversationId:"));
    expect(isMuted).toContain("for id in [conversationId, roomConversationId]");
    expect(isMuted).toContain("conversation(id)?.parentGroupId");
    expect(isMuted).toContain("group(id)?.isMuted(at: now)");
  });

  it("threads by the conversation id the wake carries", () => {
    expect(src).toMatch(/wake\?\["conversationId"\] as\? String/);
  });

  it("uses the type's generic wording when the directory cannot name the wake, and logs why", () => {
    expect(src).toMatch(
      /case \.generic\(let title, let body, let reason\):\s*content\.badge = [^\n]*\s*apply\(title: title, body: body, thread: Self\.conversationId\(content\.userInfo\), to: content\)\s*Self\.log\.error\("used the generic wording: \\\(reason, privacy: \.public\)"\)/,
    );
    // No directory (unreadable, a tag that maps to no account) goes to the composer as a problem,
    // never as an empty directory.
    // MUTATION: the error interpolated — an unreadable file's description carries
    // its path, which carries the account id, into a `.public` log line.
    expect(src).toContain("directoryProblem: Self.directoryProblem(error)");
    expect(src).not.toMatch(/directoryProblem: "\\\(error\)"/);
    const problem = src.slice(src.indexOf("static func directoryProblem"));
    expect(problem.slice(0, problem.indexOf("\n    }\n"))).not.toContain("\\(");
    for (const loadCase of ["missing", "unreadable", "malformed"])
      expect(problem).toContain(`case .${loadCase}`);
    // The tag's own reason, a fixed text (never the tag or an account), is the problem named.
    expect(src).toContain("wake: wake, directory: nil, directoryProblem: tagProblem, now: now)");
  });

  it("delivers the push unchanged, logged at a level Console shows, when it cannot be composed at all", () => {
    expect(src).toMatch(
      /case \.keepPlaceholder\(let reason\):\s*Self\.log\.error\("kept placeholder: \\\(reason, privacy: \.public\)"\)/,
    );
    expect(src).toContain("the content is not mutable");
    expect(src).not.toMatch(/log\.(debug|info)\(/);
    const kept = src.indexOf("case .keepPlaceholder(let reason):");
    expect(src.slice(kept, src.indexOf("deliver()", kept))).not.toContain("apply(");
  });

  it("logs no name: only reasons, types and the error of the directory", () => {
    const interpolations = [...src.matchAll(/log\.\w+\("([^"\n]*(?:\\"[^"\n]*)*)"/g)].flatMap(m =>
      [...m[1].matchAll(/\\\(([^)]*)\)/g)].map(i => i[1]),
    );
    // `Self.said(counts`: the deposit's numbers (deposits, told, refused, more), never a value.
    for (const expression of interpolations)
      expect(expression).toMatch(/^(reason(, privacy: \.public)?|Self\.said\(counts)$/);
    expect(interpolations.length).toBeGreaterThanOrEqual(2);
    // Reasons built in this file interpolate only these.
    const reasons = [...src.matchAll(/keepPlaceholder\(reason: "([^\n]*)"\)/g)].flatMap(m =>
      [...m[1].matchAll(/\\\(([^)]*)\)/g)].map(i => i[1]),
    );
    for (const expression of reasons)
      expect(["wakeKey", "WakeComposer.version", "type", "error"]).toContain(expression);
    // The composer's reasons name a type or a field of the wake ("callerUserId"), never a value.
    const composer = read("native", "ios-nse", "WakeComposer.swift");
    for (const m of composer.matchAll(/(?:reason: |notes\.append\()"([^\n]*)"/g)) {
      for (const i of m[1].matchAll(/\\\(([^)]*)\)/g)) expect(["type", "field"]).toContain(i[1]);
    }
  });

  it("delivers the best attempt once, also when the system runs out of time", () => {
    expect(src).toMatch(/override func serviceExtensionTimeWillExpire\(\) \{[^}]*deliver\(\)/);
    const deliver = src.slice(src.indexOf("private func deliver()"));
    expect(deliver).toContain("contentHandler = nil");
    expect(deliver).toContain("lock.lock()");
  });
});

describe("the PushKit delegate the plugin injects", () => {
  const rendered = pushKit.modifyAppDelegate(
    [
      "import Expo",
      "import React",
      "",
      "@UIApplicationMain",
      "public class AppDelegate: ExpoAppDelegate {",
      "  var window: UIWindow?",
      "  public override func application(_ a: UIApplication, didFinishLaunchingWithOptions o: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {",
      "    return super.application(application, didFinishLaunchingWithOptions: launchOptions)",
      "  }",
      "}",
      "",
      "class ReactNativeDelegate: ExpoReactNativeFactoryDelegate {",
      "}",
      "",
    ].join("\n"),
  ) as string;

  // The push is a topic wake `{v, type: "ring", t, r}`; the call's fields come from the
  // opened seal (RingSeal), never from the push (ring-seal-native-source, callkit-ring-uuid).
  it("reads the ring's `t` and `r` at the top level, and nothing of the call from the push", () => {
    expect(rendered).toContain('let tag = (dict["t"] as? String) ?? ""');
    expect(rendered).toContain('let rText = (dict["r"] as? String) ?? ""');
    expect(rendered).toContain('info["hasVideo"] = opened.hasVideo');
    expect(rendered).not.toContain("callType");
    expect(rendered).not.toContain('dict["callerUserId"]');
    expect(rendered).not.toContain('dict["recipientUserId"]');
    expect(rendered).not.toContain('callerName"]');
    expect(rendered).not.toContain('dict["data"]');
  });

  it('names the caller from the directory, falling back to "AnChat call" only with a logged reason', () => {
    expect(rendered).toContain("NotificationDirectory.load(accountId: account)");
    expect(rendered).toContain("directory.userName(userId)");
    expect(rendered).toContain('unnamedCaller = "AnChat call"');
    const helper = rendered.slice(rendered.indexOf("private func callerDisplayName"));
    expect(helper.slice(0, helper.indexOf("\n  }\n")).match(/pushKitLog\.error\(/g)).toHaveLength(
      1,
    );
    // "Incoming call" is the locked ring's alone (no unlock since boot: nothing can name it).
    expect(rendered.match(/"Incoming call"/g)).toHaveLength(1);
    expect(rendered).toContain('private static let lockedCaller = "Incoming call"');
  });

  it("reports the call synchronously, before the completion handler, and imports what it uses", () => {
    expect(rendered).toMatch(
      /RNCallKeep\.reportNewIncomingCall\([\s\S]*localizedCallerName: callerName[\s\S]*withCompletionHandler: reported/,
    );
    expect(rendered).toContain("let reported: () -> Void = stale");
    // Our module is imported `internal`, as SDK 57's ExpoModulesProvider imports it (one access
    // level per module across the target), never bare.
    expect(rendered).toContain("internal import AnchatNotify\n");
    expect(rendered).not.toMatch(/(^|\n)import AnchatNotify\n/);
    expect(rendered).toContain("import os");
    expect(rendered).toContain("os.Logger(");
    // The name lookup is a plain synchronous call: no async hop before the report.
    const method = rendered.slice(
      rendered.indexOf("didReceiveIncomingPushWith"),
      rendered.indexOf("private static let pushKitLog"),
    );
    expect(method).not.toMatch(/DispatchQueue|Task \{|async|await/);
  });

  it("injects idempotently, and adds a missing import to a project prebuilt with an earlier set", () => {
    expect(pushKit.modifyAppDelegate(rendered)).toBe(rendered);
    const old = rendered.replace("internal import AnchatNotify\n", "").replace("import os\n", "");
    expect(pushKit.modifyAppDelegate(old)).toContain("internal import AnchatNotify\nimport os\n");
    // A project prebuilt with the bare import (SDK 54) is rewritten, never given a second import.
    const bare = rendered.replace("internal import AnchatNotify\n", "import AnchatNotify\n");
    const fixed = pushKit.modifyAppDelegate(bare);
    expect(fixed.match(/import AnchatNotify\n/g)).toHaveLength(1);
    expect(fixed).toContain("internal import AnchatNotify\n");
  });

  it("CallKeepService.ios reads hasVideo and callKind, not callType or callerName", () => {
    const src = read("src", "calling", "native", "CallKeepService.ios.ts");
    const parse = src.slice(
      src.indexOf("private parseNotificationPayload"),
      src.indexOf("// Outgoing Calls"),
    );
    expect(parse).toContain("data.hasVideo");
    expect(parse).toContain('text("callerUserId")');
    // MUTATION: the ring read by a conversation type again.
    expect(parse).toContain('data.callKind !== "p2p"');
    expect(parse).not.toContain("conversationType");
    expect(parse).not.toMatch(/data\.(callType|call_type|callerName|caller_name|callerId)/);
    expect(parse).toContain('typeof data.hasVideo !== "boolean"');
  });
});

// ---------------------------------------------------------------------------
// The title rules: ONE table, Android and iOS
// ---------------------------------------------------------------------------

const kotlin = read(
  "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/WakeComposer.kt",
);
const swift = read("native/ios-nse/WakeComposer.swift");
type Rule = { title: string; text: string; genericTitle: string; genericText: string };
const composition = JSON.parse(read("modules/anchat-notify/wake-composition.json")) as {
  separator: string;
  types: Record<string, Rule>;
};
const cases = JSON.parse(read("tests/fixtures/wake-compose-table.json")) as {
  directory: {
    conversations: Record<string, { kind: string; title: string }>;
    users: Record<string, string>;
    pendingParticipants: Record<string, string>;
  };
  rows: Array<{
    name: string;
    rule: string;
    wake: Record<string, string>;
    directory: "main" | "none";
    generic?: true;
    ios: { keep?: true; title?: string; body?: string };
    android: { title: string; body: string } | null;
  }>;
};

/** What the shared table says a wake becomes (the semantics its `_about` describes). */
function derive(row: (typeof cases.rows)[number]): {
  title: string;
  body: string;
  generic: boolean;
} {
  const rule = composition.types[row.wake.type];
  const dir = row.directory === "main" ? cases.directory : null;
  const conv = dir?.conversations[row.wake.conversationId];
  let title = rule.title;
  let titleGeneric = false;
  let generic = false;
  if (rule.title === "conv") {
    const room = dir?.conversations[row.wake.roomConversationId ?? ""];
    title = conv
      ? room && conv.kind !== "direct"
        ? conv.title + composition.separator + room.title
        : conv.title
      : rule.genericTitle;
    titleGeneric = !conv;
    generic = titleGeneric;
  }
  let body = titleGeneric ? rule.genericText : rule.text;
  generic ||= !dir && (rule.title === "conv" || /^(participant|user\()/.test(rule.text));
  const participant = /^participant \+ "(.*)"$/.exec(rule.text);
  const user = /^user\((\w+)\)$/.exec(rule.text);
  if (participant) {
    const who = dir?.users[dir.pendingParticipants[row.wake.participantId] ?? ""];
    body = who ? who + participant[1] : rule.genericText;
    generic ||= !who;
  } else if (user) {
    const known = dir?.users[row.wake[user[1]]];
    body = known ?? rule.genericText;
    generic ||= !known;
  }
  return { title, body, generic };
}

describe("the title rules: ONE table, shared by the Android and the iOS composer", () => {
  const rows = cases.rows.filter(r => r.rule !== "subscription" && composition.types[r.rule]);

  it("every type of the table has a case, and every case of a table type follows from the table", () => {
    const covered = new Set(cases.rows.map(r => r.rule));
    for (const type of Object.keys(composition.types)) expect(covered).toContain(type);
    for (const row of rows.filter(r => !r.ios.keep)) {
      const { generic, ...derived } = derive(row);
      expect({ row: row.name, ...row.ios }).toEqual({ row: row.name, ...derived });
      expect({ row: row.name, generic: !!row.generic }).toEqual({ row: row.name, generic });
      // Android and iOS compose the same words for it.
      expect({ row: row.name, ...row.android }).toEqual({ row: row.name, ...row.ios });
    }
  });

  it("the cases that show generic wording say so, and there are such cases", () => {
    expect(rows.some(r => r.generic)).toBe(true);
    expect(rows.some(r => !r.generic && !r.ios.keep)).toBe(true);
  });

  it("the Swift spells no title or text of the table: it reads the embedded table", () => {
    for (const rule of Object.values(composition.types)) {
      for (const text of [rule.title, rule.text, rule.genericTitle, rule.genericText]) {
        // "AnChat" is also the generic title of a subscription, which the table does not carry.
        if (text === "conv" || text === "AnChat" || /^(participant|user\()/.test(text)) continue;
        expect({ text, inSwift: swift.includes(`"${text}"`) }).toEqual({ text, inSwift: false });
      }
    }
    expect(swift).not.toContain(composition.separator === " · " ? '" · "' : composition.separator);
    expect(swift).toContain("WakeCompositionTable.json");
  });

  it("the plugin embeds exactly the table Android is held to", () => {
    const generated: string = plugin.compositionTableSwift(ROOT);
    const embedded = /static let json = #"(.*)"#/.exec(generated);
    expect(embedded).not.toBeNull();
    expect(JSON.parse((embedded as RegExpExecArray)[1])).toEqual({
      separator: composition.separator,
      types: composition.types,
    });
  });

  it("the grammar of the table is the one the Swift parses", () => {
    for (const rule of Object.values(composition.types)) {
      expect(rule.title === "conv" || !/[(+]/.test(rule.title)).toBe(true);
      expect(rule.text === rule.text.trim() || /^participant \+ ".*"$/.test(rule.text)).toBe(true);
    }
    expect(swift).toContain('participant + \\"');
    // The missed call is the app's own notice (`missedCallNotice.ts`); no wake names a user.
    expect(swift).not.toContain('"user("');
  });

  it("the subscription wording (outside the table) is identical to Android's", () => {
    const norm = (text: string) => text.replace(/\$plan|\\\(plan\)/g, "<plan>");
    const fromKotlin: Record<string, string> = {};
    for (const m of kotlin.matchAll(/"(\w+)" -> "((?:[^"\\]|\\.)*)" to "((?:[^"\\]|\\.)*)"/g)) {
      fromKotlin[m[1]] = norm(`${m[2]} | ${m[3]}`);
    }
    const fromSwift: Record<string, string> = {};
    for (const m of swift.matchAll(
      /case "(\w+)":\s*composed = \(\s*"((?:[^"\\]|\\.)*)",\s*"((?:[^"\\]|\\.)*)"\)/g,
    )) {
      fromSwift[m[1]] = norm(`${m[2]} | ${m[3]}`);
    }
    expect(Object.keys(fromKotlin).sort()).toEqual([
      "activated",
      "expired",
      "expiring",
      "reactivated",
      "renewed",
    ]);
    expect(fromSwift).toEqual(fromKotlin);
    expect(kotlin).toContain('"Your subscription changed."');
    expect(swift).toContain('genericSubscriptionText = "Your subscription changed."');
    expect(kotlin).toContain('PLAN_VIP = "VIP"');
    expect(swift).toContain('planVip = "VIP"');
  });

  it("the Swift composer applies the table's generic wording only where a name is missing", () => {
    // Behaviour is run by tests/harness/ios-nse/run.sh; these are the lines it rests on.
    expect(swift).toContain(
      "title = titleOf(entry, wake: wake, directory: directory, notes: &notes)",
    );
    expect(swift).toContain("text = titleIsGeneric ? rule.genericText : rule.text");
    expect(swift).toMatch(/title = rule\.genericTitle\s*titleIsGeneric = true/);
    expect(swift).toContain("return entry.title + table.separator + room.title");
  });

  it("the Swift harness runs these very cases against WakeComposer.swift", () => {
    expect(read("tests/harness/ios-nse/run.sh")).toContain("wake-compose-table.json");
    expect(read("tests/harness/ios-nse/run.sh")).toContain("compositionTableSwift");
    expect(read("tests/harness/ios-nse/main.swift")).toContain(
      "WakeComposer.compose(wake: wake, directory: used)",
    );
    expect(cases.rows.some(r => r.ios.keep)).toBe(true);
  });
});
