#!/usr/bin/env node
/**
 * release-check — the standing check of a release's artifacts before anyone
 * uploads or publishes them (the operators' release notes; a build
 * once carried a secret in its log, so every artifact is scanned).
 *
 *   node scripts/release-check.mjs [--dir dist/release/<version>-<build>]
 *
 * (`pnpm release:check`; the directory defaults to the production release of
 * app.config.js's version and BUILD_NUMBER.) For every artifact there
 * (`anchat-<version>-<build>-<channel>.<aab|apk|ipa>`, as scripts/release-build.mjs
 * names them; the name says what it claims to be, the artifact proves it):
 *  - its identity, read from the artifact: the APK's and the AAB's manifest
 *    (package, versionCode, versionName: aapt2, bundletool), the IPA's
 *    Info.plist and entitlements of the app and every extension (bundle id,
 *    version, build, `get-task-allow` false, `aps-environment` production,
 *    `application-identifier` the team's);
 *  - its signature: the APK (apksigner) and the AAB (keytool, then `jarsigner
 *    -verify -strict` with that one certificate as the trust anchor: every
 *    entry signed by it) each with exactly one signer whose certificate is
 *    the one scripts/release-lib.cjs `signingExpectation` names; every `.app`,
 *    `.appex` and `.framework` of an IPA verified and signed by a distribution
 *    identity of the app-identity.json team (the team's cloud-managed certificate);
 *  - for the Play AAB, the universal APK bundletool builds from it through the
 *    APK push check (scripts/push-channel-apk-check.mjs);
 *  - gitleaks (`dir --redact`, gitleaks' own rules) over the artifact read as a
 *    zip AND over the text of every native binary and resource table in it
 *    (scripts/release-scan-lib.cjs: gitleaks skips those whole); the only
 *    values allowed are the public API keys of the google-services file the
 *    Play build was made with. Any finding fails the release;
 *  - its sha256, written to HASHES.txt beside it (`shasum -a 256 -c HASHES.txt`
 *    checks it) for the owner to sign.
 * A production artifact that passes is recorded in the config overlay's
 * releases/builds.json, so the
 * same build number is never released again with other bytes (commit the file
 * with the release). A development rehearsal (dist/rehearsal/) is never recorded.
 *
 * Exit 0: every artifact passed. Exit 1: a finding. Exit 2: the check could not run.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const lib = require("./release-lib.cjs");
const jar = require("./jar-signature.cjs");
const deployment = require("./deployment-config.cjs");
const scan = require("./release-scan-lib.cjs");
const minLib = require("./min-build-lib.cjs");
const repro = require("./repro/repro-lib.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fail = why => {
  console.error(`[release-check] ${why}`);
  process.exit(2);
};
const say = what => console.log(`[release-check] ${what}`);

const argv = process.argv.slice(2);
let dirArg = null;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] !== "--dir") fail(`unknown argument ${JSON.stringify(argv[i])}`);
  dirArg = argv[i + 1];
  if (!dirArg || dirArg.startsWith("--")) fail("--dir needs a directory");
  i++;
}
const config = readFileSync(join(ROOT, "app.config.js"), "utf8");
const version = lib.repoVersion(config);
const build = minLib.repoBuildNumber(config);
const dir = resolve(ROOT, dirArg ?? lib.releaseDir("production", version, build));
if (!existsSync(dir)) fail(`${dir} does not exist: build first (pnpm release:*)`);

const artifacts = readdirSync(dir)
  .filter(name => statSync(join(dir, name)).isFile())
  .map(name => ({ name, channel: lib.channelOfArtifact(name) }))
  .filter(a => a.channel);
if (artifacts.length === 0) fail(`${dir} holds no release artifact`);
// What the names claim; every claim is then read back from the artifact itself.
const variants = new Set(
  artifacts.map(a => (a.name.startsWith("anchat-dev-") ? "development" : "production")),
);
if (variants.size !== 1) fail(`${dir} mixes development and production artifacts`);
const [variant] = variants;
for (const a of artifacts) {
  const m = /-(\d+\.\d+\.\d+)-(\d+)-/.exec(a.name);
  if (m[1] !== version || Number(m[2]) !== build) {
    fail(`${a.name} is not ${version} (${build}), the version app.config.js builds now`);
  }
}

const policy = deployment.readConfigJson("attestationPolicy");
const releaseSigning = deployment.readConfigJson("releaseSigning");

function tool(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 28, ...opts });
  if (r.error) fail(`could not run ${cmd} (${r.error.message})`);
  return r;
}

function buildTool(name) {
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!sdk) fail(`ANDROID_HOME is not set: ${name} reads the Android artifacts`);
  // build-tools 36.0.0, the version the build uses (scripts/repro/release-hashes.mjs).
  const path = join(sdk, "build-tools", "36.0.0", name);
  if (!existsSync(path)) fail(`no ${name} at ${path}`);
  return path;
}

/**
 * bundletool, as `[cmd, ...prefix]`: BUNDLETOOL_JAR (the all-in-one jar of a
 * bundletool release), else `bundletool` on PATH. Said which. The jar Gradle
 * caches for the Android Gradle Plugin is a library without its dependencies
 * or a Main-Class, and cannot run on its own.
 */
let bundletoolCmd = null;
function bundletool(args) {
  if (!bundletoolCmd) {
    if (process.env.BUNDLETOOL_JAR) bundletoolCmd = ["java", "-jar", process.env.BUNDLETOOL_JAR];
    else if (spawnSync("bundletool", ["version"]).status === 0) bundletoolCmd = ["bundletool"];
    if (!bundletoolCmd) fail("no bundletool: `brew install bundletool`, or set BUNDLETOOL_JAR");
    say(`bundletool: ${bundletoolCmd.join(" ")}`);
  }
  return tool(bundletoolCmd[0], [...bundletoolCmd.slice(1), ...args]);
}

/** The artifact's identity and signature: a list of findings. */
function androidFindings({ name, channel }) {
  const file = join(dir, name);
  const findings = [];
  // Its identity, from its own manifest.
  let identity = null;
  if (channel === "direct") {
    identity = lib.aaptBadging(tool(buildTool("aapt2"), ["dump", "badging", file]).stdout);
  } else {
    const r = bundletool(["dump", "manifest", `--bundle=${file}`]);
    if (r.status === 0) identity = lib.bundletoolManifestIdentity(r.stdout);
  }
  findings.push(...lib.androidIdentityProblems(identity, { variant, version, build }));
  if (identity) {
    say(`${name}: ${identity.package} ${identity.versionName} (${identity.versionCode})`);
  }

  // Its signature: one signer, the expected certificate.
  const expectation = lib.signingExpectation(policy, releaseSigning, variant, channel);
  let digest = null;
  if (channel === "direct") {
    const r = tool(buildTool("apksigner"), ["verify", "--print-certs", file]);
    if (r.status !== 0) return [...findings, `apksigner does not verify it: ${r.stderr.trim()}`];
    try {
      digest = repro.apkCertSha256(r.stdout);
    } catch (err) {
      return [...findings, err.message];
    }
  } else {
    // Who signed it: one signer, the expected certificate.
    const r = tool("keytool", ["-printcert", "-jarfile", file]);
    if (r.status !== 0) return [...findings, `keytool reads no signature: ${r.stdout.trim()}`];
    const signers = lib.keytoolSigners(r.stdout);
    if (signers !== 1) return [...findings, `${signers} signers, not exactly one`];
    digest = lib.keytoolDigest(r.stdout);
    const signer = lib.digestProblem(expectation, digest);
    if (signer) return [...findings, signer];
    // That every entry is signed by it: jarsigner -strict, with that certificate
    // alone as the trust anchor. An Android signing certificate is self-signed,
    // so with the default trust store -strict refuses every release AAB.
    const refused = jar.strictSignatureProblem(file, digest);
    if (refused) return [...findings, refused];
  }
  const problem = lib.digestProblem(expectation, digest);
  if (problem) findings.push(problem);
  else say(`${name}: one signer, ${digest.slice(0, 16)}…, the key ${expectation.what} names`);

  // The Play bundle's push, as a phone gets it: the universal APK built from it.
  if (channel === "play") {
    const tmp = mkdtempSync(join(tmpdir(), "release-check-apks-"));
    try {
      const apks = join(tmp, "universal.apks");
      const r = bundletool([
        "build-apks",
        `--bundle=${file}`,
        `--output=${apks}`,
        "--mode=universal",
      ]);
      if (r.status !== 0) return [...findings, `bundletool build-apks failed: ${r.stderr.trim()}`];
      const universal = scan.zipEntries(readFileSync(apks)).find(e => e.name === "universal.apk");
      if (!universal) return [...findings, "bundletool built no universal.apk"];
      const apk = join(tmp, "universal.apk");
      writeFileSync(apk, universal.read());
      const push = spawnSync(
        process.execPath,
        [join(ROOT, "scripts/push-channel-apk-check.mjs"), apk, channel],
        { stdio: "inherit" },
      );
      if (push.status === 1) findings.push("its universal APK fails the push check (above)");
      else if (push.status !== 0) fail(`the push check of ${name}'s universal APK could not run`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return findings;
}

/** A plist file as JSON (plutil), or null. */
function plistJson(path) {
  const r = tool("plutil", ["-convert", "json", "-o", "-", path]);
  return r.status === 0 ? JSON.parse(r.stdout) : null;
}

/** Every `.app`, `.appex` and `.framework` under `root`, outermost first. */
function signedBundles(root) {
  const out = [];
  const walk = d => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const p = join(d, e.name);
      if (/\.(app|appex|framework)$/.test(e.name)) out.push(p);
      walk(p);
    }
  };
  walk(root);
  return out;
}

/** The IPA's identity and signatures: a list of findings. */
function iosFindings({ name }) {
  if (variant !== "production") return ["a development IPA is never a release"];
  const tmp = mkdtempSync(join(tmpdir(), "release-check-ipa-"));
  try {
    if (tool("unzip", ["-q", join(dir, name), "-d", tmp]).status !== 0) {
      return ["the IPA does not unpack"];
    }
    const payload = join(tmp, "Payload");
    const apps = existsSync(payload) ? readdirSync(payload).filter(f => f.endsWith(".app")) : [];
    if (apps.length !== 1) return [`the IPA holds ${apps.length} Payload/*.app, not one`];
    const appDir = join(payload, apps[0]);
    const verify = tool("codesign", ["--verify", "--deep", "--strict", appDir]);
    if (verify.status !== 0) return [`codesign does not verify it: ${verify.stderr.trim()}`];
    const findings = [];
    const bundles = signedBundles(payload);
    for (const path of bundles) {
      const what = path.slice(payload.length + 1);
      const r = tool("codesign", ["-dvv", path]);
      if (r.status !== 0) {
        findings.push(`${what}: codesign could not read its signature`);
        continue;
      }
      findings.push(...lib.iosSignatureProblems(what, `${r.stdout}${r.stderr}`, lib.APPLE_TEAM_ID));
      if (path.endsWith(".framework")) continue;
      // The app and each extension: what it is, and what it is entitled to.
      const ent = join(tmp, "entitlements.plist");
      rmSync(ent, { force: true });
      const e = tool("codesign", ["-d", "--entitlements", ent, "--xml", path]);
      const entitlements = e.status === 0 && existsSync(ent) ? plistJson(ent) : null;
      findings.push(
        ...lib.iosBundleProblems(what, plistJson(join(path, "Info.plist")), entitlements, {
          appId: lib.VARIANTS.production.id,
          version,
          build,
          teamId: lib.APPLE_TEAM_ID,
          isApp: path === appDir,
        }),
      );
    }
    if (findings.length === 0) {
      say(
        `${name}: ${bundles.length} bundle(s), ${lib.VARIANTS.production.id} ${version} (${build}), signed for distribution by team ${lib.APPLE_TEAM_ID}`,
      );
    }
    return findings;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * gitleaks over the artifact: the archive read as a zip, and the text of every
 * native binary and resource table in it. A list of findings.
 */
function leakFindings({ name, channel }) {
  // Library strings gitleaks misreads, each exact and explained (release-lib.cjs).
  let allowed = [...lib.BUNDLE_NON_SECRETS];
  if (channel === "play") {
    const gs = deployment.configPath(lib.VARIANTS[variant].googleServicesConfig);
    const text = existsSync(gs) ? readFileSync(gs, "utf8") : null;
    const problems = lib.googleServicesProblems(text, variant);
    if (problems.length > 0) fail(problems.join("; "));
    allowed = [...allowed, ...lib.googleServicesApiKeys(text)];
  }
  const tmp = mkdtempSync(join(tmpdir(), "release-check-gitleaks-"));
  try {
    const cfg = join(tmp, "gitleaks.toml");
    writeFileSync(cfg, lib.gitleaksConfig(allowed));
    const target = join(tmp, "scan");
    mkdirSync(join(target, "native-text"), { recursive: true });
    // gitleaks opens an archive by its extension alone: an .apk, .aab or .ipa it
    // skips whole and finds nothing. So it reads a copy
    // named .zip, the archive it is (never unpacked to disk: an APK's shrunk
    // resource names differ only in case, and collide on this Mac's disk).
    const bytes = readFileSync(join(dir, name));
    writeFileSync(join(target, `${name}.zip`), bytes);
    // What it skips inside: native binaries and UTF-16 strings, as text.
    const { texts, kinds } = scan.nativeTexts(bytes);
    texts.forEach((t, i) => {
      writeFileSync(join(target, "native-text", scan.textFileName(i, t.name, "ascii")), t.ascii);
      writeFileSync(join(target, "native-text", scan.textFileName(i, t.name, "utf16")), t.utf16);
    });
    const written = readdirSync(join(target, "native-text")).length;
    if (written !== texts.length * 2) {
      return [
        `${texts.length * 2 - written} native text file(s) were not written: the scan would not cover them`,
      ];
    }
    say(
      `${name}: gitleaks over the archive and the text of ${kinds.elf} ELF, ${kinds.macho} Mach-O, ${kinds.arsc} resource table entries`,
    );
    const r = spawnSync(
      "gitleaks",
      [
        "dir",
        "--redact",
        "--no-banner",
        "--verbose",
        "--max-archive-depth",
        "4",
        // Findings alone exit 3; gitleaks' own failures keep their code.
        "--exit-code",
        String(lib.GITLEAKS_FINDINGS_EXIT),
        "--config",
        cfg,
        target,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1 << 28 },
    );
    if (r.error) fail(`could not run gitleaks (${r.error.message}): brew install gitleaks`);
    // Redacted by gitleaks (--redact): what it found, never the value.
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    if (r.status === lib.GITLEAKS_FINDINGS_EXIT) return ["gitleaks found leaks (above, redacted)"];
    if (r.status !== 0) fail(`gitleaks could not scan ${name} (exit ${r.status})`);
    if (!lib.gitleaksScannedBytes(`${r.stdout}${r.stderr}`)) {
      return ["gitleaks scanned nothing of it: the scan proves nothing"];
    }
    return [];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * This machine's home directory anywhere in the artifact: every entry unpacked (`unzip -p`) and
 * its bytes searched, binaries included (release-lib `homePathFindings`).
 */
function homePathFindingsOf({ name }) {
  const home = homedir();
  const r = spawnSync(
    "sh",
    [
      "-c",
      'unzip -tq "$1" >/dev/null || exit 3; unzip -p "$1" | LC_ALL=C grep -a -o -F "$2/" | wc -l',
      "sh",
      join(dir, name),
      home,
    ],
    { encoding: "utf8", maxBuffer: 1 << 20 },
  );
  const count = Number(r.stdout.trim());
  if (r.error || r.status !== 0 || !Number.isInteger(count))
    return [`the home-path scan could not run (${r.error?.message ?? `exit ${r.status}`})`];
  return lib.homePathFindings(home, count);
}

const sha256Of = file => createHash("sha256").update(readFileSync(file)).digest("hex");

const findings = [];
const hashes = [];
for (const a of artifacts) {
  const own = [
    ...(a.channel === "appstore" ? iosFindings(a) : androidFindings(a)),
    ...leakFindings(a),
    ...homePathFindingsOf(a),
  ];
  for (const f of own) findings.push(`${a.name}: ${f}`);
  hashes.push({ name: a.name, channel: a.channel, sha256: sha256Of(join(dir, a.name)) });
}
if (findings.length > 0) {
  for (const f of findings) console.error(`  ${f}`);
  console.error(`[release-check] FAIL — ${findings.length} finding(s); nothing written`);
  process.exit(1);
}

let ledger = null;
if (variant === "production") {
  const ledgerPath = deployment.requireConfigPath("releaseBuilds");
  ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
  try {
    for (const h of hashes) {
      ledger = lib.recordRelease(ledger, { build, version, channel: h.channel, sha256: h.sha256 });
    }
  } catch (err) {
    console.error(`[release-check] FAIL — ${err.message}; nothing written`);
    process.exit(1);
  }
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
}
writeFileSync(join(dir, "HASHES.txt"), lib.hashesText(hashes));
for (const h of hashes) say(`${h.sha256}  ${h.name}`);
say(`OK — ${join(dir, "HASHES.txt").slice(ROOT.length + 1)} written`);
if (ledger)
  say(
    "the overlay's releases/builds.json records this build: commit it in the overlay's repository",
  );
say(
  `sign it: ssh-keygen -Y sign -f <release key> -n anchat-release ${join(dir, "HASHES.txt").slice(ROOT.length + 1)}`,
);
