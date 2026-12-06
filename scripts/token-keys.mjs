#!/usr/bin/env node
/**
 * token-keys — pins the blind tokens' ROOT public keys for a namespace:
 * RFC 9497 POPRF, one root per label, the epoch the
 * POPRF's public info, so nothing is pinned per month or per day.
 *
 *   --family intro   INTRO_OPRF_SEED → <overlay>/keys/introKeys.json { intro, lookup, link }
 *   --family glog    GLOG_OPRF_SEED  → <overlay>/keys/glogKeys.json  { write, read }
 *
 *   node --env-file=<secrets file> scripts/token-keys.mjs --network <cli network> --namespace <namespace> --family intro|glog
 *   (or `pnpm token-keys --deployment <name> --family intro|glog`, the seed in the environment)
 *
 * The OPERATOR runs it: the seed is theirs (the namespace's secrets file,
 * `pnpm secrets:generate`), read from the environment of
 * this one process and never printed, written or passed on. Only public keys and
 * their key ids (hex(SHA-256(public key)[:8])) reach the file and the output.
 * Needs the tests package installed (cd tests && pnpm install): the arithmetic
 * is @noble/curves (scripts/token-keys-lib.cjs). Exit 0 written, 1 refused (a
 * pinned label would change root: the seed changed), 2 could not run.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePinTarget } from "./orama-target.mjs";

const require = createRequire(import.meta.url);
const deployment = require("./deployment-config.cjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(code, message) {
  console.error(`[token-keys] ${message}`);
  process.exit(code);
}

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (v === undefined || v.startsWith("--")) fail(2, `${name} needs a value`);
  return v;
}

if (process.argv.includes("--help")) {
  console.log(
    [
      "pnpm token-keys --deployment <name> | --network <cli network> --namespace <namespace> --family intro|glog",
      "  (in the environment: INTRO_OPRF_SEED for intro, GLOG_OPRF_SEED for glog;",
      "   node --env-file=<secrets file> scripts/token-keys.mjs … reads them from the secrets file)",
    ].join("\n"),
  );
  process.exit(0);
}

for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--namespace" || a === "--network" || a === "--family") i++;
  else fail(2, `unknown argument ${a}`);
}
// Both named up front; the CLI is asked where it points only once the seed has
// been read (a run with no seed writes nothing and asks nothing).
for (const flag of ["--network", "--namespace"]) {
  const v = process.argv[process.argv.indexOf(flag) + 1];
  if (!process.argv.includes(flag) || !v || v.startsWith("--")) {
    fail(2, "--network <cli network> --namespace <namespace> is required");
  }
}

let lib;
try {
  lib = require("./token-keys-lib.cjs");
} catch (e) {
  fail(2, `the tests package is not installed (cd tests && pnpm install): ${e.message}`);
}
const family = arg("--family");
const spec = lib.FAMILIES[family];
if (!spec) fail(2, "--family intro|glog is required");

let seed;
try {
  seed = lib.parseSeedHex(process.env[spec.seedEnv], spec.seedEnv);
} catch (e) {
  fail(2, `${e.message}; put it in the environment (node --env-file=<secrets file>)`);
}
let roots;
try {
  roots = lib.deriveRoots(family, seed);
} finally {
  seed.fill(0);
}

let file;
let pinsPath;
let created;
try {
  ({ pins: file, path: pinsPath, created } = deployment.readPinsForWrite(spec.pins));
} catch (e) {
  fail(2, e.message);
}
// The pin's key: `<network>/<namespace>`, the network read from the gateway of
// the CLI network named (it must be the one the CLI points at).
const namespace = requirePinTarget(process.argv.slice(2), "token-keys", ROOT).namespaceId;
let merged;
try {
  merged = lib.mergeRoots(file, namespace, family, roots);
} catch (e) {
  fail(1, e.message);
}
deployment.writePins(pinsPath, merged);
console.log(`[token-keys] ${created ? "created " : ""}${pinsPath}`);
for (const [label, pin] of Object.entries(roots)) {
  console.log(`[token-keys] ${namespace} ${label}: key ${pin.key_id} ${pin.public_key}`);
}
