#!/usr/bin/env node
/**
 * report-keys — pins the report key's public halves for a namespace: the X25519 and ML-KEM-768 public keys of REPORT_KEY_SEED, merged
 * into the config overlay's keys/reportKeys.json (ANCHAT_CONFIG_DIR). The app seals every report to them; a build
 * with no pin for its namespace refuses to report (REPORT_KEY_NOT_PINNED), never
 * sends in the clear.
 *
 * ONE-TIME, the operator's: make the seed without it ever showing, in the vault
 * that holds the namespace's admin key (never the functions' secrets: no
 * function opens a report), then pin with both in this process's environment:
 *
 *   <vault> run -- pnpm report-keys --deployment <name>
 *   <vault> run -- pnpm report-keys --network <cli network> --namespace <namespace>
 *
 * The seed is read from this one process's environment and never printed or
 * written; only the public halves are. Needs the tests package installed
 * (cd tests && pnpm install). Exit 0 written, 1 refused (pinned to another key),
 * 2 could not run.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const deployment = require("./deployment-config.cjs");

function fail(code, message) {
  console.error(`[report-keys] ${message}`);
  process.exit(code);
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
  lib = require("./report-seal-lib.cjs");
} catch (e) {
  fail(2, `the tests package is not installed (cd tests && pnpm install): ${e.message}`);
}
let pin;
try {
  const seed = lib.parseSeedHex(process.env.REPORT_KEY_SEED);
  pin = lib.pinOf(lib.reportKeyOf(seed));
  seed.fill(0);
} catch (e) {
  fail(2, `${e.message}; put REPORT_KEY_SEED in the environment (see the header)`);
}
// The seed is kept beside the namespace's admin key: the
// full target check (the admin key's own namespace, on this network) binds the
// seed's environment to the target.
const namespace = requireTarget(process.argv.slice(2), "report-keys", ROOT).namespaceId;
let file;
let pinsPath;
let created;
try {
  ({ pins: file, path: pinsPath, created } = deployment.readPinsForWrite("reportKeys"));
} catch (e) {
  fail(2, e.message);
}
let merged;
try {
  merged = lib.mergePin(file, namespace, pin);
} catch (e) {
  fail(1, e.message);
}
deployment.writePins(pinsPath, merged);
console.log(
  `[report-keys] ${namespace}: pinned x25519 ${pin.x25519} (${created ? "created " : ""}${pinsPath})`,
);
