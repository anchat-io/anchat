/**
 * The global fetch is React Native's, never expo/fetch (Expo SDK 57 upgrade).
 *
 * From SDK 56 `expo/src/winter/runtime.native.ts` installs expo/fetch as
 * `globalThis.fetch` unless `process.env.EXPO_PUBLIC_USE_RN_FETCH` is "1" or
 * "true". That file is in node_modules, where babel-preset-expo inlines the
 * variable from the BUNDLING process's environment at transform time
 * (`configs/expo.js`, expo/expo#46982). expo/fetch would throw on the attachment
 * upload's `{ uri }` FormData part, reject an abort as `FetchError` instead of
 * `AbortError` (authRpc, push registration and the group log classify by that
 * name), and its HTTP cache is unproven against the Forget rule `noStoreFetch`
 * exists for. So metro.config.js sets the variable in every bundling process and
 * refuses any other value.
 *
 * What this holds, end to end: loading metro.config.js leaves the variable "1"
 * (and refuses "0"); Expo's runtime still keys the switch on that variable; and
 * the transform Metro runs on that runtime, given the environment metro.config.js
 * leaves, turns the switch into a constant that keeps React Native's fetch.
 *
 * Held at build time only, on purpose. A check at launch cannot see the answer:
 * `@expo/metro-runtime` runs before the entry in every bundle, wraps the global
 * fetch in a relative-URL shim that hides what it wraps, and loads whatwg-fetch
 * in an order that can leave React Native's fetch module exporting `undefined`. The
 * launch check that read either stopped every phone of the first SDK 57 round while the fetch underneath was React Native's.
 *
 * MUTATIONS (each fails the named case):
 *   - the assignment in metro.config.js dropped          → "metro.config.js sets it"
 *   - metro.config.js accepting EXPO_PUBLIC_USE_RN_FETCH=0 → "refuses any other value"
 *   - Expo renaming the variable in a later SDK            → "Expo's runtime keys the switch on it"
 *   - babel-preset-expo no longer inlining it in node_modules → "the transform keeps React Native's fetch"
 *   - the value dropped from metro's cacheVersion             → "keys Metro's cache on it"
 */
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");

function node(script: string, env: Record<string, string | undefined>): string {
  const childEnv = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete childEnv[k];
    else childEnv[k] = v;
  }
  return execFileSync(process.execPath, ["-e", script], {
    cwd: ROOT,
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const LOAD_METRO_CONFIG = `
  require(${JSON.stringify(join(ROOT, "metro.config.js"))});
  process.stdout.write(JSON.stringify(process.env.EXPO_PUBLIC_USE_RN_FETCH ?? null));
`;

const METRO_CACHE_VERSION = `
  const config = require(${JSON.stringify(join(ROOT, "metro.config.js"))});
  process.stdout.write(JSON.stringify(config.cacheVersion));
`;

describe("React Native's fetch is the global fetch", () => {
  it("metro.config.js sets it in the bundling process", () => {
    const out = node(LOAD_METRO_CONFIG, {
      ANCHAT_CHANNEL: "direct",
      APP_VARIANT: "development",
      EXPO_PUBLIC_USE_RN_FETCH: undefined,
    });
    expect(JSON.parse(out)).toBe("1");
  }, 60_000);

  it("refuses any other value instead of building on expo/fetch", () => {
    expect(() =>
      node(LOAD_METRO_CONFIG, {
        ANCHAT_CHANNEL: "direct",
        APP_VARIANT: "development",
        EXPO_PUBLIC_USE_RN_FETCH: "0",
      }),
    ).toThrow(/EXPO_PUBLIC_USE_RN_FETCH must be "1" or unset/);
  }, 60_000);

  it("keys Metro's cache on it, so a transform cached under another value is never served", () => {
    const out = node(METRO_CACHE_VERSION, {
      ANCHAT_CHANNEL: "direct",
      APP_VARIANT: "development",
      EXPO_PUBLIC_USE_RN_FETCH: undefined,
    });
    // The variant after it (metro.config.js keys the cache on it too).
    expect(JSON.parse(out)).toMatch(/channel:direct:rnfetch:1:variant:development$/);
  }, 60_000);

  const expoDir = realpathSync(join(ROOT, "node_modules", "expo"));
  const runtimePath = join(expoDir, "src", "winter", "runtime.native.ts");

  it("Expo's runtime keys the switch on it", () => {
    const runtime = readFileSync(runtimePath, "utf8");
    expect(runtime).toMatch(
      /const useRnFetch =\s*process\.env\.EXPO_PUBLIC_USE_RN_FETCH === '1' \|\|\s*process\.env\.EXPO_PUBLIC_USE_RN_FETCH === 'true';/,
    );
    expect(runtime).toMatch(/if \(!useRnFetch\) \{[\s\S]*?install\('fetch',/);
  });

  // The transform Metro's worker runs on a node_modules file, in a process whose
  // environment is what metro.config.js leaves.
  const TRANSFORM = `
    const babel = require(${JSON.stringify(join(ROOT, "node_modules", "@babel", "core"))});
    const file = ${JSON.stringify(runtimePath)};
    const { code } = babel.transformFileSync(file, {
      cwd: ${JSON.stringify(ROOT)},
      babelrc: false,
      configFile: false,
      presets: [${JSON.stringify(join(ROOT, "node_modules", "babel-preset-expo"))}],
      caller: { name: "metro", bundler: "metro", platform: "ios", isDev: false, isNodeModule: true },
    });
    process.stdout.write(code);
  `;

  it("the transform keeps React Native's fetch", () => {
    const withConfig = node(TRANSFORM, { EXPO_PUBLIC_USE_RN_FETCH: "1", NODE_ENV: "production" });
    expect(withConfig).not.toContain("process.env.EXPO_PUBLIC_USE_RN_FETCH");
    // The comparison is folded at transform time: the switch is a constant true.
    expect(withConfig).toMatch(/useRnFetch\s*=\s*true\s*\|\|\s*false\s*;/);
    // The probe can see the other outcome: without the variable the switch is
    // left to the runtime's process.env, where it is unset.
    const without = node(TRANSFORM, {
      EXPO_PUBLIC_USE_RN_FETCH: undefined,
      NODE_ENV: "production",
    });
    expect(without).toContain("process.env.EXPO_PUBLIC_USE_RN_FETCH");
  }, 60_000);
});
