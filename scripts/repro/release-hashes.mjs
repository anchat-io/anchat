#!/usr/bin/env node
/**
 * Writes a release's reproducibility hashes, `dist/release/<version>-<build>/REPRO-HASHES.txt`,
 * and the config overlay archive it names beside it, `anchat-<version>-<build>-overlay.tar.gz`
 * (docs/VERIFY_BUILD.md §1); both are release assets, never committed.
 * It prints the command that signs the hashes and never signs: the release key is the owner's.
 *
 *   node scripts/repro/release-hashes.mjs --version <x.y.z> --tag <tag> --commit <40 hex>
 *        --public-env <values.json>
 *        --bundle <channel>=<bundle-hash.mjs --out dir>   (one per channel: appstore, play, direct)
 *        --rust <target>=<libanchat_crypto_core.a>        (one per shipped target)
 *        --apk <app-release.apk> --aab <app-release.aab>
 *        --overlay <config overlay dir>
 *
 * Every input is required: a hashes file is the release's whole claim
 * (docs/VERIFY_BUILD.md §1), and one written without the Rust libraries or the
 * APK would publish a release a verifier cannot check in full. A run that lacks
 * any of them is refused before anything is read, naming every missing input
 * (`missing: …`). The shipped Rust targets are RELEASE_RUST_TARGETS (the
 * simulator's library is built, never shipped).
 *
 * Each bundle directory's build-info.json must name its channel, the production
 * variant and exactly the --public-env values; its shipped.sha256 is copied into
 * the file. The APK's signing certificate is read with `apksigner verify
 * --print-certs` (ANDROID_HOME's build-tools 36.0.0, the version the build uses).
 * The build number is app.config.js `BUILD_NUMBER`; the tree is the commit's (`git rev-parse
 * <commit>^{tree}`, so a verifier can check a fresh checkout without its history); the Node
 * version is the one every bundle was built with (build-info.json, all must agree). The overlay
 * archive holds exactly the overlay files a build reads besides its env files:
 * app-identity.json, networks.json, the pinned public keys in keys/ (deployment-config.cjs
 * BUNDLED_FILES) and the Play build's google-services.prod.json; every one is public, and all
 * are in the app anyway.
 *
 * Exit 0: written. Exit 2: an input is missing or does not agree with the others;
 * nothing is written then.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const lib = require("./repro-lib.cjs");
const config = require("../deployment-config.cjs");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function fail(message) {
  console.error(`[release-hashes] ${message}`);
  process.exit(2);
}

const SINGLE = ["--version", "--tag", "--commit", "--public-env", "--apk", "--aab", "--overlay"];
const REPEATED = ["--bundle", "--rust"];
const opts = { bundle: [], rust: [] };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const [k, v] = [argv[i], argv[i + 1]];
  if (![...SINGLE, ...REPEATED].includes(k)) fail(`unknown argument ${JSON.stringify(k)}`);
  if (v === undefined) fail(`${k} needs a value`);
  const key = k.slice(2);
  if (REPEATED.includes(k)) opts[key].push(v);
  else if (opts[key] !== undefined) fail(`${k} given twice`);
  else opts[key] = v;
}
function pair(value, what) {
  const i = value.indexOf("=");
  if (i <= 0) fail(`--${what} takes <name>=<path> (got ${JSON.stringify(value)})`);
  return [value.slice(0, i), resolve(value.slice(i + 1))];
}

// The Rust libraries a release ships (VERIFY_BUILD.md §1): the iOS device's and
// the two Android ABIs'. The simulator's is in lib.RUST_TARGETS (accepted) but
// never in an app.
const RELEASE_RUST_TARGETS = ["aarch64-apple-ios", "aarch64-linux-android", "x86_64-linux-android"];

const missing = [];
for (const k of ["version", "tag", "commit", "public-env", "apk", "aab", "overlay"])
  if (!opts[k]) missing.push(`--${k}`);
const givenChannels = new Set(opts.bundle.map(v => pair(v, "bundle")[0]));
for (const c of lib.CHANNELS) if (!givenChannels.has(c)) missing.push(`--bundle ${c}=<dir>`);
const givenTargets = new Set(opts.rust.map(v => pair(v, "rust")[0]));
for (const t of RELEASE_RUST_TARGETS)
  if (!givenTargets.has(t)) missing.push(`--rust ${t}=<libanchat_crypto_core.a>`);
if (missing.length > 0) fail(`a release's hashes need every input; missing: ${missing.join(", ")}`);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    fail(`${path}: ${e.message}`);
  }
}

const sha256File = path => {
  if (!existsSync(path)) fail(`${path} does not exist`);
  return lib.sha256(readFileSync(path));
};

let publicEnv;
try {
  publicEnv = lib.validatePublicEnv(
    readJson(resolve(opts["public-env"])),
    lib.publicEnvNames(readFileSync(join(ROOT, ".env.example"), "utf8")),
  );
} catch (e) {
  fail(e.message);
}

const bundles = opts.bundle.map(v => {
  const [channel, dir] = pair(v, "bundle");
  const info = readJson(join(dir, "build-info.json"));
  if (info.channel !== channel) fail(`${dir} is the ${info.channel} build, not ${channel}`);
  if (info.variant !== "production") fail(`${dir} is a ${info.variant} build, not production`);
  if (JSON.stringify(info.public_env) !== JSON.stringify(publicEnv))
    fail(`${dir} was built with other public values than --public-env`);
  let files;
  try {
    files = lib.parseManifest(readFileSync(join(dir, "shipped.sha256"), "utf8"));
  } catch (e) {
    fail(`${dir}/shipped.sha256: ${e.message}`);
  }
  return { channel, overall: info.overall, files, node: info.tools?.node ?? info.node };
});
const nodes = new Set(bundles.map(b => b.node));
if (nodes.size !== 1 || [...nodes][0] === undefined)
  fail(`the bundles were built with different or unnamed Node versions: ${[...nodes].join(", ")}`);
const node = [...nodes][0];

const treeRun = spawnSync("git", ["rev-parse", `${opts.commit}^{tree}`], {
  cwd: ROOT,
  encoding: "utf8",
});
if (treeRun.status !== 0) fail(`git does not know commit ${opts.commit}`);
const tree = treeRun.stdout.trim();

const OVERLAY_FILES = [
  "app-identity.json",
  config.FILES.googleServicesProduction,
  ...config.BUNDLED_FILES.map(name => config.FILES[name]),
].sort();
const overlayDir = resolve(opts.overlay);
const overlayBytes = lib.overlayTarball(
  OVERLAY_FILES.map(name => {
    const path = join(overlayDir, name);
    if (!existsSync(path)) fail(`the overlay has no ${name} (${overlayDir})`);
    return { name, bytes: readFileSync(path) };
  }),
);

const rust = opts.rust.map(v => {
  const [target, path] = pair(v, "rust");
  return { target, sha256: sha256File(path) };
});

let apk;
{
  const sdk = process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT;
  if (!sdk) fail("ANDROID_HOME is not set: apksigner reads the APK's certificate");
  const apksigner = join(sdk, "build-tools", "36.0.0", "apksigner");
  if (!existsSync(apksigner)) fail(`no apksigner at ${apksigner}`);
  const r = spawnSync(apksigner, ["verify", "--print-certs", resolve(opts.apk)], {
    encoding: "utf8",
  });
  if (r.status !== 0) fail(`apksigner refused ${opts.apk}: ${r.stderr.trim()}`);
  let certSha256;
  try {
    certSha256 = lib.apkCertSha256(r.stdout);
  } catch (e) {
    fail(e.message);
  }
  apk = { sha256: sha256File(resolve(opts.apk)), certSha256 };
}
const aab = { sha256: sha256File(resolve(opts.aab)) };

const buildMatch = /^const BUILD_NUMBER = (\d+);$/m.exec(
  readFileSync(join(ROOT, "app.config.js"), "utf8"),
);
if (!buildMatch) fail("app.config.js has no `const BUILD_NUMBER = <n>;` line");
const release = `${opts.version}-${buildMatch[1]}`;
const overlayName = `anchat-${release}-overlay.tar.gz`;

let text;
try {
  text = lib.hashesFileText({
    version: opts.version,
    build: Number(buildMatch[1]),
    tag: opts.tag,
    commit: opts.commit,
    tree,
    node,
    overlay: { name: overlayName, sha256: lib.sha256(overlayBytes) },
    publicEnv,
    bundles,
    rust,
    apk,
    aab,
  });
} catch (e) {
  fail(e.message);
}

const outDir = join(ROOT, "dist", "release", release);
const out = join(outDir, "REPRO-HASHES.txt");
if (existsSync(out))
  fail(`${relative(ROOT, out)} exists already: a release's hashes are written once`);
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, overlayName), overlayBytes);
writeFileSync(out, text);
const rel = relative(ROOT, out);
console.log(`wrote ${rel} and ${overlayName} beside it`);
console.log("\nSign it with the release key (the owner's; this script never signs):");
console.log(`  ssh-keygen -Y sign -f <release signing key> -n anchat-release ${rel}`);
console.log(`and publish REPRO-HASHES.txt, its .sig and ${overlayName} with the release.`);
console.log("Check the signature as a verifier will (allowed_signers is a release asset too):");
console.log(
  `  ssh-keygen -Y verify -f allowed_signers -I release@anchat.io -n anchat-release -s ${rel}.sig < ${rel}`,
);
