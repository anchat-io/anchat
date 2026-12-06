/**
 * deploy-guard-run — the deploy guard's run, with every contact with the world
 * handed in: scripts/deploy-guard.mjs is the wiring, this
 * is what it does, so the exit codes are tested without a namespace
 * (tests/specs/deploy-guard-run.test.ts).
 *
 * io = {
 *   readCli(root)               → { network, auth }, the CLI's own answers
 *   session(gateway, namespace) → a session of that namespace at that gateway
 *   read(url, token)            → the parsed JSON a gateway route answers
 *   dirtyCount(root)            → uncommitted serverless paths
 * }
 *
 * Exit 1 means findings, each named; exit 2 means it could not judge: the
 * wrong target, or a read that failed or answered in a shape it cannot read.
 * Neither is ever the other.
 */

const { createHash } = require("node:crypto");
const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { join } = require("node:path");
const lib = require("./deploy-guard-lib.cjs");
const secretsLib = require("./infisical-lib.cjs");
const catalog = require("./secrets-catalog.cjs");
const keysLib = require("./namespace-keys-lib.cjs");

const CONCURRENCY = 6;

/** Run `fn` over `items`, at most CONCURRENCY at a time. */
async function pool(items, fn) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (queue.length > 0) await fn(queue.shift());
    }),
  );
}

/**
 * The newest modification of a function's sources: what goes into its WASM.
 * Not its tests, and not a file whose build constraint leaves the WASM out
 * (`//go:build !wasip1` — oramahost's host stand-ins for the tests).
 */
function newestSource(dir) {
  return Math.max(
    0,
    ...readdirSync(dir)
      .filter(f => /\.go$|^go\.(mod|sum)$|^function\.yaml$/.test(f) && !f.endsWith("_test.go"))
      .filter(f => !(f.endsWith(".go") && lib.leavesWasmOut(readFileSync(join(dir, f), "utf8"))))
      .map(f => statSync(join(dir, f)).mtimeMs),
  );
}

/** The local builds: their SHA-256, and which source moved after them. */
function localBuilds(serverless, names) {
  const built = {};
  const sharedStale = [];
  const shared = newestSource(join(serverless, "oramahost"));
  for (const name of names) {
    const dir = join(serverless, name);
    const wasm = join(dir, "function.wasm");
    if (!existsSync(wasm)) {
      built[name] = { missing: true };
      continue;
    }
    const at = statSync(wasm).mtimeMs;
    built[name] = {
      sha256: createHash("sha256").update(readFileSync(wasm)).digest("hex"),
      stale: at < newestSource(dir),
    };
    if (at < shared) sharedStale.push(name);
  }
  return { built, sharedStale };
}

/** The WebRTC policy the namespace holds, beside the one the repo wants. */
async function readWebrtc({ io, serverless, namespaceGateway, namespace }) {
  const held = await io.read(
    `${namespaceGateway}/v1/webrtc/config`,
    await io.session(namespaceGateway, namespace),
  );
  // A config the gateway answers in another shape is not judged: "off" and
  // "could not tell" are two facts.
  if (typeof held?.require_admission !== "boolean") {
    throw new Error("the gateway's WebRTC config names no require_admission");
  }
  return { wanted: JSON.parse(readFileSync(join(serverless, "webrtc-policy.json"), "utf8")), held };
}

/**
 * Everything the namespace holds, over ONE session at the network gateway (the
 * keys live there and never on a namespace's own gateway, Orama keys_routes.go;
 * the namespace is the session's, checked when it is traded) and the
 * namespace's own for its WebRTC config.
 */
async function readNamespace(ctx) {
  const { io, serverless, networkGateway, namespace } = ctx;
  const session = await io.session(networkGateway, namespace);
  const atNetwork = path => io.read(`${networkGateway}${path}`, session);
  const rows = lib.parseFunctionRows(await atNetwork("/v1/functions?all=true"), namespace);
  const triggers = {};
  await pool(
    rows.listed.map(d => d.name),
    async name => {
      const path = `/v1/functions/${encodeURIComponent(name)}/triggers`;
      triggers[name] = lib.parseTriggerRows(await atNetwork(path));
    },
  );
  return {
    ...rows,
    triggers,
    secrets: {
      read: secretsLib.readNames(serverless),
      held: secretsLib.parseSecretNames(await atNetwork("/v1/functions/secrets")),
      optional: Object.keys(catalog.OPTIONAL),
    },
    webrtc: await readWebrtc(ctx),
    keys: keysLib.parseKeys(await atNetwork("/v1/namespace/keys"), namespace),
  };
}

/** Every finding: the repo on its own, the namespace against it, the keys. */
function judge({ root, want, repo, manifest, read, builds }) {
  const entries = keysLib.manifestFor(keysLib.readKeyManifest(), want.namespaceId);
  return [
    ...lib.judgeInvocation({ repo, direct: lib.readDirect(root) }),
    ...lib.judgeNamespace({
      namespace: want.namespace,
      namespaceId: want.namespaceId,
      repo,
      manifest,
      listed: read.listed,
      held: read.held,
      deployed: read.deployed,
      triggers: read.triggers,
      built: builds.built,
      sharedStale: builds.sharedStale,
      secrets: read.secrets,
      webrtc: read.webrtc,
      developmentOnly: lib.readDevelopmentOnly(root),
    }),
    ...keysLib.judgeKeys({ keys: read.keys, entries, now: Date.now() }),
  ];
}

/** What is printed, and the exit code. */
function report({ want, repo, read, builds, changed, findings, checkBuilds }) {
  const rowCount = Object.values(read.held).reduce((n, rows) => n + rows.length, 0);
  const lines = [
    `[deploy-guard] ${want.network}/${want.namespace}: ${read.listed.length} deployed, ${Object.keys(repo).length} in the repo, ` +
      `${rowCount} version rows read` +
      (checkBuilds ? ", builds compared where the gateway names a hash" : ""),
  ];
  // What it was judged against: the working tree, committed or not.
  if (changed > 0)
    lines.push(`[deploy-guard] judged against ${changed} uncommitted serverless path(s)`);
  for (const f of findings) lines.push(`  ✗ ${f}`);
  // Not compared is said on every run that asked, apart from both answers.
  const uncompared = lib.uncomparedBuilds({ repo, deployed: read.deployed, built: builds.built });
  const notCompared =
    uncompared.length > 0
      ? ` — builds NOT compared for ${uncompared.length} function(s): the gateway names no hash of the WASM it runs`
      : "";
  if (findings.length > 0) {
    return { exit: 1, why: `FAIL — ${findings.length} finding(s)${notCompared}`, lines };
  }
  return { exit: 0, why: `OK${notCompared}`, lines };
}

async function guard({ argv, env, root, io }) {
  const want = lib.targetArgs(argv);
  const seen = io.readCli(root);
  const target = lib.cliTargetProblem(seen, want, env);
  if (target) return { exit: 2, why: `${target} — refusing`, lines: [] };
  const serverless = join(root, "serverless");
  const networkGateway = lib.currentNetwork(seen.network).gateway;
  // `<network>/<namespace>`, the network from the gateway the CLI names: the
  // development-only list and the key manifest are judged by it, never by the name.
  let namespaceId;
  try {
    namespaceId = lib.targetNamespaceId(networkGateway, want.namespace);
  } catch (err) {
    return { exit: 2, why: `${err.message} — refusing`, lines: [] };
  }
  const ctx = {
    io,
    serverless,
    networkGateway,
    namespaceGateway: lib.namespaceGatewayOf(networkGateway, want.namespace),
    namespace: want.namespace,
  };
  const repo = lib.readRepo(root);
  const manifest = JSON.parse(readFileSync(join(serverless, "triggers.json"), "utf8"));
  const read = await readNamespace(ctx);
  // The CLI's target again, for the report: a `network use` by another session
  // in between would make this run's name for the target a lie. The reads went
  // to the gateway fixed at the start, whatever the CLI points at now.
  const after = lib.cliTargetProblem(io.readCli(root), want, env);
  if (after) return { exit: 2, why: `${after} after the reads — refusing`, lines: [] };
  const checkBuilds = argv.includes("--builds");
  const builds = checkBuilds
    ? localBuilds(
        serverless,
        read.listed.map(d => d.name).filter(n => repo[n]),
      )
    : { built: undefined, sharedStale: undefined };
  const findings = judge({ root, want: { ...want, namespaceId }, repo, manifest, read, builds });
  const changed = await io.dirtyCount(root);
  return report({ want, repo, read, builds, changed, findings, checkBuilds });
}

/** The run; anything that cannot be judged is exit 2, never a finding. */
async function runGuard(args) {
  try {
    return await guard(args);
  } catch (err) {
    return {
      exit: 2,
      why: `could not read the namespace: ${err.stderr || err.message}`,
      lines: [],
    };
  }
}

module.exports = { runGuard };
