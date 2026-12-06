#!/usr/bin/env node
/**
 * push-apns — sets the APNs credential a namespace's gateway uses to reach this
 * app's iPhones, from the operator's vault, and reads back
 * what the gateway holds. One credential serves alerts and VoIP calls alike.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, and the five APNS_*, from your vault)
 *     node scripts/push-apns.mjs --network <network> --namespace <namespace> --variant development [--dry-run]
 *
 * The admin key (ORAMA_TOKEN) and the five APNS_* values reach the process only
 * through its environment, for this one process. The bundle id is the
 * variant's, as app.config.js builds it (the config overlay's app-identity.json, scripts/app-identity.cjs). Refuses
 * (exit 2) unless the CLI points at the target (orama-target.mjs) and the
 * values fit the variant's build (push-apns-lib.cjs). The key goes to the
 * gateway in the request body: never printed, written to a file or put on a
 * command line. What is printed is the gateway's redacted view — the
 * identifiers Apple shows in its dashboard, and whether a key is held.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import lib from "./push-apns-lib.cjs";
import { adminBearer, gatewayCall } from "./gateway-session.mjs";
import { recheckTarget, requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const variantAt = argv.indexOf("--variant");
const variant = variantAt >= 0 ? argv[variantAt + 1] : undefined;

const refuse = why => {
  console.error(`[push-apns] ${why} — refusing`);
  process.exit(2);
};

const target = requireTarget(argv, "push-apns", ROOT);
const { problems, body } = lib.apnsCredential(process.env, variant);
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s) in the APNs values`);
}
const shown = ({ team_id, key_id, bundle_id, environment }) =>
  `team ${team_id}, key ${key_id}, bundle ${bundle_id}, ${environment}`;
console.log(`[push-apns] ${target.network}/${target.namespace}: ${shown(body)}`);
if (dryRun) {
  console.log("[push-apns] dry run — nothing set");
  process.exit(0);
}

const gateway = target.namespaceGateway;
const url = `${gateway}/v1/namespace/push-credentials/apns`;

try {
  const token = await adminBearer(gateway, target.namespace);
  recheckTarget(target, "push-apns", ROOT); // again before the write
  await gatewayCall("PUT", url, token, body);
  const held = await gatewayCall("GET", url, token);
  const wrong = lib.storedProblems(held, body);
  if (wrong.length > 0) {
    for (const p of wrong) console.error(`  ${p}`);
    console.error("[push-apns] FAIL — the gateway does not hold what was sent");
    process.exit(1);
  }
  console.log(`[push-apns] OK — ${target.namespace} holds ${shown(held.redacted)}, a p8 key held`);
} catch (err) {
  console.error(`[push-apns] ${err.message}`);
  process.exit(2);
}
