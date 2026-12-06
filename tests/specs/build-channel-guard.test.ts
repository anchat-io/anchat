/**
 * One Metro per channel, and a build that refuses another channel's bundle: an iPhone App Store build fed the APK's JS by the wrong Metro showed
 * the crypto payment words.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BuildChannelMismatchError,
  BuildChannelUnknownError,
  buildChannelProblem,
  isBuildChannelError,
} from "@/infrastructure/buildChannel/buildChannelMatch";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports -- a config plugin is CommonJS
const withChannel = require("../../plugins/withChannel.js") as {
  ANDROID_META: string;
  METRO_PORTS: Record<string, number>;
  gradlePropertiesFor(
    items: { type: string; key?: string; value: string }[],
    channel: string,
  ): { type: string; key?: string; value: string }[];
};

describe("the startup check", () => {
  it("lets a build run its own channel's bundle", () => {
    for (const c of ["appstore", "play", "direct"] as const)
      expect(buildChannelProblem(c, c)).toBeNull();
  });

  it("refuses another channel's bundle, naming both and the Metro to start", () => {
    const err = buildChannelProblem("appstore", "direct");
    // MUTATION: a mismatch let through - the store build runs the APK's payment code.
    expect(err).toBeInstanceOf(BuildChannelMismatchError);
    expect(err?.message).toBe(
      "This build is the App Store build, but Metro is serving the direct (APK) bundle. Start Metro with pnpm start:appstore.",
    );
    expect(buildChannelProblem("play", "direct")?.message).toMatch(/pnpm start:play\.$/);
    expect(buildChannelProblem("direct", "play")?.message).toMatch(/pnpm start\.$/);
    expect(isBuildChannelError(err)).toBe(true);
    expect(isBuildChannelError(new Error("x"))).toBe(false);
  });

  it("refuses a build that cannot say its channel, never guessing one", () => {
    // MUTATION: a build with no channel read as matching - the old binaries unchecked.
    expect(buildChannelProblem(null, "appstore")).toBeInstanceOf(BuildChannelUnknownError);
    expect(buildChannelProblem(null, "appstore")?.message).toMatch(/pnpm ios:dev\.$/);
    expect(buildChannelProblem("store", "play")).toBeInstanceOf(BuildChannelUnknownError);
  });

  it("the root layout throws it before anything runs, and its boundary shows only that", () => {
    const layout = read("src/app/_layout.tsx");
    const body = layout.slice(layout.indexOf("export default function RootLayout() {"));
    expect(body).toMatch(
      /^export default function RootLayout\(\) \{\n(\s*\/\/.*\n)*\s*const channelRefusal = buildChannelRefusal\(\);\n\s*if \(channelRefusal\) throw channelRefusal;/,
    );
    // MUTATION: every error swallowed by the boundary - crashes turned into a quiet screen.
    expect(layout).toContain("if (!isBuildChannelError(error)) throw error;");
    expect(layout).toContain("export function ErrorBoundary(");
  });

  it("reads the channel withChannel wrote into the native project", () => {
    expect(withChannel.ANDROID_META).toBe("io.anchat.channel");
    expect(read("plugins/withChannel.js")).toContain("cfg.modResults.AnChatChannel = channel;");
    const swift = read("modules/anchat-build-channel/ios/AnchatBuildChannelModule.swift");
    const kotlin = read(
      "modules/anchat-build-channel/android/src/main/java/expo/modules/anchatbuildchannel/AnchatBuildChannelModule.kt",
    );
    expect(swift).toContain('forInfoDictionaryKey: "AnChatChannel"');
    expect(kotlin).toContain('META_KEY = "io.anchat.channel"');
    for (const src of [swift, kotlin]) expect(src).toContain('Name("AnchatBuildChannel")');
    const reader = read("src/infrastructure/buildChannel/index.ts");
    expect(reader).toContain(
      'requireOptionalNativeModule<NativeBuildChannel>("AnchatBuildChannel")',
    );
    expect(reader).toContain("paymentChannel.id");
  });
});

describe("one Metro per channel", () => {
  const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

  it("each channel's scripts use its port", () => {
    expect(withChannel.METRO_PORTS).toEqual({ direct: 8081, appstore: 8082, play: 8083 });
    const uses: [string, string][] = [
      ["start", "direct"],
      ["start:appstore", "appstore"],
      ["start:play", "play"],
      ["ios:dev", "appstore"],
      ["ios", "appstore"],
      ["android:direct", "direct"],
      ["android:play", "play"],
      ["android:signed:direct", "direct"],
      ["android:signed:play", "play"],
      ["android", "direct"],
    ];
    for (const [name, channel] of uses) {
      // MUTATION: two channels on one port - the second Metro cannot start.
      expect([name, scripts[name].includes(`ANCHAT_CHANNEL=${channel}`)]).toEqual([name, true]);
      expect([name, scripts[name].match(/--port (\d+)/)?.[1]]).toEqual([
        name,
        String(withChannel.METRO_PORTS[channel]),
      ]);
    }
  });

  it("the Android build bakes its channel's port as the default dev server port", () => {
    const items = [
      { type: "comment", value: "x" },
      { type: "property", key: "reactNativeDevServerPort", value: "8081" },
    ];
    const play = withChannel.gradlePropertiesFor(items, "play");
    expect(play.filter(i => i.key === "reactNativeDevServerPort")).toEqual([
      { type: "property", key: "reactNativeDevServerPort", value: "8083" },
    ]);
    // A second prebuild replaces it, never adds another.
    expect(withChannel.gradlePropertiesFor(play, "direct").filter(i => i.key)).toEqual([
      { type: "property", key: "reactNativeDevServerPort", value: "8081" },
    ]);
    expect(read("plugins/withChannel.js")).toContain(
      "cfg.modResults = gradlePropertiesFor(cfg.modResults, channel);",
    );
  });
});
