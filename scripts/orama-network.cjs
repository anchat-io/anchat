/**
 * orama-network — which Orama network a gateway belongs to, and the id every
 * namespace-specific file is keyed by: `<network>/<namespace>`.
 *
 * The scripts' copy of src/shared/oramaNetwork.ts (the app's), held equal by
 * tests/specs/orama-network-id.test.ts: the same namespace NAME can exist on
 * more than one network, so every pin file and manifest is keyed by the network
 * as well, the network read from the gateway host by one rule. A host the rule
 * does not recognise is refused by name, never guessed.
 *
 * WHICH networks there are, and which one each app variant talks to, is the
 * deployment's: the config overlay's `networks.json` (scripts/deployment-config.cjs),
 * never a value in the repository:
 *
 *   { "networks": { "<name>": "<host>", … },
 *     "variants": { "development": "<name>", "production": "<name>" } }
 *
 * A gateway belongs to `<name>` when its host is `<host>` or a host under it
 * (`ns-<namespace>.<host>`, `push.<host>`).
 */
const deployment = require("./deployment-config.cjs");

/** A namespace's own name: it becomes part of a host name. */
const NAMESPACE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A network's name: the first part of every `<network>/<namespace>` id. */
const NETWORK_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** A lowercase DNS name of at least two labels. */
const HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const VARIANTS = ["development", "production"];

/**
 * The network table, checked: `{ names, hosts, variants }`. Pure. Every name
 * and host well formed, no host equal to or under another's (a gateway would
 * belong to two networks), each variant on a listed network.
 */
function parseNetworks(json, where = "networks.json") {
  const fail = why => {
    throw new Error(`[orama-network] ${where}: ${why}`);
  };
  if (json === null || typeof json !== "object" || Array.isArray(json)) fail("not an object");
  const extra = Object.keys(json).filter(k => k !== "networks" && k !== "variants");
  if (extra.length > 0) fail(`unknown field(s) ${extra.join(", ")}`);
  const { networks, variants } = json;
  if (networks === null || typeof networks !== "object" || Array.isArray(networks)) {
    fail("`networks` is not an object of name → host");
  }
  const names = Object.keys(networks);
  if (names.length === 0) fail("`networks` names no network");
  const hosts = {};
  for (const name of names) {
    if (!NETWORK_NAME.test(name)) fail(`"${name}" is not a network name (${NETWORK_NAME.source})`);
    const host = networks[name];
    if (typeof host !== "string" || !HOST.test(host)) {
      fail(`the host of "${name}" is not a lowercase DNS name: ${JSON.stringify(host)}`);
    }
    for (const [other, h] of Object.entries(hosts)) {
      if (host === h || host.endsWith(`.${h}`) || h.endsWith(`.${host}`)) {
        fail(`the hosts of "${other}" and "${name}" overlap: a gateway would be on both`);
      }
    }
    hosts[name] = host;
  }
  if (variants === null || typeof variants !== "object" || Array.isArray(variants)) {
    fail("`variants` is not an object of variant → network");
  }
  const keys = Object.keys(variants).sort();
  if (keys.join(",") !== [...VARIANTS].sort().join(",")) {
    fail(`\`variants\` must name exactly ${VARIANTS.join(" and ")}`);
  }
  for (const v of VARIANTS) {
    if (!Object.hasOwn(hosts, variants[v])) {
      fail(`the ${v} variant's network "${variants[v]}" is not in \`networks\``);
    }
  }
  if (variants.development === variants.production) {
    fail(
      "the development and production variants are on one network: their per-device values would meet",
    );
  }
  return Object.freeze({
    names: Object.freeze([...names]),
    hosts: Object.freeze(hosts),
    variants: Object.freeze({ ...variants }),
  });
}

/** The config overlay's network table (read once per overlay directory). */
const cache = new Map();
function networkTable(env = process.env) {
  const dir = deployment.configDir(env);
  if (!cache.has(dir)) {
    cache.set(
      dir,
      parseNetworks(
        deployment.readConfigJson("networks", env),
        deployment.configPath("networks", env),
      ),
    );
  }
  return cache.get(dir);
}

/** The `<network>/<namespace>` id's shape for `table`. */
function namespaceIdPattern(table = networkTable()) {
  return new RegExp(`^(${table.names.join("|")})\\/[a-z0-9][a-z0-9-]{0,62}$`);
}

/** Whether `id` is a `<network>/<namespace>` of a listed network. */
function isNamespaceId(id, table = networkTable()) {
  return typeof id === "string" && namespaceIdPattern(table).test(id);
}

/** The host every gateway of `network` is (or is under). */
function networkHostOf(network, table = networkTable()) {
  if (!Object.hasOwn(table.hosts, network)) {
    throw new Error(`[orama-network] "${network}" is not a known Orama network`);
  }
  return table.hosts[network];
}

/**
 * The network of a gateway URL, or a named refusal. Pure for a given table.
 * Userinfo (`@`) and a backslash are refused BEFORE parsing: URL parsers
 * disagree on them, and the answer must not depend on which one runs.
 */
function oramaNetworkOf(gatewayUrl, table = networkTable()) {
  if (typeof gatewayUrl !== "string" || /[@\\]/.test(gatewayUrl)) {
    throw new Error(
      `[orama-network] a gateway URL never holds "@" or "\\": ${JSON.stringify(gatewayUrl)}`,
    );
  }
  let host;
  try {
    host = new URL(gatewayUrl).hostname.toLowerCase();
  } catch {
    throw new Error(`[orama-network] not a URL: ${JSON.stringify(gatewayUrl)}`);
  }
  for (const network of table.names) {
    const base = table.hosts[network];
    if (host === base || host.endsWith(`.${base}`)) return network;
  }
  throw new Error(
    `[orama-network] the gateway host "${host}" is on no known Orama network ` +
      `(${table.names.map(n => table.hosts[n]).join(", ")})`,
  );
}

/**
 * Why `variant` may not talk to `network`, or null. Each variant talks to its
 * own network only: per-device values are keyed by the bare namespace name and
 * kept apart only by the bundle id, so a mismatch is refused, never re-keyed.
 */
function variantNetworkProblem(variant, network, table = networkTable()) {
  const want = Object.hasOwn(table.variants, variant) ? table.variants[variant] : undefined;
  if (!want) return `"${variant}" is not an app variant (${VARIANTS.join(", ")})`;
  if (network !== want) {
    return `the ${variant} app talks to ${want} only, and its gateway is on ${network}`;
  }
  return null;
}

/** `<network>/<namespace>`, each part checked. */
function namespaceIdOf(network, namespace, table = networkTable()) {
  if (!table.names.includes(network)) {
    throw new Error(`[orama-network] "${network}" is not a known Orama network`);
  }
  if (typeof namespace !== "string" || !NAMESPACE_NAME.test(namespace)) {
    throw new Error(`[orama-network] "${namespace}" is not a namespace name`);
  }
  return `${network}/${namespace}`;
}

/** The id of `namespace` on the network `gatewayUrl` belongs to. */
function namespaceIdOfGateway(gatewayUrl, namespace, table = networkTable()) {
  return namespaceIdOf(oramaNetworkOf(gatewayUrl, table), namespace, table);
}

module.exports = {
  NAMESPACE_NAME,
  NETWORK_NAME,
  VARIANTS,
  parseNetworks,
  networkTable,
  namespaceIdPattern,
  isNamespaceId,
  networkHostOf,
  variantNetworkProblem,
  oramaNetworkOf,
  namespaceIdOf,
  namespaceIdOfGateway,
};
// The overlay's table, read when first asked (a script that never asks needs no overlay).
Object.defineProperties(module.exports, {
  ORAMA_NETWORKS: { enumerable: true, get: () => networkTable().names },
  NAMESPACE_ID: { enumerable: true, get: () => namespaceIdPattern() },
  VARIANT_NETWORK: { enumerable: true, get: () => networkTable().variants },
});
