#!/usr/bin/env node
/**
 * attest-policy — sets the device attestation policy of a namespace to the one the config overlay's attestation-policy.json (ANCHAT_CONFIG_DIR)
 * writes for the app variant, in the mode named, with the minimum builds the
 * namespace holds (`app_min_builds`, set by `pnpm min-build`), and reads back
 * what the gateway holds.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, from your vault)
 *     node scripts/attest-policy.mjs --network <network> --namespace <namespace> \
 *       --variant development --mode monitor [--dry-run]
 *
 * Refuses (exit 2) unless the CLI points at the target (orama-target.mjs) and
 * the policy fits the mode (attest-policy-lib.cjs): `enforce` never admits a
 * signing key anyone holds. The admin key reaches the process only from the
 * operator's vault.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import identity from "./app-identity.cjs";
import deployment from "./deployment-config.cjs";
import lib from "./attest-policy-lib.cjs";
import { applyPolicy, readMinimums } from "./namespace-admin.mjs";
import { requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = name => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const dryRun = argv.includes("--dry-run");

const refuse = why => {
  console.error(`[attest-policy] ${why} — refusing`);
  process.exit(2);
};

const target = requireTarget(argv, "attest-policy", ROOT);
let manifest;
try {
  manifest = deployment.readConfigJson("attestationPolicy");
} catch (err) {
  refuse(err.message);
}
let minimums;
try {
  minimums = readMinimums(ROOT);
} catch (err) {
  refuse(`the namespace's minimum builds cannot be read: ${err.message}`);
}
let ids;
try {
  ids = identity.appIdentity(process.env).ids;
} catch (err) {
  refuse(err.message);
}
const { problems: policyProblems, body } = lib.policyFor(
  manifest,
  opt("--variant"),
  opt("--mode"),
  minimums,
);
const problems = [...policyProblems, ...lib.identityProblems(manifest, opt("--variant"), ids)];
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s) in the policy`);
}
console.log(
  `[attest-policy] ${target.network}/${target.namespace}: ${body.mode}, iOS ${body.ios.team_id}.${body.ios.bundle_id}` +
    `${body.ios.allow_development ? " (development admitted)" : ""}, Android ${body.android.package}` +
    ` (${body.android.signing_cert_digests.length} signing key(s)${body.android.allow_grapheneos ? ", GrapheneOS" : ""}), re-attest ${body.reattest_interval}` +
    `, minimum build iOS ${minimums.ios} / Android ${minimums.android}`,
);
if (body.android.signing_cert_digests.some(d => lib.PUBLIC_SIGNING_DIGESTS.has(d))) {
  console.warn(
    "[attest-policy] the Android signing key is React Native's public debug key: monitor only",
  );
}
if (dryRun) {
  console.log("[attest-policy] dry run — nothing set");
  process.exit(0);
}

try {
  const { held, wrong } = await applyPolicy(target, "attest-policy", ROOT, body);
  if (wrong.length > 0) {
    for (const p of wrong) console.error(`  ${p}`);
    console.error("[attest-policy] FAIL — the gateway does not hold what was sent");
    process.exit(1);
  }
  console.log(`[attest-policy] OK — ${target.namespace} attests in ${held.mode}`);
} catch (err) {
  console.error(`[attest-policy] ${err.message}`);
  process.exit(2);
}
