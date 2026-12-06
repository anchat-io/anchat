#!/usr/bin/env node
/**
 * env-pull — writes an app variant's env file from the source the operator
 * names. The file is the config overlay's `.env.dev` /
 * `.env.prod` (ANCHAT_CONFIG_DIR, scripts/deployment-config.cjs), whose
 * directory must exist. The source is where the values live; the file is a
 * copy, and this is the one way it is made. Nobody edits it by hand
 * (app.config.js loads only a file this wrote).
 *
 *   node scripts/env-pull.mjs --network <n> --namespace <ns> --variant development \
 *     --from-file <path>
 *   node scripts/env-pull.mjs --network <n> --namespace <ns> --variant development \
 *     --from infisical:<env> --infisical-project <id>
 *
 * A file is a dotenv the operator keeps outside this repository, with the
 * names `.env.example` documents; Infisical is read from `<env>/app`
 * (secret-source-lib.cjs). Exactly one source. Refuses (exit 2) unless the
 * source holds exactly the names `.env.example` documents (what
 * src/config/env.ts validates), each with a value, and unless the namespace and
 * the gateway in it are the namespace's own — its name and the namespace
 * gateway the Orama CLI is signed in to — and none of them is an Orama key.
 * The CLI must be signed in to that namespace (orama-target.mjs).
 *
 * The EXPO_PUBLIC_* values are inlined into the bundle, so they are not
 * secrets; the file is still written owner-only, and nothing is printed.
 */

import { existsSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import deployment from "./deployment-config.cjs";
import lib from "./infisical-lib.cjs";
import oramaNetwork from "./orama-network.cjs";
import { requireTarget } from "./orama-target.mjs";
import { readSource, requireSource, sourceLabel } from "./secret-source.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// The overlay file each variant loads — app.config.js `VARIANTS[…].envFile`
// (held to it by tests/specs/infisical.test.ts).
const ENV_FILES = { development: "envDevelopment", production: "envProduction" };

const argv = process.argv.slice(2);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const variant = opt("--variant");

const refuse = why => {
  console.error(`[env-pull] ${why} — refusing`);
  process.exit(2);
};
const source = requireSource(argv, "env-pull");
const label = sourceLabel(source, "app");
if (!ENV_FILES[variant]) refuse(`--variant must be one of: ${Object.keys(ENV_FILES).join(", ")}`);

const target = requireTarget(argv, "env-pull", ROOT);
// The variant's own network alone (networks.json `variants`):
// both may hold a namespace of the same name, and the app's per-device values are keyed by that bare
// name, so a variant's file written from the other network is refused by name.
{
  const problem = oramaNetwork.variantNetworkProblem(
    variant,
    oramaNetwork.oramaNetworkOf(target.networkGateway),
  );
  if (problem) refuse(`--variant ${variant} on --network ${target.network}: ${problem}`);
}

const names = lib.readAppNames(join(ROOT, ".env.example"));

const vars = readSource(source, "app", ROOT, "env-pull");

const problems = [
  // The app has no optional name: every one .env.example documents is required.
  ...lib.judgeSecrets(names, vars, { reader: lib.APP, source: label, optional: [] }),
  ...lib.appNamespaceProblems(vars, target.namespace, target.namespaceGateway),
];
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s) in ${label}`);
}

let text;
try {
  text = lib.renderDotenv(names, vars, [
    `Written by scripts/env-pull.mjs from ${label} for ${target.namespace}.`,
    "Do not edit: change the source and pull again.",
  ]);
} catch (err) {
  refuse(err.message);
}
const file = deployment.configPath(ENV_FILES[variant]);
if (!existsSync(dirname(file))) {
  refuse(
    `${dirname(file)} does not exist: create the config overlay first (ANCHAT_CONFIG_DIR, default ./config.local/; docs/run-your-own.md)`,
  );
}
writeFileSync(`${file}.tmp`, text, { mode: 0o600 });
renameSync(`${file}.tmp`, file);
console.log(`[env-pull] ${file} ← ${label} (${target.namespace}): ${names.join(", ")}`);
