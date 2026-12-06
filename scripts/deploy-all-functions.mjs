#!/usr/bin/env node
/**
 * deploy-all-functions.mjs — hold an Orama namespace to every AnChat
 * serverless function in one run: a fresh namespace gets all of them, and a
 * namespace that runs most already gets only what changed.
 *
 * Usage:
 *   node scripts/deploy-all-functions.mjs --network <network> --namespace <namespace>
 *   node scripts/deploy-all-functions.mjs --network <network> --namespace <namespace> --only user-create,message-create
 *   node scripts/deploy-all-functions.mjs --network <network> --namespace <namespace> --dry-run
 *   node scripts/deploy-all-functions.mjs --network <network> --namespace <namespace> --all
 *   node scripts/deploy-all-functions.mjs … --no-build   (send the function.wasm already built)
 *   node scripts/deploy-all-functions.mjs … --migrate    (migrate alone, as built: db-migrate.mjs deploy)
 *   node scripts/deploy-all-functions.mjs … --hold 0350  (deploy while 0350, which must follow the functions, is pending)
 *
 * Refused (exit 2) before anything is built while the target's database has not
 * applied every server migration of this tree but those named by --hold
 * (scripts/schema-floor.cjs): the functions name the schema those migrations
 * make. migrate itself (--migrate) is never held to it.
 *
 * The CLI is asked once, at the start, where it points (`network current`,
 * `auth whoami`: one trade of the admin key), then once for the migrations the
 * target applied (`migrate` status, one more trade); after that the run uses no CLI.
 * Every CLI process traded the admin key for a session and the gateway allows a
 * handful of trades a minute, so a run of 3-5 CLI calls per function was an
 * hour of waiting. Now, per function dir under serverless/* with
 * a function.yaml (read strictly, function-deploy-lib.cjs):
 *
 *   1. `tinygo build -o function.wasm -target wasi -no-debug .` in its dir
 *      (BUILD_POOL at a time; `-buildmode=c-shared` for a `ws_persistent`
 *      function, checked to export `_initialize` and not `_start` — command-mode
 *      wasm dies at instantiation in the persistent-WS path). `-no-debug` drops the DWARF line tables, which made any
 *      edit of the shared oramahost package change EVERY function's hash; this
 *      is the build `deploy-guard --builds` compares, and a by-hand
 *      `orama function build` (a debug build) is named by it as different.
 *   2. the admin key traded ONCE for a session at the network gateway, after the
 *      builds (a session lives 15 minutes; past 12 the next write trades again),
 *      and ONE read of every version row the namespace holds
 *      (`GET /v1/functions?all=true`): a build is sent only when it is not
 *      deployed, the gateway names no hash of what runs, the SHA-256 differs, or
 *      function.yaml changed a setting (deploy-guard-lib `deployReason`).
 *      `--all` sends every one whatever runs.
 *   3. `POST /v1/functions`, the multipart form the CLI sends, 4 at a time, in
 *      two waves: the functions another names in `invocable_by` (rpc-router)
 *      first, all settled, then the rest — Orama refuses a handler whose parent
 *      is not deployed. The answer must name the SHA-256 of the build sent.
 *
 * Excluded (handled elsewhere / not app functions):
 *   - migrate       → never in a bulk deploy, never by `--only`. `pnpm db:deploy`
 *     (scripts/db-migrate.mjs) smoke-runs its build and then runs this script
 *     with `--migrate`: that one function, the build already there (no rebuild),
 *     sent the same way; `pnpm db:migrate` runs it.
 *   - every function serverless/development-only.json names, on any namespace
 *     but the development one (the config overlay's development-only.json):
 *     left out of a bulk deploy, and refused (exit 2) when `--only` names it.
 *
 * Triggers (cron / topic subscriptions): a redeploy has dropped a function's
 * triggers (`fanout-sweep`'s per-minute cron was once gone for thirty
 * minutes), so each function in serverless/triggers.json has them read
 * and, where they differ, restored RIGHT AFTER its own deploy (triggers-lib.cjs,
 * over the gateway's routes; read again to prove they landed) — it is without
 * them for the length of its deploy and no longer. One that "runs this build
 * already" is held to the manifest too: a run that died between a deploy and its
 * restore is then healed by the next, which would otherwise find nothing to
 * send. A function that fails to restore fails the run (exit 1), the others
 * still get theirs. The triggers of a function the manifest does not list are
 * not read here — scripts/triggers-apply.mjs sweeps the whole namespace, and
 * scripts/deploy-guard.mjs --builds holds the namespace to the repo. One
 * function, built, sent whatever runs, triggers restored:
 * `pnpm deploy:function <name> --network <network> --namespace <namespace>`.
 *
 * The run is scripts/deploy-run.cjs (tests/specs/deploy-run.test.ts); this file
 * is the wiring.
 */

import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import run from "./deploy-run.cjs";
import reading from "./gateway-read.cjs";
import { gatewaySession } from "./gateway-session.mjs";
import { requireTarget } from "./orama-target.mjs";
import { oramaSync } from "./orama-cli.mjs";
import floor from "./schema-floor.cjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** TinyGo's output on a failed build can be long; it is kept whole. */
const BUILD_OUTPUT_BYTES = 16 * 1024 * 1024;
const execFileAsync = promisify(execFile);

const argv = process.argv.slice(2);
let args;
try {
  args = run.parseArgs(argv);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}

// The network and namespace named, held to where the CLI points, before
// anything — a dry run included, so it shows the plan for the right place.
const target = requireTarget(argv, "deploy-all", ROOT);

// A deploy makes about three times the guard's requests: its own 429 budget.
const gateway = gatewaySession({ rateBudgetMs: reading.DEPLOY_RATE_BUDGET_MS });
const io = {
  build: (dir, tinygoArgs) =>
    execFileAsync("tinygo", tinygoArgs, { cwd: dir, maxBuffer: BUILD_OUTPUT_BYTES }),
  session: () => gateway.adminBearer(target.networkGateway, target.namespace),
  read: gateway.read,
  call: gateway.call,
  upload: gateway.upload,
  // What the target's database applied, from the migrate function's own status
  // (the read db:status and db-migrate-preflight make), through the CLI that
  // requireTarget just held to this namespace: one more trade of the key.
  appliedMigrations: async () =>
    floor.appliedFromStatus(
      oramaSync(["function", "invoke", "migrate", "--data", '{"action":"status"}'], { cwd: ROOT }),
    ),
};

const exit = await run.runDeploy({
  args,
  target,
  root: ROOT,
  io,
  say: line => console.log(line),
  warn: line => console.error(line),
  now: () => Date.now(),
});
process.exit(exit);
