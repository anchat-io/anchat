#!/usr/bin/env node
/**
 * push-fcm — sets the FCM credential a namespace's gateway uses to reach this
 * app's Google Play phones, from the operator's vault, and
 * reads back what the gateway holds.
 *
 *   (the namespace's admin key in ORAMA_TOKEN, and FCM_SERVICE_ACCOUNT_JSON, from your vault)
 *     node scripts/push-fcm.mjs --network <network> --namespace <namespace> \
 *       --firebase-project <the Play build's Firebase project id> [--dry-run]
 *
 * The admin key (ORAMA_TOKEN) and the service account key file
 * (FCM_SERVICE_ACCOUNT_JSON) reach the process only through its environment,
 * for this one process. Refuses (exit 2) unless the CLI points at the target
 * (orama-target.mjs) and the key file belongs to the Firebase project named
 * (push-fcm-lib.cjs): the project of the google-services file the Play build
 * was made with. The key goes to the gateway in the request
 * body: never printed, written to a file or put on a command line. What is
 * printed is the gateway's redacted view — the identifiers Firebase shows in
 * its console, and whether a key is held.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import lib from "./push-fcm-lib.cjs";
import { adminBearer, gatewayCall } from "./gateway-session.mjs";
import { recheckTarget, requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const projectAt = argv.indexOf("--firebase-project");
const project = projectAt >= 0 ? argv[projectAt + 1] : undefined;

const refuse = why => {
  console.error(`[push-fcm] ${why} — refusing`);
  process.exit(2);
};

const target = requireTarget(argv, "push-fcm", ROOT);
const { problems, body } = lib.fcmCredential(process.env, project);
if (problems.length > 0) {
  for (const p of problems) console.error(`  ${p}`);
  refuse(`${problems.length} problem(s) in the FCM key file`);
}
const shown = ({ project_id, client_email, private_key_id }) =>
  `project ${project_id}, account ${client_email}, key ${private_key_id}`;
console.log(`[push-fcm] ${target.network}/${target.namespace}: ${shown(body)}`);
if (dryRun) {
  console.log("[push-fcm] dry run — nothing set");
  process.exit(0);
}

const gateway = target.namespaceGateway;
const url = `${gateway}/v1/namespace/push-credentials/fcm`;

try {
  const token = await adminBearer(gateway, target.namespace);
  recheckTarget(target, "push-fcm", ROOT); // again before the write
  await gatewayCall("PUT", url, token, body);
  const held = await gatewayCall("GET", url, token);
  const wrong = lib.storedProblems(held, body);
  if (wrong.length > 0) {
    for (const p of wrong) console.error(`  ${p}`);
    console.error("[push-fcm] FAIL — the gateway does not hold what was sent");
    process.exit(1);
  }
  console.log(
    `[push-fcm] OK — ${target.namespace} holds ${shown(held.redacted)}, a private key held`,
  );
} catch (err) {
  console.error(`[push-fcm] ${err.message}`);
  process.exit(2);
}
