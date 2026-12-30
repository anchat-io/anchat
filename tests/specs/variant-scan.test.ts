/**
 * The rules `scripts/channel-check.mjs` judges each variant's bundle by (`scripts/variant-scan.cjs`):
 * the production app's bundle holds no developer tool and its own sentinel; the development app's
 * holds its sentinel and its routes; neither holds a helper of a Metro-served bundle. Every needle
 * is found as UTF-8 and as UTF-16LE. The check runs them in `pnpm verify` (the store builds as the
 * production app, the APK as the development app), in CI per channel, and on every release build
 * and artifact (`release-build.mjs`, with the build's APP_VARIANT).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports -- the scan is CommonJS
const scan = require("../../scripts/variant-scan.cjs") as {
  SENTINEL: { development: string; production: string };
  INFRA_SENTINEL: { development: string; production: string };
  DEVELOPMENT_ONLY: string[];
  DEBUG_ONLY: string[];
  variantRulesFor(v: string): unknown;
  judgeVariant(
    variant: string,
    files: { name: string; bytes: Buffer }[],
  ): { kind: string; needle: string; files?: string[] }[];
};

const ROOT = join(__dirname, "..", "..");
const bundle = (text: string, encoding: BufferEncoding = "utf8") => [
  { name: "index.bundle", bytes: Buffer.from(text, encoding) },
];
const PROD_CLEAN = `var a=1;${scan.SENTINEL.production};${scan.INFRA_SENTINEL.production};`;
const DEV_CLEAN = `${scan.SENTINEL.development};${scan.INFRA_SENTINEL.development};"/dev-tools/drain-prekeys"`;

describe("the production app's bundle", () => {
  it("is clean with its sentinel and no tool", () => {
    expect(scan.judgeVariant("production", bundle(PROD_CLEAN))).toEqual([]);
  });

  it.each([...scan.DEVELOPMENT_ONLY, ...scan.DEBUG_ONLY])("holding %s is a finding", needle => {
    // MUTATION: a needle dropped from the rules — that tool's return to a store build passes.
    expect(scan.judgeVariant("production", bundle(`${PROD_CLEAN}${needle}`))).toEqual([
      { kind: "forbidden", needle, files: ["index.bundle"] },
    ]);
  });

  it("finds a needle in UTF-16LE too (Hermes bytecode, an artifact's strings)", () => {
    const findings = scan.judgeVariant("production", [
      ...bundle(PROD_CLEAN),
      { name: "main.hbc", bytes: Buffer.from("drain-prekeys", "utf16le") },
    ]);
    expect(findings).toEqual([{ kind: "forbidden", needle: "drain-prekeys", files: ["main.hbc"] }]);
  });

  it("an empty or wrong file is a finding: the sentinel is required", () => {
    // MUTATION: no required sentinel — the check passes on an export that produced nothing.
    expect(scan.judgeVariant("production", bundle("var a=1;"))).toEqual([
      { kind: "missing", needle: scan.SENTINEL.production },
      { kind: "missing", needle: scan.INFRA_SENTINEL.production },
    ]);
  });
});

describe("the development app's bundle", () => {
  it("is clean with its sentinel and its routes", () => {
    expect(scan.judgeVariant("development", bundle(DEV_CLEAN))).toEqual([]);
  });

  it("lacking its tools is a finding (the check cannot pass on a production bundle)", () => {
    expect(scan.judgeVariant("development", bundle(PROD_CLEAN))).toEqual([
      { kind: "missing", needle: scan.SENTINEL.development },
      { kind: "missing", needle: scan.INFRA_SENTINEL.development },
      { kind: "missing", needle: "dev-tools/drain-prekeys" },
      { kind: "forbidden", needle: scan.SENTINEL.production, files: ["index.bundle"] },
      { kind: "forbidden", needle: scan.INFRA_SENTINEL.production, files: ["index.bundle"] },
    ]);
  });

  it.each(["debugCallSignaling", "relayProbe"])(
    "holding the debug helper %s is a finding (a release-mode bundle folds them)",
    needle => {
      expect(scan.judgeVariant("development", bundle(`${DEV_CLEAN}${needle}`))).toEqual([
        { kind: "forbidden", needle, files: ["index.bundle"] },
      ]);
    },
  );
});

describe("the check", () => {
  it("knows two variants and no default", () => {
    expect(() => scan.variantRulesFor("staging")).toThrow(/unknown variant/);
    expect(() => scan.variantRulesFor(undefined as never)).toThrow(/unknown variant/);
  });

  it("judges every export, bundle and artifact by the build's APP_VARIANT", () => {
    const check = readFileSync(join(ROOT, "scripts/channel-check.mjs"), "utf8");
    // MUTATION: the variant rules left out of one mode — an artifact carries the tools unjudged.
    expect(check).toMatch(/\.\.\.judgeVariant\(bundleVariant\(\), files\),/);
    expect(check).toMatch(/\.\.\.judgeVariant\(bundleVariant\(\), bundles\),/);
    expect(check).toMatch(/const variant = process\.env\.APP_VARIANT;/);
  });

  it("runs in CI on every release combination: the APK as both apps", () => {
    const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");
    // MUTATION: the production APK left out — the combination shipped to users is never judged.
    for (const combo of [
      "- { channel: appstore, variant: production }",
      "- { channel: play, variant: production }",
      "- { channel: direct, variant: production }",
      "- { channel: direct, variant: development }",
    ]) {
      expect(ci).toContain(combo);
    }
    expect(ci).toContain("APP_VARIANT: ${{ matrix.variant }}");
  });
});
