/**
 * scripts/ios-rncore-marker.mjs: a prebuilt React core with no marker is
 * named by what it holds, so React Native's own phase swaps it to the configuration being built,
 * and `pnpm ios:dev` runs the check before the build.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

describe("ios-rncore-marker", () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require("../../scripts/ios-rncore-lib.cjs") as {
    configurationOf: (s: string) => string;
    DEBUG_ONLY_SYMBOL: string;
    rncoreMarkerFix: (marker: string | null, held: string) => string | null;
    expoMarkerLies: (marker: string | null, installed: string, markedHash: string) => boolean;
  };

  it("names the Debug core by its debug-only class, and anything else Release", () => {
    expect(
      mod.configurationOf(`0000 S _OBJC_CLASS_$_RCTDevSettings\n0001 S ${mod.DEBUG_ONLY_SYMBOL}\n`),
    ).toBe("Debug");
    // MUTATION: the Release core (no RCTPackagerConnection) read as Debug — nothing is swapped and
    //   the dev build fails to link again.
    expect(mod.configurationOf("0000 S _OBJC_CLASS_$_RCTDevSettings\n")).toBe("Release");
  });

  it("rewrites React's marker when it is missing or names the other build (it said Debug over Release)", () => {
    expect(mod.rncoreMarkerFix(null, "Release")).toBe("Release");
    // MUTATION: a present marker trusted — the Release core stays under a Debug marker.
    expect(mod.rncoreMarkerFix("Debug", "Release")).toBe("Release");
    expect(mod.rncoreMarkerFix("Debug", "Debug")).toBeNull();
  });

  it("removes an Expo pod's marker only when the binary in place is not the marked build's", () => {
    // MUTATION: the marker kept — Expo skips the swap and a Release ExpoModulesCore crashes a
    //   Debug build at launch.
    expect(mod.expoMarkerLies("debug", "hash-of-release", "hash-of-debug")).toBe(true);
    expect(mod.expoMarkerLies("debug", "hash-of-debug", "hash-of-debug")).toBe(false);
    expect(mod.expoMarkerLies(null, "anything", "anything-else")).toBe(false);
  });

  it("runs before the iOS dev build, from the script that marks", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    const script = pkg.scripts["ios:dev"];
    expect(script.indexOf("ios-rncore-marker.mjs")).toBeGreaterThan(-1);
    expect(script.indexOf("ios-rncore-marker.mjs")).toBeLessThan(script.indexOf("expo run:ios"));
    expect(readFileSync(join(ROOT, "scripts", "ios-rncore-marker.mjs"), "utf8")).toContain(
      "ios-rncore-lib.cjs",
    );
  });
});
