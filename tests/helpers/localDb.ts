/**
 * Real LocalDb backed by real SQLite.
 *
 * The Tier 1 SyncEngine suite drives a HAND-WRITTEN fake db that models
 * commit/rollback. If that fake and LocalDb ever disagree, Tier 1 verifies
 * fiction — and one such gap has already been found (the fake SyncState did a
 * plain `set` where the real repository has a MAX guard). These tests exist to
 * hold the real thing to the behaviour the fake assumes.
 *
 * WHAT THIS COVERS: migrations, transaction commit/rollback, and the
 * emit-after-commit contract — LocalDb's own logic, executed unmodified.
 *
 * WHAT IT DOES NOT, and cannot:
 *   - `PRAGMA journal_mode = WAL` is a no-op on `:memory:`, so the dual
 *     read/write connection is not exercised. It never opens without an
 *     accountId anyway, so no coverage is lost — none is gained either.
 *   - node:sqlite is synchronous. The FIFO mutex is checked for ORDER, not for
 *     real concurrency against a native async driver; a deadlock that needs a
 *     real thread pool would not show up.
 *   - expo-sqlite and node:sqlite are different bindings. A divergence in
 *     parameter binding or return shapes is absorbed by the adapter below
 *     rather than revealed.
 *
 * So: this buys the transaction/emit invariants, not native driver behaviour.
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";

/**
 * node:sqlite presented through the slice of the expo-sqlite surface LocalDb
 * uses: runAsync, getFirstAsync, getAllAsync, execAsync, isInTransactionAsync,
 * closeAsync.
 *
 * expo-sqlite accepts bind values either spread or as one array; LocalDb uses
 * both forms, so normalise. node:sqlite also binds only
 * null/number/string/bigint/Uint8Array, while the app passes booleans and
 * undefined through the same call sites.
 */
export function nodeSqliteAdapter(db: DatabaseSync, executed: string[]) {
  const bind = (args: readonly unknown[] = []) =>
    args.map(a => (typeof a === "boolean" ? (a ? 1 : 0) : a === undefined ? null : a));
  const flatten = (args: unknown[]) =>
    (Array.isArray(args[0]) ? (args[0] as unknown[]) : args) as readonly unknown[];

  /**
   * A real async boundary before every statement.
   *
   * node:sqlite is synchronous; expo-sqlite crosses into native and is not. The
   * difference is not cosmetic here: ChangeEmitter.emitMany dispatches through
   * queueMicrotask, so with a synchronous driver a COMMIT issued after the emit
   * still lands before the listener runs, and "emit fires after commit" cannot
   * be distinguished from "emit fires before it". Mutation-confirmed: moving
   * emitMany above the COMMIT passed until this boundary existed.
   *
   * setImmediate (a macrotask) puts the statement behind the microtask queue,
   * which is where a native async call would sit.
   */
  const tick = () => new Promise<void>(r => setImmediate(r));

  return {
    runAsync: async (sql: string, ...args: unknown[]) => {
      await tick();
      executed.push(sql);
      const r = db.prepare(sql).run(...(bind(flatten(args)) as never[]));
      // LocalDb reads `.changes` and `.lastInsertRowId` — note the capital I,
      // which node:sqlite spells `lastInsertRowid`.
      return { changes: Number(r.changes), lastInsertRowId: Number(r.lastInsertRowid) };
    },
    getFirstAsync: async (sql: string, ...args: unknown[]) =>
      db.prepare(sql).get(...(bind(flatten(args)) as never[])) ?? null,
    getAllAsync: async (sql: string, ...args: unknown[]) =>
      db.prepare(sql).all(...(bind(flatten(args)) as never[])),
    // The same boundary and record as `runAsync`: LocalDb issues BEGIN, COMMIT and
    // ROLLBACK through here, and "the emit fires after the commit" is read from the record.
    execAsync: async (sql: string) => {
      await tick();
      executed.push(sql);
      db.exec(sql);
    },
    // Asked of SQLite itself, as `SQLiteDatabase.isInTransactionAsync` is:
    // node:sqlite has no `isTransaction` before Node 22.16, and a BEGIN a
    // connection refuses (it is already in one) changes nothing.
    isInTransactionAsync: async () => {
      try {
        db.exec("BEGIN");
      } catch {
        return true;
      }
      db.exec("ROLLBACK");
      return false;
    },
    closeAsync: async () => {
      db.close();
    },
  };
}

export interface LocalDbFixture {
  db: LocalDb;
  emitter: ChangeEmitter;
  /** Direct handle, for arranging or inspecting without the code under test. */
  raw: DatabaseSync;
  /**
   * Every statement run through the adapter (`runAsync`, `execAsync`), in order.
   *
   * This is how "the emit fires AFTER the commit" is checked. Reading row
   * counts from inside a listener CANNOT prove it here: node:sqlite is one
   * synchronous connection, and a connection sees its own uncommitted writes —
   * so the listener reads 1 whether the emit happened before or after COMMIT.
   * (Verified by mutation: moving emitMany above the COMMIT passed the
   * row-count version of this test.) Asking whether COMMIT has actually run is
   * connection-semantics-independent, and it is the real question.
   */
  executed: string[];
  close: () => Promise<void>;
}

/**
 * An initialized LocalDb over an in-memory database. No accountId — that is
 * what keeps it off the FileSystem path and the shared handle cache, per
 * LocalDbOptions.
 */
export async function makeLocalDb(opts: { raw?: DatabaseSync } = {}): Promise<LocalDbFixture> {
  // `raw` given: a second open of the same database (a relaunch after a kill).
  const raw = opts.raw ?? new DatabaseSync(":memory:");
  const executed: string[] = [];
  const emitter = new ChangeEmitter();
  const db = new LocalDb(emitter, { openFn: async () => nodeSqliteAdapter(raw, executed) });
  await db.initialize();
  // Migrations run inside initialize(); start the log at the test's first
  // statement so assertions read against a clean slate.
  executed.length = 0;
  return {
    db,
    emitter,
    raw,
    executed,
    close: async () => {
      await db.close();
    },
  };
}

/**
 * The real, LANED LocalDb with the surface the profile specs arrange fixtures through: `raw` for fixtures, the emits it dispatched after each commit, and the
 * database calls themselves — a bare `getFresh` / `execute` (and `get` / `getAll`, which take
 * a turn where there is no read connection) issued inside a transaction waits for that very
 * transaction, exactly as on a device, until `LANE_TURN_BOUND_MS` fails it. The plain
 * `tests/helpers/sqlite.ts` answered such a call at once and hid the hang.
 */
export interface LanedTestDb {
  raw: DatabaseSync;
  db: LocalDb;
  /** The emitter the database dispatches on after each commit, for a spec that wires a listener. */
  emitter: ChangeEmitter;
  // The shapes of tests/helpers/sqlite.ts's TestDb, so a spec moves over unchanged.
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  runInTransaction: LocalDb["runInTransaction"];
  /** Every topic the database emitted, in commit order. */
  emitted: Array<{ topic: string; payload?: unknown }>;
  /**
   * With `separateReadConnection`: the SECOND connection `get` / `getAll` read on, as on a
   * device. It shows what the write connection committed, and lags it while a read of its own
   * is open (`holdSnapshot`). Null otherwise: every read then takes a turn on the one connection.
   */
  read: {
    raw: DatabaseSync;
    /**
     * Keep the read connection on what is committed NOW, as a read still open on it does on a
     * device: until the returned function is called, `get` / `getAll` answer from this moment
     * whatever is committed after it.
     */
    holdSnapshot: () => () => void;
  } | null;
  close: () => Promise<void>;
}

type SqlArgs = Parameters<LocalDb["execute"]>[1];

export async function makeLanedTestDb(
  opts: { separateReadConnection?: boolean } = {},
): Promise<LanedTestDb> {
  // A file, not memory, when a second connection is wanted: two connections see one another's
  // committed rows only through the file (and its write-ahead log, which is what lets a commit
  // land while the other connection still reads the state of before).
  const dir = opts.separateReadConnection
    ? fs.mkdtempSync(path.join(os.tmpdir(), "anchat-laned-"))
    : null;
  const raw = new DatabaseSync(dir ? path.join(dir, "db.sqlite") : ":memory:");
  const emitted: LanedTestDb["emitted"] = [];
  class RecordingEmitter extends ChangeEmitter {
    override emitMany(
      events: ReadonlyArray<{ topic: string; payload?: unknown }>,
      origin?: string | null,
    ): void {
      for (const e of events) emitted.push({ topic: e.topic, payload: e.payload });
      super.emitMany(events as never, origin);
    }
  }
  const emitter = new RecordingEmitter();
  const db = new LocalDb(emitter, {
    openFn: async () => nodeSqliteAdapter(raw, []),
  });
  await db.initialize();
  emitted.length = 0;
  let read: LanedTestDb["read"] = null;
  if (dir) {
    const mode = raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    if (mode.journal_mode !== "wal") {
      throw new Error(`the test database is in ${mode.journal_mode} mode, not write-ahead`);
    }
    const readRaw = new DatabaseSync(path.join(dir, "db.sqlite"));
    readRaw.exec("PRAGMA query_only = 1");
    (db as unknown as { readDb: unknown }).readDb = nodeSqliteAdapter(readRaw, []);
    read = {
      raw: readRaw,
      holdSnapshot: () => {
        // A read transaction that has read: SQLite pins the connection to this moment until
        // the transaction ends, which is what an unfinished statement does on a device.
        readRaw.exec("BEGIN");
        readRaw.prepare("SELECT COUNT(*) AS c FROM sqlite_master").get();
        return () => readRaw.exec("COMMIT");
      },
    };
  }
  return {
    raw,
    db,
    emitter,
    read,
    execute: (sql, args) => db.execute(sql, args as SqlArgs),
    get: <T>(sql: string, args?: readonly unknown[]) =>
      db.get(sql, args as SqlArgs) as Promise<T | null>,
    getAll: <T>(sql: string, args?: readonly unknown[]) =>
      db.getAll(sql, args as SqlArgs) as Promise<T[]>,
    getFresh: <T>(sql: string, args?: readonly unknown[]) =>
      db.getFresh(sql, args as SqlArgs) as Promise<T | null>,
    getAllFresh: <T>(sql: string, args?: readonly unknown[]) =>
      db.getAllFresh(sql, args as SqlArgs) as Promise<T[]>,
    runInTransaction: fn => db.runInTransaction(fn),
    emitted,
    close: async () => {
      // The read connection is the spec's own here: taken back before the close, which would
      // otherwise close it as the instance's.
      if (read) {
        (db as unknown as { readDb: unknown }).readDb = null;
        read.raw.close();
      }
      await db.close();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
