/**
 * Every peer a locked package declares is met by the version that package was
 * actually given.
 *
 * The scar: `@rootwallet-io/root-core` 0.3.2 admits `@solana/web3.js ^1.98.0` and
 * the lock resolved 1.98.4. Its compressed-NFT path loads umi-bundle-defaults
 * 1.6.0, whose umi-web3js-adapters 1.6.0 (peer `^1.99.0`) extends `MessageV1` at
 * module top level; 1.98.x has no `MessageV1`, so the module factory threw and
 * every cNFT send failed on the phone. pnpm only WARNS on an unmet peer, so
 * nothing in the install or the suite said so. Root-core 0.9.4 no longer depends on
 * @solana/web3.js or the umi stack, so the override that fixed it is gone; this spec
 * holds the lock to every peer.
 *
 * Read offline from pnpm-lock.yaml, per snapshot (each `snapshots` entry is one
 * install of a package with the peers it received): a declared peer
 * (`packages[*].peerDependencies`) is compared with the version that snapshot
 * got (`dependencies` / `optionalDependencies`), never with the app's own entry.
 *
 * The tests package has no semver library (tests/package.json), and adding one
 * would move `tests/node_modules`; the range grammar the lock's peers use is
 * small and is evaluated below by node-semver's rules (X-ranges, `^`, `~`,
 * hyphens, `||`, the prerelease tuple rule).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LOCK_PATH = join(__dirname, "..", "..", "pnpm-lock.yaml");

// ---------------------------------------------------------------- semver ----

type Version = { major: number; minor: number; patch: number; pre: Array<string | number> };
type Comparator = { op: "<" | "<=" | ">" | ">=" | "="; v: Version };

const VERSION = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(text: string): Version {
  const m = VERSION.exec(text.trim());
  if (!m) throw new Error(`not a version: ${JSON.stringify(text)}`);
  const pre = m[4] ? m[4].split(".").map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre };
}

function comparePre(a: Version["pre"], b: Version["pre"]): number {
  if (!a.length && !b.length) return 0;
  if (!a.length) return 1;
  if (!b.length) return -1;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    if (a[i] === b[i]) continue;
    const an = typeof a[i] === "number";
    const bn = typeof b[i] === "number";
    if (an && !bn) return -1;
    if (!an && bn) return 1;
    return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

function compare(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || comparePre(a.pre, b.pre);
}

const v = (major: number, minor: number, patch: number, pre: Version["pre"] = []): Version => ({
  major,
  minor,
  patch,
  pre,
});

/** A partial version (`1`, `1.2`, `1.2.x`, `*`, `1.2.3-rc.1`). */
type Partial = { major?: number; minor?: number; patch?: number; pre: Version["pre"] };

function parsePartial(text: string): Partial {
  const m =
    /^v?(\d+|[xX*])?(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
      text,
    );
  if (!m) throw new Error(`not a range term: ${JSON.stringify(text)}`);
  const num = (s?: string) => (s === undefined || /^[xX*]$/.test(s) ? undefined : Number(s));
  const major = num(m[1]);
  const minor = major === undefined ? undefined : num(m[2]);
  const patch = minor === undefined ? undefined : num(m[3]);
  const pre = m[4] ? m[4].split(".").map(p => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { major, minor, patch, pre };
}

const ANY: Comparator[] = [{ op: ">=", v: v(0, 0, 0) }];

/** The comparators of one range term, as node-semver desugars it. */
function desugar(op: string, p: Partial): Comparator[] {
  const { major: M, minor: m, patch: pt, pre } = p;
  if (M === undefined) return op === "<" || op === ">" ? [{ op: "<", v: v(0, 0, 0, [0]) }] : ANY;
  const low = v(M, m ?? 0, pt ?? 0, pre);
  /** The first version past the partial (`1.2` → 1.3.0-0). */
  const pastPartial = m === undefined ? v(M + 1, 0, 0, [0]) : v(M, m + 1, 0, [0]);
  switch (op) {
    case "^": {
      const high =
        M > 0 || m === undefined
          ? v(M + 1, 0, 0, [0])
          : m > 0 || pt === undefined
            ? v(0, m + 1, 0, [0])
            : v(0, 0, pt + 1, [0]);
      return [
        { op: ">=", v: low },
        { op: "<", v: high },
      ];
    }
    case "~":
      return [
        { op: ">=", v: low },
        { op: "<", v: pastPartial },
      ];
    case ">=":
      return [{ op: ">=", v: low }];
    case ">":
      return pt === undefined ? [{ op: ">=", v: pastPartial }] : [{ op: ">", v: low }];
    case "<":
      return [{ op: "<", v: pt === undefined ? v(M, m ?? 0, 0, [0]) : low }];
    case "<=":
      return pt === undefined ? [{ op: "<", v: pastPartial }] : [{ op: "<=", v: low }];
    default:
      return pt === undefined
        ? [
            { op: ">=", v: low },
            { op: "<", v: pastPartial },
          ]
        : [{ op: "=", v: low }];
  }
}

function parseSet(text: string): Comparator[] {
  const trimmed = text.trim();
  const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(trimmed);
  if (hyphen)
    return [...desugar(">=", parsePartial(hyphen[1])), ...desugar("<=", parsePartial(hyphen[2]))];
  const tokens = trimmed
    .replace(/(<=|>=|<|>|=|\^|~)\s+/g, "$1")
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return ANY;
  return tokens.flatMap(t => {
    const m = /^(<=|>=|<|>|=|\^|~)?(.*)$/.exec(t)!;
    return desugar(m[1] ?? "", parsePartial(m[2]));
  });
}

function test1(c: Comparator, ver: Version): boolean {
  const d = compare(ver, c.v);
  switch (c.op) {
    case "<":
      return d < 0;
    case "<=":
      return d <= 0;
    case ">":
      return d > 0;
    case ">=":
      return d >= 0;
    default:
      return d === 0;
  }
}

/** node-semver's `satisfies`, without options (no includePrerelease). */
function satisfies(version: string, range: string): boolean {
  const ver = parseVersion(version);
  // `npm:typescript@>=7.1.0-dev` — an aliased peer: the range is what follows the name.
  const bare = range.replace(/^npm:(@?[^@]+)@/, "");
  return bare.split("||").some(setText => {
    const set = parseSet(setText);
    if (!set.every(c => test1(c, ver))) return false;
    if (!ver.pre.length) return true;
    // A prerelease satisfies only a set that names a prerelease of the same tuple.
    return set.some(
      c =>
        c.v.pre.length > 0 &&
        c.v.major === ver.major &&
        c.v.minor === ver.minor &&
        c.v.patch === ver.patch,
    );
  });
}

// ------------------------------------------------------------------ lock ----

type Lock = {
  /** `name@version` → declared peers (name → range), and which are optional. */
  packages: Map<string, { peers: Map<string, string>; optional: Set<string> }>;
  /** snapshot key → the packages it received (name → locked version text). */
  snapshots: Map<string, Map<string, string>>;
};

const unquote = (s: string) =>
  s
    .trim()
    .replace(/^'(.*)'$/, "$1")
    .replace(/^"(.*)"$/, "$1");

/** The lock's `packages` and `snapshots`, read line by line (its layout is fixed). */
function readLock(text: string): Lock {
  const packages: Lock["packages"] = new Map();
  const snapshots: Lock["snapshots"] = new Map();
  let section = "";
  let key = "";
  let sub = "";
  let metaPeer = "";
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) {
      section = line.replace(/:.*$/, "");
      key = "";
      continue;
    }
    const top = /^ {2}(\S.*?):(?: \{\})?$/.exec(line);
    if (top) {
      key = unquote(top[1]);
      sub = "";
      if (section === "packages") packages.set(key, { peers: new Map(), optional: new Set() });
      if (section === "snapshots") snapshots.set(key, new Map());
      continue;
    }
    const four = /^ {4}(\S+):(.*)$/.exec(line);
    if (four) {
      sub = four[1];
      continue;
    }
    const six = /^ {6}(\S.*?):\s*(.*)$/.exec(line);
    if (six && key) {
      const name = unquote(six[1]);
      if (section === "packages" && sub === "peerDependencies") {
        packages.get(key)!.peers.set(name, unquote(six[2]));
      } else if (section === "packages" && sub === "peerDependenciesMeta") {
        metaPeer = name;
      } else if (
        section === "snapshots" &&
        (sub === "dependencies" || sub === "optionalDependencies")
      ) {
        snapshots.get(key)!.set(name, unquote(six[2]));
      }
      continue;
    }
    const eight = /^ {8}optional: true$/.exec(line);
    if (eight && section === "packages" && sub === "peerDependenciesMeta" && metaPeer) {
      packages.get(key)!.optional.add(metaPeer);
    }
  }
  return { packages, snapshots };
}

/** `foo@1.2.3(peer@4)` → `foo@1.2.3`; `@s/foo@1.2.3` keeps its scope. */
const packageOf = (snapshotKey: string) => snapshotKey.replace(/\(.*$/, "");

/** The version a snapshot dependency names: `1.2.3(x@1)` or an alias `name@1.2.3(x@1)`. */
function versionOf(locked: string): string {
  const head = locked.replace(/\(.*$/, "");
  return head.slice(head.lastIndexOf("@") + 1);
}

type Unmet = { pkg: string; peer: string; range: string; got: string };

function unmetPeers(lock: Lock): Unmet[] {
  const out = new Map<string, Unmet>();
  for (const [snap, deps] of lock.snapshots) {
    const pkg = packageOf(snap);
    const declared = lock.packages.get(pkg);
    if (!declared) throw new Error(`snapshot ${snap} has no packages entry ${pkg}`);
    for (const [peer, range] of declared.peers) {
      const locked = deps.get(peer);
      if (locked === undefined) {
        if (declared.optional.has(peer)) continue;
        out.set(`${pkg} ${peer} missing`, { pkg, peer, range, got: "missing" });
        continue;
      }
      if (/^(link|file|workspace):/.test(locked)) continue;
      const got = versionOf(locked);
      if (!satisfies(got, range)) out.set(`${pkg} ${peer} ${got}`, { pkg, peer, range, got });
    }
  }
  return [...out.values()].sort((a, b) => `${a.pkg} ${a.peer}`.localeCompare(`${b.pkg} ${b.peer}`));
}

/** The versions the lock holds of `name` (its `packages` entries). */
function lockedVersions(lock: Lock, name: string): string[] {
  return [...lock.packages.keys()]
    .filter(k => k.startsWith(`${name}@`))
    .map(k => k.slice(name.length + 1));
}

// ------------------------------------------------------------- allowlist ----

/**
 * Peers known to be unmet, each with why it is safe. FROZEN: it may only
 * shrink. A new unmet peer is a finding to fix (an override, a newer parent),
 * never a line added here; an entry that becomes met must be removed.
 */
const KNOWN_UNMET: Array<Unmet & { why: string }> = [
  {
    pkg: "expo-modules-core@57.0.26",
    peer: "react-native-worklets",
    range: "^0.7.4 || ^0.8.0 || ^0.9.0 || ^0.10.0",
    got: "0.13.2",
    why:
      "an optional peer, used only to hand a worklet to a native Expo module (its worklet type " +
      "converter), which no module of ours does; Reanimated 4.7.2 needs worklets 0.13, and Expo " +
      "57 names ranges up to 0.10 only (device-tested on iOS and Android 11/12)",
  },
  {
    pkg: "isomorphic-ws@4.0.1",
    peer: "ws",
    range: "^6.2.7",
    got: "7.5.14",
    why:
      "its `ws: '*'` peer is rewritten to ^6.2.7 by the ws@>=6.0.0 <6.2.4 advisory override " +
      "(pnpm rewrites the peer range too); under jayson 5 it gets ws 7.5.14, which it only re-exports",
  },
  {
    pkg: "isomorphic-ws@5.0.0",
    peer: "ws",
    range: "^6.2.7",
    got: "8.23.0",
    why:
      "the same rewrite of its `ws: '*'` peer by the ws 6 advisory override; under the Orama " +
      "SDK it gets ws 8.23.0, which it only re-exports (the app's sockets are React Native's)",
  },
  {
    pkg: "ws@7.5.14",
    peer: "utf-8-validate",
    range: "^5.0.2",
    got: "6.0.6",
    why:
      "an optional speed-up ws loads in try/catch; utf-8-validate is in ignoredBuiltDependencies " +
      "(pnpm-workspace.yaml), never built, so ws uses its pure-JS validation either way",
  },
];

// ------------------------------------------------------------------ specs ---

describe("the range evaluator agrees with node-semver on the lock's grammar", () => {
  it.each([
    ["1.6.0", ">= 0.8.2 < 1", false],
    ["0.9.0", ">= 0.8.2 < 1", true],
    ["1.6.0", ">= 0.8.2 <= 1", true],
    ["2.0.0", ">= 0.8.9 <= 2.0.0", true],
    ["1.98.4", "^1.99.0", false],
    ["1.99.0", "^1.99.0", true],
    ["0.86.3", "0.83 - 0.86", true],
    ["0.87.0", "0.83 - 0.86", false],
    ["0.10.4", "0.10.x", true],
    ["0.2.5", "^0.1.0", false],
    ["19.2.3", "^16.8 || ^17.0 || ^18.0 || ^19.0 || ^19.0.0-rc", true],
    ["19.0.0-rc.1", "^19.0.0-rc", true],
    ["19.1.0-rc.1", "^19.0.0", false],
    ["7.5.14", "^6.2.7", false],
    ["6.0.6", "^5.0.2", false],
    ["8.0.0", "^7.4.0 || ^8.0.0-0 <8.0.0", false],
    ["2.13.4", "~2.13.0", true],
    ["5.9.3", "*", true],
    ["5.9.3", ">=5.4.0", true],
    ["57.0.33", "^57", true],
    ["7.1.0", "npm:typescript@>=7.1.0-dev.20261009.1 || >=7.1.0-beta <7.1.0-dev", true],
  ])("%s satisfies %s: %s", (version, range, expected) => {
    expect(satisfies(version, range)).toBe(expected);
  });
});

describe("pnpm-lock.yaml: every peer is met by what its snapshot got", () => {
  const lock = readLock(readFileSync(LOCK_PATH, "utf8"));

  it("the lock was read whole", () => {
    // MUTATION: a parser that reads nothing passes every rule below.
    expect(lock.snapshots.size).toBeGreaterThan(1000);
    expect([...lock.packages.values()].filter(p => p.peers.size > 0).length).toBeGreaterThan(100);
  });

  it("holds a single @solana/web3.js, one with MessageV1 (>= 1.99.0)", () => {
    // MUTATION: a dependency asking an older 1.x resolves a second copy beside the app's.
    const versions = lockedVersions(lock, "@solana/web3.js");
    expect(versions).toHaveLength(1);
    expect(satisfies(versions[0], "^1.99.0")).toBe(true);
  });

  it("holds no umi package: the wallet SDK no longer brings the compressed-NFT stack", () => {
    // MUTATION: an SDK that brings umi back — its web3.js peer and its MessageV1 need return
    //   with it, and this spec must hold them again.
    expect([...lock.packages.keys()].filter(k => k.startsWith("@metaplex-foundation/"))).toEqual(
      [],
    );
  });

  it("the unmet peers are exactly the frozen, reasoned list", () => {
    for (const k of KNOWN_UNMET) expect(k.why.length).toBeGreaterThan(60);
    // MUTATION: a new unmet peer (a lock that moved under a package) fails here;
    //   so does an entry that is met now and was not removed.
    expect(unmetPeers(lock)).toEqual(KNOWN_UNMET.map(({ why: _why, ...u }) => u));
  });
});
