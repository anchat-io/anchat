/**
 * A JS reload leaves a connection behind, and the next JS
 * context takes it over clean.
 *
 * expo-sqlite hands an open connection to whoever opens the same file next with
 * the same options (`SQLiteModule.kt` / `SQLiteModule.swift`, "Try to find opened
 * database for fast refresh") inside one native module instance. With this build
 * a reload closes them all (OnDestroy; Android through our expo-sqlite patch) and
 * a device logs `reused: false`; these cases hold what the claim does should a
 * connection ever come back used. A reload that lands between a transaction's BEGIN
 * and its COMMIT therefore leaves a transaction open on the connection the new
 * context is given, and the old context will never end it. The new context's
 * first BEGIN failed ("cannot start a transaction within a transaction"), its
 * catch ran a ROLLBACK that ended the orphan, and a neighbour's COMMIT answered
 * "cannot commit - no transaction is active": a burst that healed by itself and
 * was taken for noise.
 *
 * A reload is simulated the way it happens: ONE native connection (a
 * `node:sqlite` connection to a file) that outlives every "JS context", and a
 * context is a fresh module registry (`jest.isolateModules`): fresh LocalDb
 * module state, fresh account-handle cache, fresh lanes, a new context id. The
 * old context's pending promise is simply never resumed.
 *
 * MUTATIONS (each makes the named cases fail):
 *   - no `rollBackOrphanTransaction` at open        → "a transaction the old context left open"
 *   - `markConnection` BEFORE the PRAGMAs           → "the mark of the last context" (temp_store
 *                                                      deletes the temp table)
 *   - the refused BEGIN falling into the ROLLBACK   → "a refused BEGIN"
 *   - `noteNativeFailure` not called                → "native failures, named apart"
 *   - one name for "already released" and "Access   → "two names"
 *     to closed resource"
 *   - `openStep` without its bound                  → "an open step that never answers"
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { LANE_TURN_BOUND_MS, LocalDbStalledError } from "@/infrastructure/db/stall";
import { logger } from "@/infrastructure/logger";
import { nodeSqliteAdapter } from "../helpers/localDb";

async function settle(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

async function pass(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await settle();
}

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

function gate() {
  let open!: () => void;
  const passed = new Promise<void>(r => {
    open = r;
  });
  return { passed, open };
}

/** Whether the connection has a transaction open, asked of SQLite itself. */
function inTransaction(raw: DatabaseSync): boolean {
  try {
    raw.exec("BEGIN");
  } catch {
    return true;
  }
  raw.exec("ROLLBACK");
  return false;
}

const PROBE = `CREATE TABLE IF NOT EXISTS lane_probe (id TEXT PRIMARY KEY, note TEXT)`;

function rowsOf(raw: DatabaseSync): string[] {
  return (raw.prepare(`SELECT id FROM lane_probe ORDER BY id`).all() as Array<{ id: string }>).map(
    r => r.id,
  );
}

const ACCOUNT = "acct-reload";

interface Context {
  /** A LocalDb of THIS JS context, over the shared native connection. */
  open: () => Promise<InstanceType<typeof LocalDb>>;
  LocalDb: typeof LocalDb;
  logger: typeof logger;
  info: jest.SpyInstance;
  warn: jest.SpyInstance;
  error: jest.SpyInstance;
  /** The context id this context logged when it claimed the connection, or null. */
  claimedContextId: () => string | null;
}

let dir: string;
let file: string;
/** The native connection: it outlives every JS context below. */
let raw: DatabaseSync;
const extra: DatabaseSync[] = [];

/** A new JS context: a fresh module registry, handed `native` as the connection to open. */
function newContext(native: () => DatabaseSync = () => raw): Context {
  let ctx!: Context;
  jest.isolateModules(() => {
    // The stubs are per registry: the account-scoped path reads a document
    // directory from the file-system stub and opens its READ connection through
    // the sqlite stub.
    const files = require("expo-file-system/legacy");
    files.documentDirectory = `file://${dir}/`;
    const sqlite = require("expo-sqlite");
    sqlite.openDatabaseAsync = async () => {
      const read = new DatabaseSync(file);
      extra.push(read);
      return nodeSqliteAdapter(read, []);
    };
    const mod =
      require("@/infrastructure/db/LocalDb") as typeof import("@/infrastructure/db/LocalDb");
    const emitterMod =
      require("@/infrastructure/db/changeEmitter") as typeof import("@/infrastructure/db/changeEmitter");
    const log = (require("@/infrastructure/logger") as typeof import("@/infrastructure/logger"))
      .logger;
    const info = jest.spyOn(log, "info").mockImplementation(() => undefined);
    const warn = jest.spyOn(log, "warn").mockImplementation(() => undefined);
    const error = jest.spyOn(log, "error").mockImplementation(() => undefined);
    ctx = {
      LocalDb: mod.LocalDb,
      logger: log,
      info,
      warn,
      error,
      open: async () => {
        const db = new mod.LocalDb(new emitterMod.ChangeEmitter(), {
          accountId: ACCOUNT,
          openFn: async () => nodeSqliteAdapter(native(), []),
        });
        await db.initialize();
        return db;
      },
      claimedContextId: () => {
        const call = info.mock.calls.find(c => c[0] === "db.connection_claimed");
        return call ? (call[1] as { context_id: string }).context_id : null;
      },
    };
  });
  return ctx;
}

function claimOf(ctx: Context) {
  const call = ctx.info.mock.calls.find(c => c[0] === "db.connection_claimed");
  return call ? (call[1] as Record<string, unknown>) : null;
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "anchat-reload-"));
  file = path.join(dir, "db.sqlite");
  raw = new DatabaseSync(file);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.resetModules();
  for (const c of extra.splice(0)) {
    try {
      c.close();
    } catch {
      // already closed by the test
    }
  }
  try {
    raw.close();
  } catch {
    // already closed by the test
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("a transaction the old context left open", () => {
  it("is rolled back at open, before anything runs, and the new context works at once", async () => {
    const old = newContext();
    const oldDb = await old.open();
    raw.exec(PROBE);

    // The old context is between BEGIN and COMMIT when the reload lands.
    const held = gate();
    const dying = oldDb.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('orphan')`);
      await held.passed;
    });
    void dying.catch(() => undefined);
    await settle();
    expect(inTransaction(raw)).toBe(true);

    // The reload: a new JS context is handed the SAME native connection.
    const fresh = newContext();
    const freshDb = await fresh.open();

    // MUTATION (no rollback at open): initialize() fails on its first BEGIN, or
    // the connection is still mid-transaction here.
    expect(inTransaction(raw)).toBe(false);
    expect(rowsOf(raw)).toEqual([]);
    expect(fresh.warn).toHaveBeenCalledWith(
      "db.orphan_transaction_rolled_back",
      expect.objectContaining({ context_id: fresh.claimedContextId() }),
    );

    await freshDb.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('fresh')`);
    });
    expect(rowsOf(raw)).toEqual(["fresh"]);
    expect(inTransaction(raw)).toBe(false);
  });

  it("keeps what the old context had COMMITTED, and loses only the transaction in flight", async () => {
    const old = newContext();
    const oldDb = await old.open();
    raw.exec(PROBE);
    await oldDb.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('committed')`);
    });
    const held = gate();
    void oldDb
      .runInTransaction(async tx => {
        await tx.execute(`INSERT INTO lane_probe (id) VALUES ('in-flight')`);
        await held.passed;
      })
      .catch(() => undefined);
    await settle();

    await newContext().open();

    expect(rowsOf(raw)).toEqual(["committed"]);
  });

  it("a connection with no orphan is not rolled back and says so", async () => {
    const ctx = newContext();
    await ctx.open();

    expect(ctx.warn).not.toHaveBeenCalledWith(
      "db.orphan_transaction_rolled_back",
      expect.anything(),
    );
    expect(claimOf(ctx)).toMatchObject({ orphan_transaction_rolled_back: false });
  });
});

describe("the mark of the last context", () => {
  it("tells a connection a reload left behind from a new one, and names the context that had it", async () => {
    const first = newContext();
    await first.open();
    const firstClaim = claimOf(first);
    // A new connection has no mark.
    expect(firstClaim).toMatchObject({
      reused: false,
      previous_context_id: null,
      previous_claimed_ago_ms: null,
    });

    // The reload hands the same connection to a new context.
    const second = newContext();
    await second.open();

    // MUTATION (mark written before the PRAGMAs): `temp_store` deletes the temp
    // table the mark lives in, and the second context sees a new connection.
    expect(claimOf(second)).toMatchObject({
      reused: true,
      previous_context_id: first.claimedContextId(),
    });
    expect(second.claimedContextId()).not.toBe(first.claimedContextId());

    // And the third.
    const third = newContext();
    await third.open();
    expect(claimOf(third)).toMatchObject({
      reused: true,
      previous_context_id: second.claimedContextId(),
    });
  });

  it("a NEW connection to the same file is a new connection, not a reused one", async () => {
    await newContext().open();

    const other = new DatabaseSync(file);
    extra.push(other);
    const next = newContext(() => other);
    await next.open();

    expect(claimOf(next)).toMatchObject({ reused: false, previous_context_id: null });
  });

  it("is made once per native handle: a second instance in the same context shares the claim", async () => {
    const ctx = newContext();
    await ctx.open();
    await ctx.open();

    expect(ctx.info.mock.calls.filter(c => c[0] === "db.connection_claimed")).toHaveLength(1);
  });
});

describe("a refused BEGIN", () => {
  it("does not end a transaction that is not this lane's, and says whose it was not", async () => {
    const ctx = newContext();
    const db = await ctx.open();
    raw.exec(PROBE);

    // Someone off the lane (the reload's orphan, another path on the connection)
    // is mid-transaction.
    raw.exec("BEGIN");
    raw.exec(`INSERT INTO lane_probe (id) VALUES ('foreign')`);

    await expect(
      db.runInTransaction(async tx => {
        await tx.execute(`INSERT INTO lane_probe (id) VALUES ('mine')`);
      }),
    ).rejects.toThrow(/within a transaction/);

    // MUTATION (the refused BEGIN falls into the ROLLBACK): the foreign
    // transaction is gone, and its COMMIT below answers "no transaction is active".
    expect(inTransaction(raw)).toBe(true);
    raw.exec("COMMIT");
    expect(rowsOf(raw)).toEqual(["foreign"]);

    expect(ctx.error).toHaveBeenCalledWith(
      "db.transaction_state_mismatch",
      // node:sqlite's own error: another realm's Error, so matched by its message.
      expect.objectContaining({ message: expect.stringContaining("within a transaction") }),
      expect.objectContaining({ statement: "transaction", handle_claimed: true }),
    );

    // The lane was given back: the next transaction runs.
    await db.runInTransaction(async tx => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES ('next')`);
    });
    expect(rowsOf(raw)).toEqual(["foreign", "next"]);
  });

  it("a COMMIT that finds its transaction ended is a named failure, and the rollback's own failure is said", async () => {
    const ctx = newContext();
    const db = await ctx.open();
    raw.exec(PROBE);

    await expect(
      db.runInTransaction(async tx => {
        await tx.execute(`INSERT INTO lane_probe (id) VALUES ('lost')`);
        raw.exec("ROLLBACK"); // someone off the lane ends the transaction
      }),
    ).rejects.toThrow(/no transaction is active/);

    expect(rowsOf(raw)).toEqual([]);
    expect(ctx.error).toHaveBeenCalledWith(
      "db.transaction_state_mismatch",
      expect.objectContaining({ message: expect.stringContaining("cannot commit") }),
      expect.objectContaining({ statement: "transaction", sql: null }),
    );
    expect(ctx.warn).toHaveBeenCalledWith(
      "db.rollback_failed",
      expect.objectContaining({ original_error: expect.stringContaining("no transaction") }),
    );
    expect(inTransaction(raw)).toBe(false);
  });
});

describe("native failures, named apart", () => {
  // The device's line (Pixel): expo-modules-core could not find a LIVE
  // statement while converting the argument (expo/expo#50855) — nothing
  // was closed.
  const LOOKUP_FAILED =
    "Call to function 'NativeStatement.finalizeAsync' has been rejected.\n→ Caused by: The 1st argument cannot be cast to type expo.modules.sqlite.NativeStatement (received class java.lang.Integer)\n→ Caused by: Cannot use shared object that was already released";
  // expo-sqlite's own refusal of a statement or connection that IS closed.
  const CLOSED =
    "Call to function 'NativeStatement.runAsync' has been rejected.\n→ Caused by: Access to closed resource";

  it("a shared object the registry could not find is named, with what the handle was", async () => {
    const ctx = newContext();
    const db = await ctx.open();
    raw.exec(PROBE);
    const inner = (db as unknown as { db: { runAsync: (...a: unknown[]) => Promise<unknown> } }).db;
    const real = inner.runAsync.bind(inner);
    inner.runAsync = (sql: unknown, ...rest: unknown[]) =>
      typeof sql === "string" && sql.includes("'BOOM'")
        ? Promise.reject(new Error(LOOKUP_FAILED))
        : real(sql, ...rest);

    await expect(db.execute(`INSERT INTO lane_probe (id) VALUES ('BOOM')`)).rejects.toThrow(
      /already released/,
    );

    // MUTATION (noteNativeFailure not called): nothing is said.
    // MUTATION (the lookup failure classed as a closed resource): the wrong name.
    expect(ctx.error).toHaveBeenCalledWith(
      "db.shared_object_lookup_failed",
      expect.any(Error),
      expect.objectContaining({
        statement: "execute",
        instance_detached: false,
        handle_claimed: true,
        handle_reused: false,
        handle_context_id: ctx.claimedContextId(),
        this_context_id: ctx.claimedContextId(),
      }),
    );
  });

  it("tells a call that outlived its own instance's release from one on a live instance", async () => {
    const ctx = newContext();
    const db = await ctx.open();
    raw.exec(PROBE);
    const inner = (db as unknown as { db: { runAsync: (...a: unknown[]) => Promise<unknown> } }).db;
    const held = gate();
    const real = inner.runAsync.bind(inner);
    inner.runAsync = async (sql: unknown, ...rest: unknown[]) => {
      if (typeof sql === "string" && sql.includes("'LATE'")) {
        await held.passed;
        throw new Error(CLOSED);
      }
      return real(sql, ...rest);
    };

    const call = outcome(db.execute(`INSERT INTO lane_probe (id) VALUES ('LATE')`));
    await settle();
    db.releaseHandles(); // the Forget path closes the handles under a call in flight
    held.open();
    await settle();

    expect(call.state).toBe("failed");
    expect(ctx.error).toHaveBeenCalledWith(
      "db.native_object_released",
      expect.any(Error),
      expect.objectContaining({ statement: "execute", instance_detached: true }),
    );
  });

  it("a failure of the READ connection is named too", async () => {
    const ctx = newContext();
    const db = await ctx.open();
    (db as unknown as { readDb: unknown }).readDb = {
      getAllAsync: async () => {
        throw new Error(LOOKUP_FAILED);
      },
    };

    await expect(db.getAll(`SELECT 1 AS one`)).rejects.toThrow(/already released/);

    expect(ctx.error).toHaveBeenCalledWith(
      "db.shared_object_lookup_failed",
      expect.any(Error),
      expect.objectContaining({ statement: "get_all" }),
    );
  });

  it("a closed resource and a lookup that missed a live object are two names", async () => {
    const ctx = newContext();
    const db = await ctx.open();
    const answers = [LOOKUP_FAILED, CLOSED];
    (db as unknown as { readDb: unknown }).readDb = {
      getAllAsync: async () => {
        throw new Error(answers.shift());
      },
    };

    await expect(db.getAll(`SELECT 1 AS one`)).rejects.toThrow(/already released/);
    await expect(db.getAll(`SELECT 2 AS two`)).rejects.toThrow(/closed resource/);

    // MUTATION (one regex for both messages, as before): both say the same name.
    expect(ctx.error.mock.calls.map((c: unknown[]) => c[0])).toEqual([
      "db.shared_object_lookup_failed",
      "db.native_object_released",
    ]);
  });

  it("an ordinary SQL failure is not named as either", async () => {
    const ctx = newContext();
    const db = await ctx.open();

    await expect(db.execute(`INSERT INTO no_such_table (id) VALUES ('x')`)).rejects.toThrow(
      /no such table/,
    );

    expect(ctx.error).not.toHaveBeenCalled();
  });
});

describe("an open step that never answers", () => {
  it("fails the open by name after the bound, instead of holding the bootstrap for ever", async () => {
    // The connection a reload handed on does not answer: the same wedge as the
    // lane's, before the lane exists.
    const adapter = {
      ...nodeSqliteAdapter(raw, []),
      isInTransactionAsync: () => new Promise<boolean>(() => undefined),
    };
    const db = new LocalDb(new ChangeEmitter(), { openFn: async () => adapter });
    const spy = jest.spyOn(logger, "error").mockImplementation(() => undefined);

    const opening = outcome(db.initialize());
    await settle();
    await pass(LANE_TURN_BOUND_MS - 1);
    expect(opening.state).toBe("pending");
    await pass(1);

    // MUTATION (no bound on the open steps): still pending, for ever.
    expect(opening.state).toBe("failed");
    const err = opening.error as LocalDbStalledError;
    expect(err).toBeInstanceOf(LocalDbStalledError);
    expect(err.code).toBe("db.open_stalled");
    expect(err.role).toBe("open");
    expect(err.sql).toBe("isInTransaction");
    expect(spy).toHaveBeenCalledWith(
      "db.open_stalled",
      expect.any(LocalDbStalledError),
      expect.objectContaining({ step: "isInTransaction" }),
    );
    expect(db.isReady()).toBe(false);
  });
});
