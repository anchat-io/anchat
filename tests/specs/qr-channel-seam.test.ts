/**
 * The QR scanner follows the channel the app was built for (the rule of
 * The APK holds no Google / Firebase / Play Services code). expo-camera's
 * scanner is ML Kit's barcode scanning on Google Play Services, so:
 *
 * - the store builds (`appstore`, `play`) scan with expo-camera, as before;
 * - the APK (`direct`) scans with its own CameraX + ZXing view (modules/anchat-qr);
 * - Metro resolves `@channel/qr` per build and blocks the store directory (where
 *   expo-camera's view lives) for the APK;
 * - the APK's app/build.gradle excludes every Google group, so the expo-camera
 *   that stays linked brings no ML Kit.
 *
 * The built APK is judged by scripts/push-channel-apk-check.mjs; this spec holds
 * the sources.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/* eslint-disable @typescript-eslint/no-require-imports -- the helpers are CommonJS, as metro.config.js and the config plugins load them */
const metro = require("../../scripts/metro-channels.cjs") as {
  CHANNEL_QR_MODULE: string;
  BLOCKED_DIRS: Record<string, string[]>;
  channelModulePath(root: string, channel: string, name?: string): string;
  channelResolveRequest(
    root: string,
    channel: string,
  ): (c: { resolveRequest: (...a: unknown[]) => unknown }, m: string, p: string | null) => unknown;
};
type Entry = { $: Record<string, string> };
type Manifest = {
  $: Record<string, string>;
  application: { "meta-data"?: Entry[]; service?: Entry[] }[];
};
const withChannel = require("../../plugins/withChannel.js") as {
  appBuildGradleFor(contents: string, channel: string): string;
  directNoGoogleBlock(): string;
  manifestFor(manifest: Manifest, channel: string): Manifest;
  DIRECT_EXCLUDED_GROUPS: string[];
  DIRECT_GRADLE_BEGIN: string;
  DIRECT_GRADLE_END: string;
  noMp3Block(): string;
  NO_MP3_MODULES: { group: string; module: string }[];
  NO_MP3_GRADLE_BEGIN: string;
};
const scan = require("../../scripts/push-channel-scan.cjs") as {
  QR_SENTINEL: { camera: string; zxing: string };
  GOOGLE_CLASSES: string[];
};
/* eslint-enable @typescript-eslint/no-require-imports */

function walk(dir: string, pattern = /\.(ts|tsx|js|cjs|mjs)$/): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" ? [] : walk(p, pattern);
    return pattern.test(name) ? [p] : [];
  });
}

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

/** The files a `direct` bundle can reach: `src/` but the directories Metro blocks for it, and every local module's JavaScript. */
const DIRECT_BLOCKED = metro.BLOCKED_DIRS.direct.map(dir => join(SRC, "channels", dir) + "/");
const DIRECT_REACHABLE = [
  ...walk(SRC).filter(f => !DIRECT_BLOCKED.some(dir => f.startsWith(dir))),
  ...readdirSync(join(ROOT, "modules")).flatMap(m => walk(join(ROOT, "modules", m, "src"))),
];

describe("Metro resolves the QR scanner per channel", () => {
  it.each([
    ["appstore", "ANCHAT_QR_SENTINEL_CAMERA"],
    ["play", "ANCHAT_QR_SENTINEL_CAMERA"],
    ["direct", "ANCHAT_QR_SENTINEL_ZXING"],
  ])("%s is its own file, with its own sentinel", (channel, sentinel) => {
    const file = join(ROOT, "src", "channels", channel, "qr.tsx");
    // MUTATION: @channel/qr mapped to one file for every channel - the APK scans with ML Kit, or a store build with ZXing.
    expect(
      metro.channelResolveRequest(ROOT, channel)(
        { resolveRequest: () => null },
        metro.CHANNEL_QR_MODULE,
        null,
      ),
    ).toEqual({ type: "sourceFile", filePath: file });
    const source = read(`src/channels/${channel}/qr.tsx`);
    expect(source).toContain(`sentinel: "${sentinel}"`);
    expect(source).toMatch(/\} satisfies QrChannel;/);
  });

  it("the sentinels are the ones the bundle check looks for", () => {
    expect(scan.QR_SENTINEL).toEqual({
      camera: "ANCHAT_QR_SENTINEL_CAMERA",
      zxing: "ANCHAT_QR_SENTINEL_ZXING",
    });
  });

  it("the APK cannot resolve the directory expo-camera's view lives in", () => {
    // MUTATION: store taken off the APK's block list - a stray import bundles expo-camera.
    expect(metro.BLOCKED_DIRS.direct).toContain("store");
    expect(read("src/channels/store/CameraQrView.tsx")).toContain('from "expo-camera"');
  });

  it("the suite runs as the APK for the scanner too", () => {
    expect(read("tests/jest.config.cjs")).toContain(
      '"^@channel/qr$": resolve(APP, "src/channels/direct/qr.tsx")',
    );
  });
});

describe("nothing a direct build can reach is Google's scanner", () => {
  it("has the files to judge", () => {
    expect(DIRECT_REACHABLE.length).toBeGreaterThan(500);
    expect(DIRECT_REACHABLE).toContain(join(SRC, "channels", "direct", "qr.tsx"));
    expect(DIRECT_REACHABLE).toContain(
      join(SRC, "features", "profile", "screens", "SafetyNumberScanner.tsx"),
    );
    expect(DIRECT_REACHABLE).not.toContain(join(SRC, "channels", "store", "CameraQrView.tsx"));
  });

  it("no reachable file imports expo-camera or a Google scanner, by any name", () => {
    const bad: string[] = [];
    for (const file of DIRECT_REACHABLE) {
      for (const spec of specifiers(readFileSync(file, "utf8"))) {
        if (
          /expo-camera|mlkit|play-services|code-scanner|@react-native-ml-kit|vision-camera/i.test(
            spec,
          )
        ) {
          bad.push(`${relative(ROOT, file)} -> ${spec}`);
        }
      }
    }
    // MUTATION: `import { CameraView } from "expo-camera"` back in SafetyNumberScanner - the APK's bundle asks for ML Kit.
    expect(bad).toEqual([]);
  });

  it("expo-camera is imported by the store build's one view alone", () => {
    const importers = walk(SRC)
      .filter(f => specifiers(readFileSync(f, "utf8")).includes("expo-camera"))
      .map(f => relative(ROOT, f));
    // MUTATION: a second screen using CameraView - it would bypass the channel and hold ML Kit in the APK.
    expect(importers).toEqual(["src/channels/store/CameraQrView.tsx"]);
  });

  it("@channel/qr is named by the one import site, which the scanner screen reaches", () => {
    const named = walk(SRC).filter(f =>
      specifiers(readFileSync(f, "utf8")).includes(metro.CHANNEL_QR_MODULE),
    );
    expect(named.map(f => relative(ROOT, f))).toEqual(["src/channels/qr.ts"]);
    const scanner = read("src/features/profile/screens/SafetyNumberScanner.tsx");
    // MUTATION: the scanner screen importing a channel directory - the choice made in code, not by the build.
    expect(scanner).toContain('from "@/channels/qr"');
    expect(scanner).not.toMatch(/channels\/(direct|play|appstore|store)\//);
  });

  it("the APK's view is the module's, and the module holds no Google code", () => {
    expect(read("src/channels/direct/qr.tsx")).toContain('from "anchat-qr"');
    const sources = walk(join(ROOT, "modules", "anchat-qr"), /\.(kt|gradle|json|ts)$/);
    expect(sources.length).toBeGreaterThanOrEqual(6);
    for (const file of sources) {
      const text = readFileSync(file, "utf8");
      // MUTATION: `import com.google.mlkit.vision.barcode.BarcodeScanning` in the analyzer - the module is Google's again.
      expect([
        relative(ROOT, file),
        /com\.google\.(mlkit|android\.gms|firebase|android\.datatransport)/.test(text),
      ]).toEqual([relative(ROOT, file), false]);
    }
    const gradle = read("modules/anchat-qr/android/build.gradle");
    expect(gradle).toContain("com.google.zxing:core:3.5.3");
    // MUTATION: camera-mlkit-vision added beside CameraX - ML Kit comes back through the module.
    expect(gradle).not.toMatch(/mlkit|play-services|firebase/i);
  });

  it("the module is linked from the app and for Android only", () => {
    const pkg = JSON.parse(read("package.json")) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["anchat-qr"]).toBe("link:./modules/anchat-qr");
    expect(JSON.parse(read("modules/anchat-qr/expo-module.config.json"))).toEqual({
      platforms: ["android"],
      android: { modules: ["expo.modules.anchatqr.AnchatQrModule"] },
    });
  });
});

describe("the APK's app/build.gradle resolves no Google group", () => {
  const template = "android {\n}\n\ndependencies {\n}\n";
  const marker = (text: string) => text.includes(withChannel.DIRECT_GRADLE_BEGIN);

  it("direct gets the exclusion block, every other channel none", () => {
    const direct = withChannel.appBuildGradleFor(template, "direct");
    // MUTATION: the block written for play too - the Play build's scanner (ML Kit) cannot start.
    expect(marker(direct)).toBe(true);
    expect(direct).toContain("configurations.configureEach {");
    expect(marker(withChannel.appBuildGradleFor(template, "play"))).toBe(false);
    expect(marker(withChannel.appBuildGradleFor(template, "appstore"))).toBe(false);
  });

  it("is undone and repeated without growing: a prebuild of another channel puts the project right", () => {
    const direct = withChannel.appBuildGradleFor(template, "direct");
    // MUTATION: the block appended without dropping the old one - it doubles at every prebuild.
    expect(withChannel.appBuildGradleFor(direct, "direct")).toBe(direct);
    expect(withChannel.appBuildGradleFor(direct, "play")).toBe(
      withChannel.appBuildGradleFor(template, "play"),
    );
    expect(withChannel.appBuildGradleFor(direct, "appstore")).toBe(template.replace(/\n*$/, "\n"));
  });

  it("refuses a block whose end marker is gone, by name", () => {
    const broken = `${template}${withChannel.DIRECT_GRADLE_BEGIN}\n`;
    expect(() => withChannel.appBuildGradleFor(broken, "direct")).toThrow(/no end marker/);
  });

  it("excludes exactly the groups the APK check judges", () => {
    const block = withChannel.directNoGoogleBlock();
    for (const group of withChannel.DIRECT_EXCLUDED_GROUPS) {
      expect(block).toContain(`exclude group: '${group}'`);
    }
    // MUTATION: com.google.mlkit dropped from the list - the scanner's classes are resolved again.
    expect(withChannel.DIRECT_EXCLUDED_GROUPS).toEqual(
      expect.arrayContaining([
        "com.google.android.gms",
        "com.google.mlkit",
        "com.google.android.datatransport",
        "com.google.firebase",
        // MUTATION: dropped - expo-application's Install Referrer client ships in the APK again.
        "com.android.installreferrer",
      ]),
    );
    // Every excluded group is one the built-APK rule refuses, and every refused prefix is covered.
    for (const prefix of scan.GOOGLE_CLASSES) {
      const group = prefix.replace(/\.$/, "");
      expect(withChannel.DIRECT_EXCLUDED_GROUPS.some(g => g === group)).toBe(true);
    }
  });

  it("the native guard looks for the marker the plugin writes", () => {
    // MUTATION: a different marker in the guard - it passes a project without the block.
    expect(read("scripts/check-native-variant.mjs")).toContain(withChannel.DIRECT_GRADLE_BEGIN);
  });

  it("the app's JavaScript never asks expo-application for the install referrer", () => {
    // The excluded client is reached only through getInstallReferrerAsync: a call
    // to it would reject in the APK, where the class is gone.
    const callers = walk(SRC)
      .concat(
        readdirSync(join(ROOT, "modules")).flatMap(m => walk(join(ROOT, "modules", m, "src"))),
      )
      .filter(f => /getInstallReferrer/.test(readFileSync(f, "utf8")))
      .map(f => relative(ROOT, f));
    // MUTATION: a getInstallReferrerAsync call added - the APK rejects it, the Play build answers.
    expect(callers).toEqual([]);
  });
});

describe("no Android build holds react-native-compressor's MP3 encoder or decoder", () => {
  const template = "android {\n}\n\ndependencies {\n}\n";
  const mp3 = (text: string) => text.includes(withChannel.NO_MP3_GRADLE_BEGIN);

  it("both Android channels get the block, the App Store build none", () => {
    // MUTATION: the block written for direct only - the Play build ships LAME and JLayer.
    expect(mp3(withChannel.appBuildGradleFor(template, "direct"))).toBe(true);
    expect(mp3(withChannel.appBuildGradleFor(template, "play"))).toBe(true);
    expect(mp3(withChannel.appBuildGradleFor(template, "appstore"))).toBe(false);
    // The Play build takes no Google exclusion with it.
    expect(
      withChannel.appBuildGradleFor(template, "play").includes(withChannel.DIRECT_GRADLE_BEGIN),
    ).toBe(false);
  });

  it("names the two Maven modules and LAME's native library", () => {
    const block = withChannel.noMp3Block();
    expect(block).toContain("exclude group: 'com.github.kaushik-naik', module: 'TAndroidLame'");
    expect(block).toContain("exclude group: 'javazoom', module: 'jlayer'");
    expect(block).toContain("excludes += ['lib/*/libandroidlame.so']");
  });

  it("names the modules react-native-compressor declares, so the exclusion is not a no-op", () => {
    const gradle = readFileSync(
      join(ROOT, "node_modules/react-native-compressor/android/build.gradle"),
      "utf8",
    );
    for (const { group, module } of withChannel.NO_MP3_MODULES) {
      // MUTATION: a renamed module upstream - the exclusion silently matches nothing.
      expect(gradle).toMatch(new RegExp(`['"]${group}:${module}:`));
    }
  });

  it("is repeated without growing and undone for the App Store", () => {
    for (const channel of ["direct", "play"]) {
      const once = withChannel.appBuildGradleFor(template, channel);
      expect(withChannel.appBuildGradleFor(once, channel)).toBe(once);
      expect(withChannel.appBuildGradleFor(once, "appstore")).toBe(template.replace(/\n*$/, "\n"));
    }
  });

  it("refuses a block whose end marker is gone, by name", () => {
    const broken = `${template}${withChannel.NO_MP3_GRADLE_BEGIN}\n`;
    expect(() => withChannel.appBuildGradleFor(broken, "play")).toThrow(/no end marker/);
  });

  it("the native guard looks for the marker the plugin writes", () => {
    expect(read("scripts/check-native-variant.mjs")).toContain(withChannel.NO_MP3_GRADLE_BEGIN);
  });

  it("the app's JavaScript uses react-native-compressor's Video only", () => {
    const importers = walk(SRC).filter(f =>
      specifiers(readFileSync(f, "utf8")).includes("react-native-compressor"),
    );
    expect(importers.map(f => relative(ROOT, f))).toEqual([
      "src/data/attachments/AttachmentManager.ts",
    ]);
    const source = read("src/data/attachments/AttachmentManager.ts");
    // MUTATION: Audio imported - Audio.compress would need the MP3 encoder the builds leave out.
    expect(source).toMatch(/import \{ Video \} from "react-native-compressor";/);
    expect(source).not.toMatch(/\bAudio\.compress|compressAudio/);
  });

  it("the plugin is applied to every build", () => {
    expect(read("plugins/withChannel.js")).toContain("withAppBuildGradle(config");
  });
});

describe("the APK's manifest names no Google code", () => {
  // Seen in a device build: with the code gone, expo-camera's ML Kit model name and
  // expo-image-picker's Play Services module service were still declared.
  const fresh = (): Manifest => ({
    $: { "xmlns:android": "http://schemas.android.com/apk/res/android" },
    application: [{ "meta-data": [{ $: { "android:name": "keep" } }] }],
  });
  const removed = (m: Manifest) =>
    [...(m.application[0]["meta-data"] ?? []), ...(m.application[0].service ?? [])]
      .filter(e => e.$["tools:node"] === "remove")
      .map(e => e.$["android:name"])
      .sort();

  it("direct removes both declarations and declares the tools namespace", () => {
    const m = withChannel.manifestFor(fresh(), "direct");
    // MUTATION: either removal dropped — push:check:apk direct fails on it.
    expect(removed(m)).toEqual([
      "com.google.android.gms.metadata.ModuleDependencies",
      "com.google.mlkit.vision.DEPENDENCIES",
      "com.oney.WebRTCModule.MediaProjectionService",
    ]);
    expect(m.$["xmlns:tools"]).toBe("http://schemas.android.com/tools");
  });

  it("play keeps Google's declarations, and undoes a direct prebuild", () => {
    // MUTATION: the Google removals left in for play — its ML Kit scanner loses its model.
    expect(
      removed(withChannel.manifestFor(withChannel.manifestFor(fresh(), "direct"), "play")),
    ).toEqual(["com.oney.WebRTCModule.MediaProjectionService"]);
  });

  it("a second direct prebuild writes each removal once", () => {
    const twice = withChannel.manifestFor(withChannel.manifestFor(fresh(), "direct"), "direct");
    expect(removed(twice)).toHaveLength(3);
    expect(twice.application[0]["meta-data"]?.[0].$["android:name"]).toBe("keep");
  });
});
