#!/usr/bin/env node
/**
 * tier-keys — pins the tier certificate key's public half for a namespace:
 * the Ed25519 public key of the function secret
 * TIER_CERT_SEED, merged into the config overlay's keys/tierKeys.json
 * (ANCHAT_CONFIG_DIR). Every member of a
 * private group checks a tier certificate against it, so a certificate from any
 * other key is refused.
 *
 * ONE-TIME, the operator's: `pnpm secrets:generate` draws the seed into the
 * namespace's secrets file (never shown), then pin with it in the environment:
 *
 *   node --env-file=<secrets file> scripts/tier-keys.mjs --network <cli network> --namespace <namespace>
 *   pnpm secrets:sync --deployment <name>     # puts the seed where tier-cert-issue reads it
 *
 * The seed is read from the environment of this one process and never printed,
 * written or passed on; only the public key is printed and written. Needs the
 * tests package installed (cd tests && pnpm install). Exit 0 written, 1 refused
 * (the namespace is pinned to another key), 2 could not run.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePinTarget } from "./orama-target.mjs";

const require = createRequire(import.meta.url);
const deployment = require("./deployment-config.cjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(code, message) {
  console.error(`[tier-keys] ${message}`);
  process.exit(code);
}

if (process.argv.includes("--help")) {
  console.log(
    [
      "pnpm tier-keys --deployment <name> | --network <cli network> --namespace <namespace>   (TIER_CERT_SEED in the environment)",
      "",
      "The seed is drawn once by pnpm secrets:generate, into the namespace's secrets file.",
      "Pin its public key:",
      "  node --env-file=<secrets file> scripts/tier-keys.mjs --network <cli network> --namespace <namespace>",
    ].join("\n"),
  );
  process.exit(0);
}

for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--namespace" || process.argv[i] === "--network") i++;
  else fail(2, `unknown argument ${process.argv[i]}`);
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
  lib = require("./tier-keys-lib.cjs");
} catch (e) {
  fail(2, `the tests package is not installed (cd tests && pnpm install): ${e.message}`);
}

let seed;
try {
  seed = lib.parseSeedHex(process.env.TIER_CERT_SEED);
} catch (e) {
  fail(2, `${e.message}; put TIER_CERT_SEED in the environment (see --help)`);
}
const publicKey = lib.tierPublicKey(seed);
seed.fill(0);

let file;
let pinsPath;
let created;
try {
  ({ pins: file, path: pinsPath, created } = deployment.readPinsForWrite("tierKeys"));
} catch (e) {
  fail(2, e.message);
}
// The pin's key: `<network>/<namespace>`, the network read from the gateway of
// the CLI network named (it must be the one the CLI points at).
const namespace = requirePinTarget(process.argv.slice(2), "tier-keys", ROOT).namespaceId;
let merged;
try {
  merged = lib.mergePin(file, namespace, publicKey);
} catch (e) {
  fail(1, e.message);
}
deployment.writePins(pinsPath, merged);
console.log(
  `[tier-keys] ${namespace}: pinned ${publicKey} (${created ? "created " : ""}${pinsPath})`,
);
