/**
 * The channel boundary: the App Store and Play
 * bundles cannot reach the APK's payment code (`src/channels/direct/**`), and the
 * APK cannot reach the store billing code. Held three ways here, by the source:
 *
 * 1. Metro's resolution (scripts/metro-channels.cjs): `@channel/payments` names
 *    the build's own channel, and the other channels' directories are blocked.
 * 2. Every import in `src/` (static, dynamic, require.context): a channel
 *    directory is imported only from inside `src/channels/`, as the seam allows,
 *    and `expo-iap` only by the store driver.
 * 3. The native half: the APK's settings.gradle excludes expo-iap
 *    (plugins/withChannel.js), and the expo-iap plugin is the store builds' only.
 *
 * The produced bundle is judged by `scripts/channel-check.mjs`
 * (tests/specs/channel-check.test.ts holds its rules).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the Metro helper is CommonJS, as metro.config.js loads it
const metro = require("../../scripts/metro-channels.cjs") as {
  CHANNELS: string[];
  CHANNEL_MODULE: string;
  parseBundleChannel(v: unknown): string;
  channelBlockList(root: string, channel: string): RegExp[];
  channelModulePath(root: string, channel: string): string;
  channelResolveRequest(
    root: string,
    channel: string,
    upstream?: (c: unknown, m: string, p: string | null) => unknown,
  ): (c: { resolveRequest: (...a: unknown[]) => unknown }, m: string, p: string | null) => unknown;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a config plugin is CommonJS
const withChannel = require("../../plugins/withChannel.js") as {
  settingsGradleFor(contents: string, channel: string): string;
};

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|js)$/.test(name) ? [p] : [];
  });
}

const CHANNEL_DIRS = ["direct", "store", "appstore", "play"] as const;
type Dir = (typeof CHANNEL_DIRS)[number];

/** Which channel directory a file lies in, or null for anywhere else. */
function dirOf(file: string): Dir | null {
  const rel = relative(join(SRC, "channels"), file);
  if (rel.startsWith("..")) return null;
  const head = rel.split("/")[0];
  return (CHANNEL_DIRS as readonly string[]).includes(head) ? (head as Dir) : null;
}

/** Every module specifier a file names, statically or dynamically. */
function specifiers(source: string): string[] {
  const found: string[] = [];
  const patterns = [
    /\bfrom\s+["']([^"']+)["']/g,
    /\bimport\s+["']([^"']+)["']/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) for (const m of source.matchAll(re)) found.push(m[1]);
  return found;
}

/** The file a specifier points into, for `@/` and relative ones; null for packages. */
function target(file: string, spec: string): string | null {
  if (spec.startsWith("@/")) return join(SRC, spec.slice(2));
  if (spec.startsWith(".")) return resolve(dirname(file), spec);
  return null;
}

/** What each channel directory may import of the others. */
const ALLOWED: Record<Dir | "outside", readonly Dir[]> = {
  outside: [],
  direct: ["direct"],
  store: ["store"],
  appstore: ["appstore", "store"],
  play: ["play", "store"],
};

const FILES = walk(SRC);

describe("Metro resolves the payment code per channel", () => {
  it("has no default channel", () => {
    // MUTATION: an unset channel bundled as the APK (or a store) - a bundle by guess.
    for (const v of [undefined, "", "Direct", "store"]) {
      expect(() => metro.parseBundleChannel(v)).toThrow(/ANCHAT_CHANNEL/);
    }
    expect(metro.CHANNELS).toEqual(["appstore", "play", "direct"]);
  });

  it.each([
    ["appstore", ["direct", "play"]],
    ["play", ["direct", "appstore"]],
    ["direct", ["store", "appstore", "play"]],
  ])("%s blocks %j and nothing of its own", (channel, blocked) => {
    const list = metro.channelBlockList(ROOT, channel);
    const hit = (dir: string) =>
      list.some(re => re.test(join(ROOT, "src", "channels", dir, "index.ts")));
    // MUTATION: direct left off a store's list - the crypto code bundles into the store build.
    for (const dir of blocked) expect([dir, hit(dir)]).toEqual([dir, true]);
    for (const dir of CHANNEL_DIRS.filter(d => !blocked.includes(d))) {
      expect([dir, hit(dir)]).toEqual([dir, false]);
    }
    // The seam itself is never blocked.
    expect(list.some(re => re.test(join(ROOT, "src", "channels", "payments.ts")))).toBe(false);
  });

  it("maps @channel/payments to the build's own channel and hands every other name on", () => {
    for (const channel of metro.CHANNELS) {
      const resolveRequest = metro.channelResolveRequest(ROOT, channel);
      const passed: string[] = [];
      const ctx = { resolveRequest: (_c: unknown, m: unknown) => passed.push(String(m)) };
      expect(resolveRequest(ctx, metro.CHANNEL_MODULE, "ios")).toEqual({
        type: "sourceFile",
        filePath: join(ROOT, "src", "channels", channel, "index.ts"),
      });
      resolveRequest(ctx, "react-native", "ios");
      expect(passed).toEqual(["react-native"]);
    }
  });

  it("metro.config.js uses it, with the channel in the cache key", () => {
    const config = read("metro.config.js");
    expect(config).toMatch(/parseBundleChannel\(process\.env\.ANCHAT_CHANNEL\)/);
    expect(config).toMatch(/\.\.\.channelBlockList\(__dirname, ANCHAT_CHANNEL\)/);
    // The config overlay's pins (`@deployment/<name>`) are resolved first, every
    // other name by the channel's resolver (tests/specs/deployment-config.test.ts).
    expect(config).toMatch(
      /resolveRequest: deploymentResolveRequest\(\s*variantResolveRequest\(\s*__dirname,\s*APP_VARIANT,\s*channelResolveRequest\(__dirname, ANCHAT_CHANNEL/,
    );
    // MUTATION: no channel in the cache key - a cached transform crosses channels.
    expect(config).toMatch(/config\.cacheVersion = .*channel:\$\{ANCHAT_CHANNEL\}/);
  });
});

describe("imports of the channel directories", () => {
  it("each channel module exists and exports paymentChannel", () => {
    for (const channel of ["appstore", "play", "direct"]) {
      expect(read(`src/channels/${channel}/index.ts`)).toMatch(/export const paymentChannel\b/);
    }
  });

  it("nothing outside src/channels imports a channel directory, and channels import only what the seam allows", () => {
    const bad: string[] = [];
    for (const file of FILES) {
      const from = dirOf(file) ?? "outside";
      for (const spec of specifiers(readFileSync(file, "utf8"))) {
        const t = target(file, spec);
        const to = t ? dirOf(t) : null;
        if (to && !ALLOWED[from].includes(to)) bad.push(`${relative(ROOT, file)} -> ${spec}`);
      }
    }
    // MUTATION: a screen importing @/channels/direct/DirectPaywall - the APK's code in every build.
    expect(bad).toEqual([]);
  });

  it("@channel/payments is named by the one import site only", () => {
    const users = FILES.filter(f =>
      specifiers(readFileSync(f, "utf8")).includes("@channel/payments"),
    );
    expect(users.map(f => relative(ROOT, f))).toEqual(["src/channels/payments.ts"]);
  });

  it("expo-iap is imported by the store driver alone", () => {
    const users = FILES.filter(f => specifiers(readFileSync(f, "utf8")).includes("expo-iap"));
    // MUTATION: the library imported by a screen - outside the adapter, and in no blocked directory.
    expect(users.map(f => relative(ROOT, f))).toEqual(["src/channels/store/expoIapDriver.ts"]);
  });

  it("no require.context and no dynamic import of a computed name can reach them", () => {
    const bad: string[] = [];
    for (const file of FILES) {
      const source = readFileSync(file, "utf8");
      if (/\brequire\.context\s*\(/.test(source))
        bad.push(`${relative(ROOT, file)}: require.context`);
      // A dynamic import whose argument is not one string literal.
      for (const m of source.matchAll(/\bimport\(\s*([^)]*)\)/g)) {
        if (!/^["'][^"']+["']\s*$/.test(m[1].trim()))
          bad.push(`${relative(ROOT, file)}: import(${m[1]})`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("eslint says the same, outside src/channels", () => {
    const config = read("eslint.config.mjs");
    expect(config).toMatch(/patterns: \[LEGACY_REPOSITORIES, CHANNEL_DIRECTORIES\]/);
    for (const g of [
      '"@/channels/direct/*"',
      '"@/channels/store/*"',
      '"expo-iap"',
      '"@channel/*"',
    ]) {
      expect(config).toContain(g);
    }
  });
});

describe("the native half", () => {
  const settings = [
    "plugins {",
    '  id("expo-autolinking-settings")',
    "}",
    "expoAutolinking.useExpoModules()",
    "",
  ].join("\n");

  it("the APK's settings.gradle excludes expo-iap before linking the Expo modules", () => {
    const out = withChannel.settingsGradleFor(settings, "direct");
    // MUTATION: the exclusion dropped - Play Billing and its permission ship in the APK.
    expect(out).toContain(
      'expoAutolinking.exclude = ["expo-iap"]\nexpoAutolinking.useExpoModules()',
    );
    // Idempotent: a second prebuild does not add it twice.
    expect(withChannel.settingsGradleFor(out, "direct").match(/exclude/g)).toHaveLength(1);
  });

  it("the Play build links it, and a project prebuilt as the APK is put back", () => {
    const apk = withChannel.settingsGradleFor(settings, "direct");
    expect(withChannel.settingsGradleFor(apk, "play")).toBe(settings);
    expect(withChannel.settingsGradleFor(settings, "play")).toBe(settings);
  });

  it("app.config.js applies the expo-iap plugin to the store builds only, and withChannel to all", () => {
    const config = read("app.config.js");
    expect(config).toContain('"./plugins/withChannel"');
    // MUTATION: the plugin for every channel - the APK's manifest asks for BILLING.
    // MUTATION: no store pin - expo-iap 6 picks the Android store per build (a Quest or
    //   Fire device connected to a debug build links that store's SDK, not Play Billing).
    expect(config).toContain(
      '...(ANCHAT_CHANNEL === "direct" ? [] : [["expo-iap", { android: { store: "play" } }]])',
    );
  });

  it("the native guard refuses a project prebuilt for another channel", () => {
    const guard = read("scripts/check-native-variant.mjs");
    expect(guard).toMatch(/onDiskChannel === wantChannel/);
    expect(guard).toContain("io\\.anchat\\.channel");
    expect(guard).toContain("AnChatChannel");
  });
});
