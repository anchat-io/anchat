#!/usr/bin/env node
/**
 * secrets-sync — sets ONE named namespace's function secrets from the source
 * the operator names. The source is where secrets live; a
 * namespace only holds copies, and this is the one way they get there.
 *
 *   node scripts/secrets-sync.mjs --network <n> --namespace <ns> --from-file <path> [--dry-run]
 *   node scripts/secrets-sync.mjs --network <n> --namespace <ns> \
 *     --from infisical:<env> --infisical-project <id> [--dry-run]
 *
 * A file is a dotenv the operator keeps outside this repository
 * (`pnpm secrets:generate` writes one); Infisical is read from `<env>/functions`
 * (secret-source-lib.cjs). Exactly one source; none is a refusal naming both.
 *
 * Refuses (exit 2) unless the CLI points at that network, is signed in to that
 * namespace, with no ORAMA_* override (orama-target.mjs); unless the source
 * names exactly the secrets the functions read, each required one with a value,
 * besides its NAMESPACE_GATEWAY_URL; and unless that gateway is the namespace's
 * own. NAMESPACE_GATEWAY_URL is the source's own: it is never set. An OPTIONAL secret left empty (secrets-catalog.cjs) is not configured:
 * it is not set, its feature is off, and the run says which. One the namespace
 * still holds is refused by name rather than left stale or deleted here: the
 * operator deletes it (`orama function secrets delete <name>`) or gives it a
 * value. Then sets each configured one, and checks `orama function secrets
 * list` names them all (exit 1 if not).
 *
 * No value is printed, written to a file or put on a command line: each goes
 * to the Orama CLI on its stdin (`--from-file /dev/stdin`).
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import catalog from "./secrets-catalog.cjs";
import lib from "./infisical-lib.cjs";
import { oramaSync } from "./orama-cli.mjs";
import { recheckTarget, requireTarget } from "./orama-target.mjs";
import { readSource, requireSource, sourceLabel } from "./secret-source.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");

const refuse = why => {
  console.error(`[secrets-sync] ${why} — refusing`);
  process.exit(2);
};

const source = requireSource(argv, "secrets-sync");
const label = sourceLabel(source, "functions");
const target = requireTarget(argv, "secrets-sync", ROOT);

const names = lib.readNames(join(ROOT, "serverless"));
const optional = Object.keys(catalog.OPTIONAL);
const secrets = readSource(source, "functions", ROOT, "secrets-sync");

const problems = [
  ...lib.judgeSecrets(names, secrets, {
    reader: lib.FUNCTIONS,
    source: label,
    optional,
    markers: Object.keys(catalog.FROM_NAMESPACE),
  }),
  ...lib.namespaceProblems(secrets, target.namespace, target.namespaceGateway),
  ...catalog.missingCompanions(secrets),
];
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s) in ${label}`);
}

const configured = lib.configuredNames(names, secrets);
const unconfigured = lib.unconfiguredNames(optional, secrets);

const listedBefore = lib.parseSecretsList(
  oramaSync(["function", "secrets", "list"], { cwd: ROOT }),
);
const stale = unconfigured.filter(n => listedBefore.includes(n));
if (stale.length > 0) {
  for (const n of stale) {
    console.error(
      `  ${n}: empty in ${label}, but ${target.namespace} still holds it — delete it (orama function secrets delete ${n}: ${catalog.OPTIONAL[n].feature} stops) or give it a value`,
    );
  }
  refuse(`${stale.length} secret(s) the source leaves unconfigured are still set`);
}

console.log(
  `[secrets-sync] ${configured.length} secret(s) from ${label} → ${target.network}/${target.namespace}: ${configured.join(", ")}`,
);
for (const n of unconfigured) {
  console.log(`  not configured: ${n} — ${catalog.OPTIONAL[n].feature} is off`);
}
if (dryRun) {
  console.log("[secrets-sync] dry run — nothing set");
  process.exit(0);
}

for (const name of configured) {
  recheckTarget(target, "secrets-sync", ROOT); // again before every write
  oramaSync(["function", "secrets", "set", name, "--from-file", "/dev/stdin"], {
    cwd: ROOT,
    input: secrets.get(name),
  });
  console.log(`  set ${name}`);
}

const listed = lib.parseSecretsList(oramaSync(["function", "secrets", "list"], { cwd: ROOT }));
const absent = configured.filter(n => !listed.includes(n));
if (absent.length > 0) {
  console.error(`[secrets-sync] not listed after setting: ${absent.join(", ")}`);
  process.exit(1);
}
console.log(`[secrets-sync] OK — ${target.namespace} holds all ${configured.length}`);
