/**
 * scripts/repro/release-hashes.mjs refuses a hashes file that lacks any input
 * the release ships (docs/VERIFY_BUILD.md §1): every channel's
 * bundle, the Rust library of every shipped target, the APK, the AAB and the
 * config overlay. The refusal comes before anything is read, names every
 * missing input, and writes nothing.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SCRIPT = join(ROOT, "scripts", "repro", "release-hashes.mjs");
// A version no real release will use, so nothing under dist/release/ is touched.
const VERSION = "0.0.987654";

const COMPLETE: string[] = [
  "--version",
  VERSION,
  "--tag",
  "v0.0.987654",
  "--commit",
  "a".repeat(40),
  "--public-env",
  "/nonexistent/public-env.json",
  "--bundle",
  "appstore=/nonexistent/appstore",
  "--bundle",
  "play=/nonexistent/play",
  "--bundle",
  "direct=/nonexistent/direct",
  "--rust",
  "aarch64-apple-ios=/nonexistent/ios.a",
  "--rust",
  "aarch64-linux-android=/nonexistent/arm64.a",
  "--rust",
  "x86_64-linux-android=/nonexistent/x64.a",
  "--apk",
  "/nonexistent/app.apk",
  "--aab",
  "/nonexistent/app.aab",
  "--overlay",
  "/nonexistent/overlay",
];

/** COMPLETE without the flag/value pair(s) whose value matches `drop`. */
function without(...drop: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < COMPLETE.length; i += 2) {
    const [k, v] = [COMPLETE[i], COMPLETE[i + 1]];
    if (drop.some(d => k === d || v.startsWith(`${d}=`))) continue;
    out.push(k, v);
  }
  return out;
}

function run(args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
  return { status: r.status, stderr: r.stderr };
}

afterAll(() => {
  const dist = join(ROOT, "dist", "release");
  const left = existsSync(dist) ? readdirSync(dist).filter(d => d.startsWith(VERSION)) : [];
  expect(left).toEqual([]);
});

describe("release-hashes: every input the release ships is required", () => {
  it.each([
    ["--apk", ["--apk"], "--apk"],
    ["--aab", ["--aab"], "--aab"],
    ["the direct bundle", ["direct"], "--bundle direct=<dir>"],
    ["the appstore bundle", ["appstore"], "--bundle appstore=<dir>"],
    ["the iOS Rust library", ["aarch64-apple-ios"], "--rust aarch64-apple-ios="],
    ["the arm64 Android Rust library", ["aarch64-linux-android"], "--rust aarch64-linux-android="],
    ["the x86_64 Android Rust library", ["x86_64-linux-android"], "--rust x86_64-linux-android="],
    ["--public-env", ["--public-env"], "--public-env"],
    ["the config overlay", ["--overlay"], "--overlay"],
  ])("refuses without %s, by name", (_what, drop, named) => {
    const r = run(without(...drop));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("a release's hashes need every input; missing:");
    expect(r.stderr).toContain(named);
  });

  it("names every missing input at once", () => {
    const r = run(without("--apk", "--aab", "--rust", "--bundle"));
    expect(r.status).toBe(2);
    for (const named of [
      "--apk",
      "--aab",
      "--bundle appstore=<dir>",
      "--bundle play=<dir>",
      "--bundle direct=<dir>",
      "--rust aarch64-apple-ios=",
      "--rust aarch64-linux-android=",
      "--rust x86_64-linux-android=",
    ])
      expect(r.stderr).toContain(named);
  });

  it("does not require the simulator's library, which no app ships", () => {
    // Complete inputs pass the requirement and fail later, on the first file
    // read (the public values), not on a missing input.
    const r = run(COMPLETE);
    expect(r.status).toBe(2);
    expect(r.stderr).not.toContain("missing:");
    expect(r.stderr).not.toContain("aarch64-apple-ios-sim");
    expect(r.stderr).toContain("/nonexistent/public-env.json");
  });
});
