/**
 * The production app's local release builds (the operators' release notes): which
 * key signs which build, the production attestation policy, the files a build
 * reads, the build-number ledger, the release check's hashes and gitleaks
 * configuration, and the scripts that wire them (scripts/release-lib.cjs,
 * scripts/android-keystore.mjs, scripts/release-build.mjs, scripts/release-check.mjs).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ANDROID_REATTEST_SECONDS } from "@/infrastructure/auth/deviceAttestation";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

type Expectation = { digests: string[]; what: string };
type Ledger = {
  production: { build: number; version: string; artifacts: Record<string, string> }[];
};
/* eslint-disable @typescript-eslint/no-require-imports -- the scripts are CommonJS, as they load each other */
const lib = require("../../scripts/release-lib.cjs") as {
  VARIANTS: Record<
    string,
    {
      id: string;
      envFile: string;
      envConfig: string;
      googleServicesFile: string;
      googleServicesConfig: string;
      firebaseProject: string;
    }
  >;
  ARTIFACTS: Record<string, { platform: string; ext: string; gradleTask?: string }>;
  APPLE_TEAM_ID: string;
  signingExpectation(
    policy: unknown,
    signing: unknown,
    variant: string,
    channel: string,
  ): Expectation;
  keytoolDigest(listing: string): string | null;
  digestProblem(e: Expectation, digest: string | null): string | null;
  envFileProblems(text: string | null, variant: string): string[];
  googleServicesProblems(text: string | null, variant: string): string[];
  googleServicesApiKeys(text: string): string[];
  repoVersion(config: string): string;
  nativeVersionProblems(platform: string, text: string, version: string, build: number): string[];
  ledgerProblems(ledger: unknown, build: number, channel: string, sha256?: string): string[];
  recordRelease(
    ledger: Ledger,
    r: { build: number; version: string; channel: string; sha256: string },
  ): Ledger;
  releaseDir(variant: string, version: string, build: number): string;
  artifactName(variant: string, version: string, build: number, channel: string): string;
  channelOfArtifact(name: string): string | null;
  hashesText(entries: { name: string; sha256: string }[]): string;
  gitleaksConfig(allowed: string[]): string;
  iosSourcemapSetting(outDir: string): string;
  iosPathMapSettings(root: string, home: string): string[];
  homePathFindings(home: string, count: number): string[];
  releaseRootProblems(root: string, home: string): string[];
  BUNDLE_NON_SECRETS: readonly string[];
  gitleaksScannedBytes(output: string): number;
  exportOptionsPlist(teamId: string): string;
  IOS_SIGNING_SETTINGS: string[];
  systemFirstPath(path: string | undefined): string;
  iosSignatureProblems(what: string, out: string, teamId: string): string[];
};
const attest = require("../../scripts/attest-policy-lib.cjs") as {
  PUBLIC_SIGNING_DIGESTS: Set<string>;
  policyFor(
    m: unknown,
    variant: string,
    mode: string,
    minimums: { ios: number; android: number },
  ): { problems: string[]; body: unknown };
  intervalHours(r: string): number;
};
const minLib = require("../../scripts/min-build-lib.cjs") as {
  repoBuildNumber(config: string): number;
};
/* eslint-enable @typescript-eslint/no-require-imports */

// The example config overlay (tests/env.ts): fake ids and digests, a real one's shape.
const OVERLAY = process.env.ANCHAT_CONFIG_DIR!;
const overlay = (p: string) => readFileSync(join(OVERLAY, p), "utf8");
const policy = JSON.parse(overlay("attestation-policy.json"));
const signing = JSON.parse(overlay("release-signing.json"));
const NONE = { ios: 0, android: 0 };

const PLAY_APP_SIGNING = "1111111111111111111111111111111111111111111111111111111111111111";
const DIRECT = "2222222222222222222222222222222222222222222222222222222222222222";
const UPLOAD = "3333333333333333333333333333333333333333333333333333333333333333";
const SHA = (c: string) => c.repeat(64);

describe("the production attestation policy", () => {
  it("admits exactly the keys an installed production app carries, and is fit to enforce", () => {
    // MUTATION: the upload key in the policy (no device holds it), or the Play
    // app signing key left out (every Play install refused).
    expect(policy.production.android.signing_cert_digests).toEqual([PLAY_APP_SIGNING, DIRECT]);
    expect(policy.production.android.package).toBe("com.example.anchat");
    expect(policy.production.android.allow_grapheneos).toBe(true);
    expect(policy.production.android.max_patch_age_months).toBe(0);
    expect(attest.policyFor(policy, "production", "monitor", NONE).problems).toEqual([]);
    expect(attest.policyFor(policy, "production", "enforce", NONE).problems).toEqual([]);
  });

  it("names the app app.config.js builds, attested by Apple's production service", () => {
    const config = read("app.config.js");
    const block = /production: \{[^}]*\}/.exec(config)?.[0] ?? "";
    expect(block).toContain("id: identity.ids.production");
    expect(lib.VARIANTS.production.id).toBe(policy.production.ios.bundle_id);
    expect(block).toContain('appAttestEnvironment: "production"');
    expect(policy.production.ios.team_id).toBe(lib.APPLE_TEAM_ID);
    expect(policy.development.ios.team_id).toBe(lib.APPLE_TEAM_ID);
    // MUTATION: a development-signed iPhone build admitted to the production namespace.
    expect(policy.production.ios.allow_development).toBe(false);
    expect(attest.intervalHours(policy.production.reattest_interval) * 3600).toBe(
      ANDROID_REATTEST_SECONDS,
    );
  });
});

describe("which key signs which build", () => {
  it("the upload key and the APK's key are recorded once; the upload key in no policy", () => {
    expect(signing).toEqual({
      production: { direct: { cert_digest: DIRECT }, play: { upload_cert_digest: UPLOAD } },
    });
    // MUTATION: a pipeline file ignored — it exists on one Mac only. (The expectation
    // itself, release-signing.json, and the ledger are the config overlay's.)
    for (const f of [
      "scripts/release-build.mjs",
      "scripts/release-check.mjs",
      "scripts/release-lib.cjs",
      "scripts/release-scan-lib.cjs",
      "scripts/release-google-services.mjs",
    ]) {
      const ignored = spawnSync("git", ["check-ignore", "-q", f], { cwd: ROOT }).status === 0;
      expect([f, ignored]).toEqual([f, false]);
    }
    for (const variant of Object.keys(policy)) {
      // MUTATION: the upload key admitted as an installed app's certificate.
      expect(policy[variant].android.signing_cert_digests).not.toContain(UPLOAD);
    }
  });

  it("expects the dev keystore for development, the APK key for direct, the upload key for Play", () => {
    for (const channel of ["play", "direct"]) {
      expect(lib.signingExpectation(policy, signing, "development", channel).digests).toEqual(
        policy.development.android.signing_cert_digests,
      );
    }
    // MUTATION: the APK held to the whole production policy — an APK signed with the
    // Play app signing key (Google's) would pass as ours.
    expect(lib.signingExpectation(policy, signing, "production", "direct")).toEqual({
      digests: [DIRECT],
      what: "the APK's own key (release-signing.json (the config overlay))",
    });
    // MUTATION: Play expected to be signed with a policy key — the upload key refused,
    // or an AAB signed with the APK's identity let through to Play.
    expect(lib.signingExpectation(policy, signing, "production", "play")).toEqual({
      digests: [UPLOAD],
      what: "the Play upload key (release-signing.json (the config overlay))",
    });
  });

  it("has no default variant or channel, and no expectation it cannot read", () => {
    expect(() => lib.signingExpectation(policy, signing, undefined as never, "play")).toThrow(
      "--variant must be one of development, production",
    );
    expect(() => lib.signingExpectation(policy, signing, "production", "appstore")).toThrow(
      "appstore is not an Android channel",
    );
    expect(() => lib.signingExpectation(policy, {}, "production", "play")).toThrow(
      "no production.play.upload_cert_digest",
    );
    expect(() => lib.signingExpectation({}, signing, "production", "direct")).toThrow(
      "production.direct.cert_digest is not one the production attestation policy admits",
    );
    const uploadInPolicy = JSON.parse(JSON.stringify(policy));
    uploadInPolicy.production.android.signing_cert_digests.push(UPLOAD);
    expect(() => lib.signingExpectation(uploadInPolicy, signing, "production", "play")).toThrow(
      "the Play upload key is in the production attestation policy",
    );
    expect(() => lib.signingExpectation(policy, {}, "production", "direct")).toThrow(
      "no production.direct.cert_digest",
    );
  });

  it("reads keytool's digest and refuses another by name", () => {
    const colons = (hex: string) => hex.toUpperCase().match(/../g)!.join(":");
    const listing = `Certificate fingerprints:\n\t SHA1: AA:BB\n\t SHA256: ${colons(DIRECT)}\n`;
    expect(lib.keytoolDigest(listing)).toBe(DIRECT);
    expect(lib.keytoolDigest("no fingerprint")).toBeNull();
    const play = lib.signingExpectation(policy, signing, "production", "play");
    expect(lib.digestProblem(play, UPLOAD)).toBeNull();
    // MUTATION: the APK key accepted for the Play upload.
    expect(lib.digestProblem(play, DIRECT)).toBe(
      `the certificate (${DIRECT}) is not one the Play upload key (release-signing.json (the config overlay)) names`,
    );
    expect(lib.digestProblem(play, null)).toBe("no SHA-256 certificate digest could be read");
  });
});

describe("what a build reads", () => {
  it("is app.config.js's variant table", () => {
    const config = read("app.config.js");
    for (const [name, v] of Object.entries(lib.VARIANTS)) {
      const block = new RegExp(`${name}: \\{[^}]*\\}`).exec(config)?.[0] ?? "";
      // MUTATION: the release reading another env file or Firebase file than the app loads.
      expect(block).toContain(`id: identity.ids.${name}`);
      expect(block).toContain(`envFile: "${v.envConfig}"`);
      expect(block).toContain(
        `googleServicesFile: deployment.configPath("${v.googleServicesConfig}")`,
      );
    }
    expect(read(".gitignore").split("\n")).toEqual(
      expect.arrayContaining(["google-services.prod.json", ".env.*", "dist/"]),
    );
  });

  const HEADER = "# Written by scripts/env-pull.mjs from Infisical test/app for example-ns.\n";
  const env = (gateway: string) =>
    `${HEADER}EXPO_PUBLIC_GATEWAY_BASE_URL=${gateway}\nEXPO_PUBLIC_NAMESPACE=example-ns\n`;

  it("an env file pulled for the variant's own network", () => {
    expect(
      lib.envFileProblems(env("https://ns-example-ns.testnet.orama.test"), "production"),
    ).toEqual([]);
    // MUTATION: the production app built against devnet's example-ns.
    expect(
      lib.envFileProblems(env("https://ns-example-ns.devnet.orama.test"), "production"),
    ).toEqual([
      ".env.prod: the production app talks to testnet only, and its gateway is on devnet",
    ]);
    expect(lib.envFileProblems(null, "production")).toEqual([
      ".env.prod is missing: run `pnpm env:pull --deployment <the production release deployment>`",
    ]);
    expect(lib.envFileProblems("EXPO_PUBLIC_NAMESPACE=x\n", "production")).toEqual([
      ".env.prod was not written by scripts/env-pull.mjs: run `pnpm env:pull --deployment <the production release deployment>`",
    ]);
    expect(lib.envFileProblems(HEADER, "development")).toEqual([
      ".env.dev names no EXPO_PUBLIC_NAMESPACE",
      ".env.dev names no EXPO_PUBLIC_GATEWAY_BASE_URL",
    ]);
  });

  const gs = (project: string, packages: string[]) =>
    JSON.stringify({
      project_info: { project_id: project },
      client: packages.map(p => ({
        client_info: { android_client_info: { package_name: p } },
        api_key: [{ current_key: `AIzaSyFakeKeyFor${p.replaceAll(".", "")}` }],
      })),
    });

  it("a Firebase file of the variant's project and package alone", () => {
    expect(
      lib.googleServicesProblems(gs("example-prod", ["com.example.anchat"]), "production"),
    ).toEqual([]);
    // MUTATION: the dev Firebase project in the production Play build — its pushes go nowhere.
    expect(
      lib.googleServicesProblems(gs("example-dev", ["com.example.anchat.dev"]), "production"),
    ).toEqual([
      'google-services.prod.json is for Firebase project "example-dev", not example-prod',
      'google-services.prod.json names the packages ["com.example.anchat.dev"], not exactly com.example.anchat',
    ]);
    expect(
      lib.googleServicesProblems(
        gs("example-prod", ["com.example.anchat", "com.example.anchat.dev"]),
        "production",
      ),
    ).toHaveLength(1);
    expect(lib.googleServicesProblems(null, "production")[0]).toContain(
      "`pnpm release:google-services` (GOOGLE_SERVICES_JSON from your vault)",
    );
    expect(lib.googleServicesApiKeys(gs("example-prod", ["com.example.anchat"]))).toEqual([
      "AIzaSyFakeKeyForcomexampleanchat",
    ]);
  });

  it("a native project of the repository's version and build number", () => {
    const config = read("app.config.js");
    const version = lib.repoVersion(config);
    const build = minLib.repoBuildNumber(config);
    const gradle = (code: number, name: string) =>
      `    defaultConfig {\n        versionCode ${code}\n        versionName "${name}"\n`;
    expect(lib.nativeVersionProblems("android", gradle(build, version), version, build)).toEqual(
      [],
    );
    // MUTATION: a project prebuilt before the bump builds the last release's number again.
    expect(
      lib.nativeVersionProblems("android", gradle(build - 1, version), version, build),
    ).toEqual([expect.stringContaining(`versionCode ${build - 1}, not ${build}`)]);
    const plist = (b: string, s: string) =>
      `<key>CFBundleShortVersionString</key>\n\t<string>${s}</string>\n\t<key>CFBundleVersion</key>\n\t<string>${b}</string>`;
    expect(lib.nativeVersionProblems("ios", plist(String(build), version), version, build)).toEqual(
      [],
    );
    expect(lib.nativeVersionProblems("ios", plist("1", "9.9.9"), version, build)).toHaveLength(2);
  });
});

describe("a build number is released once", () => {
  const EMPTY: Ledger = { production: [] };

  it("the committed ledger is well formed and ordered", () => {
    const ledger = JSON.parse(overlay("releases/builds.json")) as Ledger;
    expect(Array.isArray(ledger.production)).toBe(true);
    const builds = ledger.production.map(e => e.build);
    expect(builds).toEqual([...builds].sort((a, b) => a - b));
    for (const e of ledger.production) {
      for (const [channel, sha] of Object.entries(e.artifacts)) {
        expect(Object.keys(lib.ARTIFACTS)).toContain(channel);
        expect(sha).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });

  it("refuses a number going back, or a channel's number with other bytes", () => {
    let ledger = lib.recordRelease(EMPTY, {
      build: 105,
      version: "0.1.0",
      channel: "direct",
      sha256: SHA("a"),
    });
    ledger = lib.recordRelease(ledger, {
      build: 105,
      version: "0.1.0",
      channel: "play",
      sha256: SHA("b"),
    });
    expect(ledger.production).toEqual([
      { build: 105, version: "0.1.0", artifacts: { direct: SHA("a"), play: SHA("b") } },
    ]);
    expect(EMPTY.production).toEqual([]);
    // One release is three artifacts under one number.
    expect(lib.ledgerProblems(ledger, 105, "appstore")).toEqual([]);
    // MUTATION: a second, different APK under build 105 — a phone that has 105 never updates.
    expect(lib.ledgerProblems(ledger, 105, "direct")).toEqual([
      "build 105 was already released for direct (releases/builds.json): raise BUILD_NUMBER in app.config.js",
    ]);
    expect(lib.ledgerProblems(ledger, 105, "direct", SHA("a"))).toEqual([]);
    expect(() =>
      lib.recordRelease(ledger, {
        build: 105,
        version: "0.1.0",
        channel: "direct",
        sha256: SHA("c"),
      }),
    ).toThrow("already released for direct");
    expect(lib.ledgerProblems(ledger, 104, "appstore")[0]).toContain(
      "BUILD_NUMBER 104 is below 105",
    );
    expect(lib.ledgerProblems(ledger, 106, "direct")).toEqual([]);
    expect(() =>
      lib.recordRelease(ledger, {
        build: 105,
        version: "0.2.0",
        channel: "appstore",
        sha256: SHA("d"),
      }),
    ).toThrow("was released as version 0.1.0");
    expect(lib.ledgerProblems({}, 105, "direct")).toEqual([
      "releases/builds.json has no production list",
    ]);
  });
});

describe("the artifacts and their check", () => {
  it("are named and placed by variant, version, build and channel", () => {
    expect(lib.releaseDir("production", "0.1.0", 105)).toBe("dist/release/0.1.0-105");
    expect(lib.releaseDir("development", "0.1.0", 105)).toBe("dist/rehearsal/0.1.0-105");
    expect(lib.artifactName("production", "0.1.0", 105, "play")).toBe("anchat-0.1.0-105-play.aab");
    expect(lib.artifactName("production", "0.1.0", 105, "direct")).toBe(
      "anchat-0.1.0-105-direct.apk",
    );
    expect(lib.artifactName("development", "0.1.0", 105, "appstore")).toBe(
      "anchat-dev-0.1.0-105-appstore.ipa",
    );
    expect(lib.channelOfArtifact("anchat-0.1.0-105-play.aab")).toBe("play");
    expect(lib.channelOfArtifact("anchat-dev-0.1.0-105-direct.apk")).toBe("direct");
    expect(lib.channelOfArtifact("anchat-0.1.0-105-play.apk")).toBeNull();
    expect(lib.channelOfArtifact("HASHES.txt")).toBeNull();
    expect(lib.ARTIFACTS.play.gradleTask).toBe(":app:bundleRelease");
    expect(lib.ARTIFACTS.direct.gradleTask).toBe(":app:assembleRelease");
  });

  it("HASHES.txt is shasum's own format, by name", () => {
    expect(
      lib.hashesText([
        { name: "b.apk", sha256: SHA("b") },
        { name: "a.aab", sha256: SHA("a") },
      ]),
    ).toBe(`${SHA("a")}  a.aab\n${SHA("b")}  b.apk\n`);
    expect(() => lib.hashesText([{ name: "x", sha256: "nope" }])).toThrow("not a sha256");
  });

  it("gitleaks keeps its own rules and allows only the exact public values named", () => {
    expect(lib.gitleaksConfig([])).toBe("[extend]\nuseDefault = true\n");
    const cfg = lib.gitleaksConfig(["AIzaSyFake_key-1", "AIzaSyFake_key-1"]);
    // MUTATION: an allowlist by path or by rule — a real leak in the same file passes.
    expect(cfg).toContain("regexes = ['''^AIzaSyFake_key-1$''']");
    expect(cfg).not.toMatch(/paths|rules|stopwords/);
    expect(() => lib.gitleaksConfig(["a.*"])).toThrow("not a plain token");
  });

  it("the bundle's known non-secrets are few, exact and plain, and every channel allows them", () => {
    // MUTATION: a pattern or a broad word allowed — a real key in the bundle passes.
    expect(lib.BUNDLE_NON_SECRETS).toEqual([
      "migrateV1ToV2The",
      "x1c1fbe6cee3161c6naturalWidthe",
      "stroke-opacity=",
      "migrateV1ToV2_setOpacityToo",
    ]);
    expect(lib.gitleaksConfig([...lib.BUNDLE_NON_SECRETS])).toContain(
      "regexes = ['''^migrateV1ToV2The$''', '''^x1c1fbe6cee3161c6naturalWidthe$''', '''^stroke-opacity=$''', '''^migrateV1ToV2_setOpacityToo$''']",
    );
    const check = readFileSync(join(ROOT, "scripts/release-check.mjs"), "utf8");
    expect(check).toContain("let allowed = [...lib.BUNDLE_NON_SECRETS];");
  });

  // Build 106: without it the IPA's main.jsbundle kept its debug info and the build machine's
  // path, and no rebuild matched it.
  it("the iOS archive emits the JS source map beside it, so hermesc runs as the repro does", () => {
    expect(lib.iosSourcemapSetting("/out")).toBe("SOURCEMAP_FILE=/out/main.jsbundle.map");
    const build = readFileSync(join(ROOT, "scripts/release-build.mjs"), "utf8");
    // MUTATION: the setting dropped from the archive command.
    expect(build).toMatch(
      /lib\.IOS_SIGNING_SETTINGS,[\s\S]{0,600}lib\.iosSourcemapSetting\(outDir\),[\s\S]{0,300}"archive",/,
    );
  });

  // An earlier build's app binary and frameworks carried the build machine's home path.
  it("the iOS archive maps the project root and the home directory out of every target", () => {
    expect(lib.iosPathMapSettings("/r", "/h")).toEqual([
      "OTHER_CFLAGS=$(inherited) -ffile-prefix-map=/h=~ -ffile-prefix-map=/r=.",
      "OTHER_CPLUSPLUSFLAGS=$(inherited) -ffile-prefix-map=/h=~ -ffile-prefix-map=/r=.",
      "OTHER_SWIFT_FLAGS=$(inherited) -file-prefix-map /h=~ -file-prefix-map /r=.",
    ]);
    const build = readFileSync(join(ROOT, "scripts/release-build.mjs"), "utf8");
    // MUTATION: the settings dropped from the archive — the user name back in the app binary.
    expect(build).toMatch(/\.\.\.lib\.iosPathMapSettings\(ROOT, homedir\(\)\),\s*"archive",/);
  });

  // An earlier build shipped the build machine's home path in all three artifacts.
  // Swift #filePath and dSYM paths keep the checkout's path whatever the flags.
  it("refuses a production release from a checkout inside the home directory", () => {
    // MUTATION: no refusal — the user's name ships in the Swift literals of the App Store app.
    expect(lib.releaseRootProblems("/h/alice/dev/anchat", "/h/alice")[0]).toMatch(
      /inside your home directory .*git worktree add/,
    );
    expect(lib.releaseRootProblems("/h/alice", "/h/alice")).toHaveLength(1);
    expect(lib.releaseRootProblems("/h/alicex/anchat", "/h/alice")).toEqual([]);
    expect(lib.releaseRootProblems("/srv/anchat-release", "/h/alice")).toEqual([]);
    const build = readFileSync(join(ROOT, "scripts/release-build.mjs"), "utf8");
    expect(build).toContain(
      "problems.push(...lib.releaseRootProblems(realpathSync(ROOT), homedir()));",
    );
  });

  it("archives with Xcode's intermediates inside the checkout, not the home directory", () => {
    const build = readFileSync(join(ROOT, "scripts/release-build.mjs"), "utf8");
    // MUTATION: the default DerivedData — the dSYMs in the IPA's Symbols/ name the user's home.
    expect(build).toMatch(/"-derivedDataPath",\s*join\(ROOT, "ios", "build", "DerivedData"\),/);
  });

  it("refuses an artifact that holds the build machine's home directory", () => {
    // MUTATION: the scan dropped from release-check, or a count let through — the name ships.
    expect(lib.homePathFindings("/h/alice", 3)).toEqual([
      "holds the build machine's home directory 3 time(s) (a user name)",
    ]);
    expect(lib.homePathFindings("/h/alice", 0)).toEqual([]);
    expect(lib.homePathFindings("", 0)).toEqual(["the build machine's home directory is unknown"]);
    const check = readFileSync(join(ROOT, "scripts/release-check.mjs"), "utf8");
    expect(check).toContain("...homePathFindingsOf(a),");
    // MUTATION: no `unzip -tq` first — an unreadable artifact counts 0 and passes as clean.
    expect(check).toContain(
      'unzip -tq "$1" >/dev/null || exit 3; unzip -p "$1" | LC_ALL=C grep -a -o -F "$2/" | wc -l',
    );
  });

  it("a gitleaks scan of nothing is told apart from a clean one", () => {
    // MUTATION: an .apk handed to gitleaks as is — it skips it whole and finds nothing.
    expect(lib.gitleaksScannedBytes("INF scanned ~0 bytes (0) in 1.8ms\nINF no leaks found")).toBe(
      0,
    );
    expect(lib.gitleaksScannedBytes("INF scanned ~29323722 bytes (29.32 MB) in 8.5s")).toBe(
      29323722,
    );
    expect(lib.gitleaksScannedBytes("")).toBe(0);
    expect(read("scripts/release-check.mjs")).toContain(
      "writeFileSync(join(target, `${name}.zip`), bytes);",
    );
  });

  it("the iOS export is for App Store Connect, signed automatically by the team, its number kept", () => {
    const plist = lib.exportOptionsPlist(lib.APPLE_TEAM_ID);
    expect(plist).toContain("<key>method</key>\n  <string>app-store-connect</string>");
    expect(plist).toContain("<key>signingStyle</key>\n  <string>automatic</string>");
    expect(plist).toContain(`<key>teamID</key>\n  <string>${lib.APPLE_TEAM_ID}</string>`);
    // MUTATION: Xcode raising the build number itself — the IPA no longer BUILD_NUMBER.
    expect(plist).toContain("<key>manageAppVersionAndBuildNumber</key>\n  <false/>");
    expect(() => lib.exportOptionsPlist("team")).toThrow();
    // MUTATION: a certificate or profile pinned — the export needs a local Distribution
    // identity the team cannot create (it is at its limit), instead of the cloud-managed one.
    expect(plist).not.toMatch(
      /signingCertificate|provisioningProfiles|installerSigningCertificate/,
    );
    // Automatic signing for every target, on the command line of the archive.
    expect(lib.IOS_SIGNING_SETTINGS).toEqual([
      "CODE_SIGN_STYLE=Automatic",
      `DEVELOPMENT_TEAM=${lib.APPLE_TEAM_ID}`,
    ]);
    const build = read("scripts/release-build.mjs");
    expect(build).toContain('"-allowProvisioningUpdates",\n      ...lib.IOS_SIGNING_SETTINGS,');
    expect(build.match(/"-allowProvisioningUpdates"/g)).toHaveLength(2);
    // Both steps sign in with the App Store Connect API key (scripts/asc-key.cjs):
    // xcodebuild from a shell sees no Apple account since Xcode 26.
    // MUTATION: the key on the archive alone — the export finds "No Accounts".
    expect(build.match(/\.\.\.ascAuth,\n\s+"-allowProvisioningUpdates",/g)).toHaveLength(2);
    expect(build).toContain("ascKey.close();");
    // The export finds Apple's rsync before a Homebrew one ("Copy failed" otherwise).
    expect(lib.systemFirstPath("/opt/homebrew/bin:/usr/bin:/x:/bin")).toBe(
      "/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/x",
    );
    expect(lib.systemFirstPath(undefined)).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
    // MUTATION: the export run with the shell's PATH.
    expect(build).toContain("{ env: { ...env, PATH: lib.systemFirstPath(env.PATH) } }");
  });

  it("every bundle of an IPA is signed for distribution by the team", () => {
    const out = (authority: string, team = lib.APPLE_TEAM_ID) =>
      `Executable=/x\nAuthority=${authority}\nAuthority=Apple Worldwide Developer Relations Certification Authority\nAuthority=Apple Root CA\nTeamIdentifier=${team}\n`;
    expect(
      lib.iosSignatureProblems(
        "AnChat.app",
        out(`Apple Distribution: Example Org (${lib.APPLE_TEAM_ID})`),
        lib.APPLE_TEAM_ID,
      ),
    ).toEqual([]);
    // MUTATION: a development-signed extension let through — App Store Connect refuses the build.
    expect(
      lib.iosSignatureProblems(
        "X.appex",
        out("Apple Development: Someone (ABCDE12345)"),
        lib.APPLE_TEAM_ID,
      ),
    ).toEqual([
      'X.appex: signed by "Apple Development: Someone (ABCDE12345)", not a distribution identity',
    ]);
    expect(
      lib.iosSignatureProblems(
        "X.appex",
        out("Apple Distribution: Other (ZZZZZZZZZZ)", "ZZZZZZZZZZ"),
        lib.APPLE_TEAM_ID,
      ),
    ).toEqual([`X.appex: not signed by team ${lib.APPLE_TEAM_ID}`]);
    expect(lib.iosSignatureProblems("X", "", lib.APPLE_TEAM_ID)).toHaveLength(2);
  });
});

describe("the wiring", () => {
  const scripts = (JSON.parse(read("package.json")) as { scripts: Record<string, string> }).scripts;

  it("every script that hands a keystore names its own variant and channel", () => {
    const keystore = Object.entries(scripts).filter(([, s]) => s.includes("android-keystore.mjs"));
    expect(keystore.map(([n]) => n).sort()).toEqual([
      "android:direct",
      "android:play",
      "android:signed:direct",
      "android:signed:play",
      "bundle:android:play",
    ]);
    for (const [name, s] of keystore.filter(([, s]) => !s.includes("--debug"))) {
      const channel = /ANCHAT_CHANNEL=(\w+)/.exec(s)?.[1];
      // MUTATION: the Play dev build checked as direct, or a script with no variant.
      expect([name, s]).toEqual([
        name,
        expect.stringContaining(
          `android-keystore.mjs --variant development --channel ${channel} -- `,
        ),
      ]);
    }
  });

  it("the release scripts build their own variant and channel, and hold no Infisical project id", () => {
    expect(
      Object.fromEntries(
        Object.entries(scripts).filter(([n]) => /^(release:|prebuild:.*:prod)/.test(n)),
      ),
    ).toEqual({
      "prebuild:android:prod:play":
        "node scripts/release-build.mjs prebuild --variant production --channel play",
      "prebuild:android:prod:direct":
        "node scripts/release-build.mjs prebuild --variant production --channel direct",
      "prebuild:ios:prod":
        "node scripts/release-build.mjs prebuild --variant production --channel appstore",
      "release:google-services": "node scripts/release-google-services.mjs",
      "release:android:play":
        "node scripts/release-build.mjs build --variant production --channel play",
      "release:android:direct":
        "node scripts/release-build.mjs build --variant production --channel direct",
      "release:ios": "node scripts/release-build.mjs build --variant production --channel appstore",
      "release:check": "node scripts/release-check.mjs",
    });
    // MUTATION: an Infisical project id written into the repository.
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
    for (const f of [
      "package.json",
      "scripts/release-build.mjs",
      "scripts/release-check.mjs",
      "scripts/release-google-services.mjs",
      "scripts/android-keystore.mjs",
    ]) {
      expect([f, uuid.test(read(f).replace(/"projectId": "[^"]+"/, ""))]).toEqual([f, false]);
    }
  });

  it("every variant's Android build is signed by the handed keystore, release type included", () => {
    const plugin = read("plugins/withSigningKeystore.js");
    // MUTATION: the plugin gated to development again — the production release signed with
    // React Native's public debug key.
    expect(plugin).not.toMatch(/APP_VARIANT !== "development"\) return config/);
    // A production build refuses the debug keystore.
    expect(plugin).toContain("The production app is never signed with the debug keystore");
    expect(plugin).toContain('System.getenv("ANCHAT_KEYSTORE_PROPERTIES")');
  });

  it("the release build refuses without its variant and channel", () => {
    const r = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/release-build.mjs"), "build", "--channel", "direct"],
      { encoding: "utf8", cwd: ROOT },
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("--variant must be one of development, production");
    expect(existsSync(join(ROOT, "dist", "release", "undefined"))).toBe(false);
  });
});
