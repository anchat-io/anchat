#!/usr/bin/env node
/**
 * deploy-guard — what a namespace runs is exactly what this repo says.
 *
 * A namespace can keep running functions nobody means to be live: an older
 * version, a function whose source left the repo, a dev or probe function. It
 * is only as safe as the set of functions it actually holds, so this reads that
 * set and holds it to the repo:
 *
 *   - the CLI talks to exactly the target named (`--network`, `--namespace`):
 *     the network it points at and the namespace it is signed in to, compared
 *     whole, no `ORAMA_*` override that would send it elsewhere, and every
 *     function answered by that namespace. That is the CLI's only part: the
 *     namespace itself is read over the gateway's HTTP routes, below;
 *   - every listed function is a function of this repo, active, and every
 *     function of this repo is deployed;
 *   - no function the repo no longer has is still held, active or not: the
 *     gateway answers `name@<version>` from any row. The
 *     version rows come from `GET /v1/functions?all=true`, which holds every
 *     row of the namespace whatever its name and status until Orama purges it,
 *     so no name has to be guessed (a git-history lookup once did);
 *   - no deployed name says dev, diag, debug, probe, test, tmp or scratch;
 *   - a function serverless/development-only.json names (the tier switch for
 *     testing) is held to the repo on the development namespace (the config
 *     overlay's development-only.json) and must not exist on any
 *     other: deployed there it is a finding, and its absence is not "missing";
 *   - each function holds ONE version, deployed as its function.yaml says
 *     (internal, public, memory, timeout, retry, invocable_by,
 *     open_to_pending_devices);
 *   - every function a client reaches through the router is reachable only
 *     through it (`invocable_by: [rpc-router]`), and the few called directly are
 *     the ones serverless/direct-invocable.json names, each with its reason;
 *   - its triggers are exactly `serverless/triggers.json`, and only internal
 *     functions have any — a redeploy can drop a function's crons, and nothing
 *     else says so;
 *   - with `--builds`, the deployed wasm is byte for byte the one built here,
 *     from the source as it is now — by the SHA-256 the gateway names for what
 *     it runs. Orama 0.3 names none yet (it seals a blob before IPFS, so its
 *     CID is the ciphertext's): those are said as not compared,
 *     never as equal and never as different;
 *   - it holds exactly the secrets the functions read — by name, never value
 *     (`GET /v1/functions/secrets`; the names from the code, infisical-lib);
 *   - its rooms hold serverless/webrtc-policy.json (`GET /v1/webrtc/config`):
 *     only whom a function admitted joins a room;
 *   - its keys are the ones the config overlay's namespace-keys.json says we own: no active key expires in under 30 days, none is active and
 *     unlisted, none listed is missing. Keys expire (Orama 0.3) and nothing else
 *     reminds us. Read from the network gateway's /v1/namespace/keys, the route
 *     `orama namespace keys list` calls: the CLI prints a table and ignores
 *     --json for that command (namespace_commands.go NamespaceKeysList).
 *
 * Read-only against the namespace: network current and auth whoami (the CLI,
 * twice), then over HTTP — the admin key is traded once at the network gateway
 * for the session every read there uses (and once at the namespace's own
 * gateway, for its WebRTC config): every version row, each listed function's triggers, the
 * secrets' names, the key list, the WebRTC config. The CLI did this with three
 * processes per function, each trading the key, and the gateway allows a
 * handful of trades a minute: a run was an hour of waiting. A
 * gateway that rate-limits or is still starting is waited for within bounds
 * (gateway-read.cjs); anything else is an error. Exit 1 = findings, each named.
 * Exit 2 = it could not judge (wrong target, a read that failed or could not
 * be parsed). The judgement lives in deploy-guard-lib.cjs
 * (tests/specs/deploy-guard.test.ts), the run in deploy-guard-run.cjs
 * (tests/specs/deploy-guard-run.test.ts); this file is the wiring.
 *
 *   node scripts/deploy-guard.mjs --network <network> --namespace <namespace>
 *   node scripts/deploy-guard.mjs --network <network> --namespace <namespace> --builds
 */

import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import guard from "./deploy-guard-run.cjs";
import { adminBearer, gatewayRead } from "./gateway-session.mjs";
import { readCli } from "./orama-target.mjs";

const run = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const io = {
  readCli,
  session: adminBearer,
  read: gatewayRead,
  async dirtyCount(cwd) {
    const { stdout } = await run("git", ["status", "--porcelain", "--", "serverless"], { cwd });
    return stdout.split("\n").filter(Boolean).length;
  },
};

try {
  const { exit, why, lines } = await guard.runGuard({
    argv: process.argv.slice(2),
    env: process.env,
    root: ROOT,
    io,
  });
  for (const line of lines) console.log(line);
  (exit === 0 ? console.log : console.error)(`[deploy-guard] ${why}`);
  process.exit(exit);
} catch (err) {
  // Not a read: the wiring itself failed. Could not judge, all the same.
  console.error(`[deploy-guard] ${err.stack || err.message}`);
  process.exit(2);
}
