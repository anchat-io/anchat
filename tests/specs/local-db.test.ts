/**
 * LocalDb invariants against real SQLite.
 *
 * The Tier 1 SyncEngine suite drives a hand-written fake db that models
 * commit/rollback and post-commit emits. These tests hold the REAL LocalDb to
 * exactly that behaviour, so the fake cannot drift away from what it stands in
 * for. One such drift has already been found and fixed (the fake SyncState did
 * a plain `set` where the real repository has a MAX guard) — the fake being
 * weaker than the original is not hypothetical.
 *
 * See tests/helpers/localDb.ts for what this setup does and does not cover.
 *
 * RULE FOR THIS FILE: every assertion traces to an invariant the source
 * states.
 */
import { DatabaseSync } from "node:sqlite";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { LOCAL_MIGRATIONS } from "../../db/migrations/_generated/local";
import { makeLocalDb, nodeSqliteAdapter, type LocalDbFixture } from "../helpers/localDb";

let f: LocalDbFixture;
beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

describe("initialize", () => {
  it("applies every local migration and records each one", async () => {
    const applied = await f.db.getAll<{ version: number }>(
      "SELECT version FROM schema_migrations ORDER BY version",
    );

    // Migrations are forward-only and tracked in schema_migrations — the same
    // table the server-side migrator uses. A gap here means a device boots on a
    // schema no repository was written against.
    expect(applied).toHaveLength(LOCAL_MIGRATIONS.length);
    expect(applied.map(r => r.version)).toEqual(LOCAL_MIGRATIONS.map(m => m.version));
  });

  it("is idempotent — a second initialize applies nothing again", async () => {
    const before = await f.db.getAll("SELECT version FROM schema_migrations");

    await f.db.initialize();

    // initialize() runs on every app boot. Re-applying a migration would either
    // throw on an existing table or, worse, re-run a data migration.
    //
    // Two independent things hold this, and mutation shows it: deleting the
    // `if (this.initialized) return` guard still passes, because the migration
    // runner separately reads schema_migrations and applies only what is
    // pending. The guard is the fast path; the version check is the correctness
    // one. This test pins the OUTCOME, so it survives either being refactored —
    // but do not read a green here as proof the guard is still there.
    expect(await f.db.getAll("SELECT version FROM schema_migrations")).toHaveLength(before.length);
  });

  it("reports ready", () => {
    expect(f.db.isReady()).toBe(true);
  });
});

describe("released handles", () => {
  // The Forget path closes an account's native handles while other LocalDb
  // instances still hold the JS wrappers around them. Holding a handle was
  // being used to mean the handle works, and the two differ for exactly that
  // case: a read then failed inside the native bridge with "Cannot use shared
  // object that was already released" — an error about a cast, for a database
  // that had been deleted. After releasing, the instance must say so itself.
  it("reports not-initialized for a read once its handles are released", async () => {
    f.db.releaseHandles();

    expect(f.db.isReady()).toBe(false);
    await expect(f.db.getAll("SELECT 1")).rejects.toThrow(/not initialized/);
    await expect(f.db.get("SELECT 1")).rejects.toThrow(/not initialized/);
    await expect(f.db.execute("SELECT 1")).rejects.toThrow(/not initialized/);
  });
});

describe("transactions", () => {
  it("commits every write in the callback", async () => {
    await f.db.runInTransaction(async tx => {
      await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('a', 1)");
      await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('b', 2)");
    });

    expect(await f.db.getAll("SELECT topic FROM local_sync_state")).toHaveLength(2);
  });

  it("rolls back EVERY write when the callback throws", async () => {
    await expect(
      f.db.runInTransaction(async tx => {
        await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('a', 1)");
        throw new Error("apply blew up");
      }),
    ).rejects.toThrow("apply blew up");

    // This is what makes SyncEngine's apply-then-advance-cursor atomic: a
    // handler that throws must leave NOTHING behind, or the cursor and the data
    // disagree in a way nothing later reconciles.
    expect(await f.db.getAll("SELECT topic FROM local_sync_state")).toEqual([]);
  });

  it("rolls back a write made BEFORE the failing one", async () => {
    await f.db
      .runInTransaction(async tx => {
        await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('first', 1)");
        await tx.execute("INSERT INTO nonexistent_table (x) VALUES (1)");
      })
      .catch(() => {});

    // A SQL error mid-transaction must unwind the earlier statements too, not
    // just abort at the point of failure.
    expect(await f.db.getAll("SELECT topic FROM local_sync_state")).toEqual([]);
  });

  it("serializes concurrent transactions instead of interleaving them", async () => {
    const order: string[] = [];
    const work = (tag: string) =>
      f.db.runInTransaction(async tx => {
        order.push(`${tag}:begin`);
        await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES (?, 1)", [tag]);
        order.push(`${tag}:end`);
      });

    await Promise.all([work("t1"), work("t2"), work("t3")]);

    // A FIFO mutex, not a lock that throws: concurrent callers queue. Two
    // overlapping BEGINs on one handle is a "cannot start a transaction within
    // a transaction" error, and the source calls that mutex invariant
    // load-bearing. Each begin must be followed by its own end.
    expect(order).toEqual(["t1:begin", "t1:end", "t2:begin", "t2:end", "t3:begin", "t3:end"]);
    expect(await f.db.getAll("SELECT topic FROM local_sync_state")).toHaveLength(3);
  });

  it("BEGIN, COMMIT and ROLLBACK are one native call each", async () => {
    // A statement run with arguments is a prepare, a run and a finalize, each answered on the JS
    // thread; BEGIN, COMMIT and ROLLBACK bind nothing and go as one call.
    const raw = new DatabaseSync(":memory:");
    const base = nodeSqliteAdapter(raw, []);
    const calls: string[] = [];
    const db = new LocalDb(new ChangeEmitter(), {
      openFn: async () => ({
        ...base,
        runAsync: (sql: string, ...args: unknown[]) => {
          calls.push(`run ${sql}`);
          return base.runAsync(sql, ...args);
        },
        execAsync: (sql: string) => {
          calls.push(`exec ${sql}`);
          return base.execAsync(sql);
        },
      }),
    });
    await db.initialize();
    calls.length = 0;
    const insert = "INSERT INTO local_sync_state (topic, last_seq) VALUES ('a', 1)";
    await db.runInTransaction(async tx => {
      await tx.execute(insert);
    });
    await db
      .runInTransaction(async tx => {
        await tx.execute(insert);
      })
      .catch(() => undefined);
    // MUTATION (`runAsync("BEGIN")`): "run BEGIN", three native calls on a device.
    expect(calls).toEqual([
      "exec BEGIN",
      `run ${insert}`,
      "exec COMMIT",
      "exec BEGIN",
      `run ${insert}`,
      "exec ROLLBACK",
    ]);
    expect(raw.prepare("SELECT COUNT(*) AS n FROM local_sync_state").get()).toEqual({ n: 1 });
    await db.close();
  });
});

describe("change events", () => {
  it("fires a queued emit only AFTER the commit", async () => {
    let sqlRunWhenListenerFired: string[] = [];
    f.emitter.on("sync_changed", () => {
      sqlRunWhenListenerFired = [...f.executed];
    });

    await f.db.runInTransaction(async tx => {
      await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('a', 1)");
      tx.emit("sync_changed");
    });

    // `tx.emit` fires post-COMMIT, so a change handler always
    // sees the committed row. Emitting inside the transaction wakes hooks that
    // re-query and find nothing on the read connection — the "I sent it but the
    // list is empty" class of bug.
    //
    // Asserted on the STATEMENT LOG, not on a row count: this fixture is one
    // synchronous connection, and a connection sees its own uncommitted writes,
    // so a listener counting rows reads 1 either way. Whether COMMIT has
    // actually run does not depend on connection semantics.
    expect(sqlRunWhenListenerFired).toContain("COMMIT");
  });

  it("DROPS queued emits when the transaction rolls back", async () => {
    const fired: string[] = [];
    f.emitter.on("sync_changed", () => fired.push("sync_changed"));

    await f.db
      .runInTransaction(async tx => {
        await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('a', 1)");
        tx.emit("sync_changed");
        throw new Error("boom");
      })
      .catch(() => {});

    // The write never landed, so waking every subscriber to re-query for it is
    // a lie that costs a full re-render and re-decrypt for nothing.
    expect(fired).toEqual([]);
  });

  it("delivers emits in the order they were queued", async () => {
    const fired: string[] = [];
    f.emitter.on("first", () => fired.push("first"));
    f.emitter.on("second", () => fired.push("second"));

    await f.db.runInTransaction(async tx => {
      await tx.execute("INSERT INTO local_sync_state (topic, last_seq) VALUES ('a', 1)");
      tx.emit("first");
      tx.emit("second");
    });

    expect(fired).toEqual(["first", "second"]);
  });
});
