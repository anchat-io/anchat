/**
 * SYNCED outbox rows are pruned, at boot, and never one that is still read.
 *
 * `pruneSynced` existed and nothing called it: every landed write stayed for the
 * life of the account, and the queries that cannot use an index (the iOS
 * background drain polls `countDueOrInflight` every 100 ms) scanned them all.
 *
 * What reads a SYNCED row, and so what pruning must leave:
 *   - a CHILD's parent link. A child whose parent row is gone is failed as
 *     PARENT_MISSING, so a SYNCED parent an unsettled child still names stays,
 *     whatever its age;
 *   - `opKeysInFlight` (a reconcile that would drop an intent absent from the
 *     server asks whether the write still travels), `findByOpAndKey` callers
 *     (a vanish waiting for its row): kept by the retention window;
 *   - the genesis `roster.publish` while the device admission reads
 *     "publishing": that status is read from this row, and an absent row says
 *     "never sent". Kept until the roster lists the device and the admission is
 *     cleared. The signed prekey's publish needs no exception: its ack settles
 *     the pair's mark in the transaction that marks the row SYNCED.
 *
 * The REAL flusher and repository over SQLite.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { settlePrekeysPublished } from "@/infrastructure/sync/prekeyPublishAck";
import { reconcileSignedPrekey } from "@/core/use-cases/deviceIdentity/reconcileSignedPrekey";
import { signedPrekeyPublishKey } from "@/core/use-cases/deviceIdentity/publishPrekeys";
import { PRODUCTION_SPK_POLICY } from "@/data/crypto/v2/signedPrekeyPolicy";
import { OutboxFlusher, SYNCED_RETENTION_MS } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 2_000) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}
const DAY = 24 * 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let f: LocalDbFixture;
let outbox: OutboxRepository;
let flusher: OutboxFlusher | null = null;
beforeEach(async () => {
  f = await makeLocalDb();
  outbox = new OutboxRepository(f.db as never, "me");
});
afterEach(async () => {
  await flusher?.stop();
  flusher = null;
  await f.close();
  jest.restoreAllMocks();
});
beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

const ids = () =>
  (
    f.raw.prepare(`SELECT outbox_id FROM outbox ORDER BY rowid`).all() as { outbox_id: string }[]
  ).map(r => r.outbox_id);
const rowOf = (id: string) =>
  f.raw
    .prepare(`SELECT status, terminal, failed_reason FROM outbox WHERE outbox_id = ?`)
    .get(id) as { status: string; terminal: number; failed_reason: string | null } | undefined;

async function enqueue(
  key: string,
  over: {
    op?: string;
    parent?: string;
    repo?: OutboxRepository;
    payload?: Record<string, unknown>;
  } = {},
): Promise<string> {
  const repo = over.repo ?? outbox;
  const { outbox_id } = await f.db.runInTransaction(tx =>
    repo.enqueue(tx, {
      op: over.op ?? "user.update",
      idempotency_key: key,
      payload: over.payload ?? { key },
      parent_outbox_id: over.parent,
    }),
  );
  return outbox_id;
}
/** A row landed `age` ms ago. */
const settleSynced = (id: string, age: number) =>
  f.raw
    .prepare(`UPDATE outbox SET status = 'SYNCED', synced_at = ? WHERE outbox_id = ?`)
    .run(ago(age), id);

function startFlusher(invoke: (op: string) => Promise<unknown> = async () => ({})) {
  const sent: string[] = [];
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create(
    {
      ...deps,
      outbox,
      db: f.db,
      messageRepo: new MessageRepository(f.db as never),
      // The real settlement of a signed prekey's ack, over the same database.
      settlePrekeysPublished: (input: Parameters<typeof settlePrekeysPublished>[1], tx: never) =>
        settlePrekeysPublished(new SignedPrekeyMarkRepository(f.db as never), input, tx),
      rpc: {
        invoke: async (op: string) => {
          sent.push(op);
          return invoke(op);
        },
        subscribe: () => () => {},
        onStateChange: () => () => {},
        getConnectionState: () => "connected",
      },
    } as never,
    { kickDebounceMs: 1 },
  );
  return { started: flusher.start(), sent };
}

describe("pruneSynced: what goes and what stays", () => {
  it("deletes this account's SYNCED rows older than the cut, and nothing that is not SYNCED", async () => {
    const old = await enqueue("old");
    const fresh = await enqueue("fresh");
    const pending = await enqueue("pending");
    const parked = await enqueue("parked");
    const refused = await enqueue("refused");
    const inflight = await enqueue("inflight");
    settleSynced(old, 10 * DAY);
    settleSynced(fresh, 1 * DAY);
    await outbox.markParked(parked, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    await outbox.markFailed(refused, "TIER_GATE");
    await outbox.claimForStart(inflight);
    // Old rows of every other status: age is not what makes a row prunable.
    f.raw.prepare(`UPDATE outbox SET enqueued_at = ?`).run(ago(30 * DAY));
    const other = new OutboxRepository(f.db as never, "other");
    const theirs = await enqueue("theirs", { repo: other });
    settleSynced(theirs, 10 * DAY);

    const { deleted } = await outbox.pruneSynced(ago(SYNCED_RETENTION_MS));

    expect(deleted).toBe(1);
    expect(ids()).toEqual([fresh, pending, parked, refused, inflight, theirs]);
    // MUTATION: no user scope — another account's file rows go with this one's.
    expect(rowOf(theirs)?.status).toBe("SYNCED");
  });

  it("keeps a SYNCED parent an unsettled child still names — waiting, in flight, or parked — whatever its age", async () => {
    const waiting = await enqueue("p-waiting");
    const inflight = await enqueue("p-inflight");
    const parkedChild = await enqueue("p-parked");
    const done = await enqueue("p-done");
    const refusedKid = await enqueue("p-refused-kid");
    await enqueue("c-waiting", { parent: waiting });
    const c2 = await enqueue("c-inflight", { parent: inflight });
    await outbox.claimForStart(c2);
    const c3 = await enqueue("c-parked", { parent: parkedChild });
    await outbox.markParked(c3, "MAX_ATTEMPTS_EXCEEDED: TIMEOUT");
    const c4 = await enqueue("c-done", { parent: done });
    settleSynced(c4, 20 * DAY);
    const c5 = await enqueue("c-refused", { parent: refusedKid });
    await outbox.markFailed(c5, "PARENT_FAILED");
    for (const p of [waiting, inflight, parkedChild, done, refusedKid]) settleSynced(p, 20 * DAY);

    await outbox.pruneSynced(ago(SYNCED_RETENTION_MS));

    // MUTATION: the NOT IN dropped — a parent is pruned under its child, which
    // the flusher then fails as PARENT_MISSING (a write lost to housekeeping).
    expect(rowOf(waiting)?.status).toBe("SYNCED");
    expect(rowOf(inflight)?.status).toBe("SYNCED");
    expect(rowOf(parkedChild)?.status).toBe("SYNCED");
    // Parents whose children are all settled (landed or refused) are free to go.
    expect(rowOf(done)).toBeUndefined();
    expect(rowOf(refusedKid)).toBeUndefined();
    // The settled children themselves: the SYNCED one is old and goes too.
    expect(rowOf(c4)).toBeUndefined();
  });
});

/** The account's admission, as the genesis path leaves it. */
function admission(user: string, path: string, status: string) {
  f.raw
    .prepare(
      `INSERT INTO own_device_admission (user_id, device_id, path, status, created_at, updated_at)
       VALUES (?, 'dev', ?, ?, 't', 't')`,
    )
    .run(user, path, status);
}

describe("the genesis publish is kept while the admission reads it", () => {
  it("a SYNCED genesis stays while the admission is 'publishing', whatever its age, and goes once it is not", async () => {
    const genesis = await enqueue("genesis", { op: "roster.publish" });
    const rename = await enqueue("other-write");
    settleSynced(genesis, 40 * DAY);
    settleSynced(rename, 40 * DAY);
    admission("me", "genesis", "publishing");

    await outbox.pruneSynced(ago(SYNCED_RETENTION_MS));

    // MUTATION: the clause dropped — the landed genesis goes while the device
    // still waits to see its roster, and the reader says "never sent".
    expect(rowOf(genesis)?.status).toBe("SYNCED");
    // Only the genesis: any other SYNCED row is for debugging only.
    expect(rowOf(rename)).toBeUndefined();

    // The roster listed the device: the admission is cleared (an observed fact),
    // and the row is prunable at the next boot.
    f.raw.prepare(`DELETE FROM own_device_admission WHERE user_id = 'me'`).run();
    await outbox.pruneSynced(ago(SYNCED_RETENTION_MS));
    expect(rowOf(genesis)).toBeUndefined();
  });

  it("only this account's genesis path, and only while it publishes", async () => {
    for (const [path, status] of [
      ["genesis", "needs-words"],
      ["genesis", "refused"],
      ["join", "requested"],
      ["recovery", "waiting"],
    ] as const) {
      const row = await enqueue(`g-${path}-${status}`, { op: "roster.publish" });
      settleSynced(row, 40 * DAY);
      admission("me", path, status);
      await outbox.pruneSynced(ago(SYNCED_RETENTION_MS));
      expect(rowOf(row)).toBeUndefined();
      f.raw.prepare(`DELETE FROM own_device_admission`).run();
    }
    // Another account's admission does not hold this account's rows.
    const mine = await enqueue("g-mine", { op: "roster.publish" });
    settleSynced(mine, 40 * DAY);
    admission("other", "genesis", "publishing");
    await outbox.pruneSynced(ago(SYNCED_RETENTION_MS));
    expect(rowOf(mine)).toBeUndefined();
  });
});

describe("a signed prekey's publish never leaves a pending pair behind a pruned row", () => {
  const spk = { user: "me", device: "dev", id: "spk-1" };
  const T = "2026-10-30T12:00:00.000Z";

  async function queuePublish() {
    const marks = new SignedPrekeyMarkRepository(f.db as never);
    await f.db.runInTransaction(async tx => {
      await marks.insertPending(
        { userId: spk.user, deviceId: spk.device, spkId: spk.id, spkSeq: 1 },
        tx,
      );
      await outbox.enqueue(tx, {
        op: "prekeys.publish",
        idempotency_key: signedPrekeyPublishKey(spk.user, spk.device, spk.id),
        payload: { device_id: spk.device, signed_prekey: { spk_id: spk.id, spk_seq: 1 } },
      });
    });
    return marks;
  }
  const reconcile = (marks: SignedPrekeyMarkRepository) =>
    reconcileSignedPrekey(
      { userId: spk.user, deviceId: spk.device, forced: false },
      {
        db: f.db as never,
        marks,
        outbox,
        // The server cannot be asked: only what is true locally is acted on.
        rpc: { invoke: async () => Promise.reject(new Error("offline")) },
        clock: { nowMs: () => Date.parse(T) },
        policy: PRODUCTION_SPK_POLICY,
      },
    );

  it("the ack that marks the row SYNCED has accepted the pair in the same commit", async () => {
    const marks = await queuePublish();
    const { started } = startFlusher(async op =>
      op === "prekeys.publish" ? { spk_accepted_at: T } : {},
    );
    await started;
    await until(
      () =>
        (
          f.raw.prepare(`SELECT status FROM outbox WHERE op = 'prekeys.publish'`).get() as {
            status: string;
          }
        ).status === "SYNCED",
    );

    // MUTATION: the settlement dropped from the SYNCED transaction — a row that
    // is pruned a week on leaves a pair pending with no publish behind it, and
    // the reconcile discards (and redraws) a pair the server holds.
    const held = await marks.listFresh(spk.user, spk.device);
    expect(held.map(m => [m.spk_id, m.accepted_at])).toEqual([[spk.id, T]]);
    f.raw.prepare(`UPDATE outbox SET synced_at = ?`).run(ago(30 * DAY));
    expect((await outbox.pruneSynced(ago(SYNCED_RETENTION_MS))).deleted).toBe(1);
    expect((await reconcile(marks)).plan.kind).toBe("keep");
  });

  it("a publish still waiting or parked past the window is not pruned: its pair is alive, not dead", async () => {
    const marks = await queuePublish();
    f.raw.prepare(`UPDATE outbox SET enqueued_at = ?`).run(ago(40 * DAY));

    expect((await outbox.pruneSynced(ago(SYNCED_RETENTION_MS))).deleted).toBe(0);
    expect((await reconcile(marks)).plan).toEqual({ kind: "keep" });

    // The contrast the exception is for: the same pair with its publish row GONE
    // is read as dead — discarded and redrawn.
    f.raw.prepare(`DELETE FROM outbox`).run();
    expect((await reconcile(marks)).plan).toMatchObject({ kind: "draw", why: "dead-publish" });
  });
});

describe("the flusher prunes at boot, once the unsettled rows are back", () => {
  it("drops what is past the retention window and keeps what is inside it", async () => {
    const past = await enqueue("past");
    const inside = await enqueue("inside");
    settleSynced(past, SYNCED_RETENTION_MS + DAY);
    settleSynced(inside, SYNCED_RETENTION_MS - DAY);
    expect(SYNCED_RETENTION_MS).toBe(7 * DAY);

    const info = jest.spyOn(logger, "info");
    const { started } = startFlusher();
    await started;

    // MUTATION: nothing calls pruneSynced (the call in start() dropped) — the
    // rows accumulate for the life of the account.
    expect(rowOf(past)).toBeUndefined();
    expect(rowOf(inside)?.status).toBe("SYNCED");
    expect(info.mock.calls.filter(c => c[0] === "outbox.synced_pruned")).toHaveLength(1);
  });

  it("a child of a long-settled parent still goes: it is never failed as PARENT_MISSING", async () => {
    // The child was queued behind a parent that was on its way, then waited — in
    // backoff, parked, behind a block — until the parent was long SYNCED.
    const parent = await enqueue("parent");
    const child = await enqueue("child", { parent });
    settleSynced(parent, 30 * DAY);

    const { started, sent } = startFlusher();
    await started;
    await until(() => rowOf(child)?.status === "SYNCED");

    expect(rowOf(child)).toMatchObject({ status: "SYNCED", terminal: 0 });
    expect(sent).toEqual(["user.update"]);
    // And once the child has landed, the parent goes at the next boot.
    await flusher!.stop();
    flusher = null;
    settleSynced(child, 30 * DAY);
    await startFlusher().started;
    expect(rowOf(parent)).toBeUndefined();
    expect(rowOf(child)).toBeUndefined();
  });

  it("a reconcile judging absence is unaffected: a block op that landed inside the window is still carried", async () => {
    const pair = (key: string) => ({ user_id: "me", conversation_id: key });
    const block = await enqueue("blk-1", { op: "block.group", payload: pair("bob") });
    settleSynced(block, 2 * DAY);
    const stale = await enqueue("blk-0", { op: "block.group", payload: pair("carol") });
    settleSynced(stale, SYNCED_RETENTION_MS + DAY);

    await startFlusher().started;

    const carries = (target: string) =>
      f.db.runInTransaction(tx =>
        new BlockRepository(f.db as never).carriesSet("GROUP", "me", target, tx),
      );
    expect(await carries("bob")).toBe(true);
    expect(await carries("carol")).toBe(false);
  });

  it("a prune that fails is said, and does not stop the outbox from starting", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    jest.spyOn(outbox, "pruneSynced").mockRejectedValue(new Error("database is locked"));
    const pending = await enqueue("pending");

    const { started, sent } = startFlusher();
    await started;
    await until(() => rowOf(pending)?.status === "SYNCED");

    // MUTATION: the catch removed — a housekeeping failure rejects start() and
    // the account has no outbox this session. Said, not swallowed.
    expect(error.mock.calls.filter(c => c[0] === "outbox.synced_prune_failed")).toHaveLength(1);
    expect(sent).toEqual(["user.update"]);
  });
});
