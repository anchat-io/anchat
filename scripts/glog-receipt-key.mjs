#!/usr/bin/env node
/**
 * glog-receipt-key — pins the group log's receipt key's public half for a
 * namespace: the Ed25519 public
 * key of the function secret GLOG_RECEIPT_KEY, merged into
 * the config overlay's keys/glogReceiptKeys.json (ANCHAT_CONFIG_DIR). Every
 * member checks the log's entry and slot receipts against it (glogReceiptPin.ts), so a receipt under any other key is
 * refused.
 *
 * ONE-TIME, the operator's: `pnpm secrets:generate` draws the seed into the
 * namespace's secrets file (never shown), then pin with it in the environment:
 *
 *   node --env-file=<secrets file> scripts/glog-receipt-key.mjs --network <cli network> --namespace <namespace>
 *   pnpm secrets:sync --deployment <name>     # puts the seed where the group-log functions read it
 *
 * A rotation pins the new key BESIDE the old one (`--rotate`), ships in a
 * release, and the old key is dropped from the file in a later one.
 *
 * The seed is read from the environment of this one process and never printed,
 * written or passed on; only the public key is printed and written. Needs the
 * tests package installed (cd tests && pnpm install). Exit 0 written, 1 refused,
 * 2 could not run.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePinTarget } from "./orama-target.mjs";

const require = createRequire(import.meta.url);
const deployment = require("./deployment-config.cjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(code, message) {
  console.error(`[glog-receipt-key] ${message}`);
  process.exit(code);
}

if (process.argv.includes("--help")) {
  console.log(
    [
      "pnpm glog-receipt-key --deployment <name> | --network <cli network> --namespace <namespace> [--rotate]   (GLOG_RECEIPT_KEY in the environment)",
      "",
      "The seed is drawn once by pnpm secrets:generate, into the namespace's secrets file.",
      "Pin its public key:",
      "  node --env-file=<secrets file> scripts/glog-receipt-key.mjs --network <cli network> --namespace <namespace>",
    ].join("\n"),
  );
  process.exit(0);
}

let rotate = false;
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--namespace" || process.argv[i] === "--network") i++;
  else if (process.argv[i] === "--rotate") rotate = true;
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
  lib = require("./glog-receipt-key-lib.cjs");
} catch (e) {
  fail(2, `the tests package is not installed (cd tests && pnpm install): ${e.message}`);
}

let seed;
try {
  seed = lib.parseSeedHex(process.env.GLOG_RECEIPT_KEY);
} catch (e) {
  fail(2, `${e.message}; put GLOG_RECEIPT_KEY in the environment (see --help)`);
}
const publicKey = lib.receiptPublicKey(seed);
seed.fill(0);

let file;
let pinsPath;
let created;
try {
  ({ pins: file, path: pinsPath, created } = deployment.readPinsForWrite("glogReceiptKeys"));
} catch (e) {
  fail(2, e.message);
}
// The pin's key: `<network>/<namespace>`, the network read from the gateway of
// the CLI network named (it must be the one the CLI points at).
const namespace = requirePinTarget(process.argv.slice(2), "glog-receipt-key", ROOT).namespaceId;
let merged;
try {
  merged = lib.mergePin(file, namespace, publicKey, rotate);
} catch (e) {
  fail(1, e.message);
}
deployment.writePins(pinsPath, merged);
console.log(
  `[glog-receipt-key] ${namespace}: pinned ${publicKey} (${created ? "created " : ""}${pinsPath})`,
);
