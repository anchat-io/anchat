#!/usr/bin/env node
/**
 * with-deployment — runs an operator script with `--deployment <name>` spelled
 * out as that script's own target flags, from the config overlay's
 * `deployments.json` (scripts/deployment-args.cjs):
 *
 *   node scripts/with-deployment.mjs db-migrate.mjs apply --deployment dev
 *   pnpm db:migrate --deployment dev            (package.json runs it this way)
 *
 * Without `--deployment` the arguments pass through unchanged
 * (`--network <cli network> --namespace <namespace> …`). The script itself
 * still holds its target to what the CLI and the gateway answer.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { expandDeploymentArgs, readDeployments, SCRIPT_TAKES } = require("./deployment-args.cjs");

const HERE = dirname(fileURLToPath(import.meta.url));
const [script, ...rest] = process.argv.slice(2);
if (!script || !Object.hasOwn(SCRIPT_TAKES, script)) {
  console.error(`[with-deployment] ${JSON.stringify(script)} is not an operator script — refusing`);
  process.exit(2);
}
let argv;
try {
  argv = rest.includes("--deployment")
    ? expandDeploymentArgs(script, rest, readDeployments())
    : rest;
} catch (err) {
  console.error(`[with-deployment] ${err.message} — refusing`);
  process.exit(2);
}
const run = spawnSync(process.execPath, [join(HERE, script), ...argv], { stdio: "inherit" });
if (run.signal) process.kill(process.pid, run.signal);
process.exit(run.status ?? 1);
