#!/usr/bin/env node
/**
 * db-migrate — the server migrations: build the migrate function, deploy it to
 * ONE named namespace, apply what is pending there, or say where it stands.
 *
 *   node scripts/db-migrate.mjs build                                   # tinygo-build serverless/migrate (staged by db:stage:server), then smoke-run it
 *   node scripts/db-migrate.mjs --network <n> --namespace <ns> deploy   # smoke-run, then send that build
 *   node scripts/db-migrate.mjs --network <n> --namespace <ns> apply    # preflight, then apply pending
 *   node scripts/db-migrate.mjs --network <n> --namespace <ns> apply --hold 0340,0341
 *                                                                       # apply pending but those (they wait for a later run)
 *   node scripts/db-migrate.mjs --network <n> --namespace <ns> status
 *
 * The build is every function's (function-deploy-lib `tinygoArgs`: `-no-debug`,
 * so the hash `deploy-guard --builds` compares moves only when migrate's own
 * code or its embedded migrations do), never `orama function build` (a debug
 * build). The deploy is every function's too: deploy-all-functions
 * with `--migrate`, which sends this one build as it is (no rebuild after the
 * smoke run), over the gateway's HTTP route with one session, and checks that
 * the gateway names its SHA-256. A bulk deploy never sends migrate (deploy-plan
 * EXCLUDE). apply and status invoke it through the CLI.
 *
 * The target is an argument, never a name written into the command: a fresh
 * namespace (the mainnet rehearsal, then mainnet) runs the same script.
 * Refuses (exit 2) unless the CLI points at that network, is signed in to that
 * namespace, and no ORAMA_* override would send the calls elsewhere — the
 * deploy guard's check (orama-target.mjs; the deploy's own run makes it).
 * `migrate` is internal: the sign-in must be the namespace's admin key.
 *
 * `--hold <NNNN,…>` (apply only): a deploy order with migrations on both sides
 * of the functions. The run applies every pending migration but the held ones;
 * the functions go out; a second run without the hold applies them (every
 * migration up to 0338 is in the baseline, so a held number is one after
 * 0338). The runner refuses a held number this build does not
 * know or that is already applied, before applying anything, and its answer
 * names what it held (`held`).
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import lib from "./deploy-guard-lib.cjs";
import fdl from "./function-deploy-lib.cjs";
import { oramaSync } from "./orama-cli.mjs";
import { requireTarget } from "./orama-target.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// `pnpm <script> -- …` may hand the separator on: it is no argument.
const argv = process.argv.slice(2).filter(a => a !== "--");
// The action is the one argument that is neither a flag nor a flag's value.
const flagValues = new Set(
  ["--network", "--namespace", "--hold"]
    .map(f => argv.indexOf(f))
    .filter(i => i >= 0)
    .map(i => i + 1),
);
const action = argv.find((a, i) => !a.startsWith("--") && !flagValues.has(i));

if (!["build", "deploy", "apply", "status"].includes(action)) {
  console.error("[db-migrate] say build, deploy, apply or status — refusing");
  process.exit(2);
}

// The held migrations, read before anything is asked of the network: numbers of
// four digits, comma-separated. Anything else is refused, never read as "none".
let hold = [];
const holdAt = argv.indexOf("--hold");
if (holdAt >= 0) {
  const value = argv[holdAt + 1];
  if (action !== "apply") {
    console.error("[db-migrate] --hold is an apply's — refusing");
    process.exit(2);
  }
  if (typeof value !== "string" || !/^\d{4}(,\d{4})*$/.test(value)) {
    console.error("[db-migrate] --hold takes migration numbers, e.g. --hold 0340,0341 — refusing");
    process.exit(2);
  }
  hold = value.split(",").map(n => Number.parseInt(n, 10));
}

const MIGRATE_DIR = join(ROOT, "serverless", "migrate");
/** `cmd args` with its output shown; a failure ends this run with its exit code
 *  (it has said why itself). */
const run = (cmd, args, cwd = ROOT) => {
  try {
    execFileSync(cmd, args, { cwd, stdio: "inherit" });
  } catch (err) {
    if (err?.code === "ENOENT") console.error(`[db-migrate] ${cmd} is not installed`);
    process.exit(typeof err?.status === "number" ? err.status : 2);
  }
};
const orama = args => oramaSync(args, { cwd: ROOT, echo: true });
// The wasm about to be uploaded must run under the engine (a TinyGo
// reflection limit passed every Go test and died at instantiation on devnet).
const smoke = () => run("node", [join(ROOT, "scripts", "migrate-wasm-smoke.mjs")]);

if (action === "build") {
  const yaml = join("serverless", "migrate", "function.yaml");
  const config = fdl.readFunctionYaml(readFileSync(join(ROOT, yaml), "utf8"), yaml);
  run("tinygo", fdl.tinygoArgs(config), MIGRATE_DIR);
  smoke();
} else if (action === "deploy") {
  let want;
  try {
    want = lib.targetArgs(argv);
  } catch (err) {
    console.error(`[db-migrate] ${err.message} — refusing`);
    process.exit(2);
  }
  smoke();
  const deployAll = join(ROOT, "scripts", "deploy-all-functions.mjs");
  run("node", [deployAll, "--network", want.network, "--namespace", want.namespace, "--migrate"]);
} else {
  requireTarget(argv, "db-migrate", ROOT);
  if (action === "apply") {
    run("node", [join(ROOT, "scripts", "db-migrate-preflight.mjs")]);
    orama(["function", "invoke", "migrate", "--data", JSON.stringify(hold.length ? { hold } : {})]);
  } else {
    orama(["function", "invoke", "migrate", "--data", '{"action":"status"}']);
  }
}
