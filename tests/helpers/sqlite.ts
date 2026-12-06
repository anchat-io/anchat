/**
 * Real SQLite for repository tests.
 *
 * A repository IS its SQL. Testing one against a fake db that records calls
 * asserts that the string was passed along — it cannot catch a wrong column
 * name, a NOT NULL violation, an ON CONFLICT that targets the wrong key, or a
 * WHERE clause that quietly matches nothing. Those are the bugs repositories
 * actually have.
 *
 * So these tests run the REAL repository against a REAL SQLite database with
 * the REAL schema: node:sqlite (built into Node 22, no dependency to install)
 * with `db/migrations/_generated/local` — the same 17 migrations the app applies
 * on boot. If a migration and a repository disagree, the test fails here rather
 * than on a device.
 *
 * Why not LocalDb itself: it imports expo-sqlite and expo-file-system at module
 * top level, both ESM, so it cannot load under Jest without remapping those
 * modules. The repositories don't need it — each declares its own structural
 * `DbHandle` of { execute, get, getAll }, which is what this provides. LocalDb's
 * own invariants (emit-after-commit, rollback, the FIFO mutex) are a separate
 * question, deliberately not answered here.
 */
import { DatabaseSync } from "node:sqlite";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../db/migrations/_generated/local";

export type Emitted = { topic: string; payload?: unknown };

/**
 * node:sqlite binds only null/number/string/bigint/Uint8Array. The app passes
 * booleans and undefined through the same call sites, so normalise the way
 * expo-sqlite does rather than making every test remember to.
 */
function bind(args: readonly unknown[] = []): unknown[] {
  return args.map(a => {
    if (typeof a === "boolean") return a ? 1 : 0;
    if (a === undefined) return null;
    return a;
  });
}

export interface TestDb {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /**
   * On device these read through the WRITE connection, because the read one
   * lags. Here there is a single connection, so they are the same
   * query — the distinction the tests can hold is that a repository which needs
   * a fresh read HAS one, not the lag itself.
   */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** Same surface plus emit — repositories that take a `Tx` accept this. */
  tx: () => TestTx;
  /**
   * A real BEGIN/COMMIT around `fn`, rolled back if it throws; emits are kept
   * until the commit, as LocalDb keeps them.
   */
  runInTransaction: <T>(fn: (tx: TestTx) => Promise<T>) => Promise<T>;
  emitted: Emitted[];
  /** Escape hatch for arranging fixtures without going through a repository. */
  raw: DatabaseSync;
  close: () => void;
}

export interface TestTx {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  emit: (topic: string, payload?: unknown) => void;
}

/** In-memory database with every local migration applied. */
export function makeTestDb(): TestDb {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(SCHEMA_MIGRATIONS_DDL);
  for (const m of LOCAL_MIGRATIONS) db.exec(m.sql);

  const emitted: Emitted[] = [];

  const surface = {
    execute: async (sql: string, args: readonly unknown[] = []) => {
      const r = db.prepare(sql).run(...(bind(args) as never[]));
      return { rowsAffected: Number(r.changes) };
    },
    get: async <T>(sql: string, args: readonly unknown[] = []) =>
      (db.prepare(sql).get(...(bind(args) as never[])) as T | undefined) ?? null,
    getAll: async <T>(sql: string, args: readonly unknown[] = []) =>
      db.prepare(sql).all(...(bind(args) as never[])) as T[],
  };

  const fresh = {
    getFresh: surface.get,
    getAllFresh: surface.getAll,
  };

  return {
    ...surface,
    ...fresh,
    emitted,
    raw: db,
    tx: () => ({
      ...surface,
      emit: (topic: string, payload?: unknown) => void emitted.push({ topic, payload }),
    }),
    runInTransaction: async <T>(fn: (tx: TestTx) => Promise<T>): Promise<T> => {
      const queued: Emitted[] = [];
      db.exec("BEGIN");
      try {
        const result = await fn({
          ...surface,
          emit: (topic: string, payload?: unknown) => void queued.push({ topic, payload }),
        });
        db.exec("COMMIT");
        emitted.push(...queued);
        return result;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    close: () => db.close(),
  };
}

/** Row counter — reads the table directly rather than through the code under test. */
export function count(db: TestDb, table: string, where = "1=1", args: unknown[] = []): number {
  const row = db.raw
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
    .get(...(bind(args) as never[])) as { n: number } | undefined;
  return row?.n ?? 0;
}
