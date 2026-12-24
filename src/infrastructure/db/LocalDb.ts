/**
 * LocalDb — thin wrapper around expo-sqlite for the local-first refactor.
 *
 * Responsibilities:
 *   1. Open the underlying SQLite handle (lazy)
 *   2. Apply pending schema migrations from `db/migrations/_generated/local.ts`
 *      (the canonical schema, codegened from `db/migrations/*.sql`)
 *   3. Provide a transaction primitive (runInTransaction)
 *   4. Expose simple read/write helpers (get / getAll / execute)
 *   5. Bridge writes to the ChangeEmitter — events queued via tx.emit fire
 *      AFTER commit, NOT on rollback
 *
 * Single source of truth: `db/migrations/*.sql` files (also consumed by the
 * server-side `serverless/migrate/` function). The legacy in-code migration
 * directory `src/infrastructure/db/migrations/` is gone — every schema change
 * lives in the SQL files now and is applied identically on both sides.
 *
 * SECURITY — at-rest model: this DB file is SQLCipher, keyed on EVERY connection
 * with a key derived from the account's wrap key (dbKey.ts). The key is
 * applied as the first statement of each of the three ways this file is opened
 * (the write handle, the read handle, a closed account's read), and a file that
 * is there without its key, a plain file, or a build without SQLCipher is refused
 * by name — see dbKey.ts. Message content is also E2EE ciphertext before it is
 * INSERTed. Do NOT add a per-column encryption patch: the file is the unit.
 *
 * This DB is EXCLUDED from cloud backup, so even its encrypted file
 * does not leave the device — both via plugins/withExcludeDbFromBackup.js:
 * Android android:allowBackup="false" (withAndroidManifest — Expo has no
 * `android.allowBackup` config key) + iOS NSURLIsExcludedFromBackupKey on Documents.
 * Recovery is the mnemonic (a restored device re-syncs), so nothing that must
 * survive a device swap is lost by not backing up the DB.
 */

import * as SQLite from "expo-sqlite";
import type { SQLiteDatabase } from "expo-sqlite";
import * as FileSystem from "expo-file-system/legacy";

import { logger } from "@/infrastructure/logger";
import { ChangeEmitter } from "./changeEmitter";
import { jsLongTask } from "./jsLongTask";
import {
  applyDbKey,
  DbKeyError,
  PLAIN_SQLITE_HEADER_BASE64,
  resolveDbKey,
  type KeyableConnection,
} from "./dbKey";
import {
  armStallWatch,
  isDbStall,
  LANE_TURN_BOUND_MS,
  LocalDbStalledError,
  type StallClock,
  type StallWatch,
  type StalledCaller,
  type StatementKind,
} from "./stall";
import { LOCAL_MIGRATIONS, SCHEMA_MIGRATIONS_DDL } from "../../../db/migrations/_generated/local";
import type {
  ChangePayload,
  ExecResult,
  FreshReadsAhead,
  LocalDbOptions,
  SqlArg,
  Tx,
  TxOptions,
} from "./types";
import { initTimingFields, type MigrationTiming } from "./initTiming";
import { RETIRED_LOCAL_FIRST, RETIRED_LOCAL_LAST, stoppedOnRetiredChain } from "./retiredChain";
import { STARTUP_WRITER_ORIGINS } from "./labelledDb";
import { startupMeasuring } from "@/infrastructure/startup/startupMark";

const LAYOUT_BEHIND_BASELINE_MESSAGE =
  "this account's database stopped on a schema older than this version reads, and nothing brings it forward; remove the account and add it again";
import {
  CLEAR_ERASURE_CHECKPOINT_OWED_SQL,
  ERASURE_CHECKPOINT_OWED,
  ErasureCheckpoint,
  READ_ERASURE_CHECKPOINT_OWED_SQL,
  recordErasureCheckpointOwed,
} from "./erasureCheckpoint";

const DEFAULT_DB_NAME = "db.sqlite";
const PROFILES_DIR_SEGMENT = "profiles";

// ---------------------------------------------------------------------------
// Per-account file isolation
// ---------------------------------------------------------------------------
//
// Each account's SQLite database lives under:
//   ${FileSystem.documentDirectory}profiles/{accountId}/db.sqlite
//
// This replaces the device-shared `anchat_local.db` that caused
// "Forget wipes other accounts' data" and the cross-account sync_state
// subscription leak. This is the standard multi-account approach — mature
// clients converge on filesystem-level per-account store isolation.
//
// Switch account = close current handle, open new file. Forget account =
// `closeAsync` + `FileSystem.deleteAsync(profileDir)`. No `WHERE user_id=?`
// to forget; the filesystem boundary makes cross-account leaks structurally
// impossible.
//
// The previous shared-handle cache (added to work around a close-race that
// was actually caused by un-awaited stops in SyncEngine + OutboxFlusher) is
// gone. With per-account handles + the awaited stops we shipped earlier,
// closeAsync runs after all pending queries have drained — no race.

export function resolveProfileDirectory(accountId: string): string {
  const docDir = FileSystem.documentDirectory;
  if (!docDir) {
    throw new Error("[LocalDb] expo-file-system documentDirectory unavailable on this platform");
  }
  return `${docDir}${PROFILES_DIR_SEGMENT}/${accountId}/`;
}

async function ensureProfileDirectory(directory: string): Promise<void> {
  const info = await FileSystem.getInfoAsync(directory);
  if (info.exists && info.isDirectory) return;
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
}

// ---------------------------------------------------------------------------
// Per-account handle cache
// ---------------------------------------------------------------------------
//
// Each account's SQLiteDatabase handle is cached for the lifetime of the
// process (or until the account is forgotten). LocalDb.close() releases the
// per-instance reference only — it does NOT call `closeAsync()`. The actual
// native close happens ONLY in `wipeAccount()` (Forget path) where the
// caller has already torn down every writer.
//
// Why not closeAsync on every logout: pre-fix architecture did, and
// `closeAsync` raced with the tail of `SyncEngine.syncTopic` and
// `OutboxFlusher.runFlushBody`. Even with the awaited stops we shipped,
// expo-sqlite's native side has no public guarantee that close waits for
// completion of every in-flight statement queued on its serial executor —
// the safe contract is to close only when the file itself is going away
// (Forget) or on process exit. Plain logout / account switch keeps the
// handle alive; the next bootstrap reuses it.
//
// Multi-account cost: one cached handle per account this session. iOS file
// descriptors are abundant; this is bounded by the device-accounts count
// (~3-5 in practice) and never grows beyond that.

const _accountHandles = new Map<string, SQLiteDatabase>();
// In-flight opens keyed by account. Without this, two CONCURRENT bootstraps for
// the same account (an AuthProvider effect firing twice on cold boot) both miss
// the resolved-handle cache and each `await openFn(...)` — opening a SECOND
// native write connection to the same file, whose concurrent migrations then
// deadlock with "database is locked". Sharing one in-flight promise guarantees a
// single write connection per account regardless of how many bootstraps race.
const _accountHandleOpens = new Map<string, Promise<SQLiteDatabase>>();
// Per-account migration run, deduped: with the shared native handle, two
// concurrent inits must NOT both migrate — they would take turns on the
// handle's lane (WriteLane), but the second would still re-read the applied
// versions and re-run what the first was about to record. The first init runs
// migrations; concurrent inits await the same promise. Cleared on handle close.
const _accountMigrations = new Map<string, Promise<void>>();
// Every live LocalDb bound to an account, so the Forget path can tell them the
// handles they hold are gone.
//
// A LocalDb keeps `this.db` / `this.readDb` — JS wrappers around native SQLite
// objects owned by the caches above. The Forget path closes those objects
// natively, and nothing told the instances: `this.db !== null` still read as
// "usable", so a read issued afterwards went through `requireDb()` and failed
// inside the native bridge with `Cannot use shared object that was already
// released` — an error about a cast, for a database that had been deleted.
// "I hold a handle" and "that handle is usable" were one representation, and
// they differ for exactly the case that matters.
const _accountInstances = new Map<string, Set<LocalDb>>();

/** Detach every live instance of `accountId` from handles about to be closed. */
function detachAccountInstances(accountId: string): void {
  const instances = _accountInstances.get(accountId);
  if (!instances) return;
  // Snapshot: releaseHandles removes the instance from this very set.
  for (const instance of Array.from(instances)) instance.releaseHandles();
  _accountInstances.delete(accountId);
}

// ---------------------------------------------------------------------------
// The write connection's lane
// ---------------------------------------------------------------------------
//
// SQLite transactions belong to a CONNECTION, not to a caller. Every statement
// issued on the write handle while a transaction is open on it is part of that
// transaction: it sees its uncommitted rows, and a ROLLBACK takes it down too.
// The FIFO below is how callers take turns, and it is only worth anything if
// EVERY statement on the write handle takes one — a transaction, a bare write, a
// fresh read, a checkpoint. A bare `execute` that did not used to land inside
// whichever transaction another caller happened to have open: a claim rolled
// back with someone else's failure, a "fresh" read that acted on a row that
// never committed (the flusher sent an outbox row whose transaction then rolled
// back).
//
// One lane per NATIVE HANDLE, not per LocalDb: the account cache hands the same
// handle to a later instance (logout and back in, a double bootstrap), and two
// instances with a queue each would issue their BEGINs against one connection
// again. A WeakMap, so a closed handle takes its lane with it.
// ---------------------------------------------------------------------------
// How long a turn waited, and behind whom — measurement only
// ---------------------------------------------------------------------------
//
// One write connection per account, one FIFO lane: a person's write (a folder,
// a send, a read mark) queues behind whatever the sync or the outbox holds.
// Measured in September: a folder created idle took 52 ms, right after a resume
// 138 ms. `db.lane_waited` says, per turn, how long it waited for its turn
// (asked → granted), how long it held it (granted → released), how many turns
// were ahead when it asked, and the origins of the turns that held the lane
// while it waited. None of it changes the order, the bound or what a turn does.

/**
 * A wait below this is nothing a person notices (a frame is ~16 ms; a tap that
 * answers within ~50 ms reads as instant), so an unlabelled or background turn
 * is logged only from here. A labelled user action is logged at every wait.
 */
export const LANE_WAIT_LOG_MS = 50;

/**
 * An unlabelled transaction that holds the lane this long is named by its first statements
 * (turns with no origin held the lane ~200 ms every ~10 s while a chat's window
 * plan waited behind them). Measurement only.
 */
export const UNLABELLED_HOLD_LOG_MS = 150;

/**
 * Origins that are the background, not a person waiting (`TxOptions.origin`). `glog-tokens` is
 * the group log's token wallet (its refill held the lane unlabelled).
 */
export const BACKGROUND_ORIGINS: ReadonlySet<string> = new Set([
  "sync",
  "outbox",
  "glog-tokens",
  // `reconcilePurgedUsers`: the replay of the vanished users' tombstones.
  "purge-replay",
  // `drainDeviceMail`: this device's mail, taken on a connect or a wake.
  "device-mail",
  // The start-up writers (`labelledDb`): named so a start's turns read by whose they are.
  ...STARTUP_WRITER_ORIGINS,
]);

/** How a turn with no origin is counted in another turn's `behind`. */
const UNLABELLED = "unlabelled";

/** The statement kinds whose waits are measured: the writes a person can wait on. */
function isMeasuredKind(kind: StatementKind): boolean {
  return kind === "transaction" || kind === "execute";
}

/** Milliseconds with one decimal: `performance.now()` precision a log can carry. */
function ms(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * The statement kinds that are one read and nothing else. Consecutive ones share the
 * connection's turn (`WriteLane.next`): the native connection runs them one after another
 * anyway, and each stops paying a JS round trip of its own while holding the lane.
 */
function isReadKind(kind: StatementKind): boolean {
  return kind === "get_fresh" || kind === "get_all_fresh" || kind === "get" || kind === "get_all";
}

/**
 * A lane that queued this many turns or more before it drained is summarised in one
 * `db.lane_burst` line when it drains: how many turns, how long, and the most frequent.
 */
export const LANE_BURST_AHEAD = 20;
/** How many of a burst's turn names its line carries, most frequent first. */
const LANE_BURST_TOP = 5;
/** Distinct turn names a burst counts; past it the rest are counted under one name. */
const LANE_BURST_NAMES_MAX = 200;

/** The lane from busy to drained: counted per turn, said once (`LANE_BURST_AHEAD`). */
interface LaneBurst {
  startedAt: number;
  turns: number;
  reads: number;
  writes: number;
  maxAhead: number;
  names: Map<string, number>;
}

/** How many turn names a `db.lane_summary` line carries, the longest held first. */
const LANE_SUMMARY_TOP = 15;

/** A window of the lane, from `summaryBegin`: per turn name, its turns and the time it held. */
interface LaneSummary {
  startedAt: number;
  names: Map<string, { turns: number; held_ms: number; max_held_ms: number }>;
}

class WriteLane {
  /** Where the connection's time goes, while a window is open (`summaryBegin`). */
  private summary: LaneSummary | null = null;

  /** Open a window: every turn released from now on is counted by its name. */
  summaryBegin(): void {
    this.summary = { startedAt: performance.now(), names: new Map() };
  }

  /**
   * One `db.lane_summary` line for the window open now, `label` naming the moment: per turn name
   * (an origin or a statement's head, never an argument) its turns and time held, the 15 that
   * held longest, and the totals. `close`: the window ends; else it goes on counting.
   */
  summaryEnd(label: string, close: boolean): void {
    const summary = this.summary;
    if (!summary) return;
    if (close) this.summary = null;
    let turns = 0;
    let held = 0;
    for (const n of summary.names.values()) {
      turns += n.turns;
      held += n.held_ms;
    }
    const top = [...summary.names.entries()]
      .sort((a, b) => b[1].held_ms - a[1].held_ms)
      .slice(0, LANE_SUMMARY_TOP)
      .map(([name, n]) => ({
        name,
        turns: n.turns,
        held_ms: ms(n.held_ms),
        max_held_ms: ms(n.max_held_ms),
      }));
    logger.info("db.lane_summary", {
      label,
      window_ms: ms(performance.now() - summary.startedAt),
      turns,
      held_ms: ms(held),
      top,
    });
  }

  /** A turn ended: counted in the open window. */
  private countInSummary(turn: LaneTurn): void {
    const summary = this.summary;
    if (!summary) return;
    const heldMs = performance.now() - turn.grantedAtMs;
    const name =
      summary.names.has(turn.name) || summary.names.size < LANE_BURST_NAMES_MAX
        ? turn.name
        : "other";
    const n = summary.names.get(name) ?? { turns: 0, held_ms: 0, max_held_ms: 0 };
    n.turns += 1;
    n.held_ms += heldMs;
    if (heldMs > n.max_held_ms) n.max_held_ms = heldMs;
    summary.names.set(name, n);
  }

  /**
   * The turns running now: none between turns, one write, or a group of reads granted
   * together (`next`). Never a write beside anything else.
   */
  private holders = new Set<LaneTurn>();
  /** The lane from its last idle moment, for `db.lane_burst`; null while idle. */
  private burst: LaneBurst | null = null;
  /**
   * Turns released so far, per origin (null counted as `UNLABELLED`). A waiter
   * copies it when it queues; the difference at its grant is exactly the turns
   * that held the lane while it waited (FIFO: every turn released in between
   * was ahead of it). Bounded by the number of distinct origin labels in the
   * code, not by the number of turns.
   */
  private released = new Map<string, number>();
  /** Callers waiting for a turn, oldest first. */
  private queue: LaneWaiter[] = [];
  /**
   * An abandoned transaction may have left its BEGIN open on the connection: the next turn rolls it back before it runs, because a statement
   * issued into it would join a transaction nobody owns — the hazard
   * again, from the other side.
   */
  rollbackOwed = false;
  /**
   * The owed ROLLBACK being paid, by the first turn granted after it was owed: the other
   * members of a group of reads granted with that turn wait for it, so it is paid once and
   * before any of them runs.
   */
  rollbackPaying: Promise<void> | null = null;

  /** A transaction holds the connection now. */
  get open(): boolean {
    for (const turn of this.holders) if (turn.kind === "transaction") return true;
    return false;
  }

  /** Nothing holds the connection and nothing waits for it. */
  private get idle(): boolean {
    return this.holders.size === 0 && this.queue.length === 0;
  }

  /**
   * The read queued, not yet granted, that a new read of the same `joinKey` may take its
   * answer from: only when every waiter from it to the tail is a read, so no write can come
   * between the two answers. Never a granted read (it has left the queue), never a read ahead.
   */
  queuedReadToJoin(joinKey: string): LaneWaiter | null {
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const w = this.queue[i];
      if (!isReadKind(w.kind)) return null;
      if (w.joinKey === joinKey && w.shared !== null) return w;
    }
    return null;
  }

  /** The waiter queued last, if it asked with `joinKey`: where a new read's answer is shared. */
  tailWithJoinKey(joinKey: string): LaneWaiter | null {
    const tail = this.queue[this.queue.length - 1];
    return tail && tail.joinKey === joinKey && tail.shared === null ? tail : null;
  }

  /**
   * Wait for the connection's turn, behind everything already waiting — or, for
   * a read `aheadOfQueue` (`LocalDb.freshReadsAhead`), behind the turn holding
   * the connection and the reads ahead that asked before it, and in front of
   * every other waiter.
   */
  acquire(
    kind: StatementKind,
    sql: string | null,
    origin: string | null,
    aheadOfQueue = false,
    joinKey: string | null = null,
  ): Promise<LaneTurn> {
    const askedAt = performance.now();
    if (this.idle) {
      this.burst = {
        startedAt: askedAt,
        turns: 0,
        reads: 0,
        writes: 0,
        maxAhead: 0,
        names: new Map(),
      };
      return Promise.resolve(
        this.grant({ kind, sql, origin, askedAt, ahead: 0, releasedAtAsk: null }),
      );
    }
    // Where it queues: at the back, or behind the reads ahead already queued
    // (FIFO among them) and in front of everything else.
    const at = aheadOfQueue ? this.readsAheadQueued() : this.queue.length;
    const ahead = at + this.holders.size;
    if (this.burst && ahead > this.burst.maxAhead) this.burst.maxAhead = ahead;
    // Copied only on the queued path, and only for a measured kind: the fast
    // path allocates nothing.
    const releasedAtAsk = isMeasuredKind(kind) ? new Map(this.released) : null;
    // Who is waiting on an open transaction is the question a stall report has
    // to answer (a bare statement issued from inside a transaction's own
    // callback waits on that transaction for ever), so the waiter says where it
    // was issued from. Only while a transaction is what it waits behind: that is
    // the one case where the caller is the suspect.
    const from = this.open ? callerFrames() : null;
    return new Promise<LaneTurn>((resolve, reject) => {
      this.queue.splice(at, 0, {
        kind,
        sql,
        origin,
        askedAt,
        ahead,
        releasedAtAsk,
        from,
        aheadOfQueue,
        joinKey: aheadOfQueue ? null : joinKey,
        shared: null,
        resolve,
        reject,
      });
    });
  }

  /** The reads ahead at the front of the queue: they are always its head. */
  private readsAheadQueued(): number {
    let n = 0;
    while (n < this.queue.length && this.queue[n].aheadOfQueue) n += 1;
    return n;
  }

  private grant(ask: LaneAsk): LaneTurn {
    const behind = ask.releasedAtAsk === null ? null : this.releasedSince(ask.releasedAtAsk);
    const turn = new LaneTurn(this, ask.kind, ask.sql, {
      origin: ask.origin,
      askedAt: ask.askedAt,
      ahead: ask.ahead,
      behind,
    });
    this.holders.add(turn);
    // Named for `js.long_task`: the turn's origin, else its statement's head.
    jsLongTask.turnBegan(turn, turn.name);
    return turn;
  }

  /** The turns released since `before` was copied, per origin. */
  private releasedSince(before: ReadonlyMap<string, number>): Record<string, number> {
    const behind: Record<string, number> = {};
    for (const [origin, count] of this.released) {
      const held = count - (before.get(origin) ?? 0);
      if (held > 0) behind[origin] = held;
    }
    return behind;
  }

  /** Give the turn back. A no-op for a turn the lane already abandoned. */
  release(turn: LaneTurn): void {
    if (!this.holders.has(turn)) return;
    turn.disarm();
    // A transaction that ends with its BEGIN still open (its ROLLBACK failed)
    // leaves the connection mid-transaction: the next turn clears it.
    if (turn.transactionOpen) this.rollbackOwed = true;
    this.holders.delete(turn);
    jsLongTask.turnEnded(turn);
    this.countInBurst(turn);
    this.countInSummary(turn);
    // Counted before the next grant, so the next waiter's `behind` includes it.
    const key = turn.measure.origin ?? UNLABELLED;
    this.released.set(key, (this.released.get(key) ?? 0) + 1);
    // A group of reads gives the connection back when its last member does.
    if (this.holders.size === 0) this.next();
    if (isMeasuredKind(turn.kind)) reportLaneWait(turn);
  }

  /**
   * Grant the next waiter. A read takes with it every read queued directly behind it, up to
   * the first queued write: a group of reads only, in ask order, that no write passes and that
   * passes no write. Each member sees everything committed before the grant, which is every
   * write queued ahead of it.
   */
  private next(): void {
    const waiter = this.queue.shift();
    if (!waiter) {
      this.drained();
      return;
    }
    const group = [waiter];
    if (isReadKind(waiter.kind)) {
      while (this.queue.length > 0 && isReadKind(this.queue[0].kind)) {
        group.push(this.queue.shift()!);
      }
    }
    // All granted before any is resumed: a member's work cannot start before the group holds.
    const turns = group.map(w => this.grant(w));
    group.forEach((w, i) => w.resolve(turns[i]));
  }

  /** A turn ended: counted in the lane's burst. */
  private countInBurst(turn: LaneTurn): void {
    const burst = this.burst;
    if (!burst) return;
    burst.turns += 1;
    if (isReadKind(turn.kind)) burst.reads += 1;
    else burst.writes += 1;
    const name =
      burst.names.has(turn.name) || burst.names.size < LANE_BURST_NAMES_MAX ? turn.name : "other";
    burst.names.set(name, (burst.names.get(name) ?? 0) + 1);
  }

  /**
   * The lane drained to idle: one `db.lane_burst` line when it had queued
   * `LANE_BURST_AHEAD` turns or more since it was last idle, nothing otherwise and nothing
   * per turn. Origins and statement heads only, never an argument.
   */
  private drained(): void {
    const burst = this.burst;
    if (!burst || !this.idle) return;
    this.burst = null;
    if (burst.maxAhead < LANE_BURST_AHEAD) return;
    const top = [...burst.names.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, LANE_BURST_TOP)
      .map(([name, turns]) => ({ name, turns }));
    logger.info("db.lane_burst", {
      turns: burst.turns,
      ms: ms(performance.now() - burst.startedAt),
      max_ahead: burst.maxAhead,
      reads: burst.reads,
      writes: burst.writes,
      top,
    });
  }

  /**
   * A turn was held past `LANE_TURN_BOUND_MS`: it is not going to end. Fail its
   * caller and every caller queued behind it, by name, and let the lane go on —
   * the callers that arrive after this are not behind it.
   *
   * The native call the turn was waiting on cannot be cancelled and may still be
   * running; it is abandoned, not stopped. What stops it from doing harm is that
   * nothing it holds reaches the connection any more (`LaneTurn.live`), and that
   * a transaction it left open is rolled back by the next turn.
   */
  stall(turn: LaneTurn, clock: StallClock): void {
    if (!this.holders.has(turn)) return;
    const waiting = this.queue.splice(0);
    const waitedCallers: StalledCaller[] = waiting.map(w => ({
      statement: w.kind,
      sql: w.sql,
      from: w.from,
    }));
    const heldTransactionOpen = turn.kind === "transaction";
    const base = {
      code: "db.lane_stalled" as const,
      heldBy: turn.kind,
      waiters: waiting.length,
      heldTransactionOpen,
      boundMs: LANE_TURN_BOUND_MS,
      waitedCallers,
    };
    const holderError = new LocalDbStalledError({
      ...base,
      role: "holder",
      statement: turn.kind,
      sql: turn.sql,
    });
    logger.error("db.lane_stalled", holderError, {
      statement: turn.kind,
      sql: turn.sql,
      waiters: waiting.length,
      waited_on_open_transaction: heldTransactionOpen ? waitedCallers : [],
      waited_on_statement: heldTransactionOpen ? [] : waitedCallers,
      transaction_left_open: turn.transactionOpen,
      bound_ms: LANE_TURN_BOUND_MS,
      ...clock,
    });
    turn.abandon(holderError);
    if (turn.transactionOpen) this.rollbackOwed = true;
    this.holders.delete(turn);
    jsLongTask.turnEnded(turn);
    this.countInBurst(turn);
    this.countInSummary(turn);
    // Every waiter failed with it: a lane no other member of its group holds is idle again.
    if (this.holders.size === 0) this.drained();
    for (const w of waiting) {
      w.reject(new LocalDbStalledError({ ...base, role: "waiter", statement: w.kind, sql: w.sql }));
    }
  }
}

/** What a caller asked the lane for, and when. */
interface LaneAsk {
  kind: StatementKind;
  sql: string | null;
  origin: string | null;
  /** `performance.now()` when the turn was asked for. */
  askedAt: number;
  /** Turns queued or holding when it asked. */
  ahead: number;
  /** The lane's released counts when it queued; null on the fast path. */
  releasedAtAsk: ReadonlyMap<string, number> | null;
}

/** A turn's measurement, fixed at its grant. */
interface TurnMeasure {
  origin: string | null;
  askedAt: number;
  ahead: number;
  /** Origins of the turns that held the lane while it waited; null when it never waited. */
  behind: Record<string, number> | null;
}

/**
 * Say how long a write waited for its turn and behind whom: a labelled user
 * action always (rare by nature), anything else only at `LANE_WAIT_LOG_MS` or
 * more. No SQL, no ids, no user data: origins and numbers.
 */
function reportLaneWait(turn: LaneTurn): void {
  const { origin, askedAt, ahead, behind } = turn.measure;
  const waitMs = turn.grantedAtMs - askedAt;
  const userAction = origin !== null && !BACKGROUND_ORIGINS.has(origin);
  if (!userAction && waitMs < LANE_WAIT_LOG_MS) return;
  logger.info("db.lane_waited", {
    origin,
    kind: turn.kind,
    wait_ms: ms(waitMs),
    hold_ms: ms(performance.now() - turn.grantedAtMs),
    ahead,
    behind: behind ?? {},
  });
}

interface LaneWaiter extends LaneAsk {
  from: string[] | null;
  /** Queued in front of every waiter that is not a read ahead (`acquire`). */
  aheadOfQueue: boolean;
  /** A fresh read's statement and arguments, which an identical read may join; else null. */
  joinKey: string | null;
  /** The answer of the fresh read this waiter is, once set: what a joining read takes. */
  shared: Promise<unknown> | null;
  resolve: (turn: LaneTurn) => void;
  reject: (err: Error) => void;
}

/**
 * One turn on the write connection. It carries its own watchdog: a turn that is
 * still held after `LANE_TURN_BOUND_MS` is declared stalled (`WriteLane.stall`).
 * The watchdog starts when the turn is GRANTED — the time a caller spent
 * waiting behind others is theirs, not this turn's.
 */
class LaneTurn {
  /** Set once the lane gave up on this turn. */
  stalledError: LocalDbStalledError | null = null;
  /**
   * BEGIN was issued and neither COMMIT nor ROLLBACK has completed since. A
   * stalled or failed transaction with this still set owes the connection a
   * ROLLBACK.
   */
  transactionOpen = false;
  /** Rejects when the lane abandons this turn. Race the turn's work against it. */
  readonly stalled: Promise<never>;
  private rejectStalled!: (err: Error) => void;
  private watch: StallWatch | null;
  private readonly grantedAt = Date.now();
  /** `performance.now()` at the grant: the end of the wait, the start of the hold. */
  readonly grantedAtMs = performance.now();
  /**
   * What the turn is called in `db.lane_burst` and `js.long_task`: its origin, else its
   * statement's head; an unlabelled transaction's first statement once it runs.
   */
  name: string;

  constructor(
    private readonly lane: WriteLane,
    readonly kind: StatementKind,
    readonly sql: string | null,
    readonly measure: TurnMeasure,
  ) {
    this.name = measure.origin ?? sql ?? kind;
    this.stalled = new Promise<never>((_, reject) => {
      this.rejectStalled = reject;
    });
    // Raced by the work that holds the turn; when nothing races it (a turn that
    // ended first), the rejection that never comes is not an unhandled one.
    this.stalled.catch(() => undefined);
    // Counted in running time: a turn held across an iOS suspension
    // is not failed, with its waiters, the moment the app resumes.
    this.watch = armStallWatch(LANE_TURN_BOUND_MS, clock => this.lane.stall(this, clock));
  }

  disarm(): void {
    this.watch?.disarm();
    this.watch = null;
  }

  abandon(err: LocalDbStalledError): void {
    this.disarm();
    this.stalledError = err;
    this.rejectStalled(err);
  }

  /** Throws once the lane has given up on this turn; work holding it must stop. */
  live(): void {
    if (this.stalledError) throw this.stalledError;
  }

  /**
   * Hold the turn's work to its bound: the work, or the stall, whichever comes
   * first. The work is not cancelled when the stall wins. It stays attached, so
   * that when it does settle (or reject) the log says it did — "slow" and "never"
   * are two facts — and so that its rejection is not unhandled.
   */
  guard<T>(work: Promise<T>): Promise<T> {
    work.then(
      () => this.noteLate("settled", null),
      err => this.noteLate("rejected", err),
    );
    return Promise.race([work, this.stalled]);
  }

  private noteLate(outcome: "settled" | "rejected", err: unknown): void {
    if (!this.stalledError) return;
    logger.warn("db.lane_stalled_turn_settled", {
      statement: this.kind,
      sql: this.sql,
      outcome,
      after_ms: Date.now() - this.grantedAt,
      error: err === null ? null : String(err),
    });
  }
}

/** The first frames of the stack that are not this file's. */
function callerFrames(): string[] | null {
  const stack = new Error().stack;
  if (!stack) return null;
  const frames = stack
    .split("\n")
    .slice(1)
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.includes("LocalDb"));
  return frames.length > 0 ? frames.slice(0, 3) : null;
}

/** A statement's head, for a report: enough to find it, never an argument. */
function sqlHead(sql: string): string {
  return sql.replace(/\s+/g, " ").trim().slice(0, 80);
}

/** A read's answer as one caller's own: a fresh array of fresh rows, or a fresh row. */
function ownCopy<T>(answer: Promise<T>): Promise<T> {
  return answer.then(value => {
    if (Array.isArray(value)) return value.map(row => ({ ...row })) as T;
    return (value && typeof value === "object" ? { ...value } : value) as T;
  });
}

const _writeLanes = new WeakMap<object, WriteLane>();

function laneOf(handle: SQLiteDatabase): WriteLane {
  let lane = _writeLanes.get(handle);
  if (!lane) {
    lane = new WriteLane();
    _writeLanes.set(handle, lane);
  }
  return lane;
}

// ---------------------------------------------------------------------------
// Taking over a connection a reload handed on
// ---------------------------------------------------------------------------
//
// A JS reload (Metro, `expo-updates` `reloadAsync`) replaces the JavaScript and
// nothing else. The native SQLite connection is the module's, not the context's,
// and expo-sqlite deliberately hands an open connection to whoever opens the
// same file next with the same options ("Try to find opened database for fast
// refresh": `SQLiteModule.kt` `Constructor`, `SQLiteModule.swift` `Constructor`
// in node_modules/expo-sqlite). So the new context's `openDatabaseAsync` can
// return the very connection the old one was using — mid-transaction if the
// reload landed between its BEGIN and its COMMIT, which the old context will
// never issue. The new context's first BEGIN then failed with "cannot start a
// transaction within a transaction", its catch ran a ROLLBACK that ended the
// orphan, and a neighbour's COMMIT answered "cannot commit - no transaction is
// active": a burst of failures that healed by themselves, which is why it was
// taken for noise.
//
// "I opened a connection" and "this connection is clean" were one fact. They
// are two: the open now ASKS the connection, ends a transaction nobody in this
// context began before anything else runs on it (including the WAL switch,
// which fails inside a transaction), and marks the connection so that the next
// context — and the device log — can tell a reused connection from a new one.

/** One id per JS context: a reload (or a module re-evaluation) makes a new one. */
const JS_CONTEXT_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

/** What taking over a native connection found, kept beside the connection. */
interface ConnectionClaim {
  /** This JS context. */
  contextId: string;
  claimedAt: number;
  /**
   * The connection carried the mark of an earlier JS context: it is the SAME
   * native connection a reload left behind, not a new one. Proven by the mark,
   * not assumed from the platform.
   */
  reused: boolean;
  previousContextId: string | null;
  /** A transaction nobody in this context began was open, and was rolled back. */
  orphanTransactionRolledBack: boolean;
}

const _connectionClaims = new WeakMap<object, ConnectionClaim>();

/** A native step of the takeover held to the lane's bound, or failed by name. */
function openStep<T>(step: string, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const startedAt = Date.now();
    let stalled = false;
    const watch = armStallWatch(LANE_TURN_BOUND_MS, clock => {
      stalled = true;
      const err = new LocalDbStalledError({
        code: "db.open_stalled",
        role: "open",
        statement: "open_claim",
        sql: step,
        heldBy: "open_claim",
        waiters: 0,
        heldTransactionOpen: false,
        boundMs: LANE_TURN_BOUND_MS,
        waitedCallers: [],
      });
      logger.error("db.open_stalled", err, { step, bound_ms: LANE_TURN_BOUND_MS, ...clock });
      reject(err);
    });
    const late = (outcome: "settled" | "rejected", err: unknown) =>
      logger.warn("db.open_stalled_settled", {
        step,
        outcome,
        after_ms: Date.now() - startedAt,
        error: err === null ? null : String(err),
      });
    work.then(
      value => {
        watch.disarm();
        if (stalled) late("settled", null);
        else resolve(value);
      },
      err => {
        watch.disarm();
        if (stalled) late("rejected", err);
        else reject(err);
      },
    );
  });
}

/**
 * End a transaction that nobody in this JS context began. Runs on a connection
 * this context has just been handed, before the first statement of its own:
 * nothing of this context can be mid-transaction on it, so an open transaction
 * is a dead context's. A ROLLBACK that fails is not swallowed — a connection in
 * a state this context cannot clear is not one to build a database on.
 */
async function rollBackOrphanTransaction(handle: SQLiteDatabase): Promise<boolean> {
  const open = await openStep("isInTransaction", handle.isInTransactionAsync());
  if (!open) return false;
  await openStep("ROLLBACK", handle.execAsync("ROLLBACK"));
  logger.warn("db.orphan_transaction_rolled_back", { context_id: JS_CONTEXT_ID });
  return true;
}

/**
 * Mark the connection as this context's and report what it carried. The mark is
 * a TEMP table, which belongs to the connection itself: a new connection has
 * none, a connection a reload left behind still has its last owner's row.
 *
 * Runs AFTER the connection's PRAGMAs: changing `temp_store` deletes every temp
 * table, and the first context to set it would delete its own mark. (Setting it
 * to the value it already has is not a change, so the second context's PRAGMAs
 * leave the first one's mark standing.)
 */
async function markConnection(
  handle: SQLiteDatabase,
  orphanTransactionRolledBack: boolean,
): Promise<ConnectionClaim> {
  await openStep(
    "mark: create",
    handle.runAsync(
      "CREATE TEMP TABLE IF NOT EXISTS anchat_connection_claim (slot INTEGER PRIMARY KEY CHECK (slot = 1), context_id TEXT NOT NULL, claimed_at INTEGER NOT NULL)",
    ),
  );
  const previous = await openStep(
    "mark: read",
    handle.getFirstAsync<{ context_id: string; claimed_at: number }>(
      "SELECT context_id, claimed_at FROM anchat_connection_claim WHERE slot = 1",
    ),
  );
  const claimedAt = Date.now();
  await openStep(
    "mark: write",
    handle.runAsync(
      "INSERT OR REPLACE INTO anchat_connection_claim (slot, context_id, claimed_at) VALUES (1, ?, ?)",
      [JS_CONTEXT_ID, claimedAt],
    ),
  );
  const claim: ConnectionClaim = {
    contextId: JS_CONTEXT_ID,
    claimedAt,
    reused: previous !== null,
    previousContextId: previous?.context_id ?? null,
    orphanTransactionRolledBack,
  };
  _connectionClaims.set(handle, claim);
  // The line a device test reads: `reused` says whether the platform handed this
  // context the old connection (so a reload leaves native state behind there) or
  // a new one (so the old context's state is gone and the fault is elsewhere).
  logger.info("db.connection_claimed", {
    context_id: claim.contextId,
    reused: claim.reused,
    previous_context_id: claim.previousContextId,
    previous_claimed_ago_ms: previous === null ? null : claimedAt - previous.claimed_at,
    orphan_transaction_rolled_back: orphanTransactionRolledBack,
  });
  return claim;
}

/** What a log line about a native failure says of the handle it ran on. */
function claimFields(handle: object | null): Record<string, unknown> {
  const claim = handle === null ? undefined : _connectionClaims.get(handle);
  return {
    handle_claimed: claim !== undefined,
    handle_context_id: claim?.contextId ?? null,
    handle_age_ms: claim === undefined ? null : Date.now() - claim.claimedAt,
    handle_reused: claim?.reused ?? null,
    this_context_id: JS_CONTEXT_ID,
  };
}

/**
 * The native failures that arrive as the same opaque rejection from the bridge,
 * named. Until they were told apart the only record was a pile of
 * unrelated-looking callers:
 *
 *   - `db.native_object_released`: expo-sqlite refused a statement or database
 *     that IS closed ("Access to closed resource": a finalized statement, a
 *     closed connection) — something used it after its close, e.g. a Forget
 *     that closed the handles under a call in flight;
 *   - `db.shared_object_lookup_failed`: expo-modules-core could not find the
 *     native object behind a live argument ("Cannot use shared object that was
 *     already released", raised while converting the argument, before
 *     expo-sqlite runs). Nothing was closed: on Android the registry lookup of
 *     an async call ran unlocked off the JS thread and missed an object that
 *     `add` was moving (expo/expo#50855), or Hermes collected the JS object of
 *     a receiver the caller no longer referenced before the queued conversion
 *     (expo/expo#49799). `patches/expo-modules-core@3.0.24.patch` closes both,
 *     so this name after a native rebuild means the patch is not in the build;
 *   - `db.transaction_state_mismatch`: the connection's transaction state is not
 *     what this lane believes ("cannot start a transaction within a
 *     transaction", "cannot commit - no transaction is active") — someone who is
 *     not on this lane has been issuing statements on the connection.
 */
function nativeFailureName(
  err: unknown,
):
  | "db.native_object_released"
  | "db.shared_object_lookup_failed"
  | "db.transaction_state_mismatch"
  | null {
  const message = err instanceof Error ? err.message : String(err);
  if (/shared object that was already released/i.test(message)) {
    return "db.shared_object_lookup_failed";
  }
  if (/access to closed resource/i.test(message)) {
    return "db.native_object_released";
  }
  if (/cannot start a transaction within a transaction|no transaction is active/i.test(message)) {
    return "db.transaction_state_mismatch";
  }
  return null;
}

/**
 * The write connection's settings after the WAL switch — ONE list, for both
 * the account handle and the direct (test) open, so neither drifts from the
 * other.
 *
 * `secure_delete`: a deleted row's bytes are overwritten, not left in a free
 * page. The file is encrypted at rest now, but a running
 * app holds its key, and a conversation erased from the device must not stay
 * readable from the free pages of a file that is still openable. Per
 * connection; only this one writes (the read connection is `query_only` and
 * frees nothing). In WAL mode it zeroes the page images it WRITES; the earlier
 * images stay in the WAL until a checkpoint, which every erasure owes
 * (`erasureCheckpoint.ts`).
 */
const WRITE_CONNECTION_PRAGMAS = [
  "PRAGMA foreign_keys = ON",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA temp_store = MEMORY",
  "PRAGMA secure_delete = ON",
] as const;

// ---------------------------------------------------------------------------
// Keying a connection
// ---------------------------------------------------------------------------
//
// Three places open this file — the write handle, the read handle and a closed
// account's read — and each of them calls `openKeyed`, so none can open it
// without the key and none can drift from the others. See dbKey.ts for what the
// key is and which refusals are named.

/** First 16 bytes of the file are the plain-SQLite header: the file is not encrypted. */
async function fileIsPlainSqlite(path: string): Promise<boolean> {
  const head = await FileSystem.readAsStringAsync(path, {
    encoding: FileSystem.EncodingType.Base64,
    position: 0,
    length: 16,
  });
  return head === PLAIN_SQLITE_HEADER_BASE64;
}

/**
 * Open the database file with `open` and key the connection BEFORE anything else
 * runs on it. The key is resolved first, from whether the file is already there
 * (`resolveDbKey`: a file that exists never gets a freshly minted key). A
 * connection that cannot be keyed is closed here and the named error goes up:
 * left open, it would be a plain connection to an encrypted file.
 */
async function openKeyed(
  rootId: string | null,
  path: string,
  open: () => Promise<SQLiteDatabase>,
): Promise<SQLiteDatabase> {
  // No root id: the caller supplied its own `openFn` and owns the connection, key
  // included (the seam LocalDbOptions documents for tests). The constructor
  // refuses an account's database with neither.
  if (rootId === null) return open();
  const exists = (await FileSystem.getInfoAsync(path)).exists;
  const keyHex = await resolveDbKey(rootId, exists);
  const handle = await open();
  try {
    await applyDbKey(handle as unknown as KeyableConnection, keyHex, () => fileIsPlainSqlite(path));
  } catch (err) {
    try {
      await handle.closeAsync();
    } catch (closeErr) {
      console.warn(`[LocalDb] closing a connection that could not be keyed failed:`, closeErr);
    }
    throw err;
  }
  return handle;
}

/**
 * The phases of an account handle's open, recorded by the open that ran them and read once by
 * the instance whose `initialize` reports `db.init_timing` (instrumentation).
 */
const _handleOpenTimings = new WeakMap<
  SQLiteDatabase,
  { openKeyMs: number; pragmasMs: number; claimMs: number }
>();

async function getOrOpenAccountHandle(
  accountId: string,
  rootId: string | null,
  name: string,
  directory: string,
  openFn: (name: string, directory?: string) => Promise<unknown>,
): Promise<SQLiteDatabase> {
  const cached = _accountHandles.get(accountId);
  if (cached) return cached;
  let opening = _accountHandleOpens.get(accountId);
  if (!opening) {
    // `ref` holds a back-pointer so the open body can tell whether IT is still
    // the installed in-flight open after awaiting (vs superseded by a close).
    const ref: { open?: Promise<SQLiteDatabase> } = {};
    const open: Promise<SQLiteDatabase> = (async () => {
      const t0 = Date.now();
      const handle = await openKeyed(
        rootId,
        directory + name,
        async () => (await openFn(name, directory)) as SQLiteDatabase,
      );
      const tKeyed = Date.now();
      let claimMs = 0;
      // Connection-level setup ONCE per native handle, INSIDE the deduped open.
      // It must NOT live in per-instance initialize(): with the shared handle, a
      // second concurrent init would re-run these PRAGMAs on the same connection
      // while the first instance's migration TRANSACTION is open — and
      // `journal_mode = WAL` inside an active transaction fails, crashing
      // bootstrap. busy_timeout first: the WAL switch itself can hit a lock
      // (e.g. a dev-reload orphan connection) and must wait, not insta-fail.
      // After the key, which is the connection's first statement (openKeyed).
      await handle.runAsync("PRAGMA busy_timeout = 5000");
      // Before the WAL switch, which fails inside a transaction: a reload may
      // have left this connection mid-transaction.
      const tOrphan = Date.now();
      const orphan = await rollBackOrphanTransaction(handle);
      claimMs += Date.now() - tOrphan;
      // journal_mode is NOT fire-and-forget: a failed WAL switch does not throw
      // — the pragma silently RETURNS the current (old) mode. Outside WAL,
      // readers block writers, which presents downstream as random
      // "database is locked" on the first real write. Surface it loudly.
      const jm = await handle.getFirstAsync<{ journal_mode: string }>("PRAGMA journal_mode = WAL");
      const mode = jm?.journal_mode?.toLowerCase?.() ?? String(jm);
      console.log(`[LocalDb] journal_mode for account ${accountId}: ${mode}`);
      if (mode !== "wal") {
        console.error(
          `[LocalDb] journal_mode is '${mode}', expected 'wal' — the WAL switch ` +
            `silently failed (another connection holds a lock). Writes WILL hit ` +
            `"database is locked" until this is resolved.`,
        );
      }
      for (const pragma of WRITE_CONNECTION_PRAGMAS) await handle.runAsync(pragma);
      const tMark = Date.now();
      await markConnection(handle, orphan);
      claimMs += Date.now() - tMark;
      // Carried on the handle itself: an init that throws between this open and
      // its read leaves nothing for a later init of the account to report as its own.
      _handleOpenTimings.set(handle, {
        openKeyMs: tKeyed - t0,
        pragmasMs: Date.now() - tKeyed - claimMs,
        claimMs,
      });
      // If closeAndForgetAccountHandle ran while we were opening (rapid
      // logout/Forget on cold boot), our in-flight entry was deleted. Do NOT
      // resurrect the handle into the cache — the file may have been unlinked.
      // Close the orphan and fail; the caller's bootstrap retries cleanly.
      if (_accountHandleOpens.get(accountId) !== ref.open) {
        try {
          await handle.closeAsync();
        } catch {
          // best-effort — the account is being torn down anyway
        }
        throw new Error("[LocalDb] account handle open superseded by close; retry bootstrap");
      }
      _accountHandles.set(accountId, handle);
      return handle;
    })();
    ref.open = open;
    _accountHandleOpens.set(accountId, open);
    // Drop the in-flight entry once settled (only if still ours) so a FAILED
    // open can be retried. This cleanup chain never rejects; the caller awaiting
    // `open` still receives any real error.
    void open
      .catch(() => undefined)
      .finally(() => {
        if (_accountHandleOpens.get(accountId) === open) _accountHandleOpens.delete(accountId);
      });
    opening = open;
  }
  return opening;
}

async function closeAndForgetAccountHandle(accountId: string): Promise<void> {
  // Drop the deduped migration promise + any in-flight open so a concurrent
  // open can't resurrect a handle into the cache after we've forgotten/unlinked
  // this account (the open body re-checks _accountHandleOpens and bails).
  _accountMigrations.delete(accountId);
  _accountHandleOpens.delete(accountId);
  const handle = _accountHandles.get(accountId);
  if (!handle) return;
  _accountHandles.delete(accountId);
  try {
    await handle.closeAsync();
  } catch (err) {
    console.warn(`[LocalDb] closeAsync failed for account ${accountId}:`, err);
  }
}

// ---------------------------------------------------------------------------
// Per-account READ connection (WAL concurrent reads)
// ---------------------------------------------------------------------------
//
// A second connection to the same DB file, opened with `useNewConnection` so
// it is a genuinely separate SQLite connection. With WAL (set on the write
// handle, a file-level property the read handle inherits), this lets render-path
// reads (get/getAll) run CONCURRENTLY with the sync write stream instead of
// serializing behind it on the single shared connection — the chat read used to
// spike to 1-2s under a write burst. `query_only` makes accidental writes
// impossible; `busy_timeout` rides out the rare WAL-checkpoint contention.
// Cached + lifecycle-managed exactly like the write handle.
const _accountReadHandles = new Map<string, SQLiteDatabase>();
// Same in-flight dedup as the write handle — two concurrent bootstraps must not
// each open a second read connection.
const _accountReadHandleOpens = new Map<string, Promise<SQLiteDatabase>>();

async function getOrOpenReadHandle(
  accountId: string,
  rootId: string | null,
  name: string,
  directory: string,
): Promise<SQLiteDatabase> {
  const cached = _accountReadHandles.get(accountId);
  if (cached) return cached;
  let opening = _accountReadHandleOpens.get(accountId);
  if (!opening) {
    const ref: { open?: Promise<SQLiteDatabase> } = {};
    const open: Promise<SQLiteDatabase> = (async () => {
      const handle = await openKeyed(rootId, directory + name, () =>
        SQLite.openDatabaseAsync(name, { useNewConnection: true }, directory),
      );
      await handle.runAsync("PRAGMA query_only = 1");
      await handle.runAsync("PRAGMA busy_timeout = 5000");
      // Same close-during-open guard as the write handle: never resurrect a
      // read connection into the cache after the account was forgotten.
      if (_accountReadHandleOpens.get(accountId) !== ref.open) {
        try {
          await handle.closeAsync();
        } catch {
          // best-effort — the account is being torn down anyway
        }
        throw new Error("[LocalDb] read handle open superseded by close; retry bootstrap");
      }
      _accountReadHandles.set(accountId, handle);
      return handle;
    })();
    ref.open = open;
    _accountReadHandleOpens.set(accountId, open);
    void open
      .catch(() => undefined)
      .finally(() => {
        if (_accountReadHandleOpens.get(accountId) === open)
          _accountReadHandleOpens.delete(accountId);
      });
    opening = open;
  }
  return opening;
}

async function closeAndForgetReadHandle(accountId: string): Promise<void> {
  _accountReadHandleOpens.delete(accountId); // supersede any in-flight read open
  const handle = _accountReadHandles.get(accountId);
  if (!handle) return;
  _accountReadHandles.delete(accountId);
  try {
    await handle.closeAsync();
  } catch (err) {
    console.warn(`[LocalDb] read-handle closeAsync failed for account ${accountId}:`, err);
  }
}

/** The reads a closed account's database answers (`readClosedAccountDatabase`). */
export interface ClosedAccountReads {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/**
 * Read an account's database WITHOUT opening it for the app: its file, if this
 * phone holds one, on a connection of its own that can only read (`query_only`)
 * and is closed again before this returns — no migration, no handle cache, no
 * emitter. For a question asked about an account that is not the open one:
 * a phone that met its own revocation while signed out of
 * that account still holds the roster it verified, and that roster comes before
 * anything the gateway serves (`gatewayRevocation.ts`).
 *
 * `null` when this phone holds no database for the account — a fact, told
 * apart from a read that failed, which throws (and from a database whose key is
 * gone, `db.key_lost`, which throws by name). `rootId` is the account's seed
 * root: its wrap key keys the file (dbKey.ts).
 */
export async function readClosedAccountDatabase<T>(
  accountId: string,
  rootId: string,
  read: (db: ClosedAccountReads) => Promise<T>,
): Promise<T | null> {
  const directory = resolveProfileDirectory(accountId);
  const info = await FileSystem.getInfoAsync(directory + DEFAULT_DB_NAME);
  if (!info.exists) return null;
  // The file is there, so its key must be: a database whose key is gone THROWS
  // `db.key_lost` — told apart from "this phone holds no database" (null).
  const handle = await openKeyed(rootId, directory + DEFAULT_DB_NAME, () =>
    SQLite.openDatabaseAsync(DEFAULT_DB_NAME, { useNewConnection: true }, directory),
  );
  try {
    await handle.runAsync("PRAGMA query_only = 1");
    await handle.runAsync("PRAGMA busy_timeout = 5000");
    return await read({
      get: async <R>(sql: string, args: readonly unknown[] = []) =>
        (await handle.getFirstAsync<R>(sql, args as SqlArg[])) ?? null,
    });
  } finally {
    await handle.closeAsync();
  }
}

/**
 * Delete an account's entire profile directory + every SQLite file inside it
 * (db.sqlite + WAL + shm). Idempotent. Also closes + forgets the cached
 * handle for this account (Forget path: file is going away, native close
 * is required).
 *
 * Caller MUST stop every writer (OutboxFlusher, SyncEngine, WsRpcClient)
 * BEFORE invoking this — `CompositionRoot.shutdown()` does this in the
 * correct order. The bootstrap teardown chain calls into here from
 * `wipeAccount` via the LocalDb instance.
 */
export async function deleteAccountProfileDirectory(accountId: string): Promise<void> {
  // BEFORE the native closes, not after: an instance that reads in the window
  // between them reads through a wrapper whose object is already gone.
  detachAccountInstances(accountId);
  await closeAndForgetAccountHandle(accountId);
  await closeAndForgetReadHandle(accountId);
  const directory = resolveProfileDirectory(accountId);
  try {
    await FileSystem.deleteAsync(directory, { idempotent: true });
  } catch {
    // Deliberately unreported: this runs on the Forget, Vanish and
    // destruct paths, where a refused delete reported anywhere is proof a wipe
    // happened. The launch sweep deletes the directory of an account no longer
    // on the device.
  }
}

/**
 * Public DB API. The underlying SQLite handle is hidden — callers go through
 * get / getAll / execute / runInTransaction. This keeps SQL access auditable
 * and makes the change-emit contract enforceable.
 */
export class LocalDb {
  private db: SQLiteDatabase | null = null;
  // The turn queue of `db`'s connection, shared by every instance that holds the
  // same native handle. Set and cleared together with `db`.
  private lane: WriteLane | null = null;
  // Optional second connection for concurrent reads (production/account-scoped
  // only). get()/getAll() route here; writes + in-txn reads stay on `db`.
  // Null in tests (custom openFn, no accountId) → reads fall back to `db`.
  private readDb: SQLiteDatabase | null = null;
  /** This instance keeps the `js.long_task` probe running (`initialize` to `releaseHandles`). */
  private probingLongTasks = false;
  private initialized = false;
  private initFailed = false;
  private readonly accountId: string | null;
  // The seed root whose wrap key keys this account's database. Set
  // exactly when `accountId` is: the file is the account's, the key is the root's.
  private readonly rootId: string | null;
  private readonly dbName: string;
  private readonly directory: string | undefined;
  private readonly openFn: (name: string, directory?: string) => Promise<unknown>;
  /** The migrations this instance's init applied, timed (`db.init_timing`). */
  private migrationTimings: MigrationTiming[] = [];
  private readonly emitter: ChangeEmitter;
  /** The WAL checkpoint erasures owe (`erasureCheckpoint.ts`). */
  private readonly erasureCheckpoint = new ErasureCheckpoint({
    checkpoint: () => this.checkpointTruncate(),
    readOwed: async () =>
      (await this.getFresh<{ generation: number }>(READ_ERASURE_CHECKPOINT_OWED_SQL))?.generation ??
      null,
    clearOwed: async generation => {
      await this.execute(CLEAR_ERASURE_CHECKPOINT_OWED_SQL, [generation]);
    },
  });

  constructor(emitter: ChangeEmitter, opts: LocalDbOptions = {}) {
    this.accountId = opts.accountId ?? null;
    this.rootId = opts.rootId ?? null;
    if (this.accountId && !this.rootId && !opts.openFn) {
      throw new Error(
        "[LocalDb] an account's database is keyed by its root id: pass `rootId` with `accountId`",
      );
    }
    this.dbName = opts.databaseName ?? DEFAULT_DB_NAME;
    // Production path: `${documentDirectory}profiles/{accountId}/db.sqlite`
    // (per-account isolation). Tests that omit `accountId` and pass a
    // custom `openFn` get `undefined` directory and rely on the override
    // (typically opening `:memory:` or a tmp file).
    this.directory = this.accountId ? resolveProfileDirectory(this.accountId) : undefined;
    this.openFn =
      opts.openFn ?? ((name, directory) => SQLite.openDatabaseAsync(name, undefined, directory));
    this.emitter = emitter;
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Open the database, configure pragmas, and apply pending migrations.
   * Idempotent: subsequent calls are no-ops once initialized.
   *
   * Ensures the per-account directory exists before opening — expo-sqlite
   * does NOT auto-create parent directories. On a fresh install (or after
   * Forget) the directory doesn't exist yet; we make it on first open and
   * the migrations bring the empty file up to current schema.
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initFailed) {
      throw new Error("[LocalDb] previous initialization failed; create a new instance");
    }

    const initStart = Date.now();
    let openTiming: { openKeyMs: number; pragmasMs: number; claimMs: number } | null = null;
    let readOpenMs: number | null = null;
    this.migrationTimings = [];
    try {
      if (this.directory) {
        await ensureProfileDirectory(this.directory);
      }
      // Production path goes through the per-account handle cache so plain
      // logout / account switch can keep the native handle alive while only
      // releasing this LocalDb instance's reference. Tests passing a custom
      // openFn (no accountId) bypass the cache and open directly — those
      // tests own their own cleanup contract.
      if (this.accountId && this.directory) {
        // Connection-level PRAGMAs run INSIDE the deduped open (once per native
        // handle) — see getOrOpenAccountHandle. Re-running them here would race
        // a concurrent instance's migration transaction on the shared handle
        // (`journal_mode = WAL` fails inside an open transaction).
        this.db = await getOrOpenAccountHandle(
          this.accountId,
          this.rootId,
          this.dbName,
          this.directory,
          this.openFn,
        );
        this.lane = laneOf(this.db);
        // The open's phases, when THIS init's open ran them (a cached handle has none to say).
        openTiming = _handleOpenTimings.get(this.db) ?? null;
        _handleOpenTimings.delete(this.db);
      } else {
        // Test/direct path (custom openFn, no shared handle): configure the
        // connection here. busy_timeout FIRST — the `journal_mode = WAL` switch
        // itself can hit a lock and must wait, not insta-fail.
        const t0 = Date.now();
        this.db = (await this.openFn(this.dbName, this.directory)) as SQLiteDatabase;
        const tOpen = Date.now();
        this.lane = laneOf(this.db);
        await this.db.runAsync("PRAGMA busy_timeout = 5000");
        const tOrphan = Date.now();
        const orphan = await rollBackOrphanTransaction(this.db);
        const orphanMs = Date.now() - tOrphan;
        await this.db.runAsync("PRAGMA journal_mode = WAL");
        for (const pragma of WRITE_CONNECTION_PRAGMAS) await this.db.runAsync(pragma);
        const tMark = Date.now();
        await markConnection(this.db, orphan);
        const markMs = Date.now() - tMark;
        openTiming = {
          openKeyMs: tOpen - t0,
          pragmasMs: tMark - tOpen - orphanMs,
          claimMs: orphanMs + markMs,
        };
      }

      // Diagnostic (read-only, runs EVERY init — also on a cached handle): the
      // actual journal mode. Outside WAL, readers block writers and the leaked
      // read connections that accumulate across dev fast-refreshes would explain
      // persistent "database is locked" on the first real write.
      const jmNow = await this.db.getFirstAsync<{ journal_mode: string }>("PRAGMA journal_mode");
      console.log(
        `[LocalDb] journal_mode at init (account ${this.accountId ?? "direct"}): ${jmNow?.journal_mode ?? "?"}`,
      );

      // Migrations are WRITES (runInTransaction → BEGIN/COMMIT), deduped
      // per-account so concurrent double-bootstrap inits never issue colliding
      // BEGINs on the shared handle.
      await this.runMigrationsOnce();

      // Open the concurrent read connection AFTER migrations (so it sees the
      // current schema). Production/account-scoped only — tests with a custom
      // openFn and no accountId skip it and read off the write handle. Failure
      // is non-fatal: reads degrade to the write handle (current behavior).
      if (this.accountId && this.directory) {
        try {
          const tRead = Date.now();
          this.readDb = await getOrOpenReadHandle(
            this.accountId,
            this.rootId,
            this.dbName,
            this.directory,
          );
          readOpenMs = Date.now() - tRead;
        } catch (err) {
          // A key refusal is never "the read connection is unavailable": the write
          // handle opened under the same key, so this is a fact to surface.
          if (err instanceof DbKeyError) throw err;
          console.warn(
            `[LocalDb] read connection open failed (falling back to write handle):`,
            err,
          );
          this.readDb = null;
        }
      }

      // A checkpoint an earlier run owed and did not run (killed inside its
      // timer, a reader kept it busy, it failed) runs now.
      await this.erasureCheckpoint.resume();
      this.initialized = true;
      // An account's database names what holds the JS thread (`jsLongTask.ts`) for as long
      // as it is open.
      if (this.accountId && !this.probingLongTasks) {
        this.probingLongTasks = true;
        jsLongTask.attach();
      }
      // Where the init spent its time (instrumentation).
      logger.info(
        "db.init_timing",
        initTimingFields({
          totalMs: Date.now() - initStart,
          handleCached: openTiming === null,
          openKeyMs: openTiming?.openKeyMs ?? null,
          pragmasMs: openTiming?.pragmasMs ?? null,
          claimMs: openTiming?.claimMs ?? null,
          migrations: this.migrationTimings,
          readOpenMs,
        }),
      );
      // Registered only once both handles are in hand, so the Forget path can
      // reach this instance for as long as it holds them.
      if (this.accountId) {
        let instances = _accountInstances.get(this.accountId);
        if (!instances) {
          instances = new Set();
          _accountInstances.set(this.accountId, instances);
        }
        instances.add(this);
      }
    } catch (err) {
      this.initFailed = true;
      this.db = null;
      this.lane = null;
      console.error(`[LocalDb] initialize failed:`, err);
      throw err;
    }
  }

  isReady(): boolean {
    return this.initialized && !this.initFailed && this.db !== null;
  }

  /**
   * Release this LocalDb instance's reference to the SQLite handle. Does
   * NOT call `closeAsync()` — the native handle stays alive in the
   * per-account cache. Only `wipeAccount()` (Forget path) actually closes
   * + deletes the handle.
   *
   * Why no native close on plain logout / account switch: expo-sqlite's
   * `closeAsync()` has no public guarantee that it waits for in-flight
   * statements to complete. Even with our awaited stops in
   * `SyncEngine.stop()` / `OutboxFlusher.stop()`, the tail of an apply
   * handler or a reactive emitter callback can still race the close and
   * trigger a native SIGSEGV (no redbox, app vanishes to home screen —
   * the historical "logout crashes to home" bug class).
   *
   * Letting the handle linger costs one open file descriptor per
   * registered device account (~3-5 max in practice). On Forget the
   * `wipeAccount()` path closes + unlinks atomically; on process exit the
   * OS reclaims everything.
   */
  async close(): Promise<void> {
    // Release per-instance refs only (no closeAsync — same SIGSEGV-race caution
    // as the write handle; the cached handles linger, wipeAccount() closes them).
    this.releaseHandles();
  }

  /**
   * Drop this instance's references to the native handles.
   *
   * Called by `close()` (this instance is done with them) and by the Forget
   * path (the handles themselves are about to cease to exist). Afterwards a
   * read says "[LocalDb] not initialized", which is a fact about this instance
   * — as opposed to a native cast error about a released object, which is a
   * fact about nothing the caller can act on.
   */
  releaseHandles(): void {
    this.erasureCheckpoint.cancel();
    if (this.probingLongTasks) {
      this.probingLongTasks = false;
      jsLongTask.detach();
    }
    this.db = null;
    this.lane = null;
    this.readDb = null;
    this.initialized = false;
    if (this.accountId) {
      const instances = _accountInstances.get(this.accountId);
      instances?.delete(this);
      if (instances && instances.size === 0) _accountInstances.delete(this.accountId);
    }
  }

  /**
   * Account ID this LocalDb is scoped to. Undefined for tests using a
   * custom `openFn` without a real on-disk account directory.
   */
  getAccountId(): string | null {
    return this.accountId;
  }

  /**
   * Hard wipe the local database: DROPs every user table AND
   * `schema_migrations`, then closes the connection. Used by every
   * logout-with-forget / vanish path.
   *
   * Why DROP and not DELETE: the schema can be re-based (the migrations were
   * squashed into `db/migrations/0001_baseline_local.sql`, more than once,
   * through 0336) rather than only moved forward by new migrations. If wipe only DELETEs rows and leaves
   * tables + `schema_migrations` intact, the next bootstrap's
   * `CREATE TABLE IF NOT EXISTS` is a no-op against the existing
   * old-schema tables and the baseline edit silently never lands. DROP
   * + close + re-initialize is what makes baseline-edit propagate. Cost:
   * ~10ms per migration on the next bootstrap (negligible).
   *
   * KNOWN LIMITATION: the SQLite file is shared across every
   * account registered on this device. This wipe is device-wide, not
   * per-account — Forget on account A also flushes the local cached
   * data of accounts B/C/D (their wallets/keys stay intact in
   * PrefixedWalletStorage, but messages/conversations/etc. are gone and
   * have to re-sync from the server on next login). The proper fix
   * (per-user `owner_user_id` column on every table) is a ~1-2 week
   * dedicated change; until then, multi-account users should prefer
   * plain Logout to Forget if they want to keep other accounts' caches.
   *
   * Atomic by design: every DROP runs inside a single transaction. If
   * any one fails, the whole wipe rolls back and the caller sees the
   * error — partial wipe would leak data silently.
   *
   * Caller MUST stop the OutboxFlusher (and any other writer) before
   * calling this. Otherwise a flush mid-wipe can re-read half-cleared
   * state from the snapshot inside its own transaction. CompositionRoot
   * exposes the flusher on `infra.outboxFlusher.stop()`.
   *
   * After this returns, the DB is closed and `isReady()` returns false.
   * The next bootstrap (new CompositionRoot, new LocalDb instance) will
   * re-open and re-apply every migration from the current baseline.
   */
  /**
   * Forget this account: close the SQLite handle and delete its entire
   * profile directory (db.sqlite + WAL + shm). Returns when the bytes are
   * gone from disk.
   *
   * Per-account file isolation means this is a single `unlink` from the
   * caller's perspective — no `WHERE user_id=?` cascade across N tables, no
   * `VACUUM` to reclaim freelist pages, no risk of leaking other accounts'
   * rows. The filesystem boundary does the scoping.
   *
   * Replaces the legacy `wipeAllUserData()` (device-wide DROP TABLE, which
   * wiped other accounts' data) and the interim `wipeUserData(userId)`
   * (per-user DELETE across N tables — fragile + couldn't reach shared
   * tables). Both are gone; this is the single Forget path.
   *
   * Caller contract: the bootstrap teardown must have already run
   * `outboxFlusher.stop()` + `syncEngine.stop()` + `rpc.stop()` so no
   * background writer is mid-transaction when we close. Calling this from
   * within `CompositionRoot.shutdown()` satisfies the contract.
   *
   * On Forget-and-relogin for the SAME account on SAME device, the next
   * bootstrap creates a fresh empty `profiles/{accountId}/db.sqlite` and
   * sync-from-server repopulates from scratch. Group-key shares re-arrive
   * via the server's `participants.added` / `message-request.accepted`
   * apply paths (limitation noted in the plan).
   */
  async wipeAccount(): Promise<void> {
    if (!this.accountId) {
      throw new Error("[LocalDb] wipeAccount requires an accountId-scoped instance");
    }
    await this.close();
    await deleteAccountProfileDirectory(this.accountId);
  }

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  // Non-transactional reads use the concurrent read connection when available
  // (so they never serialize behind the sync write stream); fall back to the
  // write handle when there's no read connection (tests / pre-init). Reads that
  // must see uncommitted rows in the SAME transaction go through `tx.get/getAll`
  // (runInTransaction), which stay on the write handle — NOT here.
  //
  // The fallback read takes its turn on the write connection like any other
  // statement there (see `onWriteConnection`): it is not a read connection, it
  // is the one writers use.
  private runRead<T>(
    kind: "get" | "get_all",
    sql: string,
    run: (handle: SQLiteDatabase) => Promise<T>,
  ): Promise<T> {
    if (this.readDb) {
      const readHandle = this.readDb;
      return this.boundedRead(kind, sql, run(readHandle)).catch(err => {
        this.noteNativeFailure(err, kind, sql, readHandle);
        throw err;
      });
    }
    this.requireDb(); // not initialized: say so now, not after a wait
    return this.onWriteConnection(kind, sql, run);
  }

  /**
   * A read on the READ connection that answers within `LANE_TURN_BOUND_MS` or
   * fails by name (`db.read_stalled`). It holds no lane, so nothing
   * queues behind it — but a sync step that awaits it (the topic's cursor, the
   * device id) holds its topic for as long as it waits, and a read from a JS
   * context that was reloaded away never answers. The read is not cancelled when
   * the bound wins; when it does settle, the log says so. The bound is running
   * time (`armStallWatch`): a read in flight when iOS suspended the app
   * is not declared stalled the moment it resumes.
   */
  private boundedRead<T>(kind: "get" | "get_all", sql: string, work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const startedAt = Date.now();
      let stalled = false;
      const watch = armStallWatch(LANE_TURN_BOUND_MS, clock => {
        stalled = true;
        const err = new LocalDbStalledError({
          code: "db.read_stalled",
          role: "read",
          statement: kind,
          sql: sqlHead(sql),
          heldBy: kind,
          waiters: 0,
          heldTransactionOpen: false,
          boundMs: LANE_TURN_BOUND_MS,
          waitedCallers: [],
        });
        logger.error("db.read_stalled", err, {
          statement: kind,
          sql: sqlHead(sql),
          bound_ms: LANE_TURN_BOUND_MS,
          ...clock,
        });
        reject(err);
      });
      const late = (outcome: "settled" | "rejected", err: unknown) =>
        logger.warn("db.read_stalled_settled", {
          statement: kind,
          sql: sqlHead(sql),
          outcome,
          after_ms: Date.now() - startedAt,
          error: err === null ? null : String(err),
        });
      work.then(
        value => {
          watch.disarm();
          if (stalled) late("settled", null);
          else resolve(value);
        },
        err => {
          watch.disarm();
          if (stalled) late("rejected", err);
          else reject(err);
        },
      );
    });
  }

  async get<T = Record<string, unknown>>(
    sql: string,
    args: readonly SqlArg[] = [],
  ): Promise<T | null> {
    return this.coalesceRead<T | null>("get", sql, args, async handle => {
      const row = await handle.getFirstAsync<T>(sql, args as SqlArg[]);
      return row ?? null;
    });
  }

  async getAll<T = Record<string, unknown>>(
    sql: string,
    args: readonly SqlArg[] = [],
  ): Promise<T[]> {
    // `.slice()` per caller, applied to the SHARED promise so each joiner gets
    // its own array. Two callers that received the same array would be one
    // `sort()` away from corrupting each other's list, and the caller has no
    // way to know it is holding something shared. The ROW OBJECTS inside are
    // still shared: a query result is read-only data and always was, but this
    // is the first time that is load-bearing rather than merely true.
    return this.coalesceRead<T[]>("getAll", sql, args, handle =>
      handle.getAllAsync<T>(sql, args as SqlArg[]),
    ).then(rows => rows.slice());
  }

  /**
   * SINGLE-FLIGHT for the read connection: an identical query already in flight
   * is joined rather than issued again.
   *
   * WHY, measured. Opening a chat issued 25-42 reads on a connection that
   * serializes them, and the read the user was waiting for queued behind the
   * rest. Named by query, 6-9 of them were literal duplicates — the same
   * `findById` for the same conversation, four times, because four consumers
   * each need that row and each asks for it. None of them is wrong; the layer
   * simply did not recognise the same question twice in one tick.
   *
   * NOT A CACHE, and the distinction is the whole reason this is safe in an app
   * that runs for hours. Nothing is retained: the entry is dropped the moment
   * the query settles, so the next caller issues a fresh read. There is no
   * staleness window, no TTL to tune, and NOTHING TO INVALIDATE — which is what
   * disqualified the alternatives (a DataLoader-style per-request memo has no
   * request boundary here, and a TTL cache is the second source of truth this
   * codebase has a scar from).
   *
   * The one behavioural change, stated rather than buried: if a commit lands
   * between two callers, the joiner sees the snapshot the first one got instead
   * of a marginally newer one. Both were already reading the same serialized
   * connection microseconds apart, and every write emits a change event that
   * re-reads — so a joiner that lost a race is corrected by the same mechanism
   * that would have corrected it anyway.
   *
   * DELIBERATELY NOT APPLIED to `getFresh`/`getAllFresh`. Those exist for reads
   * that must observe a write that just landed, and handing one of them a
   * snapshot taken before that write is precisely the bug they were added to
   * fix. Transaction reads are likewise untouched — they run on the
   * write handle and answer a different question.
   */
  private coalesceRead<T>(
    kind: "get" | "getAll",
    sql: string,
    args: readonly SqlArg[],
    run: (handle: SQLiteDatabase) => Promise<T>,
  ): Promise<T> {
    const key = `${kind}|${sql}|${JSON.stringify(args)}`;
    const joined = this.inFlightReads.get(key);
    if (joined) {
      this.readsCoalesced++;
      return joined as Promise<T>;
    }
    this.noteRead(sql);
    const issued = this.runRead(kind === "get" ? "get" : "get_all", sql, run).finally(() => {
      this.readsInFlight--;
      // Dropped on settle, success or failure alike. A rejection shared with
      // its joiners is correct — they asked the same question and it failed
      // the same way — but it must not be remembered.
      this.inFlightReads.delete(key);
    }) as Promise<T>;
    this.inFlightReads.set(key, issued as Promise<unknown>);
    return issued;
  }

  /**
   * A read that is GUARANTEED to see everything this process has already
   * committed. Runs on the WRITE handle, where SQLite guarantees
   * read-your-own-write; `get`/`getAll` do not, because they run on the separate
   * read connection above.
   *
   * That difference is not theoretical. Measured on device: a mark
   * flipped a row, the transaction committed, and a `get` issued straight
   * afterwards still returned the PRE-mark value — only a later read saw it:
   *
   *   callbadge.mark {"before":1, "updated":1, "after":1}   ← committed, still unseen
   *   callbadge.mark {"before":1, "updated":0, "after":0}   ← seen one event later
   *
   * A comment in markMissedCallsSeen used to assert the opposite — that a
   * post-commit `tx.emit` "guarantees the write is visible" to a subsequent read
   * on the read connection. It does not, and a red dot that could not be cleared
   * was the consequence: the write path emits only when it actually changed a
   * row, so the notification arrives while the reader is still stale, and the
   * read that would have seen the truth is never asked for again.
   *
   * It takes its turn on the write connection: it waits for a
   * transaction another caller has open and then reads what that transaction
   * committed — never its uncommitted rows, which may still roll back. Not
   * callable from inside a `runInTransaction` callback (use `tx.get`; see
   * `execute`).
   *
   * USE THIS ONLY where a stale read is a CORRECTNESS bug — a value read
   * immediately after writing it. Ordinary render-path reads must stay on
   * `get`/`getAll`: the split connection exists so they do not serialize behind
   * the sync write stream, and giving that up everywhere would undo it.
   */
  async getFresh<T = Record<string, unknown>>(
    sql: string,
    args: readonly SqlArg[] = [],
  ): Promise<T | null> {
    const row = await this.freshRead("get_fresh", sql, args, handle =>
      handle.getFirstAsync<T>(sql, args as SqlArg[]),
    );
    return row ?? null;
  }

  /** `getFresh` for a list. Same contract, same warning — read-after-write only. */
  async getAllFresh<T = Record<string, unknown>>(
    sql: string,
    args: readonly SqlArg[] = [],
  ): Promise<T[]> {
    return this.freshRead("get_all_fresh", sql, args, handle =>
      handle.getAllAsync<T>(sql, args as SqlArg[]),
    );
  }

  /**
   * A fresh read in its turn on the write connection, or the answer of an identical one
   * (same statement, same arguments) still queued with only reads between it and the tail.
   * Nothing can commit between the two positions, so the two answers are one; a read already
   * granted is never joined (a commit may have landed after it ran). A read that could be joined
   * hands every caller, its own included, its own copy of each row: one caller changing a row it
   * was given never changes another's.
   */
  private freshRead<T>(
    kind: "get_fresh" | "get_all_fresh",
    sql: string,
    args: readonly SqlArg[],
    run: (handle: SQLiteDatabase) => Promise<T>,
  ): Promise<T> {
    const lane = this.lane;
    if (!lane) return this.onWriteConnection(kind, sql, run);
    const joinKey = `${kind}|${sql}|${JSON.stringify(args)}`;
    const joined = lane.queuedReadToJoin(joinKey);
    if (joined) return ownCopy(joined.shared as Promise<T>);
    const work = this.onWriteConnection(kind, sql, run, null, joinKey);
    // Queued (not granted at once): it is the tail now, and a later identical read may join it.
    const queued = lane.tailWithJoinKey(joinKey);
    if (!queued) return work;
    queued.shared = work;
    return ownCopy(work);
  }

  /**
   * `getFresh` / `getAllFresh` whose turns go AHEAD OF THE QUEUE: each waits for
   * the turn holding the write connection now (and for the reads ahead that asked
   * before it), and for nothing queued behind that turn. `origin` labels the turns
   * in other turns' `db.lane_waited` `behind`.
   *
   * WHY (Seeker, FCM): a wake found the socket closed, and
   * the reconnect's catch-up filled the lane — the account topics' sync pages,
   * the prekey refill, the blocks and records reconciles, 10-16 turns ahead and
   * 0.8-1.9 s of waiting per turn. The wake's own page committed, and then the
   * nine fresh reads that tell it (`OpenedTeller`: the mark, the setting, the
   * rows, the names) each queued at the BACK of that lane: the notification was
   * posted 8 s after its rows were in the database. Nothing those queued turns
   * would write is part of what the teller tells: the interval it closes ends at
   * the mark it reads now, and a row committed later is the next interval's.
   *
   * WHAT IT KEEPS — every invariant of the lane but its order:
   *   - It is a turn of its own on the write connection: never inside another
   *     caller's transaction (it waits for the holder to COMMIT or ROLL BACK), never handed a connection the lane owes a ROLLBACK to
   *     (`takeTurn`), and it still sees everything committed before its grant —
   *     read-your-own-write, the reason a fresh read exists.
   *   - Held to `LANE_TURN_BOUND_MS` like any turn, and failed with the others
   *     when the turn it waits on stalls (`WriteLane.stall`).
   *   - Not callable from inside a `runInTransaction` callback, as `getFresh`.
   *
   * WHAT IT CHANGES, stated: a read ahead does not see a write that was QUEUED
   * before it asked and had not run yet; `getFresh` does (it runs after it). So
   * it is only for a reader whose question is "what has committed by now", never
   * "what did the writes I fired and did not await do".
   *
   * Why it cannot starve the queue: each turn is ONE read (no transaction, no
   * write), and the only caller is the wake's notification step — a bounded
   * handful per pull page. A writer behind it waits at most that many reads
   * longer. Giving it to a stream of reads, or to a write, would make the
   * order of the lane a priority scheme nobody can reason about; that is why
   * it is not an option on `getFresh` itself.
   */
  freshReadsAhead(origin: string): FreshReadsAhead {
    return {
      getFresh: async <T = Record<string, unknown>>(
        sql: string,
        args: readonly SqlArg[] = [],
      ): Promise<T | null> => {
        const row = await this.onWriteConnection(
          "get_fresh",
          sql,
          handle => handle.getFirstAsync<T>(sql, args as SqlArg[]),
          { origin },
        );
        return row ?? null;
      },
      getAllFresh: async <T = Record<string, unknown>>(
        sql: string,
        args: readonly SqlArg[] = [],
      ): Promise<T[]> =>
        this.onWriteConnection(
          "get_all_fresh",
          sql,
          handle => handle.getAllAsync<T>(sql, args as SqlArg[]),
          { origin },
        ),
    };
  }

  // ---------------------------------------------------------------------------
  // Writes (use within a transaction for multi-statement ops)
  // ---------------------------------------------------------------------------

  /**
   * One statement outside a transaction. It is a turn of its own on the write
   * connection's lane: it waits for an open transaction to finish instead of
   * running inside it, so it is neither rolled back with that transaction nor
   * able to see its uncommitted rows.
   *
   * Never call this from INSIDE a `runInTransaction` callback — use `tx.execute`.
   * The statement queues behind the transaction it was issued from, and that
   * transaction is waiting for it: neither can finish. (Previously such a
   * call "worked" by silently joining the open transaction, which is the
   * defect.) The same holds for `getFresh`, `getAllFresh` and, where there is no
   * separate read connection, `get` and `getAll`. A repository method with an
   * optional `tx` must be handed the `tx` it is called under.
   *
   * That mistake no longer hangs for ever: after
   * `LANE_TURN_BOUND_MS` the lane declares the transaction stalled and fails both
   * sides by name (`db.lane_stalled`), the report naming this statement as the
   * caller that waited on an open transaction. A failure after thirty seconds is
   * still a defect to fix at the call site, not a way to run.
   */
  async execute(sql: string, args: readonly SqlArg[] = []): Promise<ExecResult> {
    const result = await this.onWriteConnection("execute", sql, handle =>
      handle.runAsync(sql, args as SqlArg[]),
    );
    return {
      rowsAffected: result.changes,
      insertId: typeof result.lastInsertRowId === "number" ? result.lastInsertRowId : undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // Transactions
  // ---------------------------------------------------------------------------

  /**
   * Where the write connection's time goes from now (`db.lane_summary`): measurement only, no
   * order changes. Names and counts, never an argument. A development build's alone
   * (`startupMeasuring`): a release build opens no window and counts nothing.
   */
  summaryBegin(): void {
    if (!startupMeasuring()) return;
    this.lane?.summaryBegin();
  }

  /** One `db.lane_summary` line for the window open now; `close` ends it. */
  summaryEnd(label: string, close = false): void {
    this.lane?.summaryEnd(label, close);
  }

  /**
   * Run `fn` inside a SQL transaction.
   *
   * Inside fn:
   *   - tx.execute / tx.get / tx.getAll participate in the transaction
   *   - tx.emit() queues a change event; events fire AFTER commit succeeds,
   *     NOT on rollback
   *
   * Any throw inside fn rolls back. The throw propagates to the caller.
   *
   * Concurrent callers are serialized via the connection's FIFO lane
   * (WriteLane), shared with every bare statement on the write handle. A second
   * caller awaits the first to release before its own BEGIN. Failure in one
   * transaction does not block the next (a turn is always given back in a
   * `finally`).
   *
   * Composition is by passing `tx` down to repositories, never by nesting and
   * never by calling `db.*` from inside `fn`: a nested `runInTransaction` or a
   * bare `execute` / `getFresh` / `getAllFresh` waits for a turn the enclosing
   * transaction holds and will not give back until `fn` returns, so the call
   * can only end in a stall (`db.lane_stalled` after `LANE_TURN_BOUND_MS`,
   * which fails the transaction and the waiting call by name).
   * `tests/specs/local-db-write-lane.test.ts` scans every callback for the
   * direct form.
   *
   * A transaction that does not settle within `LANE_TURN_BOUND_MS` — a statement
   * the native side never answers, a COMMIT or ROLLBACK that hangs, a callback
   * awaiting something that never comes — fails its caller with a
   * `LocalDbStalledError` and gives the turn up. It is abandoned, not stopped:
   * the callback's `tx` refuses every later statement, it never COMMITs, and the
   * next turn on the connection rolls back whatever BEGIN it left open.
   *
   * `opts.origin` labels the turn for `db.lane_waited`: how long it
   * waited for the connection and behind whom. Measurement only; the turn is
   * queued, bounded and run exactly as an unlabelled one.
   */
  async runInTransaction<T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions): Promise<T> {
    const {
      handle,
      lane,
      turn: lease,
    } = await this.takeTurn("transaction", null, opts?.origin ?? null);

    const queuedEvents: Array<{ topic: string; payload?: ChangePayload }> = [];
    // An unlabelled transaction is named by its first statements when it holds the lane long: heads only, never an argument.
    const unlabelled = (opts?.origin ?? null) === null;
    // A development build measures every transaction (`db.tx_held`); a release build wraps no
    // statement, reads no clock per statement and names only an unlabelled one, as before.
    const measuring = startupMeasuring();
    const heads: string[] = [];
    let statements = 0;
    // The time the transaction's statements ran on the connection: the rest of its hold it held
    // the connection while waiting on something else (`db.tx_held`'s `idle_ms`).
    let stmtMs = 0;
    // MUTATION: wrapped in every build — every statement of a release build pays an extra hop.
    const timed = measuring
      ? async <R>(work: Promise<R>): Promise<R> => {
          const at = performance.now();
          try {
            return await work;
          } finally {
            stmtMs += performance.now() - at;
          }
        }
      : null;
    const note = (sql: string) => {
      statements++;
      if ((unlabelled || measuring) && heads.length < 3) heads.push(sqlHead(sql));
      // An unlabelled transaction is named by its first statement (`db.lane_burst`, `js.long_task`).
      if (unlabelled && statements === 1) {
        lease.name = sqlHead(sql);
        jsLongTask.turnNamed(lease, lease.name);
      }
    };
    const heldFrom = performance.now();
    // Every statement of the transaction checks the lease first: a transaction
    // the lane abandoned must not reach a connection that now
    // belongs to someone else, however late its callback gets round to it.
    const tx: Tx = {
      get: async <T2 = Record<string, unknown>>(sql: string, args: readonly SqlArg[] = []) => {
        lease.live();
        note(sql);
        const work = handle.getFirstAsync<T2>(sql, args as SqlArg[]);
        return (await (timed ? timed(work) : work)) ?? null;
      },
      getAll: async <T2 = Record<string, unknown>>(sql: string, args: readonly SqlArg[] = []) => {
        lease.live();
        note(sql);
        const work = handle.getAllAsync<T2>(sql, args as SqlArg[]);
        return timed ? timed(work) : work;
      },
      execute: async (sql: string, args: readonly SqlArg[] = []) => {
        lease.live();
        note(sql);
        const work = handle.runAsync(sql, args as SqlArg[]);
        const r = await (timed ? timed(work) : work);
        return {
          rowsAffected: r.changes,
          insertId: typeof r.lastInsertRowId === "number" ? r.lastInsertRowId : undefined,
        };
      },
      emit: (topic: string, payload?: ChangePayload) => {
        queuedEvents.push({ topic, payload });
      },
    };

    let committed = false;
    const body = async (): Promise<T> => {
      lease.live();
      // BEGIN issued: until it answers, the connection may or may not be
      // mid-transaction, and a lane that gives up on this turn owes a ROLLBACK.
      // BEGIN, COMMIT and ROLLBACK bind nothing, so each is one native call
      // (`execAsync`, sqlite3_exec) instead of a prepare, a run and a finalize, each
      // of which waits for the JS thread. A refusal throws SQLite's bare message, where
      // a run threw it as "Error code N: <message>"; `noteNativeFailure` matches the
      // message itself, so it classifies both alike, but a device log of a refused
      // BEGIN or COMMIT names `NativeDatabase.execAsync` and carries no code prefix.
      // MUTATION: `runAsync` — every transaction of the app pays four more round trips.
      lease.transactionOpen = true;
      try {
        const begin = handle.execAsync("BEGIN");
        await (timed ? timed(begin) : begin);
      } catch (err) {
        // An ANSWERED refusal: this BEGIN started nothing, so there is nothing
        // of ours to roll back — and the ROLLBACK below would end a transaction
        // that belongs to someone else (the reload's orphan, or whoever else is
        // issuing statements on this connection off the lane), which is how one
        // refused BEGIN used to become a neighbour's "cannot commit - no
        // transaction is active". Said by name by `noteNativeFailure`.
        lease.transactionOpen = false;
        throw err;
      }
      try {
        const result = await fn(tx);
        // An erasure's checkpoint debt commits with the erasure: a kill
        // before the checkpoint leaves it owed to the next open.
        if (queuedEvents.some(e => e.topic === ERASURE_CHECKPOINT_OWED)) {
          await recordErasureCheckpointOwed(tx, new Date().toISOString());
        }
        lease.live();
        const commit = handle.execAsync("COMMIT");
        await (timed ? timed(commit) : commit);
        lease.transactionOpen = false;
        committed = true;
        return result;
      } catch (err) {
        // Rollback of OUR transaction. Not for an abandoned one: the connection
        // is someone else's now, and its BEGIN is rolled back by the next turn
        // (`WriteLane.rollbackOwed`). A rollback that failed leaves
        // `transactionOpen` set, which owes the connection the same. The
        // original failure is the one reported; the rollback's is said.
        if (!committed && !lease.stalledError) {
          try {
            await handle.execAsync("ROLLBACK");
            lease.transactionOpen = false;
          } catch (rollbackErr) {
            this.noteNativeFailure(rollbackErr, "transaction", "ROLLBACK", handle);
            logger.warn("db.rollback_failed", {
              error: String(rollbackErr),
              original_error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        throw err;
      }
    };

    try {
      // Held to the lane's bound: a COMMIT, a ROLLBACK or a statement that never
      // answers fails THIS caller by name instead of holding it for ever.
      const result = await lease.guard(body());
      // Fire queued events ONLY after a successful commit. An erasure's owed
      // checkpoint is this connection's own, not a change anyone listens for.
      const changes = queuedEvents.filter(e => e.topic !== ERASURE_CHECKPOINT_OWED);
      if (changes.length !== queuedEvents.length) this.erasureCheckpoint.owe();
      // With the transaction's origin: a sync batch holds the sync's own applies only
      // (`BatchScope`).
      this.emitter.emitMany(changes, opts?.origin ?? null);
      return result;
    } catch (err) {
      this.noteNativeFailure(err, "transaction", null, handle);
      throw err;
    } finally {
      this.writesCompleted++;
      lane.release(lease);
      const heldMs = performance.now() - heldFrom;
      // A development build: every transaction that held the connection long, labelled or not,
      // with how much of the hold its statements ran and how much it held the connection waiting
      // on something else. A release build: the unlabelled one only, as before.
      // MUTATION: `logEveryHold` ignored — a writer's short transactions drop out of the count.
      if (heldMs >= UNLABELLED_HOLD_LOG_MS || (measuring && opts?.logEveryHold === true)) {
        if (measuring) {
          logger.info("db.tx_held", {
            origin: opts?.origin ?? null,
            first: heads,
            statements,
            hold_ms: ms(heldMs),
            stmt_ms: ms(stmtMs),
            idle_ms: ms(Math.max(0, heldMs - stmtMs)),
          });
        } else if (unlabelled) {
          logger.info("db.unlabelled_tx_held", {
            hold_ms: ms(heldMs),
            statements,
            first: heads,
          });
        }
      }
    }
  }

  /**
   * Fold the WAL into the database file and truncate it — between
   * transactions, on the same FIFO queue. Run after an erase: with
   * `secure_delete` the erased rows are zeroed in the pages written, but the
   * pages' earlier images stay in the WAL until a checkpoint copies over them.
   *
   * Returns SQLite's own answer. `busy` is 1 when a reader on the other
   * connection kept the checkpoint from completing — the caller says so.
   */
  async checkpointTruncate(): Promise<{ busy: number; log: number; checkpointed: number }> {
    const row = await this.onWriteConnection(
      "checkpoint",
      "PRAGMA wal_checkpoint(TRUNCATE)",
      handle =>
        handle.getFirstAsync<{ busy: number; log: number; checkpointed: number }>(
          "PRAGMA wal_checkpoint(TRUNCATE)",
        ),
    );
    if (!row) throw new Error("[LocalDb] wal_checkpoint returned no row");
    return row;
  }

  // ---------------------------------------------------------------------------
  // The write connection's lane
  // ---------------------------------------------------------------------------

  /**
   * Wait for this connection's turn. Every statement on the write handle holds
   * one while it runs: a whole transaction, or a single bare statement.
   *
   * FIFO: a caller that arrives while another holds the turn queues behind it
   * (`WriteLane.acquire`) instead of throwing. A turn is always given back by its
   * holder's `finally`, so a failure in one never blocks the next — and a turn
   * whose holder never comes back is taken from it after `LANE_TURN_BOUND_MS`,
   * which fails the holder and everything queued behind it by name
   * (`db.lane_stalled`) and lets the lane go on.
   *
   * The handle is read AFTER the wait: the instance may have been released
   * (Forget, close) while this caller queued, and a handle captured before the
   * wait would be a released native object. The turn is given back before the
   * error leaves.
   */
  private async takeTurn(
    kind: StatementKind,
    sql: string | null,
    origin: string | null = null,
    aheadOfQueue = false,
    joinKey: string | null = null,
  ): Promise<{
    handle: SQLiteDatabase;
    lane: WriteLane;
    turn: LaneTurn;
  }> {
    if (!this.lane) throw new Error("[LocalDb] not initialized — call initialize() first");
    const lane = this.lane;
    const turn = await lane.acquire(
      kind,
      sql === null ? null : sqlHead(sql),
      origin,
      aheadOfQueue,
      joinKey,
    );
    let handle: SQLiteDatabase;
    try {
      handle = this.requireDb();
    } catch (err) {
      lane.release(turn);
      throw err;
    }
    if (lane.rollbackOwed) {
      // A transaction was abandoned with its BEGIN open: close it before any
      // statement of ours can join it (the hazard, from the other side).
      lane.rollbackOwed = false;
      const paying = this.payOwedRollback(lane, handle, turn, kind);
      lane.rollbackPaying = paying;
      void paying
        .finally(() => {
          if (lane.rollbackPaying === paying) lane.rollbackPaying = null;
        })
        .catch(() => undefined);
    }
    // Granted in a group with the turn paying it: wait for the payment, and fail with it.
    const paying = lane.rollbackPaying;
    if (paying) {
      try {
        await paying;
      } catch (err) {
        lane.release(turn);
        throw err;
      }
    }
    return { handle, lane, turn };
  }

  /** The ROLLBACK an abandoned transaction left owed, paid in `turn`. */
  private async payOwedRollback(
    lane: WriteLane,
    handle: SQLiteDatabase,
    turn: LaneTurn,
    kind: StatementKind,
  ): Promise<void> {
    try {
      await turn.guard(handle.execAsync("ROLLBACK"));
    } catch (err) {
      if (isDbStall(err)) {
        // This turn stalled too: the connection is not answering at all.
        lane.rollbackOwed = true;
        throw err;
      }
      // Said, not swallowed: "no transaction is active" means the abandoned
      // transaction had not begun, anything else means the connection is in a
      // state this lane cannot see.
      logger.warn("db.lane_rollback_failed", { error: String(err), for_statement: kind });
    }
  }

  /** One statement (or one statement's worth of reads) in its own turn. */
  private async onWriteConnection<T>(
    kind: StatementKind,
    sql: string,
    run: (handle: SQLiteDatabase) => Promise<T>,
    ahead: { origin: string } | null = null,
    joinKey: string | null = null,
  ): Promise<T> {
    const { handle, lane, turn } = await this.takeTurn(
      kind,
      sql,
      ahead?.origin ?? null,
      ahead !== null,
      joinKey,
    );
    const heldFrom = performance.now();
    try {
      return await turn.guard(run(handle));
    } catch (err) {
      this.noteNativeFailure(err, kind, sql, handle);
      throw err;
    } finally {
      lane.release(turn);
      // A single statement that holds the lane long is named too (a group's reopen
      // waited 6.5 s behind a turn no transaction log named).
      const heldMs = performance.now() - heldFrom;
      if (heldMs >= UNLABELLED_HOLD_LOG_MS) {
        logger.info("db.statement_held", {
          kind,
          origin: ahead?.origin ?? null,
          hold_ms: ms(heldMs),
          sql: sqlHead(sql),
        });
      }
    }
  }

  /**
   * Say, by name, that a native call failed in one of the ways
   * `nativeFailureName` tells apart, with what the log needs to tell the
   * cases apart: whether THIS instance had already let go of its handles (a
   * Forget closed them under a call in flight: expected) or not (the handle was
   * released from under a live instance: the fault), and which JS context
   * claimed the handle and how long ago. The error itself is rethrown by the
   * caller, unchanged: this reports, it does not handle.
   */
  private noteNativeFailure(
    err: unknown,
    statement: StatementKind,
    sql: string | null,
    handle: SQLiteDatabase,
  ): void {
    const name = nativeFailureName(err);
    if (name === null) return;
    logger.error(name, err, {
      statement,
      sql: sql === null ? null : sqlHead(sql),
      instance_detached: this.db === null,
      ...claimFields(handle),
    });
  }

  // ---------------------------------------------------------------------------
  // Change events (delegated to ChangeEmitter; exposed for non-tx call sites)
  // ---------------------------------------------------------------------------

  on(topic: string, handler: (payload: ChangePayload | undefined) => void): () => void {
    return this.emitter.on(topic, handler);
  }

  // ---------------------------------------------------------------------------
  // Migrations (canonical — db/migrations/*.sql via _generated/local.ts)
  // ---------------------------------------------------------------------------

  private async ensureSchemaMigrationsTable(): Promise<void> {
    for (const stmt of splitStatements(SCHEMA_MIGRATIONS_DDL)) {
      const trimmed = stmt.trim();
      if (trimmed)
        await this.onWriteConnection("exec_ddl", trimmed, handle => handle.execAsync(trimmed));
    }
  }

  private async getAppliedVersions(): Promise<Set<number>> {
    const rows = await this.getAll<{ version: number }>(`SELECT version FROM schema_migrations`);
    return new Set(rows.map(r => r.version));
  }

  // Run migrations at most ONCE per account, even when two LocalDb instances
  // (cold-boot double-bootstrap) initialize concurrently sharing the same native
  // handle. The first installs the in-flight promise; concurrent inits await it
  // instead of issuing their own colliding BEGINs. On failure the entry is
  // dropped so a later bootstrap retries; on success it's kept (cleared when the
  // handle closes) so subsequent inits skip the already-applied run.
  private async runMigrationsOnce(): Promise<void> {
    // Test path (custom openFn, no accountId) → no handle sharing, run directly.
    if (!this.accountId) {
      await this.runMigrations();
      return;
    }
    const acct = this.accountId;
    let mig = _accountMigrations.get(acct);
    if (!mig) {
      mig = this.runMigrations();
      _accountMigrations.set(acct, mig);
      // Clear on settle (success OR failure), not just failure: keeping it on
      // success would make a dev JS-reload that ADDS a migration silently skip
      // it (stale "done" promise). Concurrent inits still share this one
      // in-flight run; a later sequential init re-checks getAppliedVersions
      // (idempotent/fast) and applies anything new. The `.catch` keeps THIS
      // cleanup chain from becoming an unhandled rejection — the real awaiter
      // below still receives the original error via `await mig`.
      void mig.catch(() => undefined).finally(() => _accountMigrations.delete(acct));
    }
    await mig;
  }

  // No locked-retry here: the "database is locked" boot failure was a leaked
  // connection in expo-sqlite's reload teardown, fixed at the root in
  // patches/expo-sqlite@16.0.9.patch. Transient contention is
  // absorbed by the connection's busy_timeout; anything else must surface.
  private async runMigrations(): Promise<void> {
    await this.ensureSchemaMigrationsTable();
    await this.applyPendingMigrations();
  }

  private async applyPendingMigrations(): Promise<void> {
    const applied = await this.getAppliedVersions();
    // A database that stopped part-way along the chain the squash retired: the baseline
    // counts as applied there, so nothing would bring it up to the schema this build reads.
    if (stoppedOnRetiredChain(applied)) {
      const retired = [...applied].filter(v => v >= RETIRED_LOCAL_FIRST && v <= RETIRED_LOCAL_LAST);
      logger.error("db.layout_behind_baseline", null, {
        highest_retired: Math.max(...retired),
        last_of_chain: RETIRED_LOCAL_LAST,
      });
      throw new DbKeyError("db.layout_behind_baseline", LAYOUT_BEHIND_BASELINE_MESSAGE);
    }
    const pending = LOCAL_MIGRATIONS.filter(m => !applied.has(m.version)).sort(
      (a, b) => a.version - b.version,
    );

    for (const migration of pending) {
      await this.applyOneMigration(migration);
    }
  }

  private async applyOneMigration(migration: {
    version: number;
    name: string;
    sql: string;
  }): Promise<void> {
    const t0 = Date.now();
    let statements = 0;
    await this.runInTransaction(async tx => {
      const stmts = splitStatements(migration.sql).filter(s => s.trim());
      statements = stmts.length;
      for (let i = 0; i < stmts.length; i++) {
        const trimmed = stmts[i].trim();
        try {
          await tx.execute(trimmed);
        } catch (e) {
          // Tolerant path for drift-patch migrations. SQLite has no
          // ALTER TABLE ADD COLUMN IF NOT EXISTS, so a follow-up migration
          // that re-issues an ADD COLUMN against a row that already has
          // it would otherwise blow up the whole bootstrap. The matching
          // server-side migrator (`serverless/migrate/migrator.go`) takes
          // the same tolerant stance for the same reason.
          const msg = (e as Error)?.message?.toLowerCase() ?? "";
          // Mirrors `serverless/migrate/migrator.go` isToleratedMigrationError.
          // "no such column" / "no such table" cover CREATE INDEX statements
          // that reference a column/table the existing DB never got from a
          // partial earlier run (the splitStatements bug we fixed earlier).
          // The index won't be created, but schema converges through the
          // explicit ALTER migrations that follow.
          //
          // ONLY FOR STATEMENTS THAT SHAPE THE SCHEMA. The tolerance was built
          // for ADD COLUMN / CREATE / DROP INDEX, and it used to apply to every
          // statement: a data statement failing "no such column" was skipped
          // too. Harmless while migrations only added things; not once one
          // copies rows and then drops what it copied from (0071): a skipped
          // copy followed by the DROP would delete every ratchet session and
          // record the migration as applied. A statement
          // that moves or removes data must succeed or stop the migration.
          const isToleratedDrift =
            isSchemaShapingStatement(trimmed) &&
            (msg.includes("duplicate column name") ||
              msg.includes("already exists") ||
              msg.includes("no such index") ||
              msg.includes("no such column") ||
              msg.includes("no such table"));
          if (isToleratedDrift) {
            console.warn(
              `[LocalDb] migration ${migration.version}_${migration.name} stmt ${i + 1} drift-patch no-op:`,
              msg.split("\n")[0],
            );
            continue;
          }
          console.error(
            `[LocalDb] migration ${migration.version}_${migration.name} stmt ${i + 1}/${stmts.length} failed:`,
            e,
            `\nSQL: ${stmts[i].slice(0, 400)}`,
          );
          throw e;
        }
      }
      await tx.execute(
        `INSERT OR IGNORE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
        [migration.version, migration.name, new Date().toISOString()],
      );
    });
    this.migrationTimings.push({ version: migration.version, statements, ms: Date.now() - t0 });
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * How many write transactions have COMPLETED, and whether one is running now.
   *
   * A counter rather than a flag, because the question it answers is about an
   * INTERVAL: "did any write run while this read was in flight". A read can
   * take 700ms and a write can start and finish inside it, so a sample taken
   * when the read returns would say "no write" about a window that contained
   * several. The caller reads this before and after and subtracts.
   *
   * Exists to settle one question with evidence instead of inference: whether
   * slow reads on the second connection are contending with the write stream,
   * which is the thing that connection was added to prevent. Two clock-free
   * integers; nothing here is on a hot path.
   */
  private writesCompleted = 0;

  writeActivity(): { completed: number; active: boolean } {
    return { completed: this.writesCompleted, active: this.lane?.open ?? false };
  }

  /**
   * How many reads are in flight on the READ connection right now.
   *
   * The companion question, and the one left standing once writes were ruled
   * out. A read connection serializes its own statements: a query waits behind
   * whatever was already issued on it, and a screen that mounts several hooks
   * at once issues plenty. So "slow" can mean "queued behind its own side" —
   * which the write counter cannot see and which looks identical from outside.
   *
   * TWO numbers, because depth alone answered the wrong question. `inFlight` is
   * the queue a read found on arrival; `started` is monotonic, so a caller can
   * subtract across its own interval and see the reads that arrived AFTER it
   * did. The first version reported only depth-at-start and read 0 every time
   * against a real contender: ChatScreen's room pre-warm fired from an effect a
   * moment after the visible read began, so it was never "ahead" of anything —
   * it was alongside, which is the same serialized queue and none of the
   * visibility. A gauge that can only see what was already there will report
   * quiet while the room fills up.
   *
   * Reads through `getFresh`/`getAllFresh` are deliberately not counted — they
   * run on the write handle and queue behind writes instead, which is a
   * different line to be standing in.
   */
  private readsInFlight = 0;
  private readsStarted = 0;
  /**
   * Arrivals per table, so a slow read can name who it waited behind instead of
   * reporting a number and leaving the rest to guesswork. Counting said 20-34
   * foreign reads land during one enriched read; it could not say whose, and
   * three wrong guesses had already been paid for by then.
   *
   * Keyed on the QUERY, not the table. Tables alone got as far as
   * "conversation_participants, five to seven of them, none of them ours" and
   * stopped there — three call sites read that table on this path and each
   * issues one, so the name that mattered was still missing and the next step
   * would have been another guess. The key is the table plus a normalized head
   * of the SQL: long enough to be unique, and greppable verbatim.
   */
  private readsByQuery = new Map<string, number>();
  /** Identical reads in flight, keyed by kind+sql+args. See `coalesceRead`. */
  private readonly inFlightReads = new Map<string, Promise<unknown>>();
  /** Reads answered by joining one already in flight — the mechanism's proof. */
  private readsCoalesced = 0;

  private noteRead(sql: string): void {
    jsLongTask.readBegan(sqlHead(sql));
    this.readsInFlight++;
    this.readsStarted++;
    const m = /\bfrom\s+([a-z_][a-z0-9_]*)/i.exec(sql);
    const table = m ? m[1].toLowerCase() : "?";
    const head = sql.replace(/\s+/g, " ").trim().slice(0, 52);
    const key = `${table}|${head}`;
    this.readsByQuery.set(key, (this.readsByQuery.get(key) ?? 0) + 1);
  }

  readActivity(): { inFlight: number; started: number; coalesced: number } {
    return {
      inFlight: this.readsInFlight,
      started: this.readsStarted,
      coalesced: this.readsCoalesced,
    };
  }

  /** Monotonic per-query arrival counts. Callers snapshot and diff. */
  readTally(): Record<string, number> {
    return Object.fromEntries(this.readsByQuery);
  }

  /**
   * The handle is usable as soon as `this.db` is set (during init, for migration
   * SQL). The public API additionally requires `this.initialized = true` —
   * enforced separately via `requirePublicApi`.
   */
  private requireDb(): SQLiteDatabase {
    if (!this.db) {
      throw new Error("[LocalDb] not initialized — call initialize() first");
    }
    return this.db;
  }
}

/**
 * Quote-aware splitter on top-level `;`. Matches the server-side runner in
 * `serverless/migrate/migrator.go`. Handles:
 *   - Single-quoted strings with embedded `;` and SQL `''` escape
 *   - Double-quoted identifiers with embedded `;`
 *   - SQL line comments `-- ...` (rest of line is opaque — `;` and `'`
 *     inside don't affect statement boundaries or quote state)
 *   - SQL block comments `/* ... * /`
 *
 * Without comment handling, an apostrophe in a `--` comment (e.g. "they're")
 * flips quote-mode and the next `;` (or many) gets misparsed, bundling many
 * statements into one and crashing expo-sqlite.
 */
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;

  const flush = () => {
    const t = cur.trim();
    if (t) out.push(t);
    cur = "";
  };

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    // SQL line comment: copy through end-of-line, no token interpretation.
    if (!inSingle && !inDouble && ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      const end = nl === -1 ? sql.length : nl;
      cur += sql.slice(i, end);
      i = end - 1;
      continue;
    }

    // SQL block comment.
    if (!inSingle && !inDouble && ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      const end = close === -1 ? sql.length : close + 2;
      cur += sql.slice(i, end);
      i = end - 1;
      continue;
    }

    if (ch === "'" && !inDouble) {
      // SQL '' escape inside single-quoted strings
      if (inSingle && sql[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      inSingle = !inSingle;
      cur += ch;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
    } else if (ch === ";" && !inSingle && !inDouble) {
      flush();
    } else {
      cur += ch;
    }
  }
  flush();
  return out;
}

/**
 * A statement whose only effect is the schema's shape — the kind a drifted
 * database may already have, and so the only kind a migration may skip.
 */
export function isSchemaShapingStatement(sql: string): boolean {
  const stmt = sql.replace(/^\s*(--[^\n]*\n\s*)*/, "");
  return /^(ALTER\s+TABLE\s+\S+\s+ADD\s+COLUMN|CREATE\s+(UNIQUE\s+)?INDEX|CREATE\s+TABLE|DROP\s+INDEX)\b/i.test(
    stmt,
  );
}
