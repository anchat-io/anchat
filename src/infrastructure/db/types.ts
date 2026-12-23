/**
 * Shared types for the local-first DB layer.
 *
 * Used by LocalDb, ChangeEmitter, repositories, the Outbox, and the SyncEngine.
 */

import type { SQLiteBindValue } from "expo-sqlite";

/** A scalar value safe to bind to a parameterized SQL statement. */
export type SqlArg = SQLiteBindValue;

/**
 * Tx — the handle passed into a runInTransaction callback.
 *
 * Within a transaction:
 *   - get / getAll / execute participate in the same transaction
 *   - emit() queues a change event that fires AFTER commit succeeds; on
 *     rollback the queued events are dropped
 *
 * Concurrent `runInTransaction` callers are serialized via a FIFO mutex,
 * so parallel callers queue safely instead of throwing. Compose by
 * passing tx down through repository methods to avoid unnecessary
 * queueing latency.
 *
 * The same FIFO carries every bare statement on the write connection
 * (`execute`, `getFresh`, `getAllFresh`), so INSIDE a transaction the
 * `tx` is the only way in: a call on the database handle from a transaction
 * callback waits for the transaction that is waiting for it. A repository
 * method that takes an optional `tx` is handed the one it is called under.
 */
/**
 * What a caller may say about its transaction. Measurement only:
 * nothing about the lane's order, bounds or semantics depends on it.
 *
 * `origin` names who is waiting for the turn — a person's action ("folder-save",
 * "send-text", …) or the background ("sync", "outbox") — so `db.lane_waited`
 * can say how long a person's write waited and behind whom. Absent means
 * unlabelled, reported as null; never a made-up label.
 */
export interface TxOptions {
  origin?: string;
  /**
   * A development build logs this transaction's `db.tx_held` (statements, `idle_ms`) whatever its
   * hold, not only past `UNLABELLED_HOLD_LOG_MS`: what a writer's statements and waits per
   * transaction are counted by, before and after a change that shortens them (a count that kept
   * only the long ones would lose the very transactions the change made short). Measurement only;
   * a release build logs nothing more.
   */
  logEveryHold?: boolean;
}

/**
 * Fresh reads whose turns go ahead of the write connection's queue
 * (`LocalDb.freshReadsAhead`): same answers as `getFresh` / `getAllFresh`, a
 * different place in the lane. Only for "what has committed by now".
 */
export interface FreshReadsAhead {
  getFresh<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
  getAllFresh<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T[]>;
}

export interface Tx {
  get<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
  getAll<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T[]>;
  execute(sql: string, args?: readonly SqlArg[]): Promise<ExecResult>;
  emit(topic: string, payload?: ChangePayload): void;
}

/**
 * Which connection must answer a read whose caller cannot use the ordinary one.
 *
 * The plain read connection lags the write stream, which is right for
 * a render and wrong for two kinds of caller: code running INSIDE a transaction,
 * which must read through that transaction (the read connection cannot see its
 * uncommitted rows), and code whose whole purpose is to observe a write that
 * just committed ("fresh"). A repo method that accepts this makes the caller
 * say which one it is, rather than guessing for it.
 *
 * WHAT "FRESH" PROMISES, AND WHAT IT COSTS. It reads the write handle in its
 * turn on the connection's lane: it waits for a transaction another
 * caller has open and then sees what that transaction COMMITTED — never its
 * uncommitted rows, which may still roll back. (It used to run beside the open
 * transaction and see them; ratchet state and sender chains are still saved
 * against the row version they were read at, migration 0061, but that is now a
 * second line of defence, not the only one.) The price of the wait is the
 * other side of the same rule: "fresh" is for code OUTSIDE a transaction. Inside
 * one, read through the `tx` — a fresh read issued from a transaction callback
 * queues behind the very transaction that is waiting for it, and never settles.
 */
export type ReadVia = Tx | "fresh";

/** Result of an INSERT/UPDATE/DELETE. */
export interface ExecResult {
  rowsAffected: number;
  insertId?: number;
}

/**
 * ChangePayload — arbitrary metadata attached to a change event.
 *
 * Hooks subscribe to a topic (e.g. "messages_changed:<conversationId>") and
 * re-query local DB; the payload is informational, not authoritative. Subscribers
 * SHOULD NOT trust the payload to be the full new state — always re-read.
 */
export interface ChangePayload {
  conversationId?: string;
  messageId?: string;
  userId?: string;
  changedRows?: number;
  [k: string]: unknown;
}

/**
 * A single migration run against the local SQLite database.

/**
 * Open options for LocalDb — split out so tests can pass `:memory:` or a
 * custom open function.
 *
 * `accountId` scopes the database to a single user account. Each account's
 * SQLite file lives under `${documentDirectory}profiles/{accountId}/`, giving
 * filesystem-level isolation between accounts on the same device. This is the
 * standard multi-account isolation pattern — see
 * the multi-account architecture plan for the reasoning.
 */
export interface LocalDbOptions {
  /**
   * Required in production. Per-account directory namespace under which the
   * DB file lives — typically the authenticated user's UUID. Omit ONLY for
   * tests that pass a custom `openFn`/`:memory:` and don't care about the
   * on-disk path.
   */
  accountId?: string;
  /**
   * The seed root of the account (`authStore.rootId`). Its wrap key keys the
   * database file (dbKey.ts). Required with `accountId` unless the
   * caller supplies its own `openFn`, which then owns the connection and its key.
   */
  rootId?: string;
  /** Filename inside the per-account directory. Default: "db.sqlite". */
  databaseName?: string;
  /**
   * Override the SQLite open function. Tests pass a stub or in-memory adapter.
   * Production uses expo-sqlite's openDatabaseAsync.
   */
  openFn?: (name: string, directory?: string) => Promise<unknown>;
}
