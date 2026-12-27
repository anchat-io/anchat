/**
 * The development build's tier switch (serverless/subscription-tier-switch, op
 * `subscription.tier-switch`): the owner sets his own account's tier to test the
 * tier gates on the development namespace (the config overlay's development-only.json).
 *
 * It is a self-grant — the class of the deleted `subscription-create` — so the
 * one line of defence is that the function exists on that namespace alone. What
 * holds it there is held here: the manifest (serverless/development-only.json), the
 * deploy's plan (left out of a bulk deploy elsewhere, `--only` refused), the
 * guard's judgement both ways, and the Settings row drawn only in the
 * development build. With it: the renewal grace belongs to a PAID row only (an
 * ended ADMIN row must end its tier at once), and the account's devices take
 * the switch's rows through the one writer of a subscriptions row.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import {
  applySubscriptionCreated,
  applySubscriptionSwitched,
  registerAccountApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/account";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { switchTier, TIER_SWITCH_OP } from "@/variants/development/switchTier";
import { orderKeyOf } from "@/infrastructure/sync/outboxOrder";
import { getSubscriptionState } from "@/features/subscription/tier";
import { ENV, parseAppVariant } from "@/config/env";
import type { Subscription } from "@/features/subscription/types";
import { subscriptionLine } from "../helpers/subscriptionLine";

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
interface DevelopmentOnly {
  namespace: string | null;
  functions: Record<string, string>;
}
interface Lib {
  readRepo(root: string): Repo;
  readDevelopmentOnly(root: string): DevelopmentOnly;
  judgeDevelopmentOnly(a: { repo: Repo; developmentOnly: DevelopmentOnly }): string[];
  planDevelopmentOnlyDeploy(a: {
    developmentOnly: DevelopmentOnly;
    namespaceId: string;
    names: string[];
    only: Set<string> | null;
  }): { names: string[]; leftOut: string[]; refused: string[] };
  targetNamespaceId(networkGateway: string, namespace: string): string;
  judgeNamespace(a: unknown): string[];
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const lib: Lib = require("../../scripts/deploy-guard-lib.cjs");

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const FN = "subscription-tier-switch";

/** Every file under `dir` (relative to the repo) whose name matches `re`. */
function filesUnder(dir: string, re: RegExp): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (re.test(name)) out.push(relative(ROOT, p));
    }
  };
  walk(join(ROOT, dir));
  return out;
}

// -----------------------------------------------------------------------------
// The manifest
// -----------------------------------------------------------------------------

describe("serverless/development-only.json, and the overlay's development namespace", () => {
  // The function list is the repo's; the namespace is the config overlay's
  // (the example overlay here, tests/env.ts).
  const developmentOnly = lib.readDevelopmentOnly(ROOT);

  it("keeps the tier switch on the development namespace, and names only functions of this repo", () => {
    // Network AND namespace: `example-ns` on testnet is the production app's.
    expect(developmentOnly.namespace).toBe("devnet/example-ns");
    expect(Object.keys(developmentOnly.functions)).toContain(FN);
    expect(lib.judgeDevelopmentOnly({ repo: lib.readRepo(ROOT), developmentOnly })).toEqual([]);
  });

  it("names an entry that is no function, or has no reason", () => {
    // MUTATION: the judgement reading nothing — a misspelt entry keeps the real
    // function off no namespace at all.
    expect(
      lib.judgeDevelopmentOnly({
        repo: lib.readRepo(ROOT),
        developmentOnly: {
          namespace: "devnet/example-ns",
          functions: { "subscription-tier-swich": "x", [FN]: " " },
        },
      }),
    ).toEqual([
      "subscription-tier-swich: in development-only.json but no function of this repo",
      `${FN}: in development-only.json with no reason`,
    ]);
    expect(
      lib.judgeDevelopmentOnly({ repo: {}, developmentOnly: { namespace: "", functions: {} } }),
    ).toEqual([
      "development-only.json: names no namespace (a <network>/<namespace>, or null for none)",
    ]);
    // MUTATION: a bare name accepted — it would match testnet's example-ns too.
    expect(
      lib.judgeDevelopmentOnly({
        repo: {},
        developmentOnly: { namespace: "example-ns", functions: {} },
      }),
    ).toEqual(['development-only.json: its namespace "example-ns" is not <network>/<namespace>']);
  });
});

// -----------------------------------------------------------------------------
// The deploy
// -----------------------------------------------------------------------------

describe("a deploy sends a development-only function to its namespace and nowhere else", () => {
  const developmentOnly: DevelopmentOnly = {
    namespace: "devnet/example-ns",
    functions: { [FN]: "a self-grant" },
  };
  const names = ["message-create", FN, "user-create"];
  // The production app's namespace: the same NAME as the development one, on testnet.
  const TESTNET = lib.targetNamespaceId("https://testnet.orama.test", "example-ns");

  it("judges the target by the network its gateway is on, never the name alone", () => {
    expect(TESTNET).toBe("testnet/example-ns");
    expect(lib.targetNamespaceId("https://devnet.orama.test", "example-ns")).toBe(
      "devnet/example-ns",
    );
    // An unknown gateway is refused by name, never read as one of the two.
    expect(() => lib.targetNamespaceId("https://orama.test", "example-ns")).toThrow(
      /no known Orama network/,
    );
    // MUTATION: a bare name compared — testnet's example-ns reads as devnet's.
    expect(() =>
      lib.planDevelopmentOnlyDeploy({
        developmentOnly,
        namespaceId: "example-ns",
        names,
        only: null,
      }),
    ).toThrow(/not a <network>\/<namespace> id/);
  });

  it("leaves it out of a bulk deploy to any other namespace, testnet's example-ns first", () => {
    for (const namespaceId of [TESTNET, "devnet/other-ns", "testnet/other-ns"]) {
      // MUTATION: the namespace compared the wrong way round, by name, or not at
      // all — a full deploy of testnet sends the self-grant with everything else.
      expect(
        lib.planDevelopmentOnlyDeploy({ developmentOnly, namespaceId, names, only: null }),
      ).toEqual({
        names: ["message-create", "user-create"],
        leftOut: [FN],
        refused: [],
      });
    }
  });

  it("refuses a deploy that names it, on any other namespace (one function by hand included)", () => {
    const plan = lib.planDevelopmentOnlyDeploy({
      developmentOnly,
      namespaceId: TESTNET,
      names: [FN],
      only: new Set([FN, "message-create"]),
    });
    // MUTATION: --only read as "the operator asked for it" — `pnpm deploy:function`
    // puts it on testnet.
    expect(plan.refused).toEqual([FN]);
  });

  it("with no development namespace (null), leaves it out everywhere", () => {
    const none: DevelopmentOnly = { namespace: null, functions: { [FN]: "a self-grant" } };
    for (const namespaceId of ["devnet/example-ns", "testnet/other-ns"]) {
      expect(
        lib.planDevelopmentOnlyDeploy({ developmentOnly: none, namespaceId, names, only: null }),
      ).toEqual({
        names: ["message-create", "user-create"],
        leftOut: [FN],
        refused: [],
      });
    }
  });

  it("sends it on its own namespace like any other function", () => {
    expect(
      lib.planDevelopmentOnlyDeploy({
        developmentOnly,
        namespaceId: "devnet/example-ns",
        names,
        only: new Set([FN]),
      }),
    ).toEqual({ names, leftOut: [], refused: [] });
  });

  it("is the plan the deploy script follows, before anything is built or sent", () => {
    // The deploy decides what it sends in deploy-plan.cjs, before deploy-run.cjs
    // builds anything (a refusal there is exit 2 with nothing built:
    // tests/specs/deploy-run.test.ts, "a development-only function named for another
    // namespace").
    const script = read("scripts/deploy-plan.cjs");
    // MUTATION: the plan computed and its names not used, or the refusal not refusing.
    expect(script).toMatch(/const fnDirs = plan\.names;/);
    expect(script).toMatch(/if \(plan\.refused\.length > 0\) \{\s*throw new Refusal\(/);
    // `pnpm deploy:function:*` is the same script with --only: no second path.
    const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      if (/orama function deploy/.test(cmd)) throw new Error(`${name} deploys outside the plan`);
      if (name.startsWith("deploy:function")) expect(cmd).toMatch(/deploy-all-functions\.mjs/);
    }
  });
});

// -----------------------------------------------------------------------------
// The guard
// -----------------------------------------------------------------------------

describe("the deploy guard holds a development-only function both ways", () => {
  const CONFIG: Config = {
    internal: false,
    public: false,
    memory: 64,
    timeout: 30,
    retryCount: 0,
    retryDelay: 5,
    invocableBy: ["rpc-router"],
    openToPendingDevices: false,
  };
  const namespaceWith = (namespaceId: string, deployed: string[]) => ({
    namespace: namespaceId.split("/")[1],
    namespaceId,
    repo: { "message-create": { ...CONFIG }, [FN]: { ...CONFIG } },
    manifest: {},
    listed: deployed.map(name => ({ name, status: "active" })),
    held: Object.fromEntries(
      deployed.map(name => [name, [{ version: "1", cid: `Qm-${name}`, status: "active" }]]),
    ),
    deployed: Object.fromEntries(
      deployed.map(name => [
        name,
        {
          ...CONFIG,
          name,
          namespace: namespaceId.split("/")[1],
          status: "active",
          cid: `Qm-${name}`,
          wasmSha256: null,
        },
      ]),
    ),
    triggers: Object.fromEntries(deployed.map(name => [name, []])),
    secrets: { read: [], held: [], optional: [] },
    webrtc: { wanted: { require_admission: true }, held: { require_admission: true } },
    developmentOnly: { namespace: "devnet/example-ns", functions: { [FN]: "a self-grant" } },
  });

  it("on its namespace, holds it to the repo like any other", () => {
    expect(lib.judgeNamespace(namespaceWith("devnet/example-ns", ["message-create", FN]))).toEqual(
      [],
    );
    // MUTATION: a development-only function never required — devnet silently lacks it.
    expect(lib.judgeNamespace(namespaceWith("devnet/example-ns", ["message-create"]))).toEqual([
      `${FN}: a function of this repo is not deployed`,
    ]);
  });

  it("anywhere else, names it deployed, and does not miss it absent", () => {
    // MUTATION: the finding dropped — testnet runs the self-grant and the guard says OK.
    for (const id of ["testnet/example-ns", "devnet/other-ns"]) {
      expect(lib.judgeNamespace(namespaceWith(id, ["message-create", FN]))).toEqual([
        `${FN}: development-only function deployed on ${id} (development-only.json: only on devnet/example-ns)`,
      ]);
      // MUTATION: its absence read as "missing" — the guard asks for it on testnet.
      expect(lib.judgeNamespace(namespaceWith(id, ["message-create"]))).toEqual([]);
    }
  });

  it("refuses to judge without the target's network-qualified id", () => {
    const n: Record<string, unknown> = namespaceWith("testnet/example-ns", ["message-create", FN]);
    delete n.namespaceId;
    // MUTATION: the id defaulted from the name — testnet's example-ns judged as devnet's.
    expect(() => lib.judgeNamespace(n)).toThrow(/no namespaceId/);
    expect(read("scripts/deploy-guard-run.cjs")).toMatch(
      /namespaceId = lib\.targetNamespaceId\(networkGateway, want\.namespace\)/,
    );
  });

  it("refuses to judge without the manifest, rather than read no list as none", () => {
    const n: Record<string, unknown> = namespaceWith("devnet/other-ns", ["message-create", FN]);
    delete n.developmentOnly;
    expect(() => lib.judgeNamespace(n)).toThrow(/no development-only manifest/);
    expect(read("scripts/deploy-guard-run.cjs")).toMatch(
      /developmentOnly: lib\.readDevelopmentOnly\(root\)/,
    );
  });
});

// -----------------------------------------------------------------------------
// The function, the router and the outbox
// -----------------------------------------------------------------------------

describe("the op", () => {
  it("is reached only through the router, by a device the account approved", () => {
    const config = lib.readRepo(ROOT)[FN];
    expect(config.invocableBy).toEqual(["rpc-router"]);
    expect(config.openToPendingDevices).toBe(false);
    expect(config.internal).toBe(false);
    expect(read(`serverless/${FN}/function.go`)).toMatch(/oh\.RequireFinishedCaller\(\)/);
  });

  it("runs in socket order on the router, and in order in the outbox", () => {
    const router = read("serverless/rpc-router/function.go");
    const block = /var runsInOrder = map\[string\]bool\{([\s\S]*?)\n\}/.exec(router)?.[1] ?? "";
    expect(block).toMatch(/"subscription\.tier-switch":\s*true/);
    expect(orderKeyOf(TIER_SWITCH_OP, { user_id: "me", tier: "VIP", days: 7 })).toBe(
      "tier-switch:me",
    );
  });
});

describe("switchTier", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const outbox = () => new OutboxRepository(f.db as never, "me");
  const queued = () =>
    f.raw.prepare(`SELECT op, payload, order_key FROM outbox ORDER BY rowid`).all() as {
      op: string;
      payload: string;
      order_key: string | null;
    }[];

  it("queues one outbox row, keyed on the account, and nothing else", async () => {
    await switchTier({ userId: "me", tier: "VIP", days: 7 }, { db: f.db, outbox: outbox() });
    await switchTier({ userId: "me", tier: "FREE" }, { db: f.db, outbox: outbox() });
    // CLEAR: no test tier — the lines and the NFT decide again.
    await switchTier({ userId: "me", tier: "CLEAR" }, { db: f.db, outbox: outbox() });
    const rows = queued();
    expect(rows.map(r => [r.op, JSON.parse(r.payload), r.order_key])).toEqual([
      [TIER_SWITCH_OP, { user_id: "me", tier: "VIP", days: 7 }, "tier-switch:me"],
      [TIER_SWITCH_OP, { user_id: "me", tier: "FREE" }, "tier-switch:me"],
      [TIER_SWITCH_OP, { user_id: "me", tier: "CLEAR" }, "tier-switch:me"],
    ]);
  });

  it("refuses days the function would refuse, and queues nothing", async () => {
    for (const input of [
      { tier: "PREMIUM" as const },
      { tier: "VIP" as const, days: 0 },
      { tier: "VIP" as const, days: 31 },
      { tier: "VIP" as const, days: 1.5 },
      { tier: "FREE" as const, days: 3 },
      { tier: "CLEAR" as const, days: 3 },
    ]) {
      await expect(
        switchTier({ userId: "me", ...input }, { db: f.db, outbox: outbox() }),
      ).rejects.toThrow(/switchTier/);
    }
    expect(queued()).toEqual([]);
  });
});

// -----------------------------------------------------------------------------
// The grace
// -----------------------------------------------------------------------------

describe("access is the line's access_until, on the server and on the device", () => {
  // The server stores the grace (access_until, migrations 0196
  // and 0198) and every read asks the one predicate: the server through
  // oh.SubscriptionGrantsSQL, the device's reader the same text over its own
  // copy of the table. No copy of the old rule (a 7-day grace derived from a
  // PAYMENT source) is left on either side.
  const GRANTS = "(access_until IS NULL OR access_until > datetime('now'))";
  const READERS = [
    "serverless/oramahost/rpc.go",
    "serverless/oramahost/subscriptionstack.go",
    "serverless/sync-backfill/function.go",
  ];

  it("in every server and client read that grants a tier", () => {
    // MUTATION: a server reader with its own predicate again.
    for (const path of READERS)
      expect([path, /SubscriptionGrantsSQL/.test(read(path))]).toEqual([path, true]);
    expect(read("serverless/oramahost/entitlement.go")).toContain(
      `const SubscriptionGrantsSQL = \`${GRANTS}\``,
    );
    // MUTATION: the device's reader on expires_at again — a refunded store line
    // (access_until now, expires_at a month ahead) keeps its tier here.
    // The statement lives in `tierWithin.ts`: `resolveTier` and the transaction's
    // read both ask it.
    expect(read("src/features/subscription/tierWithin.ts")).toContain(`AND ${GRANTS}`);
    expect(read("src/features/subscription/services/SubscriptionService.ts")).toContain(
      "readAll<Subscription>(GRANTING_LINE_SQL, [userId])",
    );
  });

  it("and no copy of the old rule is left anywhere", () => {
    const sources = [...filesUnder("serverless", /\.go$/), ...filesUnder("src", /\.(ts|tsx)$/)];
    expect(sources.length).toBeGreaterThan(200);
    const old = sources.filter(p =>
      /source\s*(<>|!=)\s*'TRIAL'|source\s*=\s*'PAYMENT'|"PAYMENT"|expires_at > datetime\('now', ?'-7 days'\)|GRACE_PERIOD_DAYS/.test(
        read(p),
      ),
    );
    expect(old).toEqual([]);
  });

  it("in the client's state: the two dates, never the source", () => {
    const DAY = 86_400_000;
    const at = (ms: number) => new Date(Date.now() + ms).toISOString();
    const line = (over: Partial<Subscription>): Subscription =>
      subscriptionLine({ tier: "VIP", ...over });
    // An ADMIN or TRIAL line past its end: access_until = expires_at.
    expect(
      getSubscriptionState(line({ source: "ADMIN", expires_at: at(-DAY), access_until: at(-DAY) })),
    ).toBe("EXPIRED");
    expect(
      getSubscriptionState(line({ source: "TRIAL", expires_at: at(-DAY), access_until: at(-DAY) })),
    ).toBe("EXPIRED");
    // A crypto line past its period, inside the grace the server stored.
    expect(
      getSubscriptionState(
        line({ source: "CRYPTO", expires_at: at(-DAY), access_until: at(6 * DAY) }),
      ),
    ).toBe("GRACE");
    // MUTATION: ACTIVE decided on expires_at first — a refunded store line
    // (access_until passed, its period still running) keeps VIP.
    expect(
      getSubscriptionState(
        line({
          source: "APPLE",
          store_product_id: "com.example.anchat.dev.vip.1m",
          expires_at: at(20 * DAY),
          access_until: at(-1000),
          state: "REVOKED",
          revoked_at: at(-1000),
          revoke_reason: "REFUND",
        }),
      ),
    ).toBe("EXPIRED");
    // A lifetime grant never ends.
    expect(
      getSubscriptionState(line({ source: "ADMIN", expires_at: null, access_until: null })),
    ).toBe("ACTIVE");
  });
});

// -----------------------------------------------------------------------------
// The account's devices
// -----------------------------------------------------------------------------

describe("subscription.switched reaches the account's devices through the one writer of a row", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });

  const event = (seq: number, type: string) =>
    ({ topic: "user/me/account", seq, type, server_timestamp: 0 }) as never;
  const deps = {} as never;
  const rowsOf = () =>
    f.raw
      .prepare(
        `SELECT subscription_id, tier, source, expires_at, server_seq FROM subscriptions ORDER BY subscription_id`,
      )
      .all();
  // A line as the wire carries it: every field of the contract.
  const trial: Record<string, unknown> & Subscription = {
    ...subscriptionLine({
      subscription_id: "sub_trial_me",
      source: "TRIAL",
      starts_at: "2026-11-01T10:00:00.000Z",
      expires_at: "2026-11-08 10:00:00",
      access_until: "2026-11-08 10:00:00",
      created_at: "2026-11-01T10:00:00.000Z",
      updated_at: "2026-11-01T10:00:00.000Z",
    }),
  };
  const ended = {
    ...trial,
    expires_at: "2026-11-03 10:00:00",
    access_until: "2026-11-03 10:00:00",
    updated_at: "2026-11-03T10:00:00.000Z",
  };
  const vip = {
    ...trial,
    subscription_id: "sub_switch_abc",
    tier: "VIP",
    source: "ADMIN",
    starts_at: "2026-11-03T10:00:00.000Z",
    expires_at: "2026-11-10 10:00:00",
    access_until: "2026-11-10 10:00:00",
    created_at: "2026-11-03T10:00:00.000Z",
    updated_at: "2026-11-03T10:00:00.000Z",
  };

  it("ends every row it carries and takes the new one, at the event's seq, and says so", async () => {
    const heard: unknown[] = [];
    f.emitter.on("subscription_changed", p => void heard.push(p));
    await f.db.runInTransaction(tx =>
      applySubscriptionCreated(deps)(trial, tx, event(5, "subscription.created")),
    );
    await f.db.runInTransaction(tx =>
      applySubscriptionSwitched(deps)(
        { user_id: "me", rows: [ended, vip], server_seq: 9 },
        tx,
        event(9, "subscription.switched"),
      ),
    );
    // MUTATION: only the first row upserted — the device keeps the trial active.
    expect(rowsOf()).toEqual([
      {
        subscription_id: "sub_switch_abc",
        tier: "VIP",
        source: "ADMIN",
        expires_at: "2026-11-10 10:00:00",
        server_seq: 9,
      },
      {
        subscription_id: "sub_trial_me",
        tier: "PREMIUM",
        source: "TRIAL",
        expires_at: "2026-11-03 10:00:00",
        server_seq: 9,
      },
    ]);
    await new Promise(r => setImmediate(r));
    expect(heard).toContainEqual({ userId: "me" });
  });

  it("an older delivery never reopens a row the switch ended", async () => {
    await f.db.runInTransaction(tx =>
      applySubscriptionSwitched(deps)(
        { user_id: "me", rows: [ended] },
        tx,
        event(9, "subscription.switched"),
      ),
    );
    // MUTATION: the shared upsert without its seq compare — a replayed
    // subscription.created puts the trial back on.
    await f.db.runInTransaction(tx =>
      applySubscriptionCreated(deps)(trial, tx, event(5, "subscription.created")),
    );
    expect(rowsOf()).toEqual([
      {
        subscription_id: "sub_trial_me",
        tier: "PREMIUM",
        source: "TRIAL",
        expires_at: "2026-11-03 10:00:00",
        server_seq: 9,
      },
    ]);
  });

  it("refuses a row it cannot read rather than store half of it", async () => {
    const { user_id: _drop, ...noUser } = vip;
    const { access_until: _gone, ...noAccess } = vip;
    const refusals: [Record<string, unknown>, RegExp][] = [
      [{ user_id: "me", rows: [ended, noUser] }, /a row without user_id/],
      [{ user_id: "me", rows: [{ ...vip, tier: "" }] }, /a line without tier/],
      [{ user_id: "me", rows: [{ ...vip, expires_at: 7 }] }, /expires_at is not a string/],
      [{ user_id: "me", rows: [{ ...vip, source: "PAYMENT" }] }, /source PAYMENT is not known/],
      [{ user_id: "me", rows: [noAccess] }, /a line without access_until/],
      [{ user_id: "me", rows: [vip, "row"] }, /a row that is not an object/],
      [{ user_id: "me", rows: [{ ...vip, user_id: "someone-else" }] }, /a row of another account/],
      [{ user_id: "me" }, /no rows/],
      [{ rows: [vip] }, /the event without user_id/],
    ];
    for (const [payload, why] of refusals) {
      // MUTATION: a field read without its check — a row stored with a hole in
      // it, or another account's tier written on this device.
      await expect(
        f.db.runInTransaction(tx =>
          applySubscriptionSwitched(deps)(payload, tx, event(9, "subscription.switched")),
        ),
      ).rejects.toThrow(why);
    }
    // Nothing of a refused event stays: the first row of the first one neither.
    expect(rowsOf()).toEqual([]);
  });

  it("a switch to FREE with nothing to end still has the tier read again", async () => {
    const heard: unknown[] = [];
    f.emitter.on("subscription_changed", p => void heard.push(p));
    await f.db.runInTransaction(tx =>
      applySubscriptionSwitched(deps)(
        { user_id: "me", rows: [], server_seq: 9 },
        tx,
        event(9, "subscription.switched"),
      ),
    );
    await new Promise(r => setImmediate(r));
    // MUTATION: the emit only per row — the FREE switch is never re-read.
    expect(heard).toEqual([{ userId: "me" }]);
    expect(rowsOf()).toEqual([]);
  });

  it("is registered, and the shared upsert is the only writer of a subscriptions row", () => {
    const registered: string[] = [];
    registerAccountApplyHandlers(
      { registerHandler: (type: string) => void registered.push(type) } as never,
      deps,
    );
    expect(registered).toContain("subscription.switched");
    // MUTATION: subscription.updated unregistered — a store line's renewal,
    // refund or plan change never reaches the device.
    expect(registered).toContain("subscription.updated");
    const writers = filesUnder("src", /\.(ts|tsx)$/).filter(p =>
      /INSERT\s+(OR\s+\w+\s+)?INTO\s+subscriptions\b/i.test(read(p)),
    );
    // MUTATION: a second copy of the upsert (the snapshot's own) — the writers
    // drift, and one of them reopens what another ended.
    expect(writers).toEqual(["src/data/repositories/subscriptionRows.ts"]);
  });
});

// -----------------------------------------------------------------------------
// The Settings row
// -----------------------------------------------------------------------------

describe("the Settings row is the development app's alone", () => {
  it("is drawn through the variant's tools: the development app's switch, the production app's none", () => {
    const section = read("src/features/settings/components/PremiumSection/PremiumSection.tsx");
    // MUTATION: the switch imported or named outside the development directory — it is in every
    // store build's bundle, whatever gate is around it.
    expect(section).toMatch(/\{devTools\.TierSwitch && [^}]*?\(\s*<devTools\.TierSwitch /);
    expect(section).not.toMatch(/TierSwitchForTesting|IS_DEVELOPMENT_VARIANT/);
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    expect(require("@/variants/production/devTools").devTools.TierSwitch).toBeNull();
    // The development app's tools (a .tsx the suite does not load), by source.
    expect(read("src/variants/development/devTools.tsx")).toMatch(
      /\n {2}TierSwitch: TierSwitchForTesting,\n/,
    );
    const users = filesUnder("src", /\.(ts|tsx)$/).filter(
      p => !p.endsWith("TierSwitchForTesting.tsx") && /TierSwitchForTesting/.test(read(p)),
    );
    expect(users).toEqual(["src/variants/development/devTools.tsx"]);
    // And the use case is called from that row alone.
    const callers = filesUnder("src", /\.(ts|tsx)$/).filter(
      p => !p.endsWith("switchTier.ts") && /\bswitchTier\(/.test(read(p)),
    );
    expect(callers).toEqual(["src/variants/development/TierSwitchForTesting.tsx"]);
  });

  it("reads the variant the build carries, and has no default", () => {
    expect(read("app.config.js")).toMatch(/extra: \{[\s\S]*?appVariant: APP_VARIANT,/);
    expect(parseAppVariant("development")).toBe("development");
    expect(parseAppVariant("production")).toBe("production");
    // MUTATION: an absent variant read as development — a build that lost it shows the row.
    for (const v of [undefined, null, "", "staging", "Development"]) {
      expect(() => parseAppVariant(v)).toThrow(/appVariant/);
    }
    // The suite runs as the development build (tests/stubs/expo-constants.js).
    expect(ENV.APP_VARIANT).toBe("development");
    expect(ENV.IS_DEVELOPMENT_VARIANT).toBe(true);
  });

  it("is off in the production build", () => {
    jest.isolateModules(() => {
      jest.doMock("expo-constants", () => ({
        __esModule: true,
        default: {
          expoConfig: {
            extra: { appVariant: "production", anchatChannel: "direct", storePage: "none" },
          },
        },
      }));
      // The production build talks to testnet alone (assertVariantNetwork).
      const saved = [
        process.env.EXPO_PUBLIC_GATEWAY_BASE_URL,
        process.env.EXPO_PUBLIC_NTFY_BASE_URL,
        process.env.EXPO_PUBLIC_NAMESPACE,
      ];
      process.env.EXPO_PUBLIC_GATEWAY_BASE_URL = "https://ns-example-ns.testnet.orama.test";
      process.env.EXPO_PUBLIC_NTFY_BASE_URL = "https://push.testnet.orama.test";
      process.env.EXPO_PUBLIC_NAMESPACE = "example-ns";
      // The bundle's variant, as metro.config.js inlines it: held equal to the native one.
      process.env.EXPO_PUBLIC_APP_VARIANT = "production";
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const env = require("@/config/env") as typeof import("@/config/env");
        expect(env.ENV.IS_DEVELOPMENT_VARIANT).toBe(false);
      } finally {
        process.env.EXPO_PUBLIC_APP_VARIANT = "development";
        [
          process.env.EXPO_PUBLIC_GATEWAY_BASE_URL,
          process.env.EXPO_PUBLIC_NTFY_BASE_URL,
          process.env.EXPO_PUBLIC_NAMESPACE,
        ] = saved;
      }
    });
  });
});
