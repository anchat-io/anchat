/**
 * What the release build and scripts/release-check.mjs read from the files and
 * from the artifacts themselves (the operators' release notes): the variant's own
 * namespace, the build's environment, the Firebase copy Gradle reads, the
 * ledger's shape, and each artifact's identity and signers.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Identity = { package: string; versionCode: number; versionName: string } | null;
/* eslint-disable @typescript-eslint/no-require-imports -- the scripts are CommonJS, as they load each other */
const lib = require("../../scripts/release-lib.cjs") as {
  VARIANTS: Record<string, { id: string; namespaceId: string }>;
  APPLE_TEAM_ID: string;
  GITLEAKS_FINDINGS_EXIT: number;
  RELEASE_GRADLE_FLAGS: string[];
  envFileProblems(text: string | null, variant: string): string[];
  buildEnv(env: Record<string, string>): Record<string, string>;
  googleServicesCopyProblems(copy: string | null, root: string | null, variant: string): string[];
  ledgerProblems(ledger: unknown, build: number, channel: string, sha256?: string): string[];
  aaptBadging(output: string): Identity;
  bundletoolManifestIdentity(xml: string): Identity;
  androidIdentityProblems(
    identity: Identity,
    e: { variant: string; version: string; build: number },
  ): string[];
  keytoolSigners(listing: string): number;
  iosBundleProblems(
    what: string,
    info: Record<string, unknown> | null,
    entitlements: Record<string, unknown> | null,
    e: { appId: string; version: string; build: number; teamId: string; isApp: boolean },
  ): string[];
};
/* eslint-enable @typescript-eslint/no-require-imports */

const HEADER = "# Written by scripts/env-pull.mjs from Infisical test/app for example-ns.\n";
const env = (gateway: string, namespace: string) =>
  `${HEADER}EXPO_PUBLIC_GATEWAY_BASE_URL=${gateway}\nEXPO_PUBLIC_NAMESPACE=${namespace}\n`;

describe("the build's inputs", () => {
  it("binds each variant to its one namespace, not only its network", () => {
    expect(lib.VARIANTS.production.namespaceId).toBe("testnet/example-ns");
    expect(lib.VARIANTS.development.namespaceId).toBe("devnet/example-ns");
    expect(
      lib.envFileProblems(
        env("https://ns-example-ns.testnet.orama.test", "example-ns"),
        "production",
      ),
    ).toEqual([]);
    // MUTATION: the network judged alone — the production app built against another namespace.
    expect(
      lib.envFileProblems(env("https://ns-other-ns.testnet.orama.test", "other-ns"), "production"),
    ).toEqual([
      ".env.prod: the production app is served by testnet/example-ns, not testnet/other-ns",
    ]);
    expect(
      lib.envFileProblems(
        env("https://ns-example-ns.testnet.orama.test", "Bad Name"),
        "production",
      ),
    ).toEqual([".env.prod: EXPO_PUBLIC_NAMESPACE is not a namespace name"]);
  });

  it("inlines the env file's public values alone, and no keystore variable reaches a step", () => {
    const out = lib.buildEnv({
      PATH: "/bin",
      EXPO_PUBLIC_GATEWAY_BASE_URL: "https://ns-example-ns.devnet.orama.test",
      EXPO_PUBLIC_ANYTHING: "x",
      ANDROID_KEYSTORE_PASSWORD: "p",
      ANCHAT_KEYSTORE_PROPERTIES: "/tmp/x",
      // MUTATION: the App Store Connect private key reaching xcodebuild's build scripts.
      ASC_API_KEY_P8: "k",
    });
    // MUTATION: a shell's EXPO_PUBLIC_* left in — the bundle inlines a value no env file holds.
    expect(out).toEqual({ PATH: "/bin" });
    const build = read("scripts/release-build.mjs");
    expect(build).toContain("...lib.buildEnv(process.env),");
    // MUTATION: a Gradle daemon outliving the release build.
    expect(lib.RELEASE_GRADLE_FLAGS).toEqual([
      "--no-daemon",
      "-Pkotlin.compiler.execution.strategy=in-process",
    ]);
    expect(build).toContain("...lib.RELEASE_GRADLE_FLAGS,");
  });

  it("judges the Firebase copy Gradle reads, held to the root file", () => {
    const gs = JSON.stringify({
      project_info: { project_id: "example-prod" },
      client: [{ client_info: { android_client_info: { package_name: "com.example.anchat" } } }],
    });
    expect(lib.googleServicesCopyProblems(gs, gs, "production")).toEqual([]);
    expect(lib.googleServicesCopyProblems(null, gs, "production")).toEqual([
      "android/app/google-services.json is missing",
    ]);
    // MUTATION: the root file judged alone — a prebuild from an older file builds that file.
    expect(lib.googleServicesCopyProblems(`${gs} `, gs, "production")).toEqual([
      "android/app/google-services.json differs from google-services.prod.json",
    ]);
    expect(read("scripts/release-build.mjs")).toContain(
      'const copy = readIf("android/app/google-services.json");',
    );
  });

  it("refuses a malformed ledger by name, never computing from it", () => {
    const sha = "a".repeat(64);
    // MUTATION: a non-number build read as is — Math.max is NaN and every number passes.
    expect(
      lib.ledgerProblems(
        { production: [{ build: "105", version: "0.1.0", artifacts: {} }] },
        1,
        "direct",
      ),
    ).toEqual(["releases/builds.json holds 1 malformed entr(y/ies): fix it by hand"]);
    expect(
      lib.ledgerProblems(
        { production: [{ build: 105, version: "0.1.0", artifacts: { web: sha } }] },
        106,
        "direct",
      ),
    ).toHaveLength(1);
    expect(
      lib.ledgerProblems(
        {
          production: [
            { build: 105, version: "0.1.0", artifacts: {} },
            { build: 105, version: "0.1.0", artifacts: {} },
          ],
        },
        106,
        "direct",
      ),
    ).toEqual(["releases/builds.json names one build twice"]);
  });
});

describe("an artifact's own identity", () => {
  const want = { variant: "production", version: "0.1.0", build: 105 };

  it("reads the APK's and the AAB's manifest", () => {
    const apk = lib.aaptBadging(
      "package: name='com.example.anchat' versionCode='105' versionName='0.1.0' platformBuildVersionName='16'\nsdkVersion:'34'",
    );
    expect(apk).toEqual({ package: "com.example.anchat", versionCode: 105, versionName: "0.1.0" });
    const aab = lib.bundletoolManifestIdentity(
      '<?xml version="1.0"?>\n<manifest xmlns:android="http://schemas.android.com/apk/res/android" android:versionCode="105" android:versionName="0.1.0" package="com.example.anchat">',
    );
    expect(aab).toEqual(apk);
    expect(lib.androidIdentityProblems(apk, want)).toEqual([]);
    expect(lib.bundletoolManifestIdentity("<nothing/>")).toBeNull();
  });

  it("refuses an artifact that is not what its name claims", () => {
    // MUTATION: the variant taken from the file name — a dev APK renamed passes as production.
    expect(
      lib.androidIdentityProblems(
        { package: "com.example.anchat.dev", versionCode: 104, versionName: "0.1.0" },
        want,
      ),
    ).toEqual([
      "its package is com.example.anchat.dev, not com.example.anchat",
      "its versionCode is 104, not 105",
    ]);
    expect(lib.androidIdentityProblems(null, want)).toEqual([
      "its manifest's package and version could not be read",
    ]);
  });

  it("counts the signers keytool names: one, never two", () => {
    expect(lib.keytoolSigners("Signer #1:\n\nCertificate[1]:\nSHA256: AA")).toBe(1);
    // MUTATION: a second signer let through — the bundle carries a key we did not choose.
    expect(lib.keytoolSigners("Signer #1:\n…\nSigner #2:\n…")).toBe(2);
    expect(lib.keytoolSigners("")).toBe(0);
    const check = read("scripts/release-check.mjs");
    // Every entry signed by that one signer (tests/specs/jar-signature.test.ts).
    expect(check).toContain("jar.strictSignatureProblem(file, digest)");
  });

  const ios = { appId: "com.example.anchat", version: "0.1.0", build: 105, teamId: "EXAMPLE000" };
  const info = (id: string) => ({
    CFBundleIdentifier: id,
    CFBundleVersion: "105",
    CFBundleShortVersionString: "0.1.0",
  });
  const ent = (id: string, extra: Record<string, unknown> = {}) => ({
    "get-task-allow": false,
    "application-identifier": `EXAMPLE000.${id}`,
    ...extra,
  });

  it("reads each iOS bundle's Info.plist and entitlements", () => {
    expect(
      lib.iosBundleProblems(
        "AnChat.app",
        info("com.example.anchat"),
        ent("com.example.anchat", { "aps-environment": "production" }),
        { ...ios, isApp: true },
      ),
    ).toEqual([]);
    expect(
      lib.iosBundleProblems(
        "NotificationService.appex",
        info("com.example.anchat.NotificationService"),
        ent("com.example.anchat.NotificationService"),
        { ...ios, isApp: false },
      ),
    ).toEqual([]);
    // MUTATION: a development-signed app (debuggable, sandbox pushes) let through.
    expect(
      lib.iosBundleProblems(
        "AnChat.app",
        info("com.example.anchat"),
        ent("com.example.anchat", { "get-task-allow": true, "aps-environment": "development" }),
        { ...ios, isApp: true },
      ),
    ).toEqual([
      "AnChat.app: get-task-allow is true, not false",
      "AnChat.app: aps-environment is development, not production",
    ]);
    expect(
      lib.iosBundleProblems(
        "AnChat.app",
        info("com.example.anchat.dev"),
        ent("com.example.anchat.dev"),
        {
          ...ios,
          isApp: true,
        },
      ),
    ).toEqual([
      "AnChat.app: CFBundleIdentifier com.example.anchat.dev, not com.example.anchat",
      "AnChat.app: aps-environment is undefined, not production",
    ]);
    expect(
      lib.iosBundleProblems("X.appex", info("com.example.anchat.X"), null, {
        ...ios,
        isApp: false,
      }),
    ).toEqual(["X.appex: no entitlements could be read"]);
    const check = read("scripts/release-check.mjs");
    // Every .app, .appex and .framework, not the extensions alone.
    expect(check).toContain("if (/\\.(app|appex|framework)$/.test(e.name)) out.push(p);");
  });
});

describe("release-check's own refusals", () => {
  it("refuses --dir without a directory", () => {
    const r = spawnSync(process.execPath, [join(ROOT, "scripts/release-check.mjs"), "--dir"], {
      encoding: "utf8",
    });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--dir needs a directory");
  });

  it("tells gitleaks' findings apart from its own failures", () => {
    expect(lib.GITLEAKS_FINDINGS_EXIT).toBe(3);
    const check = read("scripts/release-check.mjs");
    expect(check).toContain("String(lib.GITLEAKS_FINDINGS_EXIT),");
    // MUTATION: findings and failures on one code — a gitleaks that could not run reads as a leak, or worse.
    expect(check).toContain(
      "if (r.status !== 0) fail(`gitleaks could not scan ${name} (exit ${r.status})`);",
    );
  });
});
