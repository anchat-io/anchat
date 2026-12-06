/**
 * The device attestation policy a namespace holds is the one
 * the config overlay's attestation-policy.json writes for the app variant, and fits the
 * build it admits and the client that renews it (scripts/attest-policy.mjs).
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANDROID_REATTEST_SECONDS } from "@/infrastructure/auth/deviceAttestation";

const ROOT = join(__dirname, "..", "..");
interface Body {
  mode: string;
  ios: Record<string, unknown>;
  android: { signing_cert_digests: string[] } & Record<string, unknown>;
  reattest_interval: string;
}
const lib: {
  PUBLIC_SIGNING_DIGESTS: Set<string>;
  policyFor(
    m: unknown,
    variant: string | undefined,
    mode: string | undefined,
    minimums?: { ios: number; android: number },
  ): { problems: string[]; body: Body | null };
  identityProblems(m: unknown, variant: string, ids: Record<string, string>): string[];
  storedProblems(answer: unknown, body: Body): string[];
  intervalHours(reattest: string): number;
} = require("../../scripts/attest-policy-lib.cjs");
const {
  appIdentity,
}: {
  appIdentity(env?: Record<string, string | undefined>): { ids: Record<string, string> };
} = require("../../scripts/app-identity.cjs");
// The config overlay's policy (the example one, tests/env.ts): a deployment's
// own is held to the same judgement by `pnpm config:check`.
const manifest = JSON.parse(
  readFileSync(join(process.env.ANCHAT_CONFIG_DIR!, "attestation-policy.json"), "utf8"),
);
/** The namespace's minimum builds, as `app_min_builds` holds them out of the box. */
const NONE = { ios: 0, android: 0 };

describe("the development attestation policy", () => {
  it("is fit to monitor and to enforce, and admits only the deployment's own keystore", () => {
    expect(lib.policyFor(manifest, "development", "monitor", NONE).problems).toEqual([]);
    // MUTATION: React Native's public debug key back in the policy — anyone
    // can sign an APK with it, so a modified app is admitted as the genuine
    // one (and enforce is refused for it).
    // The development policy admits the deployment's own dev keystore alone.
    // MUTATION: another digest admitted beside it.
    expect(manifest.development.android.signing_cert_digests).toEqual([
      "0000000000000000000000000000000000000000000000000000000000000000",
    ]);
    // An iOS refresh was proven to keep its attestation (23 refreshes over
    // ~22 h), and the gateway leaves a credential-less call to a public function unjudged (0.4.7): the development policy may be enforced.
    // MUTATION: IOS_REFRESH_PROVEN back to false — enforce is refused again.
    // MUTATION: the credential-less refusal back — enforce is refused for the public functions
    // the gateway now admits.
    expect(lib.policyFor(manifest, "development", "enforce", NONE).problems).toEqual([]);
    // Every other guard of enforce stands. MUTATION: the public-key check dropped — React
    // Native's debug key admitted under enforce.
    const publicKey = JSON.parse(JSON.stringify(manifest));
    publicKey.development.android.signing_cert_digests.push([...lib.PUBLIC_SIGNING_DIGESTS][0]);
    expect(lib.policyFor(publicKey, "development", "enforce", NONE).problems).toEqual([
      expect.stringContaining("public React Native debug key"),
    ]);
    expect(lib.policyFor(publicKey, "development", "monitor", NONE).problems).toEqual([]);
    expect(lib.policyFor(manifest, "staging", "monitor", NONE).problems).toEqual([
      'attestation-policy.json has no "staging"',
    ]);
    expect(lib.policyFor(manifest, "development", "on", NONE).problems).toEqual([
      "--mode must be one of off, monitor, enforce",
    ]);
  });

  it("is refused for a build of another app until its policy names that app", () => {
    const overlay = mkdtempSync(join(tmpdir(), "attest-policy-"));
    writeFileSync(
      join(overlay, "app-identity.json"),
      JSON.stringify({
        app_id: "io.example.chat",
        app_store_id: null,
        link_host: null,
        apple_team_id: null,
        firebase_project_development: null,
        firebase_project_production: null,
      }),
    );
    try {
      const ids = appIdentity({ ANCHAT_CONFIG_DIR: overlay }).ids;
      // MUTATION: no check — a policy that attests one app is pushed for another's builds.
      expect(lib.identityProblems(manifest, "development", ids)).toEqual([
        "ios.bundle_id is com.example.anchat.dev, this build is io.example.chat.dev (app-identity.json): attestation-policy.json must name the app you build",
        "android.package is com.example.anchat.dev, this build is io.example.chat.dev (app-identity.json): attestation-policy.json must name the app you build",
      ]);
    } finally {
      rmSync(overlay, { recursive: true, force: true });
    }
  });

  it("names the build app.config.js builds, and the interval the client renews by", () => {
    const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
    const dev = manifest.development;
    const block = /development: \{[^}]*\}/.exec(config)?.[0] ?? "";
    expect(block).toContain("id: identity.ids.development,");
    // The policy names the app the overlay builds (app-identity.json).
    expect(dev.ios.bundle_id).toBe(appIdentity().ids.development);
    expect(dev.android.package).toBe(dev.ios.bundle_id);
    expect(lib.identityProblems(manifest, "development", appIdentity().ids)).toEqual([]);
    // A development build is attested by Apple's development environment.
    expect(block).toContain('appAttestEnvironment: "development"');
    expect(dev.ios.allow_development).toBe(true);
    // MUTATION: the namespace's interval and the client's apart — a device
    // attests too late, and its sessions are refused meanwhile.
    expect(lib.intervalHours(dev.reattest_interval) * 3600).toBe(ANDROID_REATTEST_SECONDS);
  });

  it("reads back what the gateway holds, its durations in Go's form", () => {
    const { body } = lib.policyFor(manifest, "development", "monitor", NONE);
    const held = { ...body, reattest_interval: "168h0m0s" };
    expect(lib.storedProblems(held, body!)).toEqual([]);
    expect(
      lib.storedProblems(
        { ...held, mode: "off", android: { ...held.android, allow_grapheneos: false } },
        body!,
      ),
    ).toEqual(["the gateway holds mode off", "the gateway holds android.allow_grapheneos false"]);
  });

  it("carries the namespace's minimum builds, never the manifest's", () => {
    const { body } = lib.policyFor(manifest, "development", "monitor", { ios: 12, android: 14 });
    // MUTATION: the minimums left out — the gateway admits an attested build
    // the router refuses, or the reverse.
    expect(body!.ios.min_bundle_version).toBe("12");
    expect(body!.android.min_version_code).toBe(14);
    expect(
      lib.policyFor(manifest, "development", "monitor", NONE).body!.ios.min_bundle_version,
    ).toBe("");
    // MUTATION: a manifest minimum kept — two places hold the number, and the
    // next `attest:policy` lowers what `min-build` raised.
    const withOwn = JSON.parse(JSON.stringify(manifest));
    withOwn.development.android.min_version_code = 3;
    expect(lib.policyFor(withOwn, "development", "monitor", NONE).problems).toEqual([
      expect.stringContaining("the namespace's (pnpm min-build)"),
    ]);
    // Not read, not guessed.
    expect(lib.policyFor(manifest, "development", "monitor").problems).toEqual([
      "the namespace's minimum builds were not read",
    ]);
  });
});
