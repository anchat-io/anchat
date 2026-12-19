/**
 * orama-target — the one way a script learns, and checks, where the Orama CLI
 * would act (Orama 0.3): the target named on the command line
 * (`--network <name> --namespace <name>`), held to what the CLI answers now —
 * `orama network current --json`, and `orama auth whoami`, which asks the
 * gateway who the admin key in ORAMA_TOKEN is — and to no gateway override. The judgement is deploy-guard-lib's `cliTargetProblem`
 * (tests/specs/deploy-guard.test.ts); this only gathers.
 */

import lib from "./deploy-guard-lib.cjs";
import { oramaSync } from "./orama-cli.mjs";

const read = (cwd, args) => oramaSync(args, { cwd });

/** What the CLI targets now, as its own answers. */
export function readCli(cwd) {
  return {
    network: read(cwd, ["network", "current", "--json"]),
    auth: read(cwd, ["auth", "whoami"]),
  };
}

/**
 * The target, checked; exits 2 naming why when the CLI cannot be trusted to act
 * on it. Returns { network, namespace, namespaceId, networkGateway,
 * namespaceGateway }: `namespaceId` is `<network>/<namespace>`, the network read
 * from the gateway (scripts/orama-network.cjs; an unknown one refused); the
 * gateways as the CLI named them at this check, which a script that calls them
 * over HTTP keeps for the run (a later `network use` cannot move it).
 */
export function requireTarget(argv, tag, cwd) {
  const refuse = why => {
    console.error(`[${tag}] ${why} — refusing`);
    process.exit(2);
  };
  let want;
  try {
    want = lib.targetArgs(argv);
  } catch (err) {
    refuse(err.message);
  }
  const seen = readOrRefuse(cwd, refuse);
  const problem = judge(seen, want, refuse);
  if (problem) refuse(problem);
  const network = lib.currentNetwork(seen.network);
  let namespaceId;
  try {
    namespaceId = lib.targetNamespaceId(network.gateway, want.namespace);
  } catch (err) {
    refuse(err.message);
  }
  return {
    ...want,
    namespaceId,
    networkGateway: network.gateway,
    namespaceGateway: lib.namespaceGatewayOf(network.gateway, want.namespace),
  };
}

/**
 * The target of a script that writes a pin of the build (the config overlay's `keys/*.json`)
 * and calls no gateway: `--network <name> --namespace <name>`, the network held
 * to the one the CLI points at (`orama network current --json`, its local
 * configuration; no credential is asked for, the seed scripts run under the
 * functions' secrets, not the admin key), and the seed's environment held to it:
 * its NAMESPACE_GATEWAY_URL must be the target's namespace gateway
 * (`pinSeedEnvProblem`). For the `/functions` seeds only; report-keys, whose
 * seed is in `/orama` beside the admin key, uses `requireTarget`. Returns { network, namespace,
 * networkGateway, namespaceId }; exits 2 naming why not. `namespaceId`
 * (`<network>/<namespace>`, the network read from the gateway) is the pin's key.
 */
export function requirePinTarget(argv, tag, cwd) {
  const refuse = why => {
    console.error(`[${tag}] ${why} — refusing`);
    process.exit(2);
  };
  let want;
  try {
    want = lib.targetArgs(argv);
  } catch (err) {
    refuse(err.message);
  }
  let json;
  try {
    json = read(cwd, ["network", "current", "--json"]);
  } catch (err) {
    refuse(
      `could not ask the Orama CLI where it points (an orama older than 0.3?): ${String(err.stderr || err.message).trim()}`,
    );
  }
  let target;
  try {
    target = lib.pinTargetOf(want, json);
  } catch (err) {
    refuse(err.message);
  }
  // The seed came from whatever `infisical run --env …` supplied: bind it to
  // this target through the folder's NAMESPACE_GATEWAY_URL.
  const problem = lib.pinSeedEnvProblem(process.env, target.networkGateway, target.namespace);
  if (problem) refuse(problem);
  return target;
}

/** The same check again, before a write: another session's `network use` in
 *  between would send the rest of the run elsewhere. */
export function recheckTarget(target, tag, cwd) {
  const stop = why => {
    console.error(`[${tag}] ${why} — stopping`);
    process.exit(2);
  };
  const seen = readOrRefuse(cwd, stop);
  const problem = judge(seen, target, stop);
  if (problem) stop(problem);
  // The same NAME may now point at another gateway (`orama network add` again):
  // the run keeps the gateway it was checked at, so it must still be the one.
  let moved;
  try {
    moved = lib.gatewayMovedProblem(seen.network, target);
  } catch (err) {
    stop(err.message);
  }
  if (moved) stop(moved);
}

// Could not ask, or could not read the answer: never the same as "the target is
// fine". A CLI older than 0.3 has no `network current` at all.
function readOrRefuse(cwd, refuse) {
  try {
    return readCli(cwd);
  } catch (err) {
    refuse(
      `could not ask the Orama CLI where it points (an orama older than 0.3?): ${String(err.stderr || err.message).trim()}`,
    );
  }
}

function judge(seen, want, refuse) {
  try {
    return lib.cliTargetProblem(seen, want, process.env);
  } catch (err) {
    refuse(err.message);
  }
}
