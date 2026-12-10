/**
 * Packages held away from what `expo install --check` asks for, below or above it (SDK 57 upgrade; react-native-reanimated and react-native-worklets held above it). Each hold is deliberate, has its reason here, and is excluded from
 * the check in `package.json` (`expo.install.exclude`), so the check stays a list
 * of what is owed and never a standing nag someone "fixes" by accepting it.
 * Moving one is a change of its own, with its reason gone and a test on real phones.
 *
 * Lifted with the Expo SDK 57 upgrade: expo-router (57 no longer depends on
 * react-navigation; the app imports its theme and focus hooks from expo-router),
 * expo-notifications (its patch redone for 57.0.25, push-channel-native) and
 * expo-audio (android-media-permissions): from SDK 55 every Expo package carries
 * the SDK's major and none is built against another SDK.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
  expo?: { install?: { exclude?: string[] } };
};
const lock = readFileSync(join(root, "pnpm-lock.yaml"), "utf8");

/** The versions the lockfile resolves `name` to (its package entries). */
function resolved(name: string): string[] {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const entry = new RegExp(`^ {2}'?${escaped}@([0-9][^(:']*)`, "gm");
  return [...new Set([...lock.matchAll(entry)].map(m => m[1]))];
}

const HOLDS: Array<{ name: string; version: string; why: string }> = [
  {
    name: "react-native-keyboard-controller",
    version: "1.23.1",
    why:
      "Expo's check asks for a DOWNGRADE (SDK 57's table names 1.21.9). 1.23.1 (upstream #1731) " +
      "derives 'open' from the keyboard's height on every Android path; 1.21.9-1.22.x could report " +
      "an open keyboard of height 0 and leave the composer raised with none on screen (Pixel, 23/11)",
  },
  {
    name: "react-native-reanimated",
    version: "4.7.2",
    why:
      "Expo's check asks for a DOWNGRADE (SDK 57's table, 57.0.34 included, names 4.5.1). 4.5.x on " +
      "React Native 0.86 throws and logs a mounting exception with its full stack on the main thread " +
      "for every animated view that has no native view yet or any more, once per native event: " +
      "multi-second frozen frames on chat open and unlock (Pixel). Fixed upstream in 4.7.1 " +
      "(#10435); 4.7.2 is the last release that supports React Native 0.86",
  },
  {
    name: "react-native-worklets",
    version: "0.13.2",
    why:
      "Expo's check asks for a DOWNGRADE (SDK 57's table names 0.10.1). Reanimated 4.7 pairs only " +
      "with worklets 0.13.x, and its native build fails on any other worklets version",
  },
];

/**
 * Excluded from the check without being an Expo-table hold: TypeScript, which SDK
 * 56+ would move to 6.x. The `tests` workspace pins its own ~5.9 and tests/tsconfig.json
 * uses `baseUrl` (deprecated in 6), so TypeScript 6 is its own change, both workspaces
 * together.
 */
const EXCLUDED_NOT_EXPO: Array<{ name: string; why: string }> = [
  {
    name: "typescript",
    why:
      "TypeScript 6 (what SDK 56+ asks) moves both workspaces and the tests' tsconfig " +
      "(baseUrl) together; the SDK upgrade keeps 5.9",
  },
];

describe("packages held on purpose (SDK 57)", () => {
  it.each(HOLDS)("$name is held at $version, with its reason", ({ name, version, why }) => {
    expect(why.length).toBeGreaterThan(40);
    // MUTATION: the exclusion dropped — `expo install --check` names the hold as owed,
    //   and `expo install --fix` takes it.
    expect(pkg.expo?.install?.exclude).toContain(name);
    // MUTATION: the lockfile floated past the hold — what was held is not what is built.
    expect(resolved(name)).toEqual([version]);
    // The range in package.json admits the held version (it never names another).
    const spec = pkg.dependencies[name];
    expect(spec === version || spec === `~${version}`).toBe(true);
  });

  it("every excluded package is a hold with a reason", () => {
    // MUTATION: a package excluded with no reason written — a hold nobody can judge.
    for (const { why } of EXCLUDED_NOT_EXPO) expect(why.length).toBeGreaterThan(40);
    const reasoned = new Set([...HOLDS.map(h => h.name), ...EXCLUDED_NOT_EXPO.map(e => e.name)]);
    expect([...(pkg.expo?.install?.exclude ?? [])].sort()).toEqual([...reasoned].sort());
  });
});
