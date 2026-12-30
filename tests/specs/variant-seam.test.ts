/**
 * The variant boundary: the production app's bundle holds no developer tool. A runtime check
 * (`ENV.IS_DEVELOPMENT_VARIANT`) removed no code — Metro does not fold a constant read through
 * another module, so the tools, their routes and their labels were in every store build. They
 * live in `src/variants/development/` and `src/app/dev-tools/` now, which the production app's
 * bundle leaves out. Held here, by the source:
 *
 * 1. Metro's resolution (scripts/metro-variants.cjs): `@variant/dev-tools` names the build's own
 *    variant's tools; the other variant's directory is blocked, and the developer routes too in
 *    the production app; no default variant.
 * 2. Every import in `src/`: the development directory is imported only from inside it and from
 *    the developer routes; `@variant/dev-tools` only by `src/variants/devTools.ts`; the routes
 *    import nothing but the development directory.
 * 3. Every marker of a tool (a route, a label, a refusal) lies in those directories alone.
 * 4. metro.config.js wires the seam, makes the variant a build constant, and keys its cache by it;
 *    env.ts holds the bundle's variant against the native one at launch.
 *
 * The produced bundles are judged by `scripts/channel-check.mjs` with `scripts/variant-scan.cjs`
 * (tests/specs/variant-scan.test.ts holds its rules).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import { assertNativeVariant, parseBundleAppVariant } from "@/config/env";

const ROOT = join(__dirname, "..", "..");
const SRC = join(ROOT, "src");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the Metro helper is CommonJS, as metro.config.js loads it
const metro = require("../../scripts/metro-variants.cjs") as {
  VARIANTS: string[];
  VARIANT_MODULE: string;
  parseBundleVariant(v: unknown): string;
  variantBlockList(root: string, variant: string): RegExp[];
  variantModulePath(root: string, variant: string, name?: string): string;
  VARIANT_MODULES: Record<string, Record<string, string>>;
  variantResolveRequest(
    root: string,
    variant: string,
    upstream?: (c: unknown, m: string, p: string | null) => unknown,
  ): (c: { resolveRequest: (...a: unknown[]) => unknown }, m: string, p: string | null) => unknown;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the scan is CommonJS
const scan = require("../../scripts/variant-scan.cjs") as { DEVELOPMENT_ONLY: string[] };

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx|js)$/.test(name) ? [p] : [];
  });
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

const DEV_DIR = join(SRC, "variants", "development");
const PROD_DIR = join(SRC, "variants", "production");
const ROUTES_DIR = join(SRC, "app", "dev-tools");
const inside = (file: string, dir: string) => !relative(dir, file).startsWith("..");

const FILES = walk(SRC);

describe("Metro resolves the developer tools per variant", () => {
  it("has no default variant", () => {
    // MUTATION: an unset variant bundled as the development app — every tool in a store build.
    for (const v of [undefined, "", "Development", "staging"]) {
      expect(() => metro.parseBundleVariant(v)).toThrow(/APP_VARIANT/);
    }
    expect(metro.VARIANTS).toEqual(["development", "production"]);
  });

  it("the production app blocks the development directory and the developer routes", () => {
    const list = metro.variantBlockList(ROOT, "production");
    const hit = (file: string) => list.some(re => re.test(file));
    // MUTATION: the routes left off — the router's context finds them and they exist.
    expect(hit(join(DEV_DIR, "devTools.tsx"))).toBe(true);
    expect(hit(join(ROUTES_DIR, "drain-prekeys.tsx"))).toBe(true);
    expect(hit(join(PROD_DIR, "devTools.ts"))).toBe(false);
    expect(hit(join(SRC, "app", "settings", "storage.tsx"))).toBe(false);
    // A directory whose name only starts like the blocked one is not blocked.
    expect(hit(join(SRC, "variants", "developmental", "x.ts"))).toBe(false);
  });

  it("the development app blocks the production directory alone", () => {
    const list = metro.variantBlockList(ROOT, "development");
    const hit = (file: string) => list.some(re => re.test(file));
    expect(hit(join(PROD_DIR, "devTools.ts"))).toBe(true);
    expect(hit(join(DEV_DIR, "devTools.tsx"))).toBe(false);
    expect(hit(join(ROUTES_DIR, "drain-prekeys.tsx"))).toBe(false);
  });

  it.each([
    ["development", "src/variants/development/devTools.tsx"],
    ["production", "src/variants/production/devTools.ts"],
  ])(
    "%s resolves @variant/dev-tools to its own file, and hands other names on",
    (variant, file) => {
      const passed: string[] = [];
      const resolveRequest = metro.variantResolveRequest(ROOT, variant);
      const ctx = { resolveRequest: (_c: unknown, m: unknown) => passed.push(String(m)) };
      expect(resolveRequest(ctx, metro.VARIANT_MODULE, "ios")).toEqual({
        type: "sourceFile",
        filePath: join(ROOT, file),
      });
      expect(statSync(join(ROOT, file)).isFile()).toBe(true);
      resolveRequest(ctx, "react-native", "ios");
      expect(passed).toEqual(["react-native"]);
    },
  );

  it.each([
    ["development", "src/variants/development/devInfra.ts"],
    ["production", "src/variants/production/devInfra.ts"],
  ])("%s resolves @variant/dev-infra to its own file", (variant, file) => {
    const resolveRequest = metro.variantResolveRequest(ROOT, variant);
    const ctx = { resolveRequest: () => null };
    // MUTATION: the infrastructure hooks left unmapped — the composition root's import fails.
    expect(resolveRequest(ctx, "@variant/dev-infra", "android")).toEqual({
      type: "sourceFile",
      filePath: join(ROOT, file),
    });
    expect(statSync(join(ROOT, file)).isFile()).toBe(true);
    expect(Object.keys(metro.VARIANT_MODULES).sort()).toEqual([
      "@variant/dev-infra",
      "@variant/dev-tools",
    ]);
  });
});

describe("every import keeps to the seam", () => {
  it("the development directory is imported only from inside it and from the developer routes", () => {
    const offenders: string[] = [];
    for (const file of FILES) {
      if (inside(file, DEV_DIR) || inside(file, ROUTES_DIR)) continue;
      for (const spec of specifiers(readFileSync(file, "utf8"))) {
        const t = target(file, spec);
        // MUTATION: a screen outside the directory importing a tool — the production bundle
        // fails to resolve it, or (unblocked) carries it.
        if (t && (inside(t, DEV_DIR) || inside(t, ROUTES_DIR))) {
          offenders.push(`${relative(ROOT, file)} -> ${spec}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the production directory is imported by nothing; each @variant/ name by its seam alone", () => {
    const users = FILES.filter(file =>
      specifiers(readFileSync(file, "utf8")).some(spec => {
        const t = target(file, spec);
        return spec.startsWith("@variant/") || (t !== null && inside(t, PROD_DIR));
      }),
    ).map(f => relative(ROOT, f));
    expect(users.sort()).toEqual(["src/variants/devInfra.ts", "src/variants/devTools.ts"]);
  });

  it("the developer routes import the development directory alone", () => {
    const routes = walk(ROUTES_DIR);
    expect(routes.length).toBeGreaterThan(0);
    for (const file of routes) {
      for (const spec of specifiers(readFileSync(file, "utf8"))) {
        const t = target(file, spec);
        expect([relative(ROOT, file), spec, t !== null && inside(t, DEV_DIR)]).toEqual([
          relative(ROOT, file),
          spec,
          true,
        ]);
      }
    }
  });

  it("Settings and the plan card draw the tools through the seam, and name none", () => {
    const settings = read("src/features/settings/screens/SettingsScreen.tsx");
    const premium = read("src/features/settings/components/PremiumSection/PremiumSection.tsx");
    expect(settings).toContain("{devTools.SettingsRows && <devTools.SettingsRows />}");
    expect(premium).toMatch(/\{devTools\.TierSwitch && [^}]*?\(\s*<devTools\.TierSwitch /);
    for (const src of [settings, premium]) {
      expect(src).toMatch(/import \{ devTools \} from "@\/variants\/devTools";/);
      expect(src).not.toMatch(/IS_DEVELOPMENT_VARIANT|TierSwitchForTesting|\(testing\)/);
    }
  });
});

describe("every marker of a tool lies in the developer directories alone", () => {
  it.each(scan.DEVELOPMENT_ONLY)("%s occurs nowhere else under src/", marker => {
    const outside = FILES.filter(f => !inside(f, DEV_DIR) && !inside(f, ROUTES_DIR))
      .filter(f => readFileSync(f, "utf8").includes(marker))
      .map(f => relative(ROOT, f));
    // MUTATION: a label or route written outside — the production bundle holds it again.
    expect(outside).toEqual([]);
  });

  // Every marker the bundle check forbids in production is one a tool holds: a marker no tool
  // holds would prove nothing on the production bundle.
  it.each(scan.DEVELOPMENT_ONLY)("%s is in the development directories", marker => {
    const holders = FILES.filter(f => inside(f, DEV_DIR) || inside(f, ROUTES_DIR)).filter(f =>
      readFileSync(f, "utf8").includes(marker),
    );
    expect(holders.length).toBeGreaterThan(0);
  });
});

describe("metro.config.js and env.ts", () => {
  const config = read("metro.config.js");

  it("blocks and resolves by the variant, and keys the transform cache by it", () => {
    expect(config).toMatch(/const APP_VARIANT = parseBundleVariant\(process\.env\.APP_VARIANT\);/);
    expect(config).toContain("...variantBlockList(__dirname, APP_VARIANT),");
    expect(config).toMatch(/variantResolveRequest\(\s*__dirname,\s*APP_VARIANT,/);
    // MUTATION: the variant out of the cache key — a transform of one variant served to the other.
    expect(config).toMatch(/config\.cacheVersion = .*:variant:\$\{APP_VARIANT\}`;/);
  });

  it("makes the variant a build constant from APP_VARIANT alone", () => {
    expect(config).toContain("process.env.EXPO_PUBLIC_APP_VARIANT = APP_VARIANT;");
    expect(config).toMatch(
      /process\.env\.EXPO_PUBLIC_APP_VARIANT !== APP_VARIANT\s*\)\s*\{\s*throw/,
    );
    const env = read("src/config/env.ts");
    expect(env).toContain(
      "const APP_VARIANT = parseBundleAppVariant(process.env.EXPO_PUBLIC_APP_VARIANT);",
    );
    expect(env).toContain(
      "assertNativeVariant(APP_VARIANT, Constants.expoConfig?.extra?.appVariant);",
    );
  });

  it("a bundle without the build constant fails at launch with its own message", () => {
    // MUTATION: the generic appVariant message — it points at app.config.js, not at the bundler.
    expect(() => parseBundleAppVariant(undefined)).toThrow(
      /EXPO_PUBLIC_APP_VARIANT is missing: metro\.config\.js sets it from APP_VARIANT/,
    );
    expect(parseBundleAppVariant("production")).toBe("production");
    expect(() => parseBundleAppVariant("staging")).toThrow(/appVariant/);
  });

  it("a bundle in the other variant's native shell fails at launch, by name", () => {
    expect(() => assertNativeVariant("production", "production")).not.toThrow();
    expect(() => assertNativeVariant("development", "development")).not.toThrow();
    // MUTATION: no cross-check — a development bundle's tools run inside the production app.
    expect(() => assertNativeVariant("development", "production")).toThrow(
      /built for the development app and runs in a production app/,
    );
    expect(() => assertNativeVariant("production", "development")).toThrow(
      /APP_VARIANT=production/,
    );
    expect(() => assertNativeVariant("production", undefined)).toThrow(/appVariant/);
  });
});
