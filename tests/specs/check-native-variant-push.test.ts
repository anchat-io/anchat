/**
 * The native-variant guard (scripts/check-native-variant.mjs) refuses an Android
 * project whose push files do not match the channel it builds: the Play build
 * needs the `../modules-play` search path and `google-services.json`, the direct
 * build (the APK) must have neither. Run as a subprocess over a scratch project.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(__dirname, "..", "..", "scripts", "check-native-variant.mjs");

let root: string;

const NO_GOOGLE_BLOCK =
  "// ANCHAT-DIRECT-NO-GOOGLE-BEGIN\nconfigurations.configureEach {}\n// ANCHAT-DIRECT-NO-GOOGLE-END\n";
const NO_MP3_BLOCK =
  "// ANCHAT-NO-MP3-BEGIN\nconfigurations.configureEach {}\n// ANCHAT-NO-MP3-END\n";

function project(opts: {
  channel: string;
  searchPath: boolean;
  services: boolean;
  /** The APK's exclusion block in app/build.gradle; defaults to what the channel needs. */
  scanner?: boolean;
  /** Every Android build's no-MP3 block in app/build.gradle; present unless false. */
  mp3?: boolean;
  /** The Expo SDK stamped into the manifest (plugins/withExpoSdkStamp.js); null for none. */
  sdk?: string | null;
  /** The installed expo version (node_modules/expo/package.json). */
  installed?: string;
}) {
  const sdk = opts.sdk === undefined ? "57" : opts.sdk;
  mkdirSync(join(root, "node_modules/expo"), { recursive: true });
  writeFileSync(
    join(root, "node_modules/expo/package.json"),
    JSON.stringify({ name: "expo", version: opts.installed ?? "57.0.33" }),
  );
  const scanner = opts.scanner ?? opts.channel === "direct";
  mkdirSync(join(root, "android/app/src/main"), { recursive: true });
  writeFileSync(join(root, "app.config.js"), 'module.exports = { android: { package: "io.t" } };');
  writeFileSync(join(root, "package.json"), '{ "scripts": {} }');
  writeFileSync(
    join(root, "android/app/build.gradle"),
    `applicationId 'io.t'\n${opts.mp3 === false ? "" : NO_MP3_BLOCK}${scanner ? NO_GOOGLE_BLOCK : ""}`,
  );
  writeFileSync(
    join(root, "android/app/src/main/AndroidManifest.xml"),
    `<meta-data android:name="io.anchat.channel" android:value="${opts.channel}"/>` +
      (sdk === null ? "" : `<meta-data android:name="io.anchat.expo_sdk" android:value="${sdk}"/>`),
  );
  writeFileSync(
    join(root, "android/settings.gradle"),
    `${opts.searchPath ? 'expoAutolinking.searchPaths = ["../modules-play"]\n' : ""}expoAutolinking.useExpoModules()\n`,
  );
  if (opts.services) writeFileSync(join(root, "android/app/google-services.json"), "{}");
}

function guard(channel: string) {
  return spawnSync("node", [SCRIPT, "android"], {
    cwd: root,
    env: { ...process.env, ANCHAT_CHANNEL: channel, APP_VARIANT: "development" },
    encoding: "utf8",
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "variant-guard-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the variant guard and the push files of the channel", () => {
  it("accepts a Play project with the search path and google-services.json", () => {
    project({ channel: "play", searchPath: true, services: true });
    expect(guard("play").status).toBe(0);
  });

  it("accepts a direct project with neither", () => {
    project({ channel: "direct", searchPath: false, services: false });
    expect(guard("direct").status).toBe(0);
  });

  it("refuses a Play project without the search path, by name", () => {
    project({ channel: "play", searchPath: false, services: true });
    const run = guard("play");
    // MUTATION: the search path not checked for play — FCM silently does not link.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("no ../modules-play search path");
  });

  it("refuses a Play project without google-services.json, by name", () => {
    project({ channel: "play", searchPath: true, services: false });
    const run = guard("play");
    // MUTATION: the file not checked for play — Firebase cannot start.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("google-services.json is missing");
  });

  it("refuses a direct project that kept the search path or the file, by name", () => {
    project({ channel: "direct", searchPath: true, services: true });
    const run = guard("direct");
    // MUTATION: nothing checked for direct — the APK links FCM.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("has the ../modules-play search path");
    expect(run.stderr).toContain("google-services.json is present");
  });

  it("refuses a direct project whose build.gradle still brings ML Kit, by name", () => {
    project({ channel: "direct", searchPath: false, services: false, scanner: false });
    const run = guard("direct");
    // MUTATION: the block not checked for direct - the APK links expo-camera's Google scanner.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("does not exclude ML Kit and Google Play Services");
  });

  it("refuses a project of either Android channel without the no-MP3 block, by name", () => {
    for (const [channel, searchPath] of [
      ["direct", false],
      ["play", true],
    ] as const) {
      project({ channel, searchPath, services: searchPath, mp3: false });
      const run = guard(channel);
      // MUTATION: the block not checked - LAME and JLayer link into a project prebuilt before it.
      expect([channel, run.status]).toEqual([channel, 1]);
      expect(run.stderr).toContain("does not exclude the MP3 encoder and decoder");
    }
  });

  it("refuses a project generated by another Expo SDK, naming both", () => {
    project({ channel: "direct", searchPath: false, services: false, sdk: "54" });
    const run = guard("direct");
    // MUTATION: the SDK not compared - a 54 project is compiled against the 57 packages.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Expo SDK 57");
    expect(run.stderr).toContain("Expo SDK 54");
  });

  it("refuses a project with no SDK stamp (generated before it existed)", () => {
    project({ channel: "direct", searchPath: false, services: false, sdk: null });
    const run = guard("direct");
    // MUTATION: a missing stamp accepted - every project from before the upgrade passes.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Expo SDK (none recorded)");
  });

  it("holds the stamp to the installed major, not to a number written here", () => {
    project({
      channel: "direct",
      searchPath: false,
      services: false,
      sdk: "58",
      installed: "58.0.1",
    });
    expect(guard("direct").status).toBe(0);
  });

  it("refuses a Play project that kept the APK's exclusion, by name", () => {
    project({ channel: "play", searchPath: true, services: true, scanner: true });
    const run = guard("play");
    // MUTATION: the block allowed for play - the Play build's own scanner cannot start.
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("excludes ML Kit and Google Play Services");
  });
});
