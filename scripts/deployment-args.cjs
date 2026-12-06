/**
 * deployment-args — named deployments for the operator scripts.
 *
 * Every script that acts on a namespace takes its target on the command line,
 * `--network <CLI network> --namespace <namespace>` (and, where it needs them,
 * `--variant`, the secrets source, the Firebase project), and the repository
 * names none of them. A deployment that runs the same commands every day names
 * its targets once, in the config overlay's `deployments.json`
 * (scripts/deployment-config.cjs), and says `--deployment <name>` instead:
 *
 *   {
 *     "deployments": {
 *       "<name>": {
 *         "cli_network": "<the Orama CLI's name for the network>",
 *         "network": "<a network of networks.json>",
 *         "namespace": "<namespace>",
 *         "variant": "development" | "production",   the app variant it serves
 *         "secrets": "infisical:<env>" | null,          where its secrets are read
 *         "infisical_project": "<id>" | null,           (with an infisical source)
 *         "firebase_project": "<id>" | null             the Play build's Firebase project
 *       }, …
 *     },
 *     "releases": { "development": "<name>", "production": "<name>" }   (optional)
 *   }
 *
 * `scripts/with-deployment.mjs <script> … --deployment <name>` replaces the
 * name with the flags THAT script takes (SCRIPT_TAKES), put FIRST, and refuses
 * one also named by hand (`--network x` or `--network=x`): a target is said once. Without `--deployment` the arguments
 * pass through unchanged, so every script keeps its explicit form. The target
 * checks themselves (orama-target.mjs) are unchanged: a named deployment only
 * spells the flags.
 *
 * `releases` names the deployment each variant's release builds serve
 * (scripts/release-lib.cjs): their env file must be that namespace's.
 */
const deployment = require("./deployment-config.cjs");
const oramaNetwork = require("./orama-network.cjs");

const NAME = /^[a-z][a-z0-9-]{0,30}$/;
const CLI_NETWORK = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const SECRETS = /^infisical:[a-z0-9][a-z0-9-]{0,62}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const FIREBASE = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const VARIANTS = ["development", "production"];
const FIELDS = [
  "cli_network",
  "network",
  "namespace",
  "variant",
  "secrets",
  "infisical_project",
  "firebase_project",
];

/** The flags each operator script takes, beyond `--network` and `--namespace`. */
const SCRIPT_TAKES = {
  "db-migrate.mjs": [],
  "deploy-all-functions.mjs": [],
  "triggers-apply.mjs": [],
  "deploy-guard.mjs": [],
  "webrtc-policy.mjs": [],
  "trial.mjs": [],
  "gift-codes.mjs": [],
  "system-notice.mjs": [],
  "group-takedown.mjs": [],
  "reserved-names.mjs": [],
  "suspend.mjs": [],
  "reports.mjs": [],
  "report-keys.mjs": [],
  "directory-keys.mjs": [],
  "tier-keys.mjs": [],
  "token-keys.mjs": [],
  "glog-receipt-key.mjs": [],
  "attest-policy.mjs": ["variant"],
  "min-build.mjs": ["variant"],
  "push-apns.mjs": ["variant"],
  "push-fcm.mjs": ["firebase"],
  "secrets-sync.mjs": ["secrets"],
  "env-pull.mjs": ["variant", "secrets"],
};

/** The flags a `takes` entry stands for (what a hand-written one would collide with). */
const FLAGS_OF = {
  variant: ["--variant"],
  secrets: ["--from", "--from-file", "--infisical-project"],
  firebase: ["--firebase-project"],
};

/** `deployments.json`, checked against the network table. Pure for a given table. */
function parseDeployments(json, table, where = "deployments.json") {
  const fail = why => {
    throw new Error(`${where}: ${why}`);
  };
  if (json === null || typeof json !== "object" || Array.isArray(json)) fail("not an object");
  const extra = Object.keys(json).filter(k => k !== "deployments" && k !== "releases");
  if (extra.length > 0) fail(`unknown field(s) ${extra.join(", ")}`);
  const list = json.deployments;
  if (list === null || typeof list !== "object" || Array.isArray(list)) {
    fail("`deployments` is not an object of name → deployment");
  }
  const out = {};
  for (const [name, d] of Object.entries(list)) {
    const at = `deployment "${name}"`;
    if (!NAME.test(name)) fail(`${at}: not a deployment name (${NAME.source})`);
    if (d === null || typeof d !== "object" || Array.isArray(d)) fail(`${at}: not an object`);
    const unknown = Object.keys(d).filter(k => !FIELDS.includes(k));
    if (unknown.length > 0) fail(`${at}: unknown field(s) ${unknown.join(", ")}`);
    for (const f of FIELDS)
      if (!Object.hasOwn(d, f)) fail(`${at}: ${f} is required (null where none)`);
    if (typeof d.cli_network !== "string" || !CLI_NETWORK.test(d.cli_network)) {
      fail(`${at}: cli_network is not a CLI network name`);
    }
    if (!table.names.includes(d.network)) {
      fail(`${at}: network "${d.network}" is not in networks.json`);
    }
    if (typeof d.namespace !== "string" || !oramaNetwork.NAMESPACE_NAME.test(d.namespace)) {
      fail(`${at}: namespace is not a namespace name`);
    }
    if (!VARIANTS.includes(d.variant)) fail(`${at}: variant is not ${VARIANTS.join(" or ")}`);
    const problem = oramaNetwork.variantNetworkProblem(d.variant, d.network, table);
    if (problem) fail(`${at}: ${problem}`);
    if (d.secrets !== null && (typeof d.secrets !== "string" || !SECRETS.test(d.secrets))) {
      fail(`${at}: secrets is not infisical:<env> or null`);
    }
    if (
      d.infisical_project !== null &&
      (typeof d.infisical_project !== "string" || !PROJECT.test(d.infisical_project))
    ) {
      fail(`${at}: infisical_project is not a project id or null`);
    }
    if ((d.secrets === null) !== (d.infisical_project === null)) {
      fail(`${at}: secrets and infisical_project go together (both, or both null)`);
    }
    if (
      d.firebase_project !== null &&
      (typeof d.firebase_project !== "string" || !FIREBASE.test(d.firebase_project))
    ) {
      fail(`${at}: firebase_project is not a Firebase project id or null`);
    }
    out[name] = Object.freeze({
      ...d,
      namespaceId: oramaNetwork.namespaceIdOf(d.network, d.namespace, table),
    });
  }
  let releases = null;
  if (Object.hasOwn(json, "releases")) {
    const r = json.releases;
    if (r === null || typeof r !== "object" || Array.isArray(r))
      fail("`releases` is not an object");
    const keys = Object.keys(r).sort();
    if (keys.join(",") !== [...VARIANTS].sort().join(",")) {
      fail(`\`releases\` must name exactly ${VARIANTS.join(" and ")}`);
    }
    releases = {};
    for (const v of VARIANTS) {
      const d = out[r[v]];
      if (!d) fail(`releases.${v}: "${r[v]}" is not a deployment`);
      if (d.variant !== v) fail(`releases.${v}: "${r[v]}" serves the ${d.variant} variant`);
      releases[v] = d;
    }
  }
  return Object.freeze({ deployments: Object.freeze(out), releases });
}

/** The overlay's deployments (ANCHAT_CONFIG_DIR). */
function readDeployments(env = process.env) {
  return parseDeployments(
    deployment.readConfigJson("deployments", env),
    oramaNetwork.networkTable(env),
    deployment.configPath("deployments", env),
  );
}

/**
 * `argv` with `--deployment <name>` replaced by the flags `script` takes, or
 * `argv` unchanged when it names none. Pure for given deployments. Throws on an
 * unknown script or deployment, a flag the deployment would also set, or a
 * deployment that lacks what the script needs.
 */
function expandDeploymentArgs(script, argv, deployments) {
  if (!Object.hasOwn(SCRIPT_TAKES, script)) {
    throw new Error(`${script} is not an operator script that takes a target`);
  }
  const at = argv.indexOf("--deployment");
  if (at < 0) return [...argv];
  const name = argv[at + 1];
  if (!name || name.startsWith("--")) throw new Error("--deployment <name> needs a name");
  if (argv.indexOf("--deployment", at + 1) >= 0) throw new Error("--deployment is named twice");
  const d = deployments.deployments[name];
  if (!d) {
    throw new Error(
      `deployment "${name}" is not in deployments.json (${Object.keys(deployments.deployments).join(", ") || "none"})`,
    );
  }
  const rest = [...argv.slice(0, at), ...argv.slice(at + 2)];
  const takes = SCRIPT_TAKES[script];
  const owned = ["--network", "--namespace", ...takes.flatMap(t => FLAGS_OF[t])];
  const twice = owned.filter(f => rest.some(a => a === f || a.startsWith(`${f}=`)));
  if (twice.length > 0) {
    throw new Error(`--deployment ${name} sets ${twice.join(", ")}: name the target once`);
  }
  const added = ["--network", d.cli_network, "--namespace", d.namespace];
  for (const t of takes) {
    if (t === "variant") added.push("--variant", d.variant);
    if (t === "secrets") {
      if (d.secrets === null) {
        throw new Error(
          `deployment "${name}" names no secrets source: name it with --network/--namespace and --from-file instead`,
        );
      }
      added.push("--from", d.secrets, "--infisical-project", d.infisical_project);
    }
    if (t === "firebase") {
      if (d.firebase_project === null) {
        throw new Error(`deployment "${name}" names no firebase_project`);
      }
      added.push("--firebase-project", d.firebase_project);
    }
  }
  // First, before anything the caller wrote: a trailing flag that takes a value
  // (`--only`, `--hold`) would otherwise swallow `--network` as its value.
  return [...added, ...rest];
}

module.exports = {
  SCRIPT_TAKES,
  parseDeployments,
  readDeployments,
  expandDeploymentArgs,
};
