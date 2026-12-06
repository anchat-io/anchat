/**
 * The oldest build a namespace admits, set in one place for both
 * of its gates (scripts/min-build.mjs): the rpc-router's `app_min_builds`
 * through the admin-only `app-min-build`, and the gateway's attestation
 * policy. Which numbers may be set, and how an answer is read.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const lib: {
  repoBuildNumber(config: string): number;
  requestedMinimums(
    argv: string[],
    buildNumber: number,
  ): { problems: string[]; minimums: { ios: number; android: number } | null };
  invokeAnswer(stdout: string): unknown;
  heldMinimums(result: unknown): { ios: number; android: number };
  policyMinimums(m: { ios: number; android: number }): {
    ios: { min_bundle_version: string };
    android: { min_version_code: number };
  };
} = require("../../scripts/min-build-lib.cjs");

describe("which minimums may be set", () => {
  it("reads the build this repository makes from app.config.js", () => {
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    expect(lib.repoBuildNumber(config)).toBeGreaterThanOrEqual(1);
    expect(() => lib.repoBuildNumber("const BUILD = 3;")).toThrow(/BUILD_NUMBER/);
  });

  it("sets both platforms, from --both or from each, and nothing with no numbers", () => {
    expect(lib.requestedMinimums([], 5)).toEqual({ problems: [], minimums: null });
    expect(lib.requestedMinimums(["--both", "4"], 5).minimums).toEqual({ ios: 4, android: 4 });
    expect(lib.requestedMinimums(["--ios", "3", "--android", "5"], 5).minimums).toEqual({
      ios: 3,
      android: 5,
    });
    // MUTATION: one platform alone — the other keeps a minimum nobody chose with it.
    expect(lib.requestedMinimums(["--ios", "3"], 5).problems).toEqual([
      "--android is missing: a minimum is set for both platforms at once",
    ]);
    expect(lib.requestedMinimums(["--both", "3", "--ios", "2"], 5).problems).toHaveLength(1);
    expect(lib.requestedMinimums(["--both", "-1"], 5).problems).toHaveLength(2);
  });

  it("never above the build this repository makes: it would refuse the newest build too", () => {
    // MUTATION: no ceiling — a typo shuts every phone out, the newest included.
    expect(lib.requestedMinimums(["--both", "6"], 5).problems).toEqual([
      "--ios 6 is above BUILD_NUMBER 5: it would refuse the newest build too",
      "--android 6 is above BUILD_NUMBER 5: it would refuse the newest build too",
    ]);
    expect(lib.requestedMinimums(["--both", "5"], 5).problems).toEqual([]);
  });
});

describe("what the namespace answers", () => {
  const out = (body: unknown) =>
    `Invoking function "app-min-build"...\n\nOutput:\n${JSON.stringify(body)}\n`;

  it("reads both minimums, and refuses an answer that lacks one", () => {
    const answer = lib.invokeAnswer(
      out({ ok: true, result: { minimums: { ios: { min_build: 3 }, android: { min_build: 4 } } } }),
    );
    expect(lib.heldMinimums(answer)).toEqual({ ios: 3, android: 4 });
    // MUTATION: a missing row read as 0 — "no minimum" from a table that lost it.
    expect(() => lib.heldMinimums({ minimums: { ios: { min_build: 3 } } })).toThrow(/android/);
    expect(() => lib.invokeAnswer(out({ ok: false, error: { code: "AUTH_FORBIDDEN" } }))).toThrow(
      /AUTH_FORBIDDEN/,
    );
    expect(() => lib.invokeAnswer("no output here")).toThrow(/Output/);
  });

  it("writes the gateway's fields: iOS as a bundle version, none as empty", () => {
    expect(lib.policyMinimums({ ios: 12, android: 14 })).toEqual({
      ios: { min_bundle_version: "12" },
      android: { min_version_code: 14 },
    });
    expect(lib.policyMinimums({ ios: 0, android: 0 }).ios.min_bundle_version).toBe("");
  });
});
