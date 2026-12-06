#!/usr/bin/env node
/**
 * directory-keys — pins the directory key's public half for a namespace:
 * DeriveKeyPair(HKDF-SHA-256(USERNAME_PEPPER, "", "anchat-directory-seed-v1",
 * 32), "anchat-directory-key-v1"), merged into the config overlay's
 * keys/directoryKeys.json (ANCHAT_CONFIG_DIR). The app checks every directory
 * evaluation's DLEQ proof against it, so the server cannot evaluate one
 * searcher under a key of its own and recognise them later.
 *
 *   node --env-file=<secrets file> scripts/directory-keys.mjs --network <cli network> --namespace <namespace>
 *   (or `pnpm directory-keys --deployment <name>`, the secret in the environment)
 *
 * The OPERATOR runs it: the pepper is theirs (the namespace's secrets file,
 * `pnpm secrets:generate`), read from the environment of
 * this one process and never printed, written or passed on. Only the public key
 * reaches the file. Needs the tests package installed (cd tests && pnpm
 * install): the arithmetic is @noble/curves (scripts/directory-keys-lib.cjs).
 * Exit 0 written, 1 refused (the namespace is pinned to another key: the pepper
 * changed), 2 could not run.
 */
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requirePinTarget } from "./orama-target.mjs";

const require = createRequire(import.meta.url);
const deployment = require("./deployment-config.cjs");
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function fail(code, message) {
  console.error(`[directory-keys] ${message}`);
  process.exit(code);
}

for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === "--namespace" || a === "--network") i++;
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
  lib = require("./directory-keys-lib.cjs");
} catch (e) {
  fail(2, `the tests package is not installed (cd tests && pnpm install): ${e.message}`);
}

let pepper;
try {
  pepper = lib.parsePepperHex(process.env.USERNAME_PEPPER);
} catch (e) {
  fail(2, `${e.message}; put USERNAME_PEPPER in the environment (node --env-file=<secrets file>)`);
}
const publicKey = Buffer.from(lib.directoryKeyPair(pepper).pk).toString("base64");
pepper.fill(0);

let file;
let pinsPath;
let created;
try {
  ({ pins: file, path: pinsPath, created } = deployment.readPinsForWrite("directoryKeys"));
} catch (e) {
  fail(2, e.message);
}
// The pin's key: `<network>/<namespace>`, the network read from the gateway of
// the CLI network named (it must be the one the CLI points at).
const namespace = requirePinTarget(process.argv.slice(2), "directory-keys", ROOT).namespaceId;
let merged;
try {
  merged = lib.mergePin(file, namespace, publicKey);
} catch (e) {
  fail(1, e.message);
}
deployment.writePins(pinsPath, merged);
console.log(
  `[directory-keys] ${namespace}: the directory key is pinned (${created ? "created " : ""}${pinsPath})`,
);
