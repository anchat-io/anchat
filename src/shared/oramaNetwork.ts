/**
 * Which Orama network a gateway belongs to, and the id every namespace-specific
 * file is keyed by: `<network>/<namespace>`.
 *
 * The same namespace NAME can exist on more than one network (one network's
 * namespace serves the development app, another's the production app), so a pin
 * file or a manifest keyed by the name alone would hand one network's key to the
 * other. The network is never configured on its own: it is read from the gateway
 * host, by one rule, and anything this rule does not recognise is refused by name
 * — never guessed.
 *
 * WHICH networks there are (name → host) and which one each app variant talks
 * to is the deployment's, never the repository's: the config overlay's
 * `networks.json`, which the bundle imports as `@deployment/networks` (Metro maps
 * it, scripts/deployment-config.cjs). A gateway belongs to a network when its
 * host is the network's host or a host under it (`ns-<namespace>.<host>`,
 * `push.<host>`).
 *
 * `scripts/orama-network.cjs` is the scripts' copy of this module;
 * `tests/specs/orama-network-id.test.ts` holds the two equal.
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="../config/deploymentPins.d.ts" />
import networksJson from "@deployment/networks";

/** A namespace's own name: it becomes part of a host name. */
export const NAMESPACE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** A network's name: the first part of every `<network>/<namespace>` id. */
export const NETWORK_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** A lowercase DNS name of at least two labels. */
const HOST =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export const VARIANTS = ["development", "production"] as const;

/** A network's name (one the deployment's table lists). */
export type OramaNetwork = string;

export interface NetworkTable {
  readonly names: readonly string[];
  readonly hosts: Readonly<Record<string, string>>;
  readonly variants: Readonly<Record<(typeof VARIANTS)[number], string>>;
}

/**
 * The network table, checked. Pure. Every name and host well formed, no host
 * equal to or under another's (a gateway would belong to two networks), each
 * variant on a listed network.
 */
export function parseNetworks(json: unknown, where = "networks.json"): NetworkTable {
  const fail = (why: string): never => {
    throw new Error(`[orama-network] ${where}: ${why}`);
  };
  if (json === null || typeof json !== "object" || Array.isArray(json)) fail("not an object");
  const obj = json as Record<string, unknown>;
  const extra = Object.keys(obj).filter(k => k !== "networks" && k !== "variants");
  if (extra.length > 0) fail(`unknown field(s) ${extra.join(", ")}`);
  const { networks, variants } = obj;
  if (networks === null || typeof networks !== "object" || Array.isArray(networks)) {
    fail("`networks` is not an object of name → host");
  }
  const names = Object.keys(networks as object);
  if (names.length === 0) fail("`networks` names no network");
  const hosts: Record<string, string> = {};
  for (const name of names) {
    if (!NETWORK_NAME.test(name)) fail(`"${name}" is not a network name (${NETWORK_NAME.source})`);
    const host = (networks as Record<string, unknown>)[name];
    if (typeof host !== "string" || !HOST.test(host)) {
      fail(`the host of "${name}" is not a lowercase DNS name: ${JSON.stringify(host)}`);
    }
    for (const [other, h] of Object.entries(hosts)) {
      const hs = host as string;
      if (hs === h || hs.endsWith(`.${h}`) || h.endsWith(`.${hs}`)) {
        fail(`the hosts of "${other}" and "${name}" overlap: a gateway would be on both`);
      }
    }
    hosts[name] = host as string;
  }
  if (variants === null || typeof variants !== "object" || Array.isArray(variants)) {
    fail("`variants` is not an object of variant → network");
  }
  const v = variants as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  if (keys.join(",") !== [...VARIANTS].sort().join(",")) {
    fail(`\`variants\` must name exactly ${VARIANTS.join(" and ")}`);
  }
  for (const variant of VARIANTS) {
    if (typeof v[variant] !== "string" || !Object.hasOwn(hosts, v[variant] as string)) {
      fail(`the ${variant} variant's network "${String(v[variant])}" is not in \`networks\``);
    }
  }
  if (v.development === v.production) {
    fail(
      "the development and production variants are on one network: their per-device values would meet",
    );
  }
  return Object.freeze({
    names: Object.freeze([...names]),
    hosts: Object.freeze(hosts),
    variants: Object.freeze({
      development: v.development as string,
      production: v.production as string,
    }),
  });
}

/** This build's network table: the deployment's `networks.json`. */
export const NETWORKS: NetworkTable = parseNetworks(networksJson, "@deployment/networks");

/** The networks a gateway can belong to, by name. */
export const ORAMA_NETWORKS: readonly string[] = NETWORKS.names;

/** The `<network>/<namespace>` id's shape for `table`. */
export function namespaceIdPattern(table: NetworkTable = NETWORKS): RegExp {
  return new RegExp(`^(${table.names.join("|")})\\/[a-z0-9][a-z0-9-]{0,62}$`);
}

/** The key of every namespace-specific file: `<network>/<namespace>`. */
export const NAMESPACE_ID = namespaceIdPattern();

/** The host every gateway of `network` is (or is under). */
export function networkHostOf(network: string, table: NetworkTable = NETWORKS): string {
  if (!Object.hasOwn(table.hosts, network)) {
    throw new Error(`[orama-network] "${network}" is not a known Orama network`);
  }
  return table.hosts[network] as string;
}

/**
 * The network of a gateway URL, or a named refusal. Pure for a given table.
 *
 * A gateway URL never carries userinfo (`user@host`) or a backslash, and both
 * are refused BEFORE the URL is parsed: URL parsers disagree on them (WHATWG
 * reads `\` as `/` in an http URL, others do not; `a@b` moves the host), so
 * the answer must not depend on which parser the phone or the script has.
 */
export function oramaNetworkOf(gatewayUrl: string, table: NetworkTable = NETWORKS): OramaNetwork {
  if (typeof gatewayUrl !== "string" || /[@\\]/.test(gatewayUrl)) {
    throw new Error(
      `[orama-network] a gateway URL never holds "@" or "\\": ${JSON.stringify(gatewayUrl)}`,
    );
  }
  let host: string;
  try {
    host = new URL(gatewayUrl).hostname.toLowerCase();
  } catch {
    throw new Error(`[orama-network] not a URL: ${JSON.stringify(gatewayUrl)}`);
  }
  for (const network of table.names) {
    const base = table.hosts[network] as string;
    if (host === base || host.endsWith(`.${base}`)) return network;
  }
  throw new Error(
    `[orama-network] the gateway host "${host}" is on no known Orama network ` +
      `(${table.names.map(n => table.hosts[n]).join(", ")})`,
  );
}

/**
 * Which network each app variant talks to, and only that one: per-device values
 * (the device key alias, the App Attest key id, the trial mark, removal evidence)
 * are keyed by the bare namespace NAME and kept apart only by the bundle id, so a
 * variant pointed at another network's namespace of the same name would carry one
 * network's device state into the other's. A mismatch is refused, never re-keyed.
 */
export const VARIANT_NETWORK: NetworkTable["variants"] = NETWORKS.variants;

/** Why `variant` may not talk to `network`, or null. Pure for a given table. */
export function variantNetworkProblem(
  variant: string,
  network: string,
  table: NetworkTable = NETWORKS,
): string | null {
  const want = Object.hasOwn(table.variants, variant)
    ? (table.variants as Record<string, string>)[variant]
    : undefined;
  if (!want) return `"${variant}" is not an app variant (${VARIANTS.join(", ")})`;
  if (network !== want) {
    return `the ${variant} app talks to ${want} only, and its gateway is on ${network}`;
  }
  return null;
}

/** `<network>/<namespace>`, each part checked. Pure for a given table. */
export function namespaceIdOf(
  network: string,
  namespace: string,
  table: NetworkTable = NETWORKS,
): string {
  if (!table.names.includes(network)) {
    throw new Error(`[orama-network] "${network}" is not a known Orama network`);
  }
  if (!NAMESPACE_NAME.test(namespace)) {
    throw new Error(`[orama-network] "${namespace}" is not a namespace name`);
  }
  return `${network}/${namespace}`;
}

/** The id of `namespace` on the network `gatewayUrl` belongs to. */
export function namespaceIdOfGateway(
  gatewayUrl: string,
  namespace: string,
  table: NetworkTable = NETWORKS,
): string {
  return namespaceIdOf(oramaNetworkOf(gatewayUrl, table), namespace, table);
}
