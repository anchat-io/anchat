/**
 * deploy-plan — what a deploy of AnChat's functions is about, decided before
 * anything is built or sent: the arguments, the manifests
 * judged, the functions chosen, and each one's function.yaml read strictly.
 * scripts/deploy-run.cjs runs it; every refusal here is a `Refusal` (exit 2).
 */

const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const lib = require("./deploy-guard-lib.cjs");
const fdl = require("./function-deploy-lib.cjs");

/** Functions that must never be swept up in a bulk deploy or named by `--only`:
 *  `migrate` changes the schema when it is invoked, so it goes out only when
 *  `pnpm db:deploy` asks for it alone (db-migrate.mjs → `--migrate`), after its
 *  wasm passed the smoke run, and is run by `pnpm db:migrate`. */
const MIGRATE = "migrate";
const EXCLUDE = new Set([MIGRATE]);
/** A refusal before anything was sent: exit 2, its message as written. */
class Refusal extends Error {}

/** The run's arguments. `--only` with no names would read as no filter and send
 *  EVERYTHING (the `deploy:function` alias ends in `--only`). */
function parseArgs(argv) {
  const at = argv.indexOf("--only");
  const onlyRaw = at >= 0 ? argv[at + 1] : undefined;
  if (at >= 0 && (!onlyRaw || onlyRaw.startsWith("--"))) {
    throw new Refusal("ERROR: --only names no function — refusing");
  }
  const migrate = argv.includes("--migrate");
  if (migrate && at >= 0) {
    throw new Refusal("ERROR: --migrate deploys migrate alone — refusing it with --only");
  }
  // The server migrations that must follow the functions (schema-floor.cjs):
  // numbers of four digits, comma-separated; anything else is refused, never
  // read as "none".
  const holdAt = argv.indexOf("--hold");
  const holdRaw = holdAt >= 0 ? argv[holdAt + 1] : undefined;
  if (holdAt >= 0 && (typeof holdRaw !== "string" || !/^\d{4}(,\d{4})*$/.test(holdRaw))) {
    throw new Refusal("ERROR: --hold takes migration numbers, e.g. --hold 0350 — refusing");
  }
  if (migrate && holdAt >= 0) {
    throw new Refusal(
      "ERROR: --migrate deploys migrate alone, held to no schema — refusing --hold",
    );
  }
  return {
    only: onlyRaw ? new Set(onlyRaw.split(",").map(s => s.trim())) : null,
    hold: holdRaw ? holdRaw.split(",").map(n => Number.parseInt(n, 10)) : [],
    dryRun: argv.includes("--dry-run"),
    // Deploy the function.wasm already built, as-is (still checked). Always
    // for `--migrate`: what goes out is the build the smoke run passed
    // (db-migrate.mjs build), never a rebuild nothing ran.
    noBuild: argv.includes("--no-build") || migrate,
    // Send every function, whatever the namespace runs.
    all: argv.includes("--all"),
    // The run is about `migrate` alone (db-migrate.mjs deploy, nothing else).
    migrate,
  };
}

/** The function dirs this run is about, sorted. */
function discover(serverless, only, migrate) {
  if (migrate) {
    if (!existsSync(join(serverless, MIGRATE, "function.yaml"))) {
      throw new Refusal(`ERROR: --migrate but serverless/${MIGRATE} has no function.yaml`);
    }
    return [MIGRATE];
  }
  const hasFunction = name =>
    existsSync(join(serverless, name, "function.yaml")) && !EXCLUDE.has(name);
  const notFunctions = [...(only ?? [])].filter(name => !hasFunction(name));
  if (notFunctions.length > 0) {
    throw new Refusal(`ERROR: --only names no deployable function: ${notFunctions.join(", ")}`);
  }
  return readdirSync(serverless)
    .filter(name => statSync(join(serverless, name)).isDirectory() && hasFunction(name))
    .filter(name => !only || only.has(name))
    .sort();
}

/**
 * What this run deploys. A function serverless/development-only.json names
 * exists on the development namespace alone (the config overlay's
 * development-only.json; the tier switch for testing: a self-grant): anywhere
 * else it is left out of a bulk deploy, and a deploy that names it — `--only`,
 * which is also `pnpm deploy:function` — is refused whole. The namespace is its
 * `<network>/<namespace>` id, never the name alone. A name for development is
 * never deployed, even from the repo.
 */
function select({ root, repo, args, namespaceId, say }) {
  const names = discover(join(root, "serverless"), args.only, args.migrate);
  let developmentOnly;
  try {
    developmentOnly = lib.readDevelopmentOnly(root);
  } catch (e) {
    throw new Refusal(`ERROR: ${e.message}`);
  }
  const wrong = lib.judgeDevelopmentOnly({ repo, developmentOnly });
  if (wrong.length > 0)
    throw new Refusal(`ERROR: development-only.json is wrong:\n  ${wrong.join("\n  ")}`);
  const plan = lib.planDevelopmentOnlyDeploy({
    developmentOnly,
    namespaceId,
    names,
    only: args.only,
  });
  const home = developmentOnly.namespace === null ? "no namespace" : developmentOnly.namespace;
  if (plan.refused.length > 0) {
    throw new Refusal(
      `ERROR: refusing to deploy ${plan.refused.join(", ")} to ${namespaceId}: ` +
        `development-only.json keeps it on ${home} only, never on another namespace`,
    );
  }
  const fnDirs = plan.names;
  if (plan.leftOut.length > 0) {
    say(`Left out:    ${plan.leftOut.join(", ")} (development-only: ${home} alone)`);
  }
  const forbidden = fnDirs.filter(name => lib.FORBIDDEN_NAME.test(name));
  if (forbidden.length > 0) {
    throw new Refusal(
      `ERROR: refusing to deploy dev/diag/probe functions: ${forbidden.join(", ")}`,
    );
  }
  if (fnDirs.length === 0) throw new Refusal("No matching function directories found.");
  return fnDirs;
}

/** Each function's function.yaml as the deploy sends it, read strictly; a
 *  function deploys under its yaml's name, which must be its directory's. */
function readConfigs(serverless, names) {
  const configs = {};
  for (const name of names) {
    const file = join("serverless", name, "function.yaml");
    try {
      configs[name] = fdl.readFunctionYaml(
        readFileSync(join(serverless, name, "function.yaml"), "utf8"),
        file,
      );
    } catch (err) {
      throw new Refusal(`ERROR: ${err.message}`);
    }
    if (configs[name].name !== name) {
      throw new Refusal(`ERROR: ${file}: name is ${configs[name].name}, not its directory's`);
    }
  }
  return configs;
}

/** Everything decided before anything is built: refusals throw a Refusal. */
function prepare({ root, args, target, say }) {
  // The manifest is judged before anything is built or sent: a trigger on a
  // function a client can call, or a misspelt one, is refused here and not
  // after the deploy that needed it (triggers-apply judges it the same way).
  const repo = lib.readRepo(root);
  const manifest = JSON.parse(readFileSync(join(root, "serverless", "triggers.json"), "utf8"));
  const wrong = lib.judgeRepo({ repo, manifest });
  if (wrong.length > 0)
    throw new Refusal(`ERROR: triggers.json is wrong:\n  ${wrong.join("\n  ")}`);
  // Judged by network AND namespace (`<network>/<namespace>`), the network from the
  // gateway the CLI was checked to point at: a namespace of the same name on
  // another network may be the production app's, and the development-only
  // self-grant must never reach it.
  let namespaceId;
  try {
    namespaceId = lib.targetNamespaceId(target.networkGateway, target.namespace);
  } catch (err) {
    throw new Refusal(`ERROR: ${err.message} — refusing`);
  }
  const names = select({ root, repo, args, namespaceId, say });
  return { repo, manifest, names, configs: readConfigs(join(root, "serverless"), names) };
}

module.exports = { Refusal, parseArgs, prepare };
