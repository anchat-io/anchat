/**
 * The native dependencies a release build resolved (scripts/native-deps-lib.cjs,
 * scripts/third-party-notices.mjs): the iOS Podfile.lock and the Android
 * `:app:dependencies --configuration releaseRuntimeClasspath` report are read
 * into the snapshots legal/THIRD_PARTY_NOTICES.md is generated from, and a component
 * that scripts/third-party-native.json does not describe fails the check the
 * release build runs. The reports here are fixtures (tests/fixtures/native-deps/).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib = require("../../scripts/native-deps-lib.cjs");

const ROOT = join(__dirname, "..", "..");
const FIXTURES = join(ROOT, "tests", "fixtures", "native-deps");
const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const spec = JSON.parse(readFileSync(join(ROOT, "scripts", "third-party-native.json"), "utf8"));

describe("the Android dependency report", () => {
  const deps = lib.parseGradleDependencies(fixture("gradle-play.txt"));
  const byName = Object.fromEntries(
    deps.map((d: { name: string; version: string }) => [d.name, d.version]),
  );

  it("lists every artifact of the release runtime classpath at its resolved version", () => {
    expect(byName["org.jetbrains.kotlin:kotlin-stdlib"]).toBe("2.1.20");
    expect(byName["androidx.appcompat:appcompat"]).toBe("1.7.1");
    expect(byName["org.jitsi:webrtc"]).toBe("124.0.0");
    expect(byName["androidx.media3:media3-exoplayer"]).toBe("1.8.0");
    expect(byName["com.google.android.gms:play-services-base"]).toBe("18.5.0");
  });

  it("leaves out projects and constraints", () => {
    expect(Object.keys(byName).some(n => n.includes("project"))).toBe(false);
    // androidx.core:core-ktx appears only as a constraint `(c)`.
    expect(byName["androidx.core:core-ktx"]).toBeUndefined();
    expect(byName["androidx.core:core"]).toBe("1.17.0");
  });

  it("refuses a report of another configuration, and one with an artifact that did not resolve", () => {
    expect(() => lib.parseGradleDependencies("debugRuntimeClasspath - x\n+--- a:b:1\n")).toThrow(
      /releaseRuntimeClasspath/,
    );
    expect(() =>
      lib.parseGradleDependencies("releaseRuntimeClasspath - x\n+--- a:b:1 FAILED\n"),
    ).toThrow(/did not resolve: a:b:1/);
  });

  it("is described whole by scripts/third-party-native.json, or names what is not", () => {
    expect(lib.coverageProblems(spec, { "android-play": deps })).toEqual([]);
    const direct = lib.parseGradleDependencies(fixture("gradle-direct-uncovered.txt"));
    expect(lib.coverageProblems(spec, { "android-direct": direct })).toEqual([
      "maven:org.example.unknown:mystery-lib 2.0.0 (android-direct)",
    ]);
  });
});

describe("the Podfile.lock", () => {
  const pods = lib.parsePodfileLock(fixture("Podfile.lock"));
  const byName = Object.fromEntries(
    pods.map((p: { name: string; version: string; source: string }) => [p.name, p]),
  );

  it("lists every pod, subspecs folded in, with where it comes from", () => {
    expect(byName["JitsiWebRTC"]).toEqual({
      name: "JitsiWebRTC",
      version: "124.0.2",
      source: "trunk",
    });
    expect(byName["hermes-engine"].source).toBe("npm:react-native");
    expect(byName["React-Core"].source).toBe("npm:react-native");
    expect(byName["ExpoModulesCore"].source).toBe("npm:expo-modules-core");
    expect(byName["AnchatCallAudio"].source).toBe("repo");
    expect(pods.some((p: { name: string }) => p.name.includes("/"))).toBe(false);
  });

  it("keeps in the snapshot the spec repos' pods and the npm pods an entry describes on its own", () => {
    const kept = lib.iosSnapshotEntries(spec, pods).map((p: { name: string }) => p.name);
    expect(kept).toEqual(["hermes-engine", "JitsiWebRTC", "SomeTrunkPod"]);
  });

  it("fails on a spec repo's pod no entry describes", () => {
    expect(lib.coverageProblems(spec, { ios: lib.iosSnapshotEntries(spec, pods) })).toEqual([
      "pod:SomeTrunkPod 1.2.3 (ios)",
    ]);
  });

  it("refuses a file that is not one", () => {
    expect(() => lib.parsePodfileLock("PODS:\n  - A (1)\n")).toThrow(/not a Podfile.lock/);
  });
});

describe("a snapshot", () => {
  it("reads back what it wrote", () => {
    const entries = [
      { name: "JitsiWebRTC", version: "124.0.2", source: "trunk" },
      { name: "org.jitsi:webrtc", version: "124.0.0" },
    ];
    expect(lib.parseSnapshot(lib.formatSnapshot(entries))).toEqual(entries);
  });
});

describe("the release build's check (third-party-notices --check --native-only)", () => {
  const notices = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [join(ROOT, "scripts", "third-party-notices.mjs"), "--check", "--native-only", ...args],
      {
        cwd: ROOT,
        encoding: "utf8",
      },
    );

  it("fails on an artifact the descriptions do not cover, naming it", () => {
    const r = notices(
      "--native",
      `android-direct=${join(FIXTURES, "gradle-direct-uncovered.txt")}`,
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("maven:org.example.unknown:mystery-lib 2.0.0 (android-direct)");
  });

  it("fails when the build resolved other dependencies than the committed snapshot", () => {
    const r = notices("--native", `android-play=${join(FIXTURES, "gradle-play.txt")}`);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("scripts/native-deps/android-play.txt");
  });

  it("refuses an input that is not a report", () => {
    const r = notices("--native", `android-play=${join(FIXTURES, "Podfile.lock")}`);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/releaseRuntimeClasspath/);
  });

  it("reads the release builds' snapshots, and the committed ones are described", () => {
    const r = notices();
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});
