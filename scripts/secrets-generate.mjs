#!/usr/bin/env node
/**
 * secrets-generate — writes a NEW namespace's function secrets file
 * (docs/run-your-own.md, step 2): every secret the functions read, the random
 * ones drawn here from crypto.randomBytes, the rest left for the operator
 * (secrets-generate-lib.cjs).
 *
 *   pnpm secrets:generate --out <path outside the repository>
 *
 * Refuses (exit 2) a path that exists (a secrets file is never overwritten:
 * the old one may be the only copy of a permanent secret), a path inside this
 * repository, and a directory that does not exist. Writes the file owner-only
 * (0600). Prints the names, never a value.
 */

import { randomBytes } from "node:crypto";
import { realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import catalog from "./secrets-catalog.cjs";
import lib from "./secrets-generate-lib.cjs";
import sourceLib from "./secret-source-lib.cjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);

const refuse = why => {
  console.error(`[secrets-generate] ${why} — refusing`);
  process.exit(2);
};

const at = argv.indexOf("--out");
const out = at >= 0 ? argv[at + 1] : undefined;
if (!out || out.startsWith("--")) refuse("--out <path outside the repository> is required");
const unknown = argv.filter((a, i) => i !== at && i !== at + 1);
if (unknown.length > 0) refuse(`unknown argument ${unknown[0]}`);

let dir;
try {
  dir = realpathSync(dirname(resolve(out)));
} catch (err) {
  refuse(`the directory of ${out} does not exist (${err.code ?? err.message})`);
}
const path = join(dir, basename(out));
if (sourceLib.isInside(realpathSync(ROOT), path)) {
  refuse(`${out} is inside the repository: keep the secrets file outside it`);
}

try {
  // `wx`: fails if the path exists, a link included; the mode applies at creation.
  writeFileSync(path, lib.renderSecretsFile(randomBytes), { flag: "wx", mode: 0o600 });
} catch (err) {
  if (err.code === "EEXIST") refuse(`${out} exists: a secrets file is never overwritten`);
  refuse(`${out} could not be written (${err.code ?? err.message})`);
}

console.log(`[secrets-generate] wrote ${path} (owner-only)`);
console.log(`  generated: ${Object.keys(catalog.GENERATED).join(", ")}`);
console.log(
  `  PERMANENT, back them up: ${lib.permanentNames().join(", ")} — losing or changing one breaks the namespace's data`,
);
console.log(`  fill from your namespace: ${Object.keys(catalog.FROM_NAMESPACE).join(", ")}`);
console.log(`  set to a value: ${Object.keys(catalog.LISTS).join(", ")}`);
console.log(`  optional, empty = not configured: ${Object.keys(catalog.OPTIONAL).join(", ")}`);
console.log(
  "  next: store the file in your vault, fill the two namespace values, then pnpm secrets:sync --from-file (docs/run-your-own.md)",
);
