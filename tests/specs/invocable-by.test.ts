/**
 * Handlers reachable only through the router (Orama 0.3.12
 * `invocable_by`).
 *
 * A client that names a handler over the gateway's own routes skips what the
 * router checks (the device, the session, the app build). So every handler a
 * client reaches through the router says `invocable_by: [rpc-router]` in its
 * function.yaml, and the few that are called directly are named — with the
 * reason — in serverless/direct-invocable.json. The judgement lives in
 * scripts/deploy-guard-lib.cjs, where the deploy guard and the deploy script
 * read it too; the "this repo" block judges the REAL function.yaml files and
 * the REAL client sources, so a handler added without the line, or a client
 * call to a function behind the router, fails here before any deploy.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { refusalOf } from "@/auth/authRpc";
import { RpcError, isTransientRpcCode } from "@/infrastructure/sync/types";
import { DELIVERY_OPS } from "@/infrastructure/delivery/interfaces";
import { GROUP_LOG_APPEND_OP } from "@/infrastructure/grouplog/GroupLogWriter";
import { QUEUED_UPLOAD_OP } from "@/core/use-cases/attachments/queuedUploadJob";
import { AVATAR_UPLOAD_OP } from "@/core/use-cases/profile/queuedAvatarUpload";
import { GROUP_CALL_OPS } from "@/calling/mesh/groupCallWire";

interface Config {
  internal: boolean;
  public: boolean;
  memory: number;
  timeout: number;
  retryCount: number;
  retryDelay: number;
  invocableBy: string[];
  openToPendingDevices: boolean;
}
type Repo = Record<string, Config>;
interface Lib {
  ROUTER: string;
  readConfig(yaml: string): Config;
  readRepo(root: string): Repo;
  readDirect(root: string): Record<string, unknown>;
  deployedOf(row: unknown): Config & { namespace: string; cid: string };
  judgeInvocation(a: { repo: Repo; direct: Record<string, unknown> }): string[];
  deployOrder(names: string[], repo: Repo): string[];
  deployReason(a: {
    sha256: string;
    config: Config;
    deployed: (Config & { status: string; wasmSha256: string | null }) | null;
  }): string | null;
  judgeNamespace(a: unknown): string[];
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/deploy-guard-lib.cjs");

const ROOT = join(__dirname, "..", "..");

const OPEN: Config = {
  internal: false,
  public: false,
  memory: 64,
  timeout: 30,
  retryCount: 0,
  retryDelay: 5,
  invocableBy: [],
  openToPendingDevices: false,
};
const BEHIND: Config = { ...OPEN, invocableBy: ["rpc-router"] };

describe("reading invocable_by", () => {
  it("reads the one-line list function.yaml uses, and none when the key is absent", () => {
    expect(lib.readConfig("name: x\ninvocable_by: [rpc-router]\n").invocableBy).toEqual([
      "rpc-router",
    ]);
    expect(lib.readConfig("name: x\ninvocable_by: [a, b-c]  # why\n").invocableBy).toEqual([
      "a",
      "b-c",
    ]);
    expect(lib.readConfig("name: x\ninvocable_by: []\n").invocableBy).toEqual([]);
    expect(lib.readConfig("name: x\n").invocableBy).toEqual([]);
    // MUTATION: reading a commented line as the setting — a function reads as
    // restricted that the gateway holds open.
    expect(lib.readConfig("name: x\n# invocable_by: [rpc-router]\n").invocableBy).toEqual([]);
  });

  it("refuses a spelling it cannot read rather than read it as no parents", () => {
    // MUTATION: an unreadable value read as [] — a restricted function would
    // be judged open (and deployed so).
    expect(() => lib.readConfig("name: x\ninvocable_by:\n  - rpc-router\n")).toThrow(
      /invocable_by must be a one-line list/,
    );
    expect(() => lib.readConfig("name: x\ninvocable_by: rpc-router\n")).toThrow(
      /invocable_by must be a one-line list/,
    );
  });

  it("reads what the gateway holds: a list when set, none when its row leaves it out", () => {
    const get = (extra: Record<string, unknown>) => ({
      name: "message-create",
      namespace: "example-ns",
      status: "active",
      wasm_cid: "QmA",
      is_internal: false,
      is_public: false,
      memory_limit_mb: 64,
      timeout_seconds: 30,
      retry_count: 0,
      retry_delay_seconds: 5,
      ...extra,
    });
    expect(lib.deployedOf(get({ invocable_by: ["rpc-router"] })).invocableBy).toEqual([
      "rpc-router",
    ]);
    expect(lib.deployedOf(get({})).invocableBy).toEqual([]);
    // MUTATION: any other shape read as none — a gateway that changed the
    // field would read as "open" and every restricted function would drift.
    expect(() => lib.deployedOf(get({ invocable_by: "rpc-router" }))).toThrow(
      /could not read invocable_by/,
    );
    expect(() => lib.deployedOf(get({ invocable_by: [1] }))).toThrow(/could not read invocable_by/);
  });
});

describe("holding the namespace to function.yaml", () => {
  const namespace = (deployedBy: string[], wantedBy: string[]) => ({
    namespace: "example-ns",
    repo: { "message-create": { ...OPEN, invocableBy: wantedBy } },
    manifest: {},
    listed: [{ name: "message-create", status: "active" }],
    held: { "message-create": [{ version: "3", cid: "QmA", status: "active" }] },
    deployed: {
      "message-create": {
        ...OPEN,
        invocableBy: deployedBy,
        name: "message-create",
        namespace: "example-ns",
        status: "active",
        cid: "QmA",
        wasmSha256: "sha-A",
      },
    },
    triggers: { "message-create": [] },
    secrets: { read: [], held: [], optional: [] },
    webrtc: { wanted: { require_admission: true }, held: { require_admission: true } },
    namespaceId: "devnet/example-ns",
    developmentOnly: { namespace: "devnet/example-ns", functions: {} },
  });

  it("finds nothing when the namespace holds the parents function.yaml names", () => {
    expect(lib.judgeNamespace(namespace(["rpc-router"], ["rpc-router"]))).toEqual([]);
    expect(lib.judgeNamespace(namespace([], []))).toEqual([]);
  });

  it("names a function the namespace holds open that function.yaml restricts, and the reverse", () => {
    // MUTATION: invocable_by left out of the compared fields — a redeploy that
    // dropped it, or a handler deployed before the line was added, passes.
    expect(lib.judgeNamespace(namespace([], ["rpc-router"]))).toEqual([
      "message-create: deployed invocable_by=[], function.yaml says [rpc-router]",
    ]);
    expect(lib.judgeNamespace(namespace(["rpc-router"], []))).toEqual([
      "message-create: deployed invocable_by=[rpc-router], function.yaml says []",
    ]);
  });

  it("does not take the order of the parents for a setting", () => {
    const n = namespace(["b", "a"], ["a", "b"]);
    expect(lib.judgeNamespace(n)).toEqual([]);
  });

  it("sends a function whose parents changed, by name", () => {
    const runs = {
      ...OPEN,
      status: "active",
      wasmSha256: "sha-A",
    };
    // MUTATION: the field left out of deployReason — a yaml-only change to
    // invocable_by never reaches the namespace (the build is the same).
    expect(lib.deployReason({ sha256: "sha-A", config: BEHIND, deployed: runs })).toBe(
      "function.yaml changed invocable_by",
    );
    expect(
      lib.deployReason({
        sha256: "sha-A",
        config: BEHIND,
        deployed: { ...runs, invocableBy: ["rpc-router"] },
      }),
    ).toBeNull();
  });
});

describe("who may be called directly, judged on the repo", () => {
  const repo = (over: Repo): Repo => ({
    "rpc-router": { ...OPEN },
    "message-create": { ...BEHIND },
    "call-sweep": { ...OPEN, internal: true },
    "user-create": { ...OPEN },
    ...over,
  });
  const direct = { "user-create": "signup runs before a session exists" };

  it("finds nothing when every handler is behind the router or named as direct", () => {
    expect(lib.judgeInvocation({ repo: repo({}), direct })).toEqual([]);
  });

  it("names a handler that is neither behind the router nor called directly", () => {
    // MUTATION: the check dropped — a new function ships open to every session.
    expect(lib.judgeInvocation({ repo: repo({ "group-create": { ...OPEN } }), direct })).toEqual([
      "group-create: not internal and not in direct-invocable.json, so function.yaml needs invocable_by: [rpc-router] (has [])",
    ]);
    expect(
      lib.judgeInvocation({
        repo: repo({ "group-create": { ...OPEN, invocableBy: ["other"] } }),
        direct,
      }),
    ).toEqual([
      "group-create: not internal and not in direct-invocable.json, so function.yaml needs invocable_by: [rpc-router] (has [other])",
    ]);
  });

  it("names a direct function that is also behind the router", () => {
    // MUTATION: allowing both — the client's direct call is refused 403 on a
    // function the list says it may reach.
    expect(lib.judgeInvocation({ repo: repo({ "user-create": { ...BEHIND } }), direct })).toEqual([
      "user-create: called directly (direct-invocable.json) yet invocable_by [rpc-router]",
    ]);
  });

  it("names a direct entry that is no function, internal, the router, or has no reason", () => {
    expect(
      lib.judgeInvocation({ repo: repo({}), direct: { ...direct, "gone-fn": "was a function" } }),
    ).toEqual(["gone-fn: in direct-invocable.json but no function of this repo"]);
    expect(
      lib.judgeInvocation({ repo: repo({}), direct: { ...direct, "call-sweep": "a cron" } }),
    ).toEqual(["call-sweep: in direct-invocable.json but internal: true, which no client calls"]);
    expect(
      lib.judgeInvocation({ repo: repo({}), direct: { ...direct, "rpc-router": "the socket" } }),
    ).toEqual(["rpc-router: the router is not a handler behind itself"]);
    // MUTATION: an entry without a reason accepted — the list stops explaining itself.
    expect(
      lib.judgeInvocation({ repo: repo({}), direct: { ...direct, "user-create": " " } }),
    ).toEqual(["user-create: in direct-invocable.json with no reason"]);
  });

  it("names parents on a function Orama refuses them on", () => {
    expect(
      lib.judgeInvocation({
        repo: repo({ "call-sweep": { ...OPEN, internal: true, invocableBy: ["rpc-router"] } }),
        direct,
      }),
    ).toEqual(["call-sweep: invocable_by [rpc-router], which Orama refuses on this function"]);
    expect(
      lib.judgeInvocation({
        repo: repo({ "rpc-router": { ...OPEN, invocableBy: ["rpc-router"] } }),
        direct,
      }),
    ).toEqual(["rpc-router: invocable_by [rpc-router], which Orama refuses on this function"]);
  });

  it("deploys the parent before the functions that name it", () => {
    const names = ["account-vanish", "message-create", "rpc-router", "user-create"];
    // MUTATION: plain alphabetical order — on a fresh namespace Orama refuses
    // every handler that sorts before rpc-router ("deploy it first").
    expect(lib.deployOrder(names, repo({ "account-vanish": { ...BEHIND } }))).toEqual([
      "rpc-router",
      "account-vanish",
      "message-create",
      "user-create",
    ]);
    expect(lib.deployOrder(["user-create"], repo({}))).toEqual(["user-create"]);
  });
});

describe("this repo", () => {
  const repo = lib.readRepo(ROOT);
  const direct = lib.readDirect(ROOT);

  it("holds every handler behind the router, apart from the ones named as direct", () => {
    expect(lib.judgeInvocation({ repo, direct })).toEqual([]);
  });

  it("sends the router before any handler that names it", () => {
    const names = Object.keys(repo).sort();
    expect(names.some(n => repo[n].invocableBy.includes("rpc-router"))).toBe(true);
    expect(lib.deployOrder(names, repo)[0]).toBe("rpc-router");
  });

  /** Every .ts/.tsx file under src/, as [relative path, text]. */
  const sources = (): [string, string][] =>
    (readdirSync(join(ROOT, "src"), { recursive: true }) as string[])
      .filter(f => /\.(ts|tsx)$/.test(f))
      .map(f => [f, readFileSync(join(ROOT, "src", f), "utf8")]);

  /** The op of every `authRpcInvoke("op", …)` call, as the function it names. */
  const authRpcFunctions = (): string[] =>
    sources()
      .filter(([f]) => f !== join("auth", "authRpc.ts"))
      .flatMap(([, text]) =>
        [...text.matchAll(/authRpcInvoke(?:<[\s\S]*?>)?\(\s*"([^"]+)"/g)].map(m =>
          m[1].replace(/\./g, "-"),
        ),
      );

  /** Every `gatewayFunctionUrl("name")` — a function the SDK or a fetch names. */
  const gatewayFunctions = (): string[] =>
    sources().flatMap(([, text]) =>
      [...text.matchAll(/gatewayFunctionUrl\(\s*"([^"]+)"/g)].map(m => m[1]),
    );

  it("finds the client's direct callers (the scan is not blind)", () => {
    // An absent finding is not an empty one: a scan that stopped matching
    // would pass the test below on nothing.
    expect(new Set(authRpcFunctions())).toEqual(
      new Set([
        "device-revoke-self",
        "sync-backfill",
        "user-create",
        "user-find-by-wallet",
        "user-finalize",
        "user-snapshot",
        "username-check",
        "users-reconcile",
      ]),
    );
    expect(new Set(gatewayFunctions())).toEqual(
      new Set(["nft-verify", "rpc-btc-http", "rpc-evm-http", "rpc-solana-http"]),
    );
  });

  it("names, in direct-invocable.json, every function the client calls over the gateway's own routes", () => {
    // MUTATION: a hook that goes back to authRpcInvoke("user.search") — the
    // function is behind the router, so the gateway answers 403
    // FUNCTION_NOT_DIRECTLY_INVOCABLE on a build that was never tried offline.
    const called = [...new Set([...authRpcFunctions(), ...gatewayFunctions()])].sort();
    expect(called.filter(name => !(name in direct))).toEqual([]);
  });

  it("keeps the directory's publication and the profile functions on the router's socket", () => {
    // The profile functions are router calls only. The
    // account publishes its own intro records through the router.
    for (const name of [
      "directory-publish",
      "profile-publish",
      "profile-fetch",
      "keyring-publish",
      "keyring-fetch",
      "profile-escrow-fetch",
      "join-request-admins",
      "username-set",
    ]) {
      expect(name in direct).toBe(false);
      expect(repo[name].invocableBy).toEqual(["rpc-router"]);
    }
    // The directory functions that stay direct say why: signup has no session, and
    // a private lookup names no searcher. The checkout lookup
    // (user-find-by-username) is removed: the retired web checkout is retired by the payments plan.
    expect(Object.keys(direct)).toEqual(
      expect.arrayContaining(["username-check", "directory-evaluate", "directory-find"]),
    );
    // MUTATION: an authenticated lookup back — the server learns who looked for whom.
    expect("user-lookup" in repo).toBe(false);
    expect("username-verify" in repo).toBe(false);
    expect("user-find-by-username" in repo).toBe(false);
    expect("user-find-by-username" in direct).toBe(false);
    expect("user-search" in repo).toBe(false);
    expect("user-profile-update" in repo).toBe(false);
    // The DM relation's functions left the server. MUTATION:
    // one of them restored — a server row naming a pair again.
    for (const gone of [
      "conversation-create-direct",
      "message-request-push-handler",
      "friend-invite-create",
      "friend-invite-accept",
      "presence-update",
      "presence-snapshot",
      "user-wallets",
      "group-addable-friends",
      "block-user",
      "block-user-remove",
      "conversation-mute",
      "conversation-unmute",
      "conversation-pin",
      "conversation-unpin",
      "conversation-folder-set",
      "conversation-folder-delete",
      "conversation-folder-assign",
      "conversation-background-set",
      "conversation-background-clear-all",
    ]) {
      expect([gone, gone in repo, gone in direct]).toEqual([gone, false, false]);
    }
  });
});

describe("the refusal a client can be answered with", () => {
  const body = {
    ok: false,
    error: {
      code: "FUNCTION_NOT_DIRECTLY_INVOCABLE",
      message: '"profile-publish" runs only when rpc-router calls it',
      retryable: false,
    },
  };

  it("is never retried, by its code and by the gateway's flag", () => {
    // MUTATION: the code added to the transient list — an op sent to the wrong
    // route is asked again for as long as the outbox retries.
    expect(isTransientRpcCode("FUNCTION_NOT_DIRECTLY_INVOCABLE")).toBe(false);
    expect(refusalOf(body, 403)).toMatchObject({
      code: "FUNCTION_NOT_DIRECTLY_INVOCABLE",
      retryable: false,
    });
    // The flag left out: the code alone decides, and it says final.
    const flagless = { ok: false, error: { ...body.error, retryable: undefined } };
    expect(refusalOf(flagless, 403).retryable).toBe(false);
  });

  it("reaches a caller as an RpcError that carries its code", () => {
    const err = new RpcError({
      code: "FUNCTION_NOT_DIRECTLY_INVOCABLE",
      message: body.error.message,
    });
    expect(err.code).toBe("FUNCTION_NOT_DIRECTLY_INVOCABLE");
    expect(err.retryable).toBe(false);
  });
});

/**
 * Every op the client names is one the server serves.
 *
 * `serverless/group-addable-friends` is deleted; the public group's add-member
 * picker still asked `group.addable-friends`, the router dispatched it to a function
 * that no longer exists, the call timed out after 8 s and the picker drew nobody.
 * Nothing said so before a phone did. Here the client's ops are read from the
 * sources and each must be served: by a function of this repo the router reaches
 * (the op's dots as dashes, `opToHandlerName`; not `internal`), or by the router
 * itself (a `case` of `handleRPC` that calls its own handler: `door.mint`,
 * `call-cap.mint`). An outbox op the flusher never sends as an RPC (the delivery
 * plane's, the group log's append, the uploads) is its own road's, read from the
 * flusher's own branches.
 */
describe("every op the client names is served", () => {
  const SERVERLESS = join(ROOT, "serverless");
  const OP = String.raw`[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+`;
  /** A generic argument list, `<A, { b: C<D> }>`, nested three deep. */
  const GENERIC = String.raw`(?:<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)?`;

  /** The functions of this repo the router can reach: name -> internal. */
  const functions = (): Map<string, boolean> => {
    const out = new Map<string, boolean>();
    for (const d of readdirSync(SERVERLESS)) {
      let yaml: string;
      try {
        yaml = readFileSync(join(SERVERLESS, d, "function.yaml"), "utf8");
      } catch {
        continue;
      }
      out.set(d, /^internal:\s*true\b/m.test(yaml));
    }
    return out;
  };

  /** The ops the router answers itself: a `case` of handleRPC that calls a handler. */
  const routerOwnOps = (): string[] => {
    const go = ["function.go", "doors.go"]
      .map(f => readFileSync(join(SERVERLESS, "rpc-router", f), "utf8"))
      .join("\n");
    const consts = new Map(
      [...go.matchAll(new RegExp(String.raw`\b(op\w+)\s*=\s*"(${OP})"`, "g"))].map(m => [
        m[1],
        m[2],
      ]),
    );
    const body = /func handleRPC\([\s\S]*?\n\}/.exec(go)?.[0] ?? "";
    // And the op the router answers itself on a TURN-cap socket:
    // only in the router's own invocation does the gateway draw a TURN
    // credential's random subject, so no function serves it.
    const turnCap = /func handleTurnCapFrame\([\s\S]*?\n\}/.exec(go)?.[0] ?? "";
    return [
      ...[...body.matchAll(/case ([\w, ]+):\s*\n\s*handle\w+\(/g)].flatMap(m =>
        m[1].split(",").map(c => consts.get(c.trim()) ?? `?${c.trim()}`),
      ),
      ...[...turnCap.matchAll(/f\.Op == (op\w+):\s*\n\s*answer\w+\(/g)].map(
        m => consts.get(m[1]) ?? `?${m[1]}`,
      ),
    ];
  };

  const sources = (): [string, string][] =>
    (readdirSync(join(ROOT, "src"), { recursive: true }) as string[])
      .filter(f => /\.(ts|tsx)$/.test(f))
      .map(f => [f, readFileSync(join(ROOT, "src", f), "utf8")]);

  /**
   * `const NAME = "op"` and `const NAMES = { key: "op", … }` across src/, and every upper-case
   * constant declared at all (`declared`): a name declared with a value that is no op is known
   * not to be one; a name declared nowhere is one the scan cannot read, and is said.
   */
  const constants = (texts: [string, string][]) => {
    const scalar = new Map<string, string>();
    const object = new Map<string, Record<string, string>>();
    const declared = new Set<string>();
    for (const [, t] of texts) {
      for (const m of t.matchAll(/\b(?:const|let|var)\s+([A-Z][A-Z0-9_]*)\b/g)) declared.add(m[1]);
      for (const m of t.matchAll(
        new RegExp(String.raw`\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*"(${OP})"`, "g"),
      ))
        scalar.set(m[1], m[2]);
      for (const m of t.matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*(?::[^=]+)?=\s*\{([\s\S]*?)\}/g)) {
        const members: Record<string, string> = {};
        for (const k of m[2].matchAll(new RegExp(String.raw`(\w+|"[^"]+")\s*:\s*"(${OP})"`, "g")))
          members[k[1].replace(/"/g, "")] = k[2];
        if (Object.keys(members).length > 0) object.set(m[1], members);
      }
    }
    return { scalar, object, declared };
  };

  /** An op where an argument goes: a literal, or a constant (`NAME`, `NAMES.member`). */
  const ARG = String.raw`(?:"(${OP})"|([A-Z][A-Z0-9_]*)(?:\.(\w+))?\b)`;
  /**
   * Where a client names an op: the first argument of `.invoke`, `authRpcInvoke`
   * and the router wrapper `invokeRouter`; the second of the mailbox reader `fetchKeyMailbox`
   * (after its rpc) and of the door plane, `caller.call(door, op)` / `callWithToken(token, op)`;
   * the third of `sendCallFrame(pool, door, op)`.
   */
  const OP_SITES: RegExp[] = [
    new RegExp(
      String.raw`(?:\.invoke|\bauthRpcInvoke|\binvokeRouter)\s*${GENERIC}\(\s*${ARG}`,
      "g",
    ),
    new RegExp(
      String.raw`(?:\bfetchKeyMailbox|\.call|\bcallWithToken)\s*${GENERIC}\(\s*[\w.!]+\s*,\s*${ARG}`,
      "g",
    ),
    new RegExp(String.raw`\bsendCallFrame\s*\(\s*[\w.!]+\s*,\s*[\w.!]+\s*,\s*${ARG}`, "g"),
  ];

  /** Each op a source names where an op goes, as [file, op]; an unresolved constant as `?NAME`. */
  const clientOps = (): { invoked: [string, string][]; queued: [string, string][] } => {
    const texts = sources();
    const { scalar, object, declared } = constants(texts);
    const resolve = (literal?: string, name?: string, member?: string) =>
      literal ??
      (member ? object.get(name!)?.[member] : scalar.get(name!)) ??
      `?${name}${member ? `.${member}` : ""}`;
    const invoked: [string, string][] = [];
    const queued: [string, string][] = [];
    for (const [f, t] of texts) {
      for (const site of OP_SITES)
        for (const m of t.matchAll(site)) invoked.push([f, resolve(m[1], m[2], m[3])]);
      // An outbox row's `op: "op"` / `op: OP_CONST`, and `op: cond ? "a.b" : "c.d"`.
      for (const m of t.matchAll(new RegExp(String.raw`\bop:\s*${ARG}`, "g"))) {
        const op = resolve(m[1], m[2], m[3]);
        // A constant declared with a value that is no op (an object, a kind) is not one; a
        // constant the scan cannot find declared is said, never dropped.
        // MUTATION: every unresolved constant dropped — a queued op of a deleted function hides.
        if (op.startsWith("?") && declared.has(m[2]) && !object.has(m[2])) continue;
        queued.push([f, op]);
      }
      for (const m of t.matchAll(
        new RegExp(String.raw`\bop:\s*[^,\n?]+\?\s*"(${OP})"\s*:\s*"(${OP})"`, "g"),
      ))
        queued.push([f, m[1]], [f, m[2]]);
    }
    return { invoked, queued };
  };

  /** The ops a type names as a union of literals (`DoorOp`): every one a socket may send. */
  const unionOps = (file: string, type: string): string[] => {
    const t = readFileSync(join(ROOT, "src", file), "utf8");
    const body = new RegExp(String.raw`export type ${type} =([^;]+);`).exec(t)?.[1] ?? "";
    return [...body.matchAll(new RegExp(String.raw`"(${OP})"`, "g"))].map(m => m[1]);
  };

  /** The outbox ops the flusher hands to their own road, never to `rpc.invoke`. */
  const notAnRpc = new Set<string>([
    ...DELIVERY_OPS,
    GROUP_LOG_APPEND_OP,
    QUEUED_UPLOAD_OP,
    AVATAR_UPLOAD_OP,
  ]);

  const judge = (
    ops: [string, string][],
    fns: Map<string, boolean>,
    own: readonly string[],
  ): string[] =>
    ops
      .filter(([, op]) => {
        if (own.includes(op)) return false;
        const fn = op.replace(/\./g, "-");
        return !(fns.has(fn) && fns.get(fn) === false && fn !== lib.ROUTER);
      })
      .map(([f, op]) => {
        const fn = op.replace(/\./g, "-");
        const why = op.startsWith("?")
          ? "an op constant the scan cannot resolve"
          : fns.get(fn)
            ? `serverless/${fn} is internal`
            : `no serverless/${fn}`;
        return `${op} (${f}): ${why}`;
      });

  it("reads what the router serves (the read is not blind)", () => {
    const fns = functions();
    expect(fns.size).toBeGreaterThan(100);
    expect(fns.get("participant-add")).toBe(false);
    expect(routerOwnOps().sort()).toEqual(["call-cap.mint", "door.mint", "turn.credentials"]);
  });

  it("finds the client's ops in each form (the scan is not blind)", () => {
    const { invoked, queued } = clientOps();
    const named = new Set(invoked.map(([, op]) => op));
    // A literal, a scalar constant, an object constant's member, an authRpcInvoke.
    for (const op of ["turn.credentials", "call-cap.mint", "user.create", "store.refresh"])
      expect([op, named.has(op)]).toEqual([op, true]);
    const rows = new Set(queued.map(([, op]) => op));
    for (const op of ["participant.add", "message.create", "grp.send"])
      expect([op, rows.has(op)]).toEqual([op, true]);
  });

  it("names an op no function serves, and one served only internally", () => {
    // MUTATION: the judge passing every op — the dead picker op ships again.
    const fns = new Map([
      ["participant-add", false],
      ["prune-events-log", true],
    ]);
    expect(
      judge(
        [
          ["a.ts", "participant.add"],
          ["b.ts", "group.addable-friends"],
          ["c.ts", "prune.events-log"],
          ["d.ts", "door.mint"],
          ["e.ts", "?SOME_OP"],
        ],
        fns,
        ["door.mint"],
      ),
    ).toEqual([
      "group.addable-friends (b.ts): no serverless/group-addable-friends",
      "prune.events-log (c.ts): serverless/prune-events-log is internal",
      "?SOME_OP (e.ts): an op constant the scan cannot resolve",
    ]);
  });

  it("every op the client invokes is served", () => {
    expect(judge(clientOps().invoked, functions(), routerOwnOps())).toEqual([]);
  });

  it("reads the wrapped and the door plane's forms, and says what it cannot resolve", () => {
    const named = new Set(clientOps().invoked.map(([, op]) => op));
    // MUTATION (only `.invoke` / `authRpcInvoke` read): these reach a function and a deleted one
    // would not be named.
    for (const op of [
      "group.index-put", // invokeRouter(GROUP_INDEX_PUT_OP, …)
      "archivekey.fetch-shares", // fetchKeyMailbox(rpc, "archivekey.fetch-shares", …)
      "door.keys", // caller.call(door, "door.keys") / callWithToken(token, "door.keys")
      "door.presence",
      "mailbox.deposit", // sendCallFrame(pool, door, "mailbox.deposit", …)
    ])
      expect([op, named.has(op)]).toEqual([op, true]);
  });

  it("every op a door socket or a call-cap socket may send is served", () => {
    // The sockets' ops are typed unions: every member is a frame the router hands to a function.
    // MUTATION: a door function deleted while its op stays in `DoorOp` — no scan names it.
    const door = unionOps("infrastructure/delivery/interfaces.ts", "DoorOp");
    expect(door).toEqual(
      expect.arrayContaining(["mailbox.deposit", "door.keys", "door.profile", "door.presence"]),
    );
    const socketOps: [string, string][] = [
      ...door.map(op => ["DoorOp", op] as [string, string]),
      ...Object.values(GROUP_CALL_OPS).map(op => ["GROUP_CALL_OPS", op] as [string, string]),
    ];
    expect(judge(socketOps, functions(), routerOwnOps())).toEqual([]);
  });

  it("every op the outbox sends as an RPC is served", () => {
    // The flusher's own roads, read from its branches: a row of these never reaches
    // `rpc.invoke`. MUTATION: a branch removed — the op would be sent to the router.
    const flusher = readFileSync(
      join(ROOT, "src", "infrastructure", "sync", "OutboxFlusher.ts"),
      "utf8",
    );
    expect(flusher).toMatch(/if \(isDeliveryOp\(row\.op\)\) \{\s*[\s\S]{0,200}startDelivery/);
    expect(flusher).toMatch(/if \(row\.op === GROUP_LOG_APPEND_OP\) \{[\s\S]{0,200}startGroupLog/);
    expect(flusher).toContain("return op === QUEUED_UPLOAD_OP || op === AVATAR_UPLOAD_OP;");
    const sent = clientOps().queued.filter(([, op]) => !notAnRpc.has(op));
    expect(judge(sent, functions(), routerOwnOps())).toEqual([]);
  });
});
