/**
 * Decode-uri-component 0.2.2, which expo-router's link parsing
 * reaches through query-string 7 (react-navigation's before SDK 56), decoded malformed percent runs in quadratic and exponential
 * time (GHSA-qr28-fpjm-wq7f, GHSA-vcc3-ghjq-m6fr): a crafted link could freeze the app. Every
 * fixed release is ESM-only, so 0.5.1's linear decoder is backported by a pnpm patch
 * (patches/decode-uri-component@0.2.2.patch). This holds the patch: the module the app loads
 * decodes what 0.2.2 decoded, and a pathological input in linear time.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

// The copy query-string resolves, the one the bundle carries: walked as Node walks it from the
// app's root (expo-router → query-string → decode-uri-component). expo-router 58 drops
// query-string; this walk then fails, and the patch goes with it if nothing else holds 0.2.2.
const step = (from: string, name: string) => createRequire(from).resolve(`${name}/package.json`);
const router = step(join(__dirname, "..", "..", "package.json"), "expo-router");
const qs = step(router, "query-string");
const decodePath = createRequire(qs).resolve("decode-uri-component");
const decode = createRequire(qs)("decode-uri-component") as (s: string) => string;

describe("decode-uri-component as the app loads it", () => {
  it("is the patched copy", () => {
    // MUTATION: the patch dropped from package.json — the quadratic decoder is back.
    expect(readFileSync(decodePath, "utf8")).toContain("AnChat patch: the linear decoder");
  });

  it("decodes what 0.2.2 decoded, `+` as a space included", () => {
    expect(decode("a+b")).toBe("a b");
    expect(decode("%E2%82%AC")).toBe("€");
    expect(decode("%a%b%E2%82%AC")).toBe("%a%b€");
    expect(decode("%C2")).toBe("�");
    expect(decode("%FE%FF")).toBe("��");
    expect(decode("%ZZ%41")).toBe("%ZZA");
  });

  it("decodes a long malformed run in linear time", () => {
    const hostile = "%E0".repeat(20000) + "%";
    const started = Date.now();
    decode(hostile);
    // 0.2.2 took minutes on this; the linear decoder takes milliseconds.
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
