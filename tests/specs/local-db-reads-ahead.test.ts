/**
 * A wake's notification is not held behind the reconnect's catch-up (seen on an
 * Android phone, FCM).
 *
 * The wake's page committed; the reconnect had queued 10-16 turns on the write
 * lane (sync pages, the prekey refill, reconciles); the teller's nine fresh
 * reads each queued at the BACK of it, and the notification was posted 8 s
 * after its rows landed. `LocalDb.freshReadsAhead` gives those reads turns in
 * front of the queue — and nothing else of the lane changes.
 *
 * REAL LocalDb over real SQLite (node:sqlite, one connection: it sees its own
 * uncommitted rows, the semantics behind the write lane's known risk).
 *
 * MUTATIONS (each makes the named cases fail):
 *   - `acquire` ignores `aheadOfQueue` (queues at the back)  → "in front of the queued writes"
 *   - a read ahead runs on the handle without a turn          → "never inside a transaction"
 *   - reads ahead queued in front of EACH OTHER (LIFO)        → "in the order they asked"
 *   - `WriteLane.stall` fails only the non-ahead waiters      → "fails with the others"
 */
import { DatabaseSync } from "node:sqlite";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { LANE_TURN_BOUND_MS, LocalDbStalledError } from "@/infrastructure/db/stall";
import { logger } from "@/infrastructure/logger";
import { nodeSqliteAdapter } from "../helpers/localDb";
import { makeStallableDb } from "../helpers/stallableDb";

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

function gate() {
  let open!: () => void;
  const passed = new Promise<void>(r => {
    open = r;
  });
  return { passed, open };
}

async function openDb(): Promise<{ db: LocalDb; raw: DatabaseSync }> {
  const raw = new DatabaseSync(":memory:");
  const db = new LocalDb(new ChangeEmitter(), { openFn: async () => nodeSqliteAdapter(raw, []) });
  await db.initialize();
  raw.exec(`CREATE TABLE lane_probe (id TEXT PRIMARY KEY)`);
  return { db, raw };
}

/** A transaction that wrote row A and waits before its COMMIT (or its failure). */
async function holdOpen(db: LocalDb) {
  const reached = gate();
  const release = gate();
  let fail = false;
  const settled = db
    .runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
      reached.open();
      await release.passed;
      if (fail) throw new Error("the transaction fails");
    })
    .catch(() => undefined);
  await reached.passed;
  return {
    finish: (how: "commit" | "rollback") => {
      fail = how === "rollback";
      release.open();
      return settled;
    },
  };
}

const ids = (rows: Array<{ id: string }>) => rows.map(r => r.id);

let f: { db: LocalDb; raw: DatabaseSync };
beforeEach(async () => {
  f = await openDb();
});
afterEach(() => f.db.close());

describe("a fresh read ahead of the queue", () => {
  it("runs right after the turn holding the connection, in front of the queued writes", async () => {
    const held = await holdOpen(f.db);
    // The reconnect's catch-up: writes queued behind the open transaction.
    const writes = [
      f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`),
      f.db.execute(`INSERT INTO lane_probe (id) VALUES ('C')`),
    ];
    // The control: an ordinary fresh read asked at the same moment queues at the back.
    const behind = f.db.getAllFresh<{ id: string }>(`SELECT id FROM lane_probe ORDER BY id`);
    const ahead = f.db
      .freshReadsAhead("notify")
      .getAllFresh<{ id: string }>(`SELECT id FROM lane_probe ORDER BY id`);
    await settle();

    await held.finish("commit");
    // MUTATION (queued at the back): it reads A, B and C — it waited for both writes.
    expect(ids(await ahead)).toEqual(["A"]);
    await Promise.all(writes);
    expect(ids(await behind)).toEqual(["A", "B", "C"]);
  });

  it("is never inside another caller's transaction: it waits for it, and never sees a row that rolls back", async () => {
    const held = await holdOpen(f.db);
    const ahead = f.db.freshReadsAhead("notify").getFresh<{ n: number }>(
      `SELECT COUNT(*) AS n FROM lane_probe`,
    );
    let answered = false;
    void ahead.then(() => {
      answered = true;
    });
    await settle();
    // MUTATION (no turn): answered already, counting the uncommitted A.
    expect(answered).toBe(false);
    await held.finish("rollback");
    expect((await ahead)?.n).toBe(0);
  });

  it("sees everything committed before its grant (read-your-own-write)", async () => {
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('X')`);
    const row = await f.db
      .freshReadsAhead("notify")
      .getFresh<{ id: string }>(`SELECT id FROM lane_probe WHERE id = 'X'`);
    expect(row?.id).toBe("X");
  });

  it("reads ahead go in the order they asked, all of them before the queued writes", async () => {
    const held = await holdOpen(f.db);
    const order: string[] = [];
    const reads = f.db.freshReadsAhead("notify");
    const write = f.db
      .execute(`INSERT INTO lane_probe (id) VALUES ('W')`)
      .then(() => order.push("write"));
    const first = reads.getFresh(`SELECT 1 AS one`).then(() => order.push("first"));
    const second = reads.getFresh(`SELECT 2 AS two`).then(() => order.push("second"));
    await settle();
    await held.finish("commit");
    await Promise.all([write, first, second]);
    // MUTATION (each read ahead in front of the others): second, first, write.
    expect(order).toEqual(["first", "second", "write"]);
  });
});

describe("a read ahead behind a turn that stalls", () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    jest.spyOn(logger, "error").mockImplementation(() => undefined);
    jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("fails with the others, by name, after the lane's bound — never waits for ever", async () => {
    const s = await makeStallableDb();
    try {
      s.stuck.match = /'STUCK'/;
      const stuck = s.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`).catch(e => e);
      const queued = s.db.execute(`INSERT INTO lane_probe (id) VALUES ('Q')`).catch(e => e);
      const ahead = s.db
        .freshReadsAhead("notify")
        .getFresh(`SELECT 1 AS one`)
        .catch(e => e);
      await settle();
      await jest.advanceTimersByTimeAsync(LANE_TURN_BOUND_MS);
      await settle();
      const err = (await ahead) as LocalDbStalledError;
      // MUTATION (the stall fails only the waiters behind it): pending for ever.
      expect(err).toBeInstanceOf(LocalDbStalledError);
      expect(err.role).toBe("waiter");
      expect(err.statement).toBe("get_fresh");
      expect(((await queued) as LocalDbStalledError).role).toBe("waiter");
      expect(((await stuck) as LocalDbStalledError).role).toBe("holder");
    } finally {
      await s.db.close();
    }
  });
});
