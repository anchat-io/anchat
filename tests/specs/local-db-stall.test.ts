/**
 * A turn on the write connection that does not settle is a stall,
 * named, and never holds the lane for ever.
 *
 * Seen on a Pixel after a Metro hot reload: a native statement from
 * the old JS context was never answered, the lane turn it held was never given
 * back, and every later transaction waited behind it. Nothing failed, so nothing
 * was reported — and the sync that was waiting kept its topic until the app was
 * restarted. The write lane's own known risk is the same shape: a bare statement issued
 * from inside a transaction callback waits on the transaction it belongs to.
 *
 * REAL LocalDb over real SQLite, with FAKE TIMERS (setImmediate stays real: the
 * adapter's async boundary is made of it). A "stuck" native call is a promise the
 * test holds back (`tests/helpers/stallableDb.ts`).
 *
 * MUTATIONS (each makes the named cases fail):
 *   - no watchdog (the timer in `LaneTurn`)           → every "stalled" case hangs
 *   - the watchdog armed when the caller QUEUES, not when its turn is granted
 *                                                     → "waiting is not stalling"
 *   - `WriteLane.stall` fails the holder but not the queue → "waiter"
 *   - `rollbackOwed` not set / not run                → "rolls back the BEGIN"
 *   - `tx.*` not refusing after abandonment           → "a transaction the lane gave up"
 *   - a read without `boundedRead`                    → "a read that never answers"
 *   - a late tick counted as running time (a wall-clock bound)
 *                                                     → "a suspension is not a stall"
 */
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { LANE_TURN_BOUND_MS, LocalDbStalledError, STALL_TICK_MS } from "@/infrastructure/db/stall";
import { logger } from "@/infrastructure/logger";
import { makeStallableDb, stallableAdapter, type StallableDb } from "../helpers/stallableDb";

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

/** Let the clock run `ms`, with the promise queue drained between timers. */
async function pass(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await settle();
}

/** The outcome of a promise, without letting its rejection escape. */
function outcome<T>(p: Promise<T>) {
  const box: { state: "pending" | "ok" | "failed"; value?: T; error?: unknown } = {
    state: "pending",
  };
  p.then(
    value => {
      box.state = "ok";
      box.value = value;
    },
    error => {
      box.state = "failed";
      box.error = error;
    },
  );
  return box;
}

let f: StallableDb;
let errorLog: jest.SpyInstance;
let warnLog: jest.SpyInstance;

beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
  errorLog = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  warnLog = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  f = await makeStallableDb();
});

afterEach(async () => {
  await f.db.close();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("a statement that never answers", () => {
  it("fails its caller by name after the bound, and the lane goes on", async () => {
    f.stuck.match = /'STUCK'/;
    const stuck = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`));
    await settle();
    expect(f.stuck.held).toHaveLength(1);

    await pass(LANE_TURN_BOUND_MS - 1);
    expect(stuck.state).toBe("pending");
    await pass(1);

    // MUTATION (no watchdog): still pending, for ever.
    expect(stuck.state).toBe("failed");
    const err = stuck.error as LocalDbStalledError;
    expect(err).toBeInstanceOf(LocalDbStalledError);
    expect(err.code).toBe("db.lane_stalled");
    expect(err.role).toBe("holder");
    expect(err.statement).toBe("execute");
    expect(err.message).toContain("db.lane_stalled");

    // The lane is not held any more: the next caller runs at once.
    f.stuck.match = null;
    expect((await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('NEXT')`)).rowsAffected).toBe(
      1,
    );
    expect(f.rows()).toEqual(["NEXT"]);
  });

  it("fails the callers queued behind it by name, with the statement kind and the waiter count", async () => {
    f.stuck.match = /'STUCK'/;
    const stuck = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`));
    const first = outcome(f.db.getAllFresh(`SELECT id FROM lane_probe`));
    const second = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`));
    await settle();
    expect(first.state).toBe("pending");

    await pass(LANE_TURN_BOUND_MS);

    expect(stuck.state).toBe("failed");
    for (const [box, kind] of [
      [first, "get_all_fresh"],
      [second, "execute"],
    ] as const) {
      // MUTATION (queue not failed): both stay pending behind a turn that is gone.
      expect(box.state).toBe("failed");
      const err = box.error as LocalDbStalledError;
      expect(err).toBeInstanceOf(LocalDbStalledError);
      expect(err.role).toBe("waiter");
      expect(err.statement).toBe(kind);
      expect(err.heldBy).toBe("execute");
      expect(err.waiters).toBe(2);
      expect(err.heldTransactionOpen).toBe(false);
    }

    expect(errorLog).toHaveBeenCalledWith(
      "db.lane_stalled",
      expect.any(LocalDbStalledError),
      expect.objectContaining({ statement: "execute", waiters: 2 }),
    );
    expect(f.rows()).toEqual([]);
  });

  it("says when the abandoned statement does answer, late", async () => {
    f.stuck.match = /'STUCK'/;
    const stuck = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`));
    await settle();
    await pass(LANE_TURN_BOUND_MS);
    expect(stuck.state).toBe("failed");

    f.stuck.match = null;
    f.stuck.resume();
    await settle();

    // "Slow" and "never" are two facts.
    expect(warnLog).toHaveBeenCalledWith(
      "db.lane_stalled_turn_settled",
      expect.objectContaining({ statement: "execute", outcome: "settled" }),
    );
  });
});

describe("waiting is not stalling", () => {
  it("a caller queued behind a slow turn is not failed while that turn is under the bound", async () => {
    // Two turns of 0.7 bound each: the second caller waits 1.4 bound in all and
    // must not fail — the bound is a turn's, counted from when it is GRANTED.
    const gate1 = deferred();
    const gate2 = deferred();
    const t1 = outcome(f.db.runInTransaction(() => gate1.promise));
    const t2 = outcome(f.db.runInTransaction(() => gate2.promise));
    const waiting = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('W')`));
    await settle();

    await pass(LANE_TURN_BOUND_MS * 0.7);
    gate1.open();
    await settle();
    expect(t1.state).toBe("ok");

    await pass(LANE_TURN_BOUND_MS * 0.7);
    // MUTATION (watchdog from enqueue): t2 and `waiting` have both failed here.
    expect(t2.state).toBe("pending");
    gate2.open();
    await settle();

    expect(t2.state).toBe("ok");
    expect(waiting.state).toBe("ok");
    expect(f.rows()).toEqual(["W"]);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("a turn that ends clears its watchdog", async () => {
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
    await f.db.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('B')`);
    });
    await f.db.getAllFresh(`SELECT id FROM lane_probe`);
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("a transaction that never settles", () => {
  it("a COMMIT that never answers fails the caller, and the next turn rolls back the BEGIN", async () => {
    f.stuck.match = /^COMMIT/;
    const tx = outcome(
      f.db.runInTransaction(async t => {
        await t.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
      }),
    );
    const waiter = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`));
    await settle();
    expect(f.stuck.held).toEqual(["COMMIT"]);
    expect(f.inTransaction()).toBe(true);

    await pass(LANE_TURN_BOUND_MS);

    expect(tx.state).toBe("failed");
    expect((tx.error as LocalDbStalledError).statement).toBe("transaction");
    expect((tx.error as LocalDbStalledError).role).toBe("holder");
    expect(waiter.state).toBe("failed");
    expect((waiter.error as LocalDbStalledError).heldTransactionOpen).toBe(true);

    // The BEGIN is still open on the connection. The next caller must not run
    // inside it (the write lane's own hazard): it clears it first.
    f.stuck.match = null;
    expect((await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('C')`)).rowsAffected).toBe(1);
    // MUTATION (rollbackOwed not run): A is still there, uncommitted, with C inside its transaction.
    expect(f.rows()).toEqual(["C"]);
    expect(f.inTransaction()).toBe(false);
  });

  it("the owed ROLLBACK, like the BEGIN and the COMMIT, is one native call", async () => {
    const exec = jest.spyOn(f.adapter, "execAsync");
    const run = jest.spyOn(f.adapter, "runAsync");
    f.stuck.match = /^COMMIT/;
    const tx = outcome(
      f.db.runInTransaction(async t => {
        await t.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
      }),
    );
    await settle();
    await pass(LANE_TURN_BOUND_MS);
    expect(tx.state).toBe("failed");

    f.stuck.match = null;
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('C')`);
    expect(exec.mock.calls.map(c => c[0])).toEqual(["BEGIN", "COMMIT", "ROLLBACK"]);
    expect(run.mock.calls.map(c => c[0])).toEqual([
      `INSERT INTO lane_probe (id) VALUES ('A')`,
      `INSERT INTO lane_probe (id) VALUES ('C')`,
    ]);
    expect(f.rows()).toEqual(["C"]);
  });

  it("a transaction the lane gave up on cannot reach the connection again", async () => {
    const reached = deferred();
    const later = deferred();
    let secondStatement: unknown = "not reached";
    const tx = outcome(
      f.db.runInTransaction(async t => {
        await t.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
        reached.open();
        await later.promise; // the callback is awaiting something that never comes
        try {
          await t.execute(`INSERT INTO lane_probe (id) VALUES ('LATE')`);
          secondStatement = "ran";
        } catch (err) {
          secondStatement = err;
          throw err;
        }
      }),
    );
    await reached.promise;
    await pass(LANE_TURN_BOUND_MS);
    expect(tx.state).toBe("failed");

    // The lane is free and the next caller has rolled the open transaction back.
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('NEXT')`);

    // Now the old callback wakes up. MUTATION (tx not refusing): LATE is inserted
    // on a connection that belongs to someone else.
    later.open();
    await settle();
    expect(secondStatement).toBeInstanceOf(LocalDbStalledError);
    expect(f.rows()).toEqual(["NEXT"]);
    // And it never COMMITs: nothing of it is on the connection.
    expect(f.inTransaction()).toBe(false);
  });

  it("an ordinary failed transaction still rolls back and gives its turn on", async () => {
    const failed = outcome(
      f.db.runInTransaction(async t => {
        await t.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
        throw new Error("the callback fails");
      }),
    );
    await settle();
    expect(failed.state).toBe("failed");
    expect((failed.error as Error).message).toBe("the callback fails");
    expect(f.rows()).toEqual([]);
    expect(f.inTransaction()).toBe(false);
    expect(errorLog).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});

describe("the write lane's known risk: a bare statement issued from inside a transaction callback", () => {
  it("is a named failure that says which caller waited on the open transaction", async () => {
    let waited: unknown = null;
    const tx = outcome(
      f.db.runInTransaction(async t => {
        await t.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);
        try {
          // The mistake: `db.execute`, not `t.execute`.
          await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('SELF')`);
        } catch (err) {
          waited = err;
          throw err;
        }
      }),
    );
    await settle();
    expect(tx.state).toBe("pending");

    await pass(LANE_TURN_BOUND_MS);

    // The transaction fails, naming who waited on it...
    expect(tx.state).toBe("failed");
    const holder = tx.error as LocalDbStalledError;
    expect(holder.role).toBe("holder");
    expect(holder.statement).toBe("transaction");
    expect(holder.waiters).toBe(1);
    expect(holder.message).toContain(`execute "INSERT INTO lane_probe (id) VALUES ('SELF')"`);

    // ...and so does the statement that waited, as a waiter on an OPEN transaction.
    const waiter = waited as LocalDbStalledError;
    expect(waiter).toBeInstanceOf(LocalDbStalledError);
    expect(waiter.role).toBe("waiter");
    expect(waiter.statement).toBe("execute");
    expect(waiter.sql).toBe(`INSERT INTO lane_probe (id) VALUES ('SELF')`);
    expect(waiter.heldBy).toBe("transaction");
    expect(waiter.heldTransactionOpen).toBe(true);
    expect(waiter.message).toContain("OPEN transaction");

    // The log carries it as data: which statement, and where it was issued from.
    const [, , fields] = errorLog.mock.calls.find(c => c[0] === "db.lane_stalled")!;
    expect(fields.waited_on_open_transaction).toEqual([
      expect.objectContaining({
        statement: "execute",
        sql: `INSERT INTO lane_probe (id) VALUES ('SELF')`,
        from: expect.arrayContaining([expect.stringContaining("local-db-stall.test")]),
      }),
    ]);

    // Nothing of either survived, and the lane works.
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('AFTER')`);
    expect(f.rows()).toEqual(["AFTER"]);
    expect(f.inTransaction()).toBe(false);
  });
});

describe("a read on the read connection that never answers", () => {
  it("fails by name (db.read_stalled), for every caller that joined it, and the next read asks again", async () => {
    // The read connection exists only for an account-scoped instance on a device;
    // here a second adapter stands in for it.
    const second = stallableAdapter(f.raw);
    (f.db as unknown as { readDb: unknown }).readDb = second.adapter;
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);

    second.stuck.match = /SELECT id FROM lane_probe/;
    const one = outcome(f.db.getAll(`SELECT id FROM lane_probe`));
    const joined = outcome(f.db.getAll(`SELECT id FROM lane_probe`));
    await settle();
    expect(one.state).toBe("pending");

    await pass(LANE_TURN_BOUND_MS - 1);
    expect(one.state).toBe("pending");
    await pass(1);

    // MUTATION (no boundedRead): pending for ever, and so is the topic waiting on it.
    for (const box of [one, joined]) {
      expect(box.state).toBe("failed");
      const err = box.error as LocalDbStalledError;
      expect(err.code).toBe("db.read_stalled");
      expect(err.role).toBe("read");
      expect(err.statement).toBe("get_all");
    }
    expect(errorLog).toHaveBeenCalledWith(
      "db.read_stalled",
      expect.any(LocalDbStalledError),
      expect.objectContaining({ statement: "get_all" }),
    );

    // Not remembered: the stalled read is not in flight any more.
    second.stuck.match = null;
    expect(await f.db.getAll(`SELECT id FROM lane_probe`)).toEqual([{ id: "A" }]);
    // A read holds no lane: the write connection was never involved.
    expect(jest.getTimerCount()).toBe(0);
  });
});

/**
 * IOS suspends the app a few seconds after it goes to the background,
 * and React Native's timers are wall-clock dates: a watchdog armed just before
 * the suspension fired the moment the app resumed, and the read it guarded
 * answered a millisecond later (iPhone: the conversation list
 * and the people list, "stalled", settled 91 s after they were issued).
 *
 * A suspension is simulated as it looks to the JS context: the wall clock jumps
 * (`jest.setSystemTime`) while no timer runs, then the next tick arrives late.
 */
function suspendFor(ms: number): void {
  jest.setSystemTime(Date.now() + ms);
}

describe("a suspension is not a stall", () => {
  it("a read in flight across a suspension is not failed at the resume, and answers", async () => {
    const second = stallableAdapter(f.raw);
    (f.db as unknown as { readDb: unknown }).readDb = second.adapter;
    await f.db.execute(`INSERT INTO lane_probe (id) VALUES ('A')`);

    second.stuck.match = /SELECT id FROM lane_probe/;
    const read = outcome(f.db.getAll(`SELECT id FROM lane_probe`));
    await settle();
    await pass(5_000);
    suspendFor(86_000);
    // The resume: the overdue tick runs first, then the native answer arrives.
    await pass(STALL_TICK_MS);
    // MUTATION (wall-clock watchdog): failed here, db.read_stalled after 91 s of pocket.
    expect(read.state).toBe("pending");
    second.stuck.resume();
    await settle();

    expect(read.state).toBe("ok");
    expect(read.value).toEqual([{ id: "A" }]);
    expect(errorLog).not.toHaveBeenCalled();
    expect(warnLog).not.toHaveBeenCalledWith("db.read_stalled_settled", expect.anything());
    expect(jest.getTimerCount()).toBe(0);
  });

  it("a read that never answers still stalls after the bound of RUNNING time, and says what was not counted", async () => {
    const second = stallableAdapter(f.raw);
    (f.db as unknown as { readDb: unknown }).readDb = second.adapter;
    second.stuck.match = /SELECT id FROM lane_probe/;
    const read = outcome(f.db.getAll(`SELECT id FROM lane_probe`));
    await settle();

    await pass(5_000);
    suspendFor(60_000);
    await pass(STALL_TICK_MS);
    // 6 s of running time so far: the rest of the bound is still owed.
    await pass(LANE_TURN_BOUND_MS - 6_000 - 1);
    expect(read.state).toBe("pending");
    await pass(1);

    expect(read.state).toBe("failed");
    expect((read.error as LocalDbStalledError).code).toBe("db.read_stalled");
    // Running time and the time the context did not run are two facts, both named.
    expect(errorLog).toHaveBeenCalledWith(
      "db.read_stalled",
      expect.any(LocalDbStalledError),
      expect.objectContaining({
        statement: "get_all",
        running_ms: LANE_TURN_BOUND_MS,
        paused_ms: 60_000,
        wall_ms: LANE_TURN_BOUND_MS + 60_000,
      }),
    );
  });

  it("a read that stalls with no suspension reports nothing paused, not an absent field", async () => {
    const second = stallableAdapter(f.raw);
    (f.db as unknown as { readDb: unknown }).readDb = second.adapter;
    second.stuck.match = /SELECT id FROM lane_probe/;
    const read = outcome(f.db.getAll(`SELECT id FROM lane_probe`));
    await settle();
    await pass(LANE_TURN_BOUND_MS);

    expect(read.state).toBe("failed");
    expect(errorLog).toHaveBeenCalledWith(
      "db.read_stalled",
      expect.any(LocalDbStalledError),
      expect.objectContaining({
        running_ms: LANE_TURN_BOUND_MS,
        paused_ms: 0,
        wall_ms: LANE_TURN_BOUND_MS,
      }),
    );
  });

  it("a write turn held across a suspension is not abandoned at the resume, nor its waiters", async () => {
    f.stuck.match = /'STUCK'/;
    const stuck = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`));
    const waiter = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('B')`));
    await settle();
    await pass(2_000);
    suspendFor(120_000);
    await pass(STALL_TICK_MS);

    // MUTATION (wall-clock watchdog): both failed, the turn abandoned mid-statement.
    expect(stuck.state).toBe("pending");
    expect(waiter.state).toBe("pending");
    f.stuck.match = null;
    f.stuck.resume();
    await settle();

    expect(stuck.state).toBe("ok");
    expect(waiter.state).toBe("ok");
    expect(f.rows().sort()).toEqual(["B", "STUCK"]);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it("a write turn that never settles names the paused time in db.lane_stalled", async () => {
    f.stuck.match = /'STUCK'/;
    const stuck = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`));
    await settle();
    suspendFor(45_000);
    await pass(LANE_TURN_BOUND_MS);

    expect(stuck.state).toBe("failed");
    expect(errorLog).toHaveBeenCalledWith(
      "db.lane_stalled",
      expect.any(LocalDbStalledError),
      expect.objectContaining({
        running_ms: LANE_TURN_BOUND_MS,
        paused_ms: 45_000,
        wall_ms: LANE_TURN_BOUND_MS + 45_000,
      }),
    );
  });
});

describe("the lane belongs to the native handle", () => {
  it("a second instance over the same handle fails by name too, and runs after", async () => {
    const second = new LocalDb(new ChangeEmitter(), { openFn: async () => f.adapter });
    await second.initialize();

    f.stuck.match = /'STUCK'/;
    const stuck = outcome(f.db.execute(`INSERT INTO lane_probe (id) VALUES ('STUCK')`));
    const other = outcome(second.execute(`INSERT INTO lane_probe (id) VALUES ('OTHER')`));
    await settle();
    await pass(LANE_TURN_BOUND_MS);

    expect(stuck.state).toBe("failed");
    expect(other.state).toBe("failed");
    expect((other.error as LocalDbStalledError).role).toBe("waiter");

    f.stuck.match = null;
    expect((await second.execute(`INSERT INTO lane_probe (id) VALUES ('C')`)).rowsAffected).toBe(1);
    await second.close();
  });
});

function deferred() {
  let open!: () => void;
  const promise = new Promise<void>(r => {
    open = r;
  });
  return { promise, open };
}
