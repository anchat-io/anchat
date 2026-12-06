/**
 * deploy-guard-lib — the judgement behind scripts/deploy-guard.mjs,
 * scripts/triggers-apply.mjs and the deploy (scripts/deploy-run.cjs), and the
 * readers of the gateway answers they judge from.
 *
 * The scripts gather, this decides, so the decision is tested without a
 * namespace (tests/specs/deploy-guard.test.ts). `readRepo` is the one reader of
 * the filesystem here; everything else is pure.
 *
 * Every script reads the namespace over the gateway's own HTTP routes, in JSON
 * (the deploy and the triggers too): every version
 * row at once (`GET /v1/functions?all=true`), a function's triggers, the
 * secrets' names. A field the gateway leaves out, or gives in another type, is
 * an error and never a default; only what the gateway omits when empty
 * (`invocable_by`, `open_to_pending_devices`, `ws_auth`) reads as empty. The
 * CLI is asked only where it points (`network current --json`, `auth whoami`:
 * `currentNetwork`, `whoami`).
 */

const { existsSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const { shapeOf } = require("./shape.cjs");
const oramaNetwork = require("./orama-network.cjs");
const deployment = require("./deployment-config.cjs");

/**
 * A target is a network and a namespace on it (Orama 0.3): `orama network use`
 * picks the cluster, and the namespace's admin key (ORAMA_TOKEN) is the
 * credential every function, secret and trigger call is made with. Both are
 * named on the command line, never inferred — `--network <network>
 * --namespace <namespace>` — and held to what the gateway answers.
 */
function targetArgs(argv) {
  const opt = name => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const network = opt("--network");
  const namespace = opt("--namespace");
  if (!network || network.startsWith("--")) throw new Error("--network <name> is required");
  if (!namespace || namespace.startsWith("--")) throw new Error("--namespace <name> is required");
  return { network, namespace };
}

/** `orama network current --json` → { name, gateway }. */
function currentNetwork(json) {
  let env;
  try {
    env = JSON.parse(json);
  } catch {
    throw new Error(`could not read the current network: ${JSON.stringify(json.slice(0, 200))}`);
  }
  if (typeof env?.name !== "string" || typeof env?.gateway_url !== "string") {
    throw new Error("the current network names no name or gateway_url");
  }
  if (!/^https:\/\/[^\s/]+\/?$/.test(env.gateway_url)) {
    throw new Error("the current network's gateway_url is not an https origin");
  }
  return { name: env.name, gateway: env.gateway_url.replace(/\/$/, "") };
}

/**
 * `orama auth whoami` → who the gateway says the credential is, asked of the
 * gateway itself (auth_session_commands.go AuthWhoamiOnline). With ORAMA_TOKEN
 * it is the token the CLI exchanged the key for — its subject the key's hash,
 * so the key's own grant answers. The command has no --json; its lines are the
 * CLI's own.
 */
function whoami(out) {
  const field = name => out.match(new RegExp(`^\\s+${name}:\\s*(.+)$`, "m"))?.[1].trim() ?? null;
  const role = field("role");
  return {
    authenticated: /^Authenticated with /m.test(out),
    namespace: field("namespace"),
    // "none — this principal holds no grant in <ns>" when it holds nothing.
    role: role && !role.startsWith("none") ? role : null,
  };
}

/**
 * The target's id, `<network>/<namespace>`: the network
 * read from the gateway the CLI names (scripts/orama-network.cjs), never from
 * the CLI's own name for it. The same namespace name exists on more than one
 * network, so everything namespace-specific (the development-only manifest, the key
 * manifest, the app's pins) is keyed by this id.
 */
function targetNamespaceId(networkGateway, namespace) {
  return oramaNetwork.namespaceIdOfGateway(networkGateway, namespace);
}

/**
 * The target of a script that writes a pin of the build and talks to no
 * gateway (tier-keys, directory-keys, token-keys, report-keys,
 * glog-receipt-key): the network named must be the one the CLI points at —
 * `orama network current --json`, its local configuration, no credential — and
 * the pin is keyed by the id that network's gateway gives. Throws why not.
 */
function pinTargetOf(want, networkJson) {
  const network = currentNetwork(networkJson);
  if (network.name !== want.network) {
    throw new Error(
      `the CLI points at network "${network.name}", not "${want.network}" (orama network use ${want.network})`,
    );
  }
  return {
    ...want,
    networkGateway: network.gateway,
    namespaceId: targetNamespaceId(network.gateway, want.namespace),
  };
}

/**
 * Why the seed in `env` cannot be this target's, or null. A pin script that
 * reads its seed from Infisical `/functions` (tier-keys, directory-keys,
 * token-keys, glog-receipt-key) is run under `infisical run --env <slug>`, and
 * nothing in the seed says which namespace it is: the folder's
 * STORAGE_GATEWAY_URL does (the gateway the functions' storage calls go to,
 * which secrets-sync holds to the namespace gateway, infisical-lib
 * namespaceProblems). It must be the target's namespace gateway, or the run
 * would pin one network's key under the other's id. Never prints a value.
 */
function pinSeedEnvProblem(env, networkGateway, namespace) {
  const url = env.STORAGE_GATEWAY_URL;
  if (typeof url !== "string" || url.trim() === "") {
    return "STORAGE_GATEWAY_URL is not in the environment: run it with the target's function secrets in the environment (its secrets file or vault)";
  }
  const want = namespaceGatewayOf(networkGateway, namespace);
  if (url.trim().replace(/\/+$/, "") !== want) {
    return `the environment's STORAGE_GATEWAY_URL is not the gateway of ${namespace} on this network (${want}): the seed is another namespace's (the secrets named are the wrong environment's)`;
  }
  return null;
}

/**
 * Why the CLI's network (`network current --json`) is no longer the gateway a
 * run was checked at, or null: the network NAME alone can be pointed at another
 * gateway between the check and a write (recheckTarget).
 */
function gatewayMovedProblem(networkJson, target) {
  const now = currentNetwork(networkJson).gateway;
  if (now !== target.networkGateway) {
    return `the CLI's network "${target.network}" now points at ${now}, not ${target.networkGateway} as at the start`;
  }
  return null;
}

/** What a namespace is called: it becomes part of a host name. */
const NAMESPACE_NAME = /^[a-z0-9][a-z0-9-]*$/;

/** A namespace's own gateway, by Orama's rule `ns-<namespace>.<base domain>`
 *  (core/pkg/gateway core_registry_guard.go), the base domain being the
 *  network's gateway host. */
function namespaceGatewayOf(networkGateway, namespace) {
  if (!NAMESPACE_NAME.test(namespace)) throw new Error("the namespace is not a valid name");
  if (new URL(networkGateway).protocol !== "https:") throw new Error("the gateway is not https");
  return `https://ns-${namespace}.${new URL(networkGateway).host}`;
}

/**
 * Variables that send every `orama …` call to another gateway, whatever the
 * network says (core/pkg/auth credentials.go gatewayEnvVars). With one of them
 * set, the names prove nothing.
 */
const CLI_OVERRIDES = ["ORAMA_API_URL", "ORAMA_GATEWAY_URL", "ORAMA_GATEWAY"];

/** The namespace's admin key, the one credential these tools act with (the
 *  key Orama issues for deploys, secrets, migrate and triggers). */
const ADMIN_KEY = /^orama_sk_[0-9A-Za-z]+_[0-9A-Za-z]+$/;

/** Roles that may deploy, set secrets, migrate and register triggers. */
const ADMIN_ROLES = new Set(["owner", "admin"]);

/**
 * Why the CLI cannot be trusted to act on `want` ({ network, namespace }), or
 * null. `seen` is the CLI's own answers: `network current --json` and
 * `auth whoami`. The credential is the namespace's admin key in ORAMA_TOKEN —
 * put there by the operator's vault for this one process, never stored on the
 * machine — and never a wallet session: `auth status` reads only what is
 * stored, so it cannot vouch for what the CLI really sends.
 */
function cliTargetProblem(seen, want, processEnv) {
  const set = CLI_OVERRIDES.filter(k => processEnv[k] !== undefined && processEnv[k] !== "");
  if (set.length > 0) return `${set.join(", ")} set: the CLI would talk to another gateway`;
  const key = (processEnv.ORAMA_TOKEN ?? "").trim();
  if (!key) {
    return `no admin key: run it with the namespace's admin key as ORAMA_TOKEN, from your vault for this one process (docs/run-your-own.md)`;
  }
  // Not a runtime key (it cannot deploy, and is the one the app ships), not a
  // token (a user's session, or one that expires half-way through a run).
  if (!ADMIN_KEY.test(key)) return "ORAMA_TOKEN is not an admin key (orama_sk_…)";
  const network = currentNetwork(seen.network);
  if (network.name !== want.network) {
    return `the CLI points at network "${network.name}", not "${want.network}" (orama network use ${want.network})`;
  }
  const who = whoami(seen.auth);
  if (!who.authenticated) return `the gateway of "${want.network}" does not take this admin key`;
  if (who.namespace !== want.namespace) {
    return `the admin key is for namespace "${who.namespace}", not "${want.namespace}"`;
  }
  if (!ADMIN_ROLES.has(who.role)) {
    return `the admin key holds ${who.role ? `the role "${who.role}"` : "no role"} in "${want.namespace}", not admin`;
  }
  return null;
}

/** A function as the gateway describes it (core serverless Function, JSON) →
 *  what is deployed for it. */
function deployedOf(j) {
  return {
    name: j.name,
    namespace: j.namespace,
    status: j.status,
    cid: j.wasm_cid,
    // The hash of the WASM it runs, as built. Absent until the gateway names
    // one: Orama 0.3 seals a blob before IPFS, so wasm_cid is the ciphertext's
    // and no local build reproduces it. null, never "" — "not named" is not a
    // hash that differs.
    wasmSha256: typeof j.wasm_sha256 === "string" ? j.wasm_sha256 : null,
    internal: j.is_internal,
    public: j.is_public,
    memory: j.memory_limit_mb,
    timeout: j.timeout_seconds,
    retryCount: j.retry_count,
    retryDelay: j.retry_delay_seconds,
    invocableBy: deployedInvocableBy(j.invocable_by),
    openToPendingDevices: deployedOpenToPendingDevices(j.open_to_pending_devices),
    wsAuth: deployedWsAuth(j.ws_auth),
    invocationLog: deployedInvocationLog(j.invocation_log),
    invocationLogRetentionDays: deployedRetention(j.invocation_log_retention_days),
  };
}

/**
 * What a deployed function's invocation records keep (`invocation_log`): the row leaves it out when none was set, so
 * absent is "" (the gateway's default, minimal for 7 days — a row deployed
 * before the repo stated its mode, a finding). Anything but the three values is
 * an answer this does not know: an error, never read as unset.
 */
function deployedInvocationLog(value) {
  if (value === undefined) return "";
  if (!["off", "minimal", "full"].includes(value)) {
    throw new Error(`could not read invocation_log: ${shapeOf(value)}, not off, minimal or full`);
  }
  return value;
}

/** `invocation_log_retention_days`: absent is 0 (the engine's own), else 1 to 90. */
function deployedRetention(value) {
  if (value === undefined) return 0;
  if (!Number.isInteger(value) || value < 1 || value > 90) {
    throw new Error(`could not read invocation_log_retention_days: ${shapeOf(value)}, not 1 to 90`);
  }
  return value;
}

const ROW_FIELDS = {
  name: "string",
  namespace: "string",
  status: "string",
  wasm_cid: "string",
  version: "integer",
  is_internal: "boolean",
  is_public: "boolean",
  memory_limit_mb: "integer",
  timeout_seconds: "integer",
  retry_count: "integer",
  retry_delay_seconds: "integer",
};

/** Whether `value` is of the type a row field is read as. */
const isOfType = (value, type) =>
  type === "integer" ? Number.isInteger(value) : typeof value === type;

/**
 * One version row of `GET /v1/functions?all=true` (core serverless Function),
 * refused when a field it is judged by is missing or of another type. The
 * hash is null or a string and always there (`wasm_sha256`, no omitempty);
 * `invocable_by` and `open_to_pending_devices` are left out when empty (never
 * null), and are read by deployedInvocableBy / deployedOpenToPendingDevices.
 * Every row names `namespace`, the one asked for.
 */
function checkedRow(j, index, namespace) {
  if (shapeOf(j) !== "object")
    throw new Error(`function row ${index} is ${shapeOf(j)}, not an object`);
  for (const [field, type] of Object.entries(ROW_FIELDS)) {
    if (!isOfType(j[field], type) || j[field] === "") {
      throw new Error(`function row ${index}: ${field} is ${shapeOf(j[field])}, not ${type}`);
    }
  }
  if (j.wasm_sha256 !== null && typeof j.wasm_sha256 !== "string") {
    throw new Error(
      `function row ${index}: wasm_sha256 is ${shapeOf(j.wasm_sha256)}, not null or a string`,
    );
  }
  // Every row, whatever its status: an answer about another namespace is not
  // evidence about this one.
  if (j.namespace !== namespace) {
    throw new Error(`function row ${index} is of a namespace other than ${namespace}`);
  }
  return j;
}

/**
 * `GET /v1/functions?all=true` → what the guard judges from: every version row
 * the namespace holds, whatever its status, until Orama purges it.
 *
 *   listed:   [{ name, version, status }] — the newest ACTIVE row of each name
 *             (what `function list` shows)
 *   held:     { [name]: [{ version, cid, status }] } — every row of the name,
 *             newest version first, for a name the repo no longer has too
 *   deployed: { [name]: deployedOf(row) } — for each listed name, its active row
 */
function parseFunctionRows(answer, namespace) {
  const functions = answer?.functions;
  if (!Array.isArray(functions)) {
    throw new Error(`the function rows are ${shapeOf(functions)}, not an array under "functions"`);
  }
  if (answer.count !== functions.length) {
    throw new Error(
      `the function rows say a count of ${shapeOf(answer.count)}, ${functions.length} came`,
    );
  }
  const held = {};
  const newestActive = {};
  functions
    .map((j, i) => checkedRow(j, i, namespace))
    .forEach(row => {
      (held[row.name] ??= []).push({
        version: String(row.version),
        cid: row.wasm_cid,
        status: row.status,
      });
      const best = newestActive[row.name];
      if (row.status === "active" && (!best || row.version > best.version)) {
        newestActive[row.name] = row;
      }
    });
  for (const rows of Object.values(held))
    rows.sort((a, b) => Number(b.version) - Number(a.version));
  const names = Object.keys(newestActive).sort();
  return {
    listed: names.map(name => ({
      name,
      version: String(newestActive[name].version),
      status: "active",
    })),
    held,
    deployed: Object.fromEntries(names.map(name => [name, deployedOf(newestActive[name])])),
  };
}

/**
 * `GET /v1/functions/{name}/triggers` (core trigger_handler.go
 * HandleListTriggers) → [{ id, kind, what, enabled }]. A pubsub trigger names
 * its `topic`, a cron one its `cron_expression`; a kind this does not know is
 * an error, never read as one of the two.
 */
function parseTriggerRows(answer) {
  const rows = answer?.triggers;
  if (!Array.isArray(rows) || answer.count !== rows.length) {
    throw new Error(`could not read triggers: ${shapeOf(rows)}, count ${shapeOf(answer?.count)}`);
  }
  return rows.map((t, i) => {
    const what =
      t?.kind === "cron" ? t.cron_expression : t?.kind === "pubsub" ? t.topic : undefined;
    if (
      typeof t?.id !== "string" ||
      typeof t.enabled !== "boolean" ||
      typeof what !== "string" ||
      what === ""
    ) {
      throw new Error(`could not read trigger ${i}: ${shapeOf(t)} of kind ${shapeOf(t?.kind)}`);
    }
    return { id: t.id, kind: t.kind, what, enabled: t.enabled };
  });
}

/**
 * Whether a deployed function is open to a pending device (`open_to_pending_devices`): the gateway's row leaves the field out when it is
 * closed, so absent is false. Anything else than a boolean is an answer this
 * does not know — an error, never read as "closed" (which would call an open
 * function closed, or the other way about).
 */
function deployedOpenToPendingDevices(value) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    throw new Error(`could not read open_to_pending_devices: ${shapeOf(value)}, not a boolean`);
  }
  return value;
}

/**
 * The parents a deployed function names (`invocable_by`):
 * the gateway's row leaves the field out when the function admits any caller, so
 * absent is the empty list. Anything else than a list of names is an answer
 * this does not know — an error, never read as "no parents".
 */
function deployedInvocableBy(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(n => typeof n !== "string")) {
    throw new Error(`could not read invocable_by: ${shapeOf(value)}, not a list of names`);
  }
  return value;
}

/**
 * How a deployed function's WebSocket may be opened (`ws_auth`): the gateway's row leaves it out for a credential-only socket, so
 * absent is "". "capability" is the one other value Orama accepts
 * (ValidateWSAuth); anything else is an answer this does not know — an error,
 * never read as "credential only" (a router that stopped taking doors would
 * read as matching a yaml that dropped the line).
 */
function deployedWsAuth(value) {
  if (value === undefined) return "";
  if (value !== "capability") {
    throw new Error(`could not read ws_auth: ${shapeOf(value)}, not "capability"`);
  }
  return value;
}

/** A trigger as the manifest writes it: `cron:<schedule>` or `pubsub:<topic>`.
 *  A disabled one is named so: it fires nothing. */
function triggerKey(t) {
  return `${t.kind}:${t.what}${t.enabled ? "" : " (disabled)"}`;
}

/**
 * What a function.yaml asks to be deployed as. An unset field is what the
 * gateway stores for it today (checked against a namespace): a change of
 * default shows up as a finding, not as silence.
 */
function readConfig(yaml) {
  const top = key => yaml.match(new RegExp(`^${key}:\\s*(\\S+)`, "m"))?.[1];
  // `count` and `delay` are read inside the `retry:` block only, never from
  // another block that happens to use the same key.
  const retry = yaml.match(/^retry:[^\n]*\n((?:[ \t]+[^\n]*\n?)*)/m)?.[1] ?? "";
  const nested = key => retry.match(new RegExp(`^\\s+${key}:\\s*(\\S+)`, "m"))?.[1];
  const int = (v, d) => (v === undefined ? d : Number(v));
  return {
    internal: top("internal") === "true",
    public: top("public") === "true",
    memory: int(top("memory"), 64),
    timeout: int(top("timeout"), 30),
    retryCount: int(nested("count"), 0),
    retryDelay: int(nested("delay"), 5),
    invocableBy: yamlInvocableBy(yaml),
    openToPendingDevices: top("open_to_pending_devices") === "true",
    wsAuth: yamlWsAuth(top("ws_auth")),
    invocationLog: top("invocation_log") ?? "",
    invocationLogRetentionDays: int(top("invocation_log_retention_days"), 0),
  };
}

/** A function.yaml's `ws_auth`: absent is "", "capability" the one value Orama
 *  takes; any other is refused here, as Orama refuses the deploy. */
function yamlWsAuth(value) {
  if (value === undefined) return "";
  if (value !== "capability")
    throw new Error(`ws_auth must be capability or absent, got: ${value}`);
  return value;
}

/** The one spelling of `invocable_by` this repo's function.yaml files use. */
const INVOCABLE_BY_FLOW = /^\[\s*([A-Za-z][\w-]*(?:\s*,\s*[A-Za-z][\w-]*)*)?\s*\]\s*(?:#.*)?$/;

/**
 * The parents a function.yaml names: `invocable_by: [rpc-router]`, none when
 * the key is absent. Only the one-line list is read; another spelling (a block
 * list, a bare name) is an error, because a reader that took it for "no
 * parents" would call a restricted function open.
 */
function yamlInvocableBy(yaml) {
  const m = /^invocable_by:[ \t]*(.*)$/m.exec(yaml);
  if (!m) return [];
  const list = INVOCABLE_BY_FLOW.exec(m[1].trim());
  if (!list) {
    throw new Error(`invocable_by must be a one-line list like [rpc-router], got: ${m[1]}`);
  }
  return list[1] ? list[1].split(",").map(n => n.trim()) : [];
}

/** The repo's functions: every `serverless/<name>/function.yaml`. */
function readRepo(root) {
  const serverless = join(root, "serverless");
  const repo = {};
  for (const name of readdirSync(serverless).sort()) {
    const yaml = join(serverless, name, "function.yaml");
    if (existsSync(yaml)) repo[name] = readConfig(readFileSync(yaml, "utf8"));
  }
  return repo;
}

/** A deployed name that says what it is for, and it is not for a user. */
const FORBIDDEN_NAME =
  /(^|-)(dev|diag|diagnostics?|debug|probe\d*|tests?|testing|tmp|scratch)(-|$)/;
const MANIFEST_ENTRY = /^(cron:\S+( \S+){4,5}|pubsub:\S+)$/;
const CONFIG_FIELDS = [
  "internal",
  "public",
  "memory",
  "timeout",
  "retryCount",
  "retryDelay",
  "invocableBy",
  "openToPendingDevices",
  "wsAuth",
  "invocationLog",
  "invocationLogRetentionDays",
];

/** A config field as the files and findings spell it. */
const FIELD_LABEL = {
  invocableBy: "invocable_by",
  openToPendingDevices: "open_to_pending_devices",
  wsAuth: "ws_auth",
  invocationLog: "invocation_log",
  invocationLogRetentionDays: "invocation_log_retention_days",
};
const labelOf = f => FIELD_LABEL[f] ?? f;

/** Whether a deployed field is not what function.yaml says. The parents are
 *  a set: the gateway matches by membership, so their order is not a setting. */
function fieldDiffers(f, got, want) {
  if (f === "invocableBy")
    return JSON.stringify([...got].sort()) !== JSON.stringify([...want].sort());
  return got !== want;
}

const showField = v => (Array.isArray(v) ? `[${v.join(",")}]` : v);

/**
 * What the repo promises, judged on its own: the manifest names only functions
 * of this repo, in the form the CLI takes, and only functions no client can
 * call — a trigger target is run by the namespace, not by a user.
 *
 * repo: { [name]: config }   manifest: { [name]: string[] }
 */
function judgeRepo({ repo, manifest }) {
  const findings = [];
  for (const [name, entries] of Object.entries(manifest)) {
    if (!repo[name]) {
      findings.push(`${name}: in triggers.json but no function of this repo`);
      continue;
    }
    if (!repo[name].internal) findings.push(`${name}: has a trigger but is not internal: true`);
    for (const e of entries) {
      if (!MANIFEST_ENTRY.test(e))
        findings.push(`${name}: "${e}" is not cron:<schedule> or pubsub:<topic>`);
    }
    if (new Set(entries).size !== entries.length)
      findings.push(`${name}: a trigger is listed twice`);
  }
  return findings;
}

/** The one function every client call goes through (serverless/rpc-router). */
const ROUTER = "rpc-router";

/**
 * serverless/direct-invocable.json: the functions a client, or a service of
 * ours, calls over the gateway's own routes instead of through the router —
 * each with the reason, which is the only comment a JSON file can hold.
 * { [name]: reason }
 */
function readDirect(root) {
  return JSON.parse(readFileSync(join(root, "serverless", "direct-invocable.json"), "utf8"));
}

/**
 * The development-only functions: the ones that exist on ONE namespace, the
 * development one, and on no other — a self-grant for testing (the tier
 * switch) is safe only where it cannot reach a real account, so its one line of
 * defence is that it is never deployed anywhere else.
 *
 * WHICH functions is the code's: serverless/development-only.json,
 * `{ functions: { [name]: reason } }`, so no deployment can drop one from the
 * list. WHERE they may exist is the deployment's: the config overlay's
 * development-only.json (scripts/deployment-config.cjs), `{ namespace }`, a
 * network-qualified id (`<network>/<namespace>`) or null (none: they exist
 * nowhere). The same namespace NAME can be on two networks, one the development
 * app's and one the production app's, so a name alone would let the self-grant
 * reach production: a bare name is refused. A named id must be the one the
 * overlay's .env.dev talks to and not the one its .env.prod talks to, or the
 * read is refused: deploy and guard alike.
 * → { namespace, functions: { [name]: reason } }
 */
function readDevelopmentOnly(root, env = process.env) {
  const { functions, ...rest } = JSON.parse(
    readFileSync(join(root, "serverless", "development-only.json"), "utf8"),
  );
  if (Object.keys(rest).length > 0) {
    throw new Error(
      `serverless/development-only.json names ${Object.keys(rest).join(", ")}: it lists functions only; the namespace is the config overlay's`,
    );
  }
  const where = deployment.readConfigJson("developmentOnly", env);
  if (where === null || typeof where !== "object" || Array.isArray(where)) {
    throw new Error("development-only.json (the config overlay) is not an object");
  }
  const extra = Object.keys(where).filter(k => k !== "namespace");
  if (extra.length > 0 || !Object.hasOwn(where, "namespace")) {
    throw new Error(
      'development-only.json (the config overlay) must be exactly { "namespace": "<network>/<namespace>" | null }',
    );
  }
  const ns = where.namespace;
  if (ns !== null) {
    if (typeof ns !== "string" || !oramaNetwork.isNamespaceId(ns)) {
      throw new Error(
        `development-only.json (the config overlay) names ${JSON.stringify(ns)}, not a <network>/<namespace> id`,
      );
    }
    // One value nobody else holds would be a self-grant's only home: it must be
    // on the development variant's network (networks.json), the namespace of a
    // development deployment of deployments.json (which every overlay that
    // deploys holds), never a production deployment's, and — when the overlay
    // holds the env files — the one .env.dev talks to and not .env.prod's.
    const devNetwork = oramaNetwork.networkTable(env).variants.development;
    if (ns.split("/")[0] !== devNetwork) {
      throw new Error(
        `development-only.json names ${ns}, not on the development variant's network ${devNetwork} (networks.json)`,
      );
    }
    // Required lazily: deployment-args reads this module's neighbours only.
    const { readDeployments } = require("./deployment-args.cjs");
    const all = Object.values(readDeployments(env).deployments);
    if (all.some(d => d.variant === "production" && d.namespaceId === ns)) {
      throw new Error(
        `development-only.json names ${ns}, a production deployment's namespace (deployments.json)`,
      );
    }
    if (!all.some(d => d.variant === "development" && d.namespaceId === ns)) {
      throw new Error(
        `development-only.json names ${ns}, which no development deployment of deployments.json names`,
      );
    }
    const idOf = variant => {
      const t = deployment.envTarget(variant, env);
      return t === undefined
        ? undefined
        : oramaNetwork.namespaceIdOfGateway(t.gateway, t.namespace);
    };
    const dev = idOf("development");
    if (dev !== undefined && dev !== ns) {
      throw new Error(
        `development-only.json names ${ns}, the development app talks to ${dev} (.env.dev)`,
      );
    }
    if (idOf("production") === ns) {
      throw new Error(
        `development-only.json names ${ns}, the production app's namespace (.env.prod)`,
      );
    }
  }
  return { namespace: ns, functions };
}

/** The list itself: a namespace or null, each function one of this repo, each with its reason. */
function judgeDevelopmentOnly({ repo, developmentOnly }) {
  const findings = [];
  const ns = developmentOnly?.namespace;
  if (ns !== null && (typeof ns !== "string" || ns === "")) {
    findings.push(
      "development-only.json: names no namespace (a <network>/<namespace>, or null for none)",
    );
  } else if (ns !== null && !oramaNetwork.isNamespaceId(ns)) {
    findings.push(
      `development-only.json: its namespace ${JSON.stringify(ns)} is not <network>/<namespace>`,
    );
  }
  if (typeof developmentOnly?.functions !== "object" || developmentOnly.functions === null) {
    findings.push("development-only.json: lists no functions object");
    return findings;
  }
  for (const [name, reason] of Object.entries(developmentOnly.functions)) {
    if (!repo[name])
      findings.push(`${name}: in development-only.json but no function of this repo`);
    if (typeof reason !== "string" || reason.trim() === "")
      findings.push(`${name}: in development-only.json with no reason`);
  }
  return findings.sort();
}

/** Where the development-only functions may exist, said in a finding. */
function developmentHome(developmentOnly) {
  return developmentOnly.namespace === null ? "no namespace" : developmentOnly.namespace;
}

/**
 * The development-only functions that must not exist on the namespace
 * `namespaceId` (`<network>/<namespace>`, `targetNamespaceId`): none on their
 * own. Judged by network AND namespace: a bare name is refused, never compared,
 * since one name can be both the development namespace and the production one.
 */
function developmentOnlyOff({ developmentOnly, namespaceId }) {
  const ids = [["the target", namespaceId]];
  if (developmentOnly?.namespace !== null) {
    ids.push(["development-only.json", developmentOnly?.namespace]);
  }
  for (const [what, id] of ids) {
    if (typeof id !== "string" || !oramaNetwork.isNamespaceId(id)) {
      throw new Error(`${what} names ${JSON.stringify(id)}, not a <network>/<namespace> id`);
    }
  }
  if (developmentOnly.namespace !== null && namespaceId === developmentOnly.namespace) return [];
  return Object.keys(developmentOnly.functions).sort();
}

/**
 * What a deploy to `namespaceId` (`<network>/<namespace>`) sends of `names`
 * (deploy-all-functions, one function by hand included): on the development
 * namespace, everything; on any other, the development-only functions are left
 * out of a bulk deploy, and a deploy that names one (`only`, i.e. --only) is
 * refused whole.
 *
 * names: the function dirs the deploy would send   only: Set | null
 */
function planDevelopmentOnlyDeploy({ developmentOnly, namespaceId, names, only }) {
  const off = new Set(developmentOnlyOff({ developmentOnly, namespaceId }));
  return {
    names: names.filter(n => !off.has(n)),
    leftOut: names.filter(n => off.has(n)),
    refused: only ? [...only].filter(n => off.has(n)).sort() : [],
  };
}

/**
 * Who may call each function (`invocable_by`), judged on the
 * repo alone. A client that names a handler directly skips what the router
 * checks (the device, the session, the app build), so every handler a client
 * reaches through the router says so — `invocable_by: [rpc-router]` — and the
 * few that are called directly are named, with their reason, in
 * serverless/direct-invocable.json. A function that is neither is a finding.
 *
 * repo: { [name]: config }   direct: { [name]: reason }
 */
function judgeInvocation({ repo, direct }) {
  const findings = [];
  const viaRouter = showField([ROUTER]);
  for (const [name, reason] of Object.entries(direct)) {
    if (!repo[name])
      findings.push(`${name}: in direct-invocable.json but no function of this repo`);
    else if (repo[name].internal)
      findings.push(`${name}: in direct-invocable.json but internal: true, which no client calls`);
    else if (name === ROUTER) findings.push(`${name}: the router is not a handler behind itself`);
    if (typeof reason !== "string" || reason.trim() === "")
      findings.push(`${name}: in direct-invocable.json with no reason`);
  }
  for (const [name, config] of Object.entries(repo)) {
    const parents = showField(config.invocableBy);
    if (config.internal || name === ROUTER) {
      // Orama refuses the deploy: an internal function already refuses every
      // caller but an admin, and the router is opened by clients over its socket.
      if (config.invocableBy.length > 0)
        findings.push(`${name}: invocable_by ${parents}, which Orama refuses on this function`);
    } else if (name in direct) {
      if (config.invocableBy.length > 0)
        findings.push(
          `${name}: called directly (direct-invocable.json) yet invocable_by ${parents}`,
        );
    } else if (parents !== viaRouter) {
      findings.push(
        `${name}: not internal and not in direct-invocable.json, so function.yaml needs ` +
          `invocable_by: [${ROUTER}] (has ${parents})`,
      );
    }
  }
  return findings.sort();
}

/**
 * The order a deploy sends functions in: the ones another names in
 * `invocable_by` first. Orama refuses a deploy whose parent is not a deployed
 * function of the namespace, so on a fresh namespace the router goes before
 * the handlers behind it; the rest keep their alphabetical order.
 *
 * names: sorted function names   repo: { [name]: config }
 */
function deployOrder(names, repo) {
  const parents = new Set(names.flatMap(n => repo[n]?.invocableBy ?? []));
  return [...names.filter(n => parents.has(n)), ...names.filter(n => !parents.has(n))];
}

/**
 * One function's triggers against the manifest. Each difference is
 * its own finding with its own name, because they are different facts: a
 * trigger the manifest lists and the namespace lacks is a job that stopped
 * running (a redeploy drops them, and every invocation still logs SUCCESS), and
 * a trigger the namespace holds and the manifest does not list is one nobody
 * asked for. A disabled trigger is both: it fires nothing, and it is not the
 * one listed.
 */
function judgeTriggers(name, live, wanted) {
  const left = new Map();
  for (const key of live.map(triggerKey)) left.set(key, (left.get(key) ?? 0) + 1);
  const findings = [];
  for (const key of [...wanted].sort()) {
    const n = left.get(key) ?? 0;
    if (n === 0) {
      findings.push(
        `${name}: trigger ${key} is MISSING — it does not run (a redeploy drops a function's triggers; pnpm deploy:triggers --network <network> --namespace <namespace> --only ${name})`,
      );
    } else left.set(key, n - 1);
  }
  for (const [key, n] of [...left.entries()].sort()) {
    for (let i = 0; i < n; i++) {
      findings.push(
        `${name}: trigger ${key} is held, and serverless/triggers.json does not list it`,
      );
    }
  }
  return findings;
}

/** What a held row of this status can still do (core registry.go Get, SetEnabled):
 *  only an active row answers name@N; enabling a function turns every inactive
 *  row of it active; a superseded one is a rollback target; a deleted one is neither. */
function heldNote(status) {
  if (status === "inactive") return "a disabled version: enabling the function would run it again";
  if (status === "deleted") return "deleted, not invocable; kept until Orama purges it";
  if (status === "superseded")
    return "a rollback target, not invocable; kept until Orama purges it";
  return "a state this guard does not know: it may run";
}

/** A judged input the gatherer must have read for this name: absent is an error, never none. */
function needed(map, name, what) {
  if (!Object.hasOwn(map, name)) throw new Error(`${name}: no ${what} was read`);
  return map[name];
}

/**
 * Whether a Go file's build constraint leaves it out of a WASM build
 * (GOOS=wasip1): a `//go:build` line before the package clause that holds
 * only under `!wasip1`. Read narrowly — a constraint this cannot read whole is
 * taken as building in, so a change to it is never missed.
 */
function leavesWasmOut(source) {
  for (const line of source.split("\n")) {
    const t = line.trim();
    if (t.startsWith("package ")) return false;
    const m = /^\/\/go:build\s+(.+)$/.exec(t);
    if (m) return m[1].trim() === "!wasip1";
  }
  return false;
}

/**
 * The namespace's rooms admit only whom its functions admitted (Orama 0.3.8,
 * serverless/webrtc-policy.json): off, a person removed from a Space — or never
 * in one — joins its room with any session of the namespace.
 */
function judgeWebrtc(webrtc) {
  if (webrtc.held?.require_admission === webrtc.wanted.require_admission) return [];
  return [
    `webrtc: the namespace's rooms hold require_admission=${webrtc.held?.require_admission}, ` +
      `serverless/webrtc-policy.json says ${webrtc.wanted.require_admission} (scripts/webrtc-policy.mjs)`,
  ];
}

/**
 * The secrets by name, never by value: every one a function reads is held, and
 * nothing is held that no function reads (a removed function's key, a typo of
 * one that is missing). A missing one is otherwise found by a device, as a
 * SERVER_ERROR from whatever needed it. An OPTIONAL one (secrets-catalog.cjs: a
 * third party's credential) may be absent: that is its feature not configured,
 * which secrets-sync says when it runs, not a difference from the repo.
 */
function judgeSecrets(secrets) {
  // Never defaulted: a guard given no optional list would read every one as missing.
  if (!Array.isArray(secrets.optional)) throw new Error("judgeSecrets: no optional list given");
  return [
    ...secrets.read
      .filter(name => !secrets.held.includes(name) && !secrets.optional.includes(name))
      .map(name => `${name}: a function reads this secret, the namespace does not hold it`),
    ...secrets.held
      .filter(name => !secrets.read.includes(name))
      .map(name => `${name}: a secret the namespace holds, read by no function`),
  ];
}

/**
 * Which functions are deployed against which the repo has: a listed function
 * the repo lacks, a dev/diag/probe name, a development-only function off its
 * namespace, a function of the repo not deployed. On the development namespace
 * a development-only function is held to the repo like any other; on every
 * other one it must not exist at all.
 */
function judgeDeployedNames({ namespaceId, repo, listed, developmentOnly }) {
  const findings = [];
  const offHere = new Set(developmentOnlyOff({ developmentOnly, namespaceId }));
  const names = new Set(listed.map(d => d.name));
  for (const d of listed) {
    if (!repo[d.name]) findings.push(`${d.name}: deployed, but no function of this repo`);
    if (FORBIDDEN_NAME.test(d.name)) findings.push(`${d.name}: a dev/diag/probe name is deployed`);
    if (offHere.has(d.name))
      findings.push(
        `${d.name}: development-only function deployed on ${namespaceId} (development-only.json: only on ${developmentHome(developmentOnly)})`,
      );
  }
  for (const name of Object.keys(repo)) {
    // Absent is what a development-only function must be off the development namespace.
    if (!names.has(name) && !offHere.has(name))
      findings.push(`${name}: a function of this repo is not deployed`);
  }
  return findings;
}

/**
 * A row the list does not show is still a row: the gateway answers
 * `name@<version>` from any row it holds. Rows of a name
 * that is not listed as active are named by what each can still do.
 */
function judgeHiddenRows({ repo, listed, held }) {
  const findings = [];
  const names = new Set(listed.map(d => d.name));
  for (const [name, rows] of Object.entries(held)) {
    if (names.has(name)) continue;
    const why = repo[name] ? "not listed as active" : "though the repo no longer has it";
    for (const r of rows) {
      findings.push(`${name}@${r.version}: held (${r.status}) ${why} — ${heldNote(r.status)}`);
    }
  }
  return findings;
}

/**
 * One listed function's version rows. Orama 0.3 keeps what a deploy replaced as
 * `superseded` — a rollback target, never invoked, not even at name@N (core
 * serverless/types.go FunctionStatusSuperseded) — and a deleted version as
 * `deleted`, which is neither invoked, enabled nor rolled back to. Any other
 * row besides the active one could run again (an inactive one is enabled), so
 * it is named; and exactly one row is active.
 */
function judgeVersions(name, rows) {
  const findings = rows
    .filter(r => !["active", "superseded", "deleted"].includes(r.status))
    .map(
      r =>
        `${name}@${r.version}: held (${r.status}) beside the active version — ${heldNote(r.status)}`,
    );
  const active = rows.filter(v => v.status === "active");
  if (active.length !== 1) findings.push(`${name}: ${active.length} active versions, want 1`);
  return findings;
}

/** One deployed function's settings against its function.yaml. */
function judgeSettings(name, got, config) {
  return CONFIG_FIELDS.filter(f => fieldDiffers(f, got[f], config[f])).map(
    f =>
      `${name}: deployed ${labelOf(f)}=${showField(got[f])}, function.yaml says ${showField(config[f])}`,
  );
}

/** One function's build against what runs: its source, its hash, whether it is built at all. */
function judgeBuild(name, b, runs) {
  if (!b || b.missing) return [`${name}: no local build to compare`];
  if (b.stale) {
    // Both facts: the source moved, and whether what runs is even that build.
    const what =
      runs === null
        ? "what runs is not compared"
        : runs === b.sha256
          ? "deployed = that build"
          : `deployed ${runs} is not that build either`;
    return [`${name}: its source changed after the local build (${what})`];
  }
  // null: the gateway names no hash, so what runs is not compared — said apart
  // by uncomparedBuilds, never read as a match or as a difference.
  if (runs !== null && b.sha256 !== runs) {
    return [`${name}: deployed sha256 ${runs}, built here ${b.sha256}`];
  }
  return [];
}

/** One change to the shared package is one fact, not one per function. */
function judgeSharedBuild(sharedStale) {
  if (!sharedStale || sharedStale.length === 0) return [];
  const some = sharedStale.slice(0, 5).join(", ") + (sharedStale.length > 5 ? ", …" : "");
  return [
    `oramahost: changed after the local build of ${sharedStale.length} function(s) — rebuild them before comparing (${some})`,
  ];
}

/** Every listed function: its rows, settings, triggers and, with --builds, its build. */
function judgeListed({ repo, manifest, listed, held, deployed, triggers, built }) {
  const findings = [];
  for (const { name } of listed) {
    findings.push(...judgeVersions(name, needed(held, name, "version rows")));
    const got = needed(deployed, name, "deployed record");
    if (repo[name]) findings.push(...judgeSettings(name, got, repo[name]));
    findings.push(...judgeTriggers(name, needed(triggers, name, "triggers"), manifest[name] ?? []));
    if (built && repo[name]) findings.push(...judgeBuild(name, built[name], got.wasmSha256));
  }
  return findings;
}

/**
 * The namespace against the repo.
 *
 * namespace: the namespace the CLI was checked to be signed in to
 * namespaceId: its `<network>/<namespace>` (targetNamespaceId), what the
 *           development-only manifest is judged by
 * listed:   [{ name, status }] — the active rows (parseFunctionRows)
 * held:     { [name]: [{ version, cid, status }] } — every row the namespace
 *           holds, of any name, whatever its status (parseFunctionRows)
 * deployed: { [name]: deployedOf(...) } — for every listed name
 * triggers: { [name]: [{ kind, what, enabled }] }
 * built:    { [name]: { sha256, stale } | { missing: true } } — only with
 *           --builds; `stale` = the function's own source changed after it
 *           was built
 * sharedStale: names whose build predates a change to the shared package
 */
function judgeNamespace(input) {
  // Never defaulted: a guard that judged no development-only list would read a
  // self-grant on a production namespace as a function like any other.
  if (!input.developmentOnly) throw new Error("judgeNamespace: no development-only manifest given");
  // Nor the target's id: judged by the name alone, a production namespace of the
  // same name would read as the development namespace.
  if (!input.namespaceId)
    throw new Error("judgeNamespace: no namespaceId (<network>/<namespace>) given");
  const { repo, manifest, developmentOnly, webrtc, secrets, sharedStale } = input;
  return [
    ...judgeRepo({ repo, manifest }),
    ...judgeDevelopmentOnly({ repo, developmentOnly }),
    ...judgeWebrtc(webrtc),
    ...judgeSecrets(secrets),
    ...judgeDeployedNames(input),
    ...judgeHiddenRows(input),
    ...judgeListed(input),
    ...judgeSharedBuild(sharedStale),
  ].sort();
}

/**
 * Why `name` is deployed by a deploy that sends only what changed
 * (deploy-all-functions), or null when what runs is already this build with
 * these settings. A function the namespace does not hold, one whose hash the
 * gateway does not name (nothing to compare — sent, never assumed equal), a
 * build whose SHA-256 differs from what runs, and settings function.yaml
 * changed are each a reason, by name.
 */
function deployReason({ sha256, config, deployed }) {
  if (!deployed) return "not deployed";
  if (deployed.status !== "active") return `deployed ${deployed.status}, not active`;
  if (deployed.wasmSha256 === null) return "the gateway names no hash of what runs";
  if (deployed.wasmSha256 !== sha256) return "the build differs from what runs";
  const changed = CONFIG_FIELDS.filter(f => fieldDiffers(f, deployed[f], config[f]));
  if (changed.length > 0) return `function.yaml changed ${changed.map(labelOf).join(", ")}`;
  return null;
}

/**
 * The functions whose build was not compared: built here, deployed, and the
 * gateway names no hash of the WASM it runs. Its own fact — the run says it
 * apart from "compared, equal" and from a difference.
 */
function uncomparedBuilds({ repo, deployed, built }) {
  if (!built) return [];
  return Object.keys(deployed)
    .filter(n => repo[n] && built[n] && !built[n].missing && deployed[n].wasmSha256 === null)
    .sort();
}

/**
 * What to change on a namespace so its triggers are the manifest's: add what
 * is missing, delete what is not listed (a disabled trigger, a duplicate, one
 * nobody asked for). Only for deployed functions — a trigger needs its function.
 */
function planTriggers({ manifest, deployed, triggers }) {
  const add = [];
  const remove = [];
  for (const name of deployed) {
    const want = new Set(manifest[name] ?? []);
    const kept = new Set();
    for (const t of triggers[name] ?? []) {
      const key = triggerKey(t);
      if (want.has(key) && !kept.has(key)) kept.add(key);
      else remove.push({ name, id: t.id, key });
    }
    for (const key of want) if (!kept.has(key)) add.push({ name, key });
  }
  return { add, remove };
}

module.exports = {
  ADMIN_KEY,
  leavesWasmOut,
  CLI_OVERRIDES,
  FORBIDDEN_NAME,
  targetArgs,
  currentNetwork,
  whoami,
  namespaceGatewayOf,
  targetNamespaceId,
  pinTargetOf,
  pinSeedEnvProblem,
  gatewayMovedProblem,
  cliTargetProblem,
  parseTriggerRows,
  parseFunctionRows,
  deployedOf,
  triggerKey,
  readConfig,
  readRepo,
  ROUTER,
  readDirect,
  readDevelopmentOnly,
  judgeDevelopmentOnly,
  developmentOnlyOff,
  planDevelopmentOnlyDeploy,
  judgeRepo,
  judgeInvocation,
  deployOrder,
  judgeNamespace,
  uncomparedBuilds,
  deployReason,
  planTriggers,
  judgeTriggers,
};
