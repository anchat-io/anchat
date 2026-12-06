#!/usr/bin/env node
/**
 * triggers-apply — make a namespace's PubSub/cron triggers exactly
 * `serverless/triggers.json`.
 *
 * The manifest is the source, never another namespace: copying triggers from
 * one env to another carried over whatever had drifted there, and a redeploy
 * can drop a function's crons without a word. This adds what the manifest
 * lists and the namespace lacks, and deletes what the namespace holds and the
 * manifest does not (a disabled trigger, a duplicate, one nobody asked for).
 * The manifest is judged first: nothing is written from one that names a
 * function a client can call, or an entry the CLI would misread.
 *
 *   node scripts/triggers-apply.mjs --network <network> --namespace <namespace> --dry-run
 *   node scripts/triggers-apply.mjs --network <network> --namespace <namespace>
 *   node scripts/triggers-apply.mjs --network <network> --namespace <namespace> --only call-sweep,fanout-sweep
 *
 * `scripts/deploy-all-functions.mjs` already restores a function's triggers
 * right after it deploys it, so this is the whole-namespace pass —
 * what deletes a trigger nobody listed — and the way back after a function
 * was deployed by hand with `orama function deploy`: `--only <function>` reads
 * and writes that function alone (one listing instead of one per function in the
 * namespace, which the gateway's sign-in limit made slow). A trigger needs its
 * function, so it runs after the deploy; `scripts/deploy-guard.mjs` then judges
 * the result.
 *
 * The CLI is asked once where it points (orama-target); the namespace is then
 * read and written over the network gateway's own routes with ONE session: every CLI call traded the admin key, and the gateway allows a
 * handful of trades a minute. The target is not checked again before a write:
 * the gateway was fixed at that check and the session is the named namespace's
 * (gateway-read refuses another), so another session's `network use` cannot
 * redirect the run.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import lib from "./deploy-guard-lib.cjs";
import { adminBearer, gatewayCall, gatewayRead } from "./gateway-session.mjs";
import { requireTarget } from "./orama-target.mjs";
import triggersLib from "./triggers-lib.cjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const onlyAt = argv.indexOf("--only");
const only =
  onlyAt >= 0
    ? (argv[onlyAt + 1] ?? "")
        .split(",")
        .map(n => n.trim())
        .filter(Boolean)
    : null;

const refuse = why => {
  console.error(`[triggers-apply] ${why} — refusing`);
  process.exit(2);
};

const target = requireTarget(argv, "triggers-apply", ROOT);

const repo = lib.readRepo(ROOT);
const manifest = JSON.parse(readFileSync(join(ROOT, "serverless", "triggers.json"), "utf8"));
const wrong = lib.judgeRepo({ repo, manifest });
if (wrong.length > 0) refuse(`triggers.json is wrong:\n  ${wrong.join("\n  ")}\n`);

const unknown = (only ?? []).filter(name => !repo[name]);
if (only && (only.length === 0 || unknown.length > 0)) {
  refuse(
    only.length === 0
      ? "--only names no function"
      : `--only names no function of this repo: ${unknown.join(", ")}`,
  );
}
const inScope = name => only === null || only.includes(name);

// One read of every version row: the active ones are what is deployed. Every
// row is the asked namespace's or the read is refused (parseFunctionRows).
let session;
let deployed;
try {
  session = await adminBearer(target.networkGateway, target.namespace);
  const answer = await gatewayRead(`${target.networkGateway}/v1/functions?all=true`, session);
  deployed = lib
    .parseFunctionRows(answer, target.namespace)
    .listed.map(d => d.name)
    .filter(inScope);
} catch (err) {
  refuse(`could not read what ${target.namespace} runs: ${err.message}`);
}
const io = triggersLib.gatewayTriggers({
  gateway: target.networkGateway,
  bearer: async () => session,
  read: gatewayRead,
  call: gatewayCall,
});
const missing = [...Object.keys(manifest), ...(only ?? [])].filter(
  name => inScope(name) && !deployed.includes(name),
);
if (missing.length > 0)
  refuse(`not deployed, deploy them first: ${[...new Set(missing)].join(", ")}`);
const triggers = {};
try {
  for (const name of deployed) triggers[name] = await io.list(name);
} catch (err) {
  refuse(`could not read the triggers: ${err.message}`);
}

const { add, remove } = lib.planTriggers({ manifest, deployed, triggers });
console.log(
  `[triggers-apply] ${target.network}/${target.namespace}: ${add.length} to add, ${remove.length} to delete`,
);
for (const r of remove) console.log(`  - ${r.name}  ${r.key}  (${r.id})`);
for (const a of add) console.log(`  + ${a.name}  ${a.key}`);
if (dryRun || (add.length === 0 && remove.length === 0)) process.exit(0);

try {
  await triggersLib.applyPlan({ add, remove }, io);
} catch (err) {
  // Named, and never the exit of a clean run: the plan above says what
  // landed before it; deploy-guard shows the rest.
  console.error(`[triggers-apply] ${err.message}`);
  process.exit(2);
}
console.log(
  `[triggers-apply] done — now: node scripts/deploy-guard.mjs --network ${target.network} --namespace ${target.namespace} --builds`,
);
