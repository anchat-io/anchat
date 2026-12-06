#!/usr/bin/env node
/**
 * android-keystore — chooses how one Android build is signed, and hands the
 * build what that needs, as files that live only as long as the build (plugins/withSigningKeystore.js).
 *
 *   node scripts/android-keystore.mjs --variant <development|production> --channel <play|direct> -- <build command>
 *   node scripts/android-keystore.mjs --debug -- <build command>      (development only)
 *
 * A KEYSTORE: --variant and --channel are required, with no default: they
 * decide which certificate the keystore must hold (scripts/release-lib.cjs
 * `signingExpectation`, from the config overlay, ANCHAT_CONFIG_DIR): the
 * development policy's digests for a development build, the production
 * policy's for the production APK, and the Play upload key (the overlay's
 * release-signing.json) for the production Play bundle. From the environment
 * (the operator's vault; this never prints them), exactly one of
 *   ANDROID_KEYSTORE_FILE   a keystore file kept outside the repository, or
 *   ANDROID_KEYSTORE_B64    the keystore as base64 (as a vault hands it over),
 * with ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS. The keystore is copied
 * to a private temporary file, and refused by name unless its certificate's
 * SHA-256 is the expected one — a keystore the expectation does not name would
 * build an app every attestation refuses, or one Play rejects. Then the build
 * runs with ANCHAT_KEYSTORE_PROPERTIES alone: the path of a 0600 properties
 * file beside the keystore holding its path, password and alias, with every
 * keystore variable taken out of the build's environment. Both files are
 * deleted whatever happens, Ctrl-C included, and a stopped run's leftovers at
 * the next start.
 *
 * --debug: no keystore of ours. A development build signs with the debug
 * keystore Expo's prebuild generates (React Native's public debug key: anyone
 * holds it, so a namespace that attests in `enforce` refuses it). It is chosen
 * by name — the build gets ANCHAT_DEBUG_KEYSTORE=1 — never a fallback for a
 * missing keystore.
 *
 * `expo run:android` re-runs no config plugin over an android/ that already
 * exists, so a native project generated before the plugin signs with the
 * per-Mac debug key whatever this hands it, and says the build succeeded.
 * That project is refused here, with the command that regenerates it.
 */

import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const lib = require("./release-lib.cjs");
const deployment = require("./deployment-config.cjs");

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The keystore's directory once written: process.exit runs no `finally`, so a
// refusal after it is written removes it itself.
let dir = null;
const refuse = why => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  console.error(`[android-keystore] ${why} — refusing`);
  process.exit(2);
};

const sep = process.argv.indexOf("--");
const own = sep >= 0 ? process.argv.slice(2, sep) : process.argv.slice(2);
const command = sep >= 0 ? process.argv.slice(sep + 1) : [];
const opt = name => {
  const i = own.indexOf(name);
  return i >= 0 ? own[i + 1] : undefined;
};
const debug = own.includes("--debug");
const variant = debug ? "development" : opt("--variant");
const channel = opt("--channel");
if (command.length === 0) refuse("no build command after --");
if (debug && own.some(a => a !== "--debug")) {
  refuse("--debug takes no other argument: Expo's debug keystore, for a development build");
}
if (!debug && (!variant || !channel)) {
  refuse(
    "--variant <development|production> and --channel <play|direct> are required (or --debug)",
  );
}

const gradle = join(ROOT, "android", "app", "build.gradle");
if (existsSync(gradle)) {
  const text = readFileSync(gradle, "utf8");
  if (!text.includes("ANCHAT_KEYSTORE_PROPERTIES") || !text.includes("ANCHAT_DEBUG_KEYSTORE")) {
    const prebuild =
      variant === "production"
        ? `pnpm prebuild:android:prod:${channel}`
        : `pnpm prebuild:android:dev:${channel ?? "direct"}`;
    refuse(
      `android/ was generated without the current plugins/withSigningKeystore.js (it would sign with the debug key, or read the password from the environment): run \`${prebuild}\`, then build again`,
    );
  }
}

if (debug) {
  console.log("[android-keystore] signing with Expo's debug keystore (React Native's public key)");
  const run = spawnSync(command[0], command.slice(1), {
    stdio: "inherit",
    // Only the choice: no keystore of ours reaches a debug build.
    env: { ...lib.withoutKeystoreEnv(process.env), ANCHAT_DEBUG_KEYSTORE: "1" },
  });
  process.exit(run.status ?? 1);
}

let expectation;
try {
  expectation = lib.signingExpectation(
    deployment.readConfigJson("attestationPolicy"),
    variant === "production" ? deployment.readConfigJson("releaseSigning") : null,
    variant,
    channel,
  );
} catch (err) {
  refuse(err.message);
}

const fileVar = process.env.ANDROID_KEYSTORE_FILE;
const b64 = process.env.ANDROID_KEYSTORE_B64;
const password = process.env.ANDROID_KEYSTORE_PASSWORD;
const alias = process.env.ANDROID_KEY_ALIAS;
if (Boolean(fileVar) === Boolean(b64)) {
  refuse(
    "exactly one of ANDROID_KEYSTORE_FILE (a keystore file outside the repository) or ANDROID_KEYSTORE_B64 must be set, from your vault — or build a development app with --debug (`pnpm android:direct`)",
  );
}
if (!password || !alias) refuse("ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS are not set");
let keystoreBytes;
if (fileVar) {
  let real;
  try {
    real = realpathSync(fileVar);
  } catch (err) {
    refuse(`ANDROID_KEYSTORE_FILE cannot be read: ${err.code ?? err.message}`);
  }
  const rel = relative(realpathSync(ROOT), real);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    refuse("ANDROID_KEYSTORE_FILE is inside the repository: keep the keystore outside it");
  }
  keystoreBytes = readFileSync(real);
} else {
  keystoreBytes = Buffer.from(b64, "base64");
}

// A build stopped by Ctrl-C, a closed terminal or a kill must still delete the
// keystore. With a listener the signal no longer ends this process: the build
// (which got the same Ctrl-C) ends, spawnSync returns, and `finally` runs.
let signalled = null;
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    signalled = sig;
  });
}

// A keystore left by a run that died anyway (SIGKILL, a power cut): every
// directory of ours whose run is gone is deleted before this one is written. A
// directory names its run's pid; one without (an older run's) is stale too.
for (const name of readdirSync(tmpdir())) {
  if (!name.startsWith(lib.KEYSTORE_DIR_PREFIX)) continue;
  const stale = join(tmpdir(), name);
  let pid = null;
  try {
    pid = Number(readFileSync(join(stale, "pid"), "utf8"));
  } catch (err) {
    if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
  }
  if (lib.pidAlive(pid, process.kill)) continue;
  rmSync(stale, { recursive: true, force: true });
  console.log(`[android-keystore] deleted a keystore a stopped build left (${name})`);
}

dir = mkdtempSync(join(tmpdir(), lib.KEYSTORE_DIR_PREFIX));
const file = join(dir, "signing.keystore");
const properties = join(dir, "signing.properties");
let exit = 1;
try {
  writeFileSync(join(dir, "pid"), String(process.pid));
  writeFileSync(file, keystoreBytes, { mode: 0o600 });
  // The certificate's SHA-256, as keytool prints it. The password goes
  // through the environment (-storepass:env), never on the command line.
  let listing;
  try {
    listing = execFileSync(
      "keytool",
      [
        "-list",
        "-v",
        "-keystore",
        file,
        "-alias",
        alias,
        "-storepass:env",
        "ANDROID_KEYSTORE_PASSWORD",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    // keytool's own words (a wrong password, no such alias: it prints them on
    // stdout), never the command line; it never echoes the password, which it
    // read from the environment.
    const said = `${err.stdout ?? ""}\n${err.stderr ?? ""}`.trim();
    refuse(`keytool could not read the keystore: ${said || `exit ${err.status}`}`);
  }
  const digest = lib.keytoolDigest(listing);
  const problem = lib.digestProblem(expectation, digest);
  if (problem) refuse(`the keystore for ${variant} ${channel}: ${problem}`);
  console.log(
    `[android-keystore] ${variant} ${channel}: signing with ${digest.slice(0, 16)}…, the key ${expectation.what} names`,
  );
  // The password reaches Gradle in a 0600 file beside the keystore, never in an
  // environment: Gradle's and Kotlin's daemons outlive the build by hours, and
  // every child (Metro, hermesc, cmake) inherits the environment. The build is
  // handed the file's path alone, and every keystore variable is taken out.
  writeFileSync(
    properties,
    lib.javaPropertiesText({
      storeFile: file,
      storePassword: password,
      keyAlias: alias,
      keyPassword: password,
    }),
    { mode: 0o600 },
  );
  const run = spawnSync(command[0], command.slice(1), {
    stdio: "inherit",
    env: { ...lib.withoutKeystoreEnv(process.env), ANCHAT_KEYSTORE_PROPERTIES: properties },
  });
  exit = run.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
// A signal that came while the build ran is delivered to its listener only once
// the event loop turns again (spawnSync held it): let it turn, then say so.
await new Promise(resolve => setTimeout(resolve, 20));
if (signalled) {
  console.error(`[android-keystore] stopped by ${signalled}; the keystore is deleted`);
  process.exit(exit === 0 ? 1 : exit);
}
process.exit(exit);
