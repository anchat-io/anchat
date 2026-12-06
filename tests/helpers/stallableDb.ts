/**
 * A database whose native calls can be made to never answer.
 *
 * What a hot reload does on a device: a statement issued from the old JS context
 * is never answered, and the turn it holds on the write connection is never
 * given back. `node:sqlite` cannot do that by itself, so the adapter is wrapped:
 * while `stuck.match` matches a statement's SQL the call returns a promise that
 * settles only when the test lets it (`stuck.resume()`), by running the
 * statement then — or never, if the test never does.
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { nodeSqliteAdapter } from "./localDb";

export interface Stuck {
  /** Statements whose SQL matches are held. Null: nothing is. */
  match: RegExp | null;
  /** The held statements, in the order they were issued. */
  held: string[];
  /** Run every held statement now and settle it with its real answer. */
  resume: () => void;
}

export function stallableAdapter(raw: DatabaseSync) {
  const inner = nodeSqliteAdapter(raw, []);
  const pending: Array<() => void> = [];
  const stuck: Stuck = {
    match: null,
    held: [],
    resume: () => {
      for (const run of pending.splice(0)) run();
      stuck.held.length = 0;
    },
  };
  const wrap =
    <K extends "runAsync" | "getFirstAsync" | "getAllAsync" | "execAsync">(name: K) =>
    (sql: string, ...args: unknown[]) => {
      if (stuck.match && stuck.match.test(sql)) {
        stuck.held.push(sql);
        return new Promise<unknown>((resolve, reject) => {
          pending.push(() => {
            (inner[name] as (sql: string, ...a: unknown[]) => Promise<unknown>)(sql, ...args).then(
              resolve,
              reject,
            );
          });
        });
      }
      return (inner[name] as (sql: string, ...a: unknown[]) => Promise<unknown>)(sql, ...args);
    };
  const adapter = {
    runAsync: wrap("runAsync"),
    getFirstAsync: wrap("getFirstAsync"),
    getAllAsync: wrap("getAllAsync"),
    execAsync: wrap("execAsync"),
    isInTransactionAsync: inner.isInTransactionAsync,
    closeAsync: inner.closeAsync,
  };
  return { adapter, stuck };
}

export interface StallableDb {
  db: LocalDb;
  emitter: ChangeEmitter;
  raw: DatabaseSync;
  stuck: Stuck;
  adapter: ReturnType<typeof stallableAdapter>["adapter"];
  /** The rows of `lane_probe`, read straight off the connection. */
  rows: () => string[];
  /** Whether the connection has a transaction open, asked of SQLite itself. */
  inTransaction: () => boolean;
  /**
   * With `separateReadConnection`: a SECOND connection to the same file, wired
   * in as the instance's read connection as on a device — it sees only what the
   * write connection has committed. Null otherwise.
   */
  read: { raw: DatabaseSync; stuck: Stuck } | null;
  /** Close the connections and remove the file. */
  dispose: () => Promise<void>;
}

export interface StallableDbOptions {
  separateReadConnection?: boolean;
}

export async function makeStallableDb(opts: StallableDbOptions = {}): Promise<StallableDb> {
  // A file, not memory, when a second connection is wanted: two connections see
  // one another's COMMITTED rows only through the file.
  const dir = opts.separateReadConnection
    ? fs.mkdtempSync(path.join(os.tmpdir(), "anchat-stall-"))
    : null;
  const raw = new DatabaseSync(dir ? path.join(dir, "db.sqlite") : ":memory:");
  const { adapter, stuck } = stallableAdapter(raw);
  const emitter = new ChangeEmitter();
  const db = new LocalDb(emitter, { openFn: async () => adapter });
  await db.initialize();
  raw.exec(`CREATE TABLE lane_probe (id TEXT PRIMARY KEY, note TEXT)`);
  let read: StallableDb["read"] = null;
  if (dir) {
    const readRaw = new DatabaseSync(path.join(dir, "db.sqlite"));
    readRaw.exec("PRAGMA query_only = 1");
    const stallable = stallableAdapter(readRaw);
    (db as unknown as { readDb: unknown }).readDb = stallable.adapter;
    read = { raw: readRaw, stuck: stallable.stuck };
  }
  return {
    db,
    emitter,
    read,
    dispose: async () => {
      await db.close();
      read?.raw.close();
      raw.close();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    },
    raw,
    stuck,
    adapter,
    rows: () =>
      (raw.prepare(`SELECT id FROM lane_probe ORDER BY id`).all() as Array<{ id: string }>).map(
        r => r.id,
      ),
    inTransaction: () => {
      try {
        raw.exec("BEGIN");
        raw.exec("ROLLBACK");
        return false;
      } catch {
        return true;
      }
    },
  };
}
