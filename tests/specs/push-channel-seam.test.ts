/**
 * Push follows the channel the app was built for:
 * the App Store build is APNs, the Google Play
 * build is FCM, the APK (`direct`) is ntfy only and holds no Firebase code. This
 * spec holds the JavaScript half by the source:
 *
 * 1. Metro resolves `@channel/push` to the build's own transport, and nothing at
 *    run time chooses one.
 * 2. No file a `direct` bundle can reach imports the FCM module or names
 *    Firebase: everything that does lives in `src/channels/play/`, which Metro
 *    blocks for the APK (tests/specs/channel-seam.test.ts holds the block list).
 * 3. The registration reads the channel, registers what it says under the
 *    device's one id, and stops through it.
 *
 * The native half is tests/specs/push-channel-native.test.ts; the built
 * artifacts are judged by scripts/channel-check.mjs
 * (tests/specs/push-channel-check.test.ts).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the Metro helper is CommonJS, as metro.config.js loads it
const metro = require("../../scripts/metro-channels.cjs") as {
  CHANNELS: string[];
  CHANNEL_PUSH_MODULE: string;
  BLOCKED_DIRS: Record<string, string[]>;
  channelModulePath(root: string, channel: string, name?: string): string;
  channelResolveRequest(
    root: string,
    channel: string,
  ): (c: { resolveRequest: (...a: unknown[]) => unknown }, m: string, p: string | null) => unknown;
};

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : walk(p);
    return /\.(ts|tsx|js|cjs|mjs)$/.test(name) ? [p] : [];
  });
}

/** Every module specifier a file names, statically or dynamically. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
    /\brequireNativeModule(?:<[^>]*>)?\(\s*["']([^"']+)["']\s*\)/g,
    /\brequireOptionalNativeModule(?:<[^>]*>)?\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) for (const m of source.matchAll(re)) found.push(m[1]);
  return found;
}

/**
 * The files a `direct` bundle can reach: all of `src/` but the directories
 * Metro blocks for it, the app's entry files, and the JavaScript of every local
 * module under `modules/` (the Play-only ones are under `modules-play/`).
 */
const DIRECT_BLOCKED = metro.BLOCKED_DIRS.direct.map(dir => join(SRC, "channels", dir) + "/");
const DIRECT_REACHABLE = [
  ...walk(SRC).filter(f => !DIRECT_BLOCKED.some(dir => f.startsWith(dir))),
  ...readdirSync(join(ROOT, "modules")).flatMap(m => walk(join(ROOT, "modules", m, "src"))),
  ...["index.js", "index.ts", "index.tsx"].map(f => join(ROOT, f)).filter(existsSync),
];

describe("Metro resolves the push transport per channel", () => {
  it.each([
    ["appstore", "apns"],
    ["play", "fcm"],
    ["direct", "ntfy"],
  ])("%s is %s, by its own file", (channel, provider) => {
    const resolveRequest = metro.channelResolveRequest(ROOT, channel);
    const file = join(ROOT, "src", "channels", channel, "push.ts");
    // MUTATION: @channel/push mapped to one file for every channel - the APK registers FCM, or Play ntfy.
    expect(resolveRequest({ resolveRequest: () => null }, metro.CHANNEL_PUSH_MODULE, null)).toEqual(
      { type: "sourceFile", filePath: file },
    );
    expect(metro.channelModulePath(ROOT, channel, metro.CHANNEL_PUSH_MODULE)).toBe(file);
    const source = read(`src/channels/${channel}/push.ts`);
    expect(source).toMatch(/export const pushChannel = \{/);
    expect(source).toMatch(/\} satisfies PushChannel;/);
    expect(source).toContain(`id: "${channel}"`);
    expect(source).toContain(`provider: "${provider}"`);
    expect(source).toContain(`sentinel: "ANCHAT_PUSH_SENTINEL_${provider.toUpperCase()}"`);
  });

  it("the APK cannot resolve the directory the FCM code lives in", () => {
    // MUTATION: play taken off the APK's block list - a stray import bundles the FCM code.
    expect(metro.BLOCKED_DIRS.direct).toContain("play");
    expect(read("src/channels/play/push.ts")).toContain('from "./fcm"');
  });

  it("@channel/push is named by the one import site only, and channel files by nobody outside", () => {
    const named = walk(SRC).filter(f =>
      specifiers(readFileSync(f, "utf8")).includes(metro.CHANNEL_PUSH_MODULE),
    );
    expect(named.map(f => relative(ROOT, f))).toEqual(["src/channels/push.ts"]);
    const reaching = walk(SRC)
      .filter(f => !f.startsWith(join(SRC, "channels") + "/"))
      .filter(f =>
        specifiers(readFileSync(f, "utf8")).some(s =>
          /channels\/(direct|play|appstore)\/push$/.test(s),
        ),
      );
    // MUTATION: a hook importing @/channels/play/push - the choice made in code, not by the build.
    expect(reaching.map(f => relative(ROOT, f))).toEqual([]);
  });

  it("the suite runs as the APK, the build its stubbed constants name", () => {
    expect(read("tests/jest.config.cjs")).toContain(
      '"^@channel/push$": resolve(APP, "src/channels/direct/push.ts")',
    );
    expect(read("tests/stubs/expo-constants.js")).toContain('anchatChannel: "direct"');
  });
});

describe("nothing a direct build can reach is FCM", () => {
  it("has the files to judge", () => {
    expect(DIRECT_REACHABLE.length).toBeGreaterThan(500);
    expect(DIRECT_REACHABLE).toContain(join(SRC, "channels", "direct", "push.ts"));
    expect(DIRECT_REACHABLE).toContain(join(SRC, "shared", "hooks", "useOramaPushRegistration.ts"));
    expect(DIRECT_REACHABLE).not.toContain(join(SRC, "channels", "play", "fcm.ts"));
  });

  it("no reachable file imports the FCM module, by any name", () => {
    const bad: string[] = [];
    for (const file of DIRECT_REACHABLE) {
      for (const spec of specifiers(readFileSync(file, "utf8"))) {
        if (/fcm|firebase|modules-play/i.test(spec)) bad.push(`${relative(ROOT, file)} -> ${spec}`);
      }
    }
    // MUTATION: `import { getFcmToken } from "@/channels/play/fcm"` in the registration hook.
    expect(bad).toEqual([]);
  });

  it("no reachable file names Firebase or the native FCM module at all, comments included", () => {
    const bad = DIRECT_REACHABLE.filter(file =>
      /firebase|AnchatFcm|anchat-fcm|anchatfcm/i.test(readFileSync(file, "utf8")),
    );
    // MUTATION: requireNativeModule("AnchatFcm") outside src/channels/play - in the APK's bundle.
    expect(bad.map(f => relative(ROOT, f))).toEqual([]);
  });

  it("the FCM code is in the Play channel's directory and nowhere else", () => {
    const holders = walk(SRC)
      .filter(f => /AnchatFcm/.test(readFileSync(f, "utf8")))
      .map(f => relative(ROOT, f));
    expect(holders).toEqual(["src/channels/play/fcm.ts"]);
    // The module is asked for by name and its absence is thrown, never answered for.
    const fcm = read("src/channels/play/fcm.ts");
    expect(fcm).toContain('requireNativeModule<NativeFcm>("AnchatFcm")');
    // MUTATION: an optional lookup - a Play build without its module registers nothing, silently.
    expect(fcm).not.toMatch(/requireOptionalNativeModule|catch/);
  });

  it("each sentinel lives in its channel's file alone", () => {
    for (const [channel, name] of [
      ["appstore", "APNS"],
      ["play", "FCM"],
      ["direct", "NTFY"],
    ]) {
      const holders = walk(SRC)
        .filter(f => readFileSync(f, "utf8").includes(`ANCHAT_PUSH_SENTINEL_${name}`))
        .map(f => relative(ROOT, f));
      // MUTATION: a sentinel copied into shared code - every bundle holds it and the bundle check is blind.
      expect([channel, holders]).toEqual([channel, [`src/channels/${channel}/push.ts`]]);
    }
  });
});

describe("the registration reads the channel", () => {
  const hook = read("src/shared/hooks/useOramaPushRegistration.ts");

  it("starts the channel's receiver, and no platform test picks a provider", () => {
    expect(hook).toContain('import { pushChannel } from "@/channels/push";');
    // The keeper asks the channel for the token (`pushTokensOfPhone`); the hook only
    // starts what the device listens with.
    expect(hook).toContain("await pushChannel.syncReceiver(userId);");
    expect(read("src/infrastructure/notify/pushTopicRuntime.ts")).toContain(
      "await pushChannel.resolveRegistration(accountId)",
    );
    // MUTATION: `Platform.OS === "android" ? "ntfy" : "apns"` back in the hook - Play registers ntfy.
    expect(hook).not.toMatch(/provider:\s*"(ntfy|fcm|apns)"/);
    expect(hook).not.toMatch(/startNtfySubscription|stopNtfySubscription|getOrCreateNtfyTopic/);
    expect(hook).not.toMatch(/ENV\.CHANNEL/);
  });

  it("registers the topics again when the transport replaces the address, and lets go of the listener", () => {
    // MUTATION: no listener - a token FCM replaced while the app runs is never registered.
    expect(hook).toMatch(
      /pushChannel\.onRegistrationReplaced\(\(\) => \{\s*void sync\("registration-replaced"\);\s*void pushTopicKeeper\(\)\.refreshSaid\("token"\);/,
    );
    expect(hook).toContain("registrationReplacedUnsub();");
    expect(read("src/channels/play/push.ts")).toMatch(
      /onRegistrationReplaced: listener => addFcmTokenListener\(\(\) => listener\(\)\)/,
    );
  });

  it("stops this device's receiving through the channel: leaving push, and logout", () => {
    const leave = hook.slice(hook.indexOf("const leavePush"), hook.indexOf("// ONE AT A TIME"));
    expect(leave).toContain("await leavePushTopics(userId, { clear: true });");
    expect(leave).toContain("await pushChannel.stopReceiver();");
    const logout = hook.slice(hook.indexOf('auth.status === "unauthenticated"'));
    // MUTATION: the stop left Android-and-ntfy only - a logged-out Play phone keeps its FCM token.
    expect(logout.slice(0, logout.indexOf("return;"))).toMatch(/pushChannel\s*\.stopReceiver\(\)/);
    expect(read("src/channels/play/push.ts")).toMatch(
      /async stopReceiver\(\) \{\s*await deleteFcmToken\(\);/,
    );
    // The APK's stop takes its topics with it, whatever the stop came to.
    // MUTATION: the topics kept past a sign-out — the secret outlives the account here.
    expect(read("src/channels/direct/push.ts")).toMatch(
      /async stopReceiver\(\) \{\s*try \{\s*await stopNtfySubscription\(\);\s*\} finally \{\s*await forgetTopics\(null\);/,
    );
  });

  it("every channel forgets what it keeps of the registrations, and the launch sweep asks it", () => {
    expect(read("src/channels/pushTypes.ts")).toMatch(
      /forgetRegistrations\(keep: ReadonlySet<string> \| null\): Promise<void>;/,
    );
    expect(read("src/channels/direct/push.ts")).toContain("forgetRegistrations: forgetTopics,");
    for (const store of ["src/channels/play/push.ts", "src/channels/appstore/push.ts"]) {
      expect(read(store)).toContain("async forgetRegistrations() {},");
    }
    // By the phone's registry, beside the other records of accounts no longer here.
    // MUTATION: the call removed — the topic of a wipe cut short stays until a sign-out.
    expect(read("src/features/settings/services/eraseAccountFiles.ts")).toMatch(
      /erasePhoneRecordsOfUnknownAccounts\(onDevice\)\);[\s\S]{0,200}await quietly\(\(\) => pushChannel\.forgetRegistrations\(onDevice\)\);/,
    );
  });

  it("the Play build registers the FCM token it is handed, read at every registration", () => {
    const play = read("src/channels/play/push.ts");
    expect(play).toMatch(/return \{ provider: "fcm", token: await getFcmToken\(\) \};/);
    expect(play).toContain("holdsOwnConnection: false");
    // The APK is exactly the ntfy topic it always was.
    const direct = read("src/channels/direct/push.ts");
    expect(direct).toMatch(
      /return \{ provider: "ntfy", token: await getOrCreateNtfyTopic\(userId\) \};/,
    );
    expect(read("src/channels/direct/ntfyTopics.ts")).toContain(
      "return `anchat_${toHex(randomBytes(16))}`;",
    );
    expect(direct).toContain("holdsOwnConnection: true");
  });

  it("only a build that holds its own connection has the battery permission", () => {
    const backends = read("src/infrastructure/permissions/backends.ts");
    // MUTATION: the Play build asking for the battery exemption - against Play policy, and for a stream it does not hold.
    expect(backends).toMatch(
      /if \(kind === "batteryOptimization"\) return pushChannel\.holdsOwnConnection;/,
    );
  });
});
