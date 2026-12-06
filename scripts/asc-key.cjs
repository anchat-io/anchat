/**
 * asc-key — the App Store Connect API key for the iOS release steps: the
 * archive and the App Store export (scripts/release-build.mjs) and the upload
 * (scripts/ios-upload.mjs).
 *
 * Why a key and not the Apple account signed in to Xcode: since Xcode 26 the
 * accounts live in storage only the Xcode app reads, and `xcodebuild` from a
 * shell finds none ("No Accounts"), so the export cannot reach the team's
 * cloud-managed Apple Distribution certificate. An API key with the Admin role
 * can, and it is the same key the upload needs.
 *
 * The key comes from the operator's vault as three variables:
 *   ASC_API_KEY_ID      the key's id (ten letters and digits)
 *   ASC_API_ISSUER_ID   the issuer id (a UUID)
 *   ASC_API_KEY_P8      the .p8 file's text, BEGIN/END lines included
 * `openAscKey` writes the private key to a 0600 file in a fresh temporary
 * directory for the length of the run and deletes it on every way out: a
 * normal exit, a failed step's process.exit, Ctrl-C, a closed terminal. A
 * directory a killed run left (SIGKILL, a power cut) is deleted by the next
 * run. ASC_API_KEY_P8 is taken out of this process's environment once read,
 * and `withoutAscKey` keeps it out of every child's: a build runs scripts of
 * many packages, and a tool that prints its environment would print it. No
 * value is ever printed; a problem names the variable, never its content.
 */

const { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const ASC_KEY_DIR_PREFIX = "anchat-asc-key-";
const KEY_ID = /^[A-Z0-9]{10}$/;
const ISSUER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const P8 = /^-----BEGIN PRIVATE KEY-----\r?\n[\s\S]+\r?\n-----END PRIVATE KEY-----$/;

/** What is wrong with the key's three variables in `env`, as messages that hold no value. */
function ascKeyProblems(env) {
  const problems = [];
  const id = env.ASC_API_KEY_ID;
  const issuer = env.ASC_API_ISSUER_ID;
  const p8 = env.ASC_API_KEY_P8;
  if (!id) problems.push("ASC_API_KEY_ID is not set");
  else if (!KEY_ID.test(id)) problems.push("ASC_API_KEY_ID is not ten letters and digits");
  if (!issuer) problems.push("ASC_API_ISSUER_ID is not set");
  else if (!ISSUER_ID.test(issuer)) problems.push("ASC_API_ISSUER_ID is not a UUID");
  if (!p8) problems.push("ASC_API_KEY_P8 is not set");
  else if (!P8.test(p8.trim())) {
    problems.push("ASC_API_KEY_P8 is not a .p8 private key (BEGIN/END PRIVATE KEY lines)");
  }
  return problems;
}

/** `env` without the private key: what every child process gets. */
function withoutAscKey(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => k !== "ASC_API_KEY_P8"));
}

/** xcodebuild's flags for the key (archive and -exportArchive alike). */
function xcodebuildAuthArgs(key) {
  return [
    "-authenticationKeyPath",
    key.path,
    "-authenticationKeyID",
    key.keyId,
    "-authenticationKeyIssuerID",
    key.issuer,
  ];
}

/** altool's flags for the key. */
function altoolAuthArgs(key) {
  return ["--api-key", key.keyId, "--api-issuer", key.issuer, "--p8-file-path", key.path];
}

/** Whether the process `pid` still runs (`kill(pid, 0)`); a missing or bad pid is not. */
function pidAlive(pid, kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/** Deletes every key directory under `dir` whose run is gone; returns their names. */
function sweepStaleKeyDirs(dir = tmpdir(), kill = process.kill) {
  const deleted = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(ASC_KEY_DIR_PREFIX)) continue;
    const stale = join(dir, name);
    let pid = null;
    try {
      pid = Number(readFileSync(join(stale, "pid"), "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    }
    if (pidAlive(pid, kill)) continue;
    rmSync(stale, { recursive: true, force: true });
    deleted.push(name);
  }
  return deleted;
}

/**
 * Writes the key from `env` (process.env) to a temporary file and returns
 * `{ keyId, issuer, path, close }`. Throws with the problems when the
 * variables are wrong, before anything is written. The file is deleted at
 * this process's exit; `close` deletes it sooner.
 */
function openAscKey(env = process.env, { dir = tmpdir(), log = () => {} } = {}) {
  const problems = ascKeyProblems(env);
  if (problems.length) {
    throw new Error(`${problems.join("; ")} (the App Store Connect API key, from your vault)`);
  }
  for (const name of sweepStaleKeyDirs(dir)) {
    log(`deleted an App Store Connect key a stopped run left (${name})`);
  }
  const keyId = env.ASC_API_KEY_ID;
  const issuer = env.ASC_API_ISSUER_ID;
  const p8 = `${env.ASC_API_KEY_P8.trim()}\n`;
  delete env.ASC_API_KEY_P8;

  const keyDir = mkdtempSync(join(dir, ASC_KEY_DIR_PREFIX));
  const close = () => rmSync(keyDir, { recursive: true, force: true });
  // With a listener a signal no longer ends this process at once: the child
  // (which got the same Ctrl-C) ends, spawnSync returns, and the exit below
  // runs the "exit" listener, which deletes the key.
  process.once("exit", close);
  for (const [sig, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ]) {
    process.once(sig, () => process.exit(code));
  }
  try {
    writeFileSync(join(keyDir, "pid"), String(process.pid));
    // altool also finds a key by this name; xcodebuild takes any path.
    const path = join(keyDir, `AuthKey_${keyId}.p8`);
    writeFileSync(path, p8, { mode: 0o600 });
    return { keyId, issuer, path, close };
  } catch (err) {
    close();
    throw err;
  }
}

module.exports = {
  ASC_KEY_DIR_PREFIX,
  ascKeyProblems,
  withoutAscKey,
  xcodebuildAuthArgs,
  altoolAuthArgs,
  sweepStaleKeyDirs,
  openAscKey,
};
