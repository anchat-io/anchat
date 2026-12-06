/**
 * The WAL checkpoint an erasure owes.
 *
 * With `secure_delete` on the write connection, a page an erasure writes has the
 * erased bytes zeroed — in its NEW image, which goes to the WAL. The page's
 * earlier images, the ones that still hold the erased text, stay in
 * `db.sqlite-wal` until a checkpoint copies over them and truncates the log. Only
 * a conversation erase used to checkpoint; a deleted message, a purged member's
 * messages, left theirs.
 *
 * A transaction that erases emits `ERASURE_CHECKPOINT_OWED` (`tx.emit`); LocalDb
 * takes the topic out of what it hands the emitter and, after the COMMIT, owes
 * this one checkpoint. A burst of deletes (a sync page, a Clear chat's chunks)
 * owes one: the checkpoint runs `ERASURE_CHECKPOINT_DELAY_MS` after the last
 * owing commit, and never later than `ERASURE_CHECKPOINT_MAX_WAIT_MS` after the
 * first, so a delete stream that never pauses still has its WAL folded. It runs
 * on the write connection's lane, between transactions, like any statement.
 *
 * THE DEBT IS DURABLE. The timer is memory, and a kill inside
 * its seconds dropped what it owed. So the debt is also a row
 * (`erasure_checkpoint_owed`, migration 0321) that LocalDb writes before the COMMIT
 * of any transaction that emits the topic (`recordErasureCheckpointOwed`): the
 * erasure and its debt commit together or not at all. The database's open reads it
 * (`resume`) and runs an owed checkpoint then; a checkpoint that completed deletes
 * it, guarded by the generation it read BEFORE it ran — an erasure committed while
 * it ran raised the generation, and its debt stays.
 *
 * A checkpoint a reader kept from completing (`busy`) is owed again, at most
 * `ERASURE_CHECKPOINT_BUSY_RETRIES` times in a row; then it is said
 * (`db.erasure_checkpoint_busy_gave_up`) and left to the next erasure or the next
 * open, the row still owing it. A failure is said (`db.erasure_checkpoint_failed`)
 * and not retried here: the row owes it to the next erasure or open.
 */

import { logger } from "@/infrastructure/logger";
import type { Tx } from "./types";

/** Emitted inside a transaction that erased something: a WAL checkpoint is owed after it. */
export const ERASURE_CHECKPOINT_OWED = "db.erasure_checkpoint_owed";

/** Quiet time after the last owing commit: a burst of deletes owes one checkpoint. */
export const ERASURE_CHECKPOINT_DELAY_MS = 2_000;
/** The longest an owed checkpoint waits for the deletes to pause. */
export const ERASURE_CHECKPOINT_MAX_WAIT_MS = 10_000;
/** Checkpoints a reader kept busy, tried again in a row before giving up until the next erasure. */
export const ERASURE_CHECKPOINT_BUSY_RETRIES = 3;

export interface CheckpointAnswer {
  busy: number;
  log: number;
  checkpointed: number;
}

/** What the checkpoint needs of its connection. */
export interface ErasureCheckpointPort {
  /** `PRAGMA wal_checkpoint(TRUNCATE)` on the write connection. */
  checkpoint(): Promise<CheckpointAnswer>;
  /** The debt's generation, or null when nothing is owed (`readErasureCheckpointOwed`). */
  readOwed(): Promise<number | null>;
  /** Spend the debt of `generation`, and only it (`clearErasureCheckpointOwed`). */
  clearOwed(generation: number): Promise<void>;
}

/**
 * Write the debt in the erasing transaction: LocalDb calls it before the COMMIT of
 * a transaction that emitted `ERASURE_CHECKPOINT_OWED`.
 */
export async function recordErasureCheckpointOwed(tx: Tx, nowIso: string): Promise<void> {
  await tx.execute(
    `INSERT INTO erasure_checkpoint_owed (id, generation, owed_at) VALUES (1, 1, ?)
     ON CONFLICT(id) DO UPDATE SET generation = generation + 1`,
    [nowIso],
  );
}

/** The SQL that reads the debt's generation (no row: nothing owed). */
export const READ_ERASURE_CHECKPOINT_OWED_SQL =
  "SELECT generation FROM erasure_checkpoint_owed WHERE id = 1";
/** The SQL that spends the debt of one generation (args: the generation). */
export const CLEAR_ERASURE_CHECKPOINT_OWED_SQL =
  "DELETE FROM erasure_checkpoint_owed WHERE id = 1 AND generation = ?";

export interface ErasureCheckpointTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
  now(): number;
}

const realTimers: ErasureCheckpointTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export class ErasureCheckpoint {
  private timer: unknown = null;
  /** When the first owing commit of the pending checkpoint landed. */
  private owedSince: number | null = null;
  private busyRetries = 0;
  private running: Promise<void> | null = null;

  constructor(
    private readonly port: ErasureCheckpointPort,
    private readonly timers: ErasureCheckpointTimers = realTimers,
  ) {}

  /**
   * The database was opened: a debt an earlier run left (killed inside the timer,
   * gave up on a busy reader, failed) is owed now. Returns whether one was.
   */
  async resume(): Promise<boolean> {
    const generation = await this.port.readOwed();
    if (generation === null) return false;
    logger.info("db.erasure_checkpoint_resumed", { generation });
    this.owe();
    return true;
  }

  /** A transaction that erased has committed: owe the checkpoint. */
  owe(): void {
    const now = this.timers.now();
    if (this.owedSince === null) this.owedSince = now;
    const waitedFor = now - this.owedSince;
    const delay = Math.max(
      0,
      Math.min(ERASURE_CHECKPOINT_DELAY_MS, ERASURE_CHECKPOINT_MAX_WAIT_MS - waitedFor),
    );
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = this.timers.set(() => {
      this.timer = null;
      void this.run();
    }, delay);
  }

  /**
   * The instance lets its connection go (close, Forget): the timer is dropped — a
   * wiped database has no WAL to fold, and a closed one is folded by SQLite when
   * the last connection to it closes. The row still owes it to the next open.
   */
  cancel(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.owedSince = null;
  }

  /** The checkpoint in flight, if any (tests). */
  settled(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  private run(): Promise<void> {
    const owedSince = this.owedSince;
    this.owedSince = null;
    const started = this.timers.now();
    // The generation is read BEFORE the checkpoint: an erasure that commits while
    // it runs raises it, and its debt is not spent by this run.
    let generation: number | null = null;
    this.running = this.port
      .readOwed()
      .then(g => {
        generation = g;
        return this.port.checkpoint();
      })
      .then(async answer => {
        if (answer.busy !== 0) {
          this.busyRetries += 1;
          if (this.busyRetries > ERASURE_CHECKPOINT_BUSY_RETRIES) {
            logger.warn("db.erasure_checkpoint_busy_gave_up", { ...answer });
            this.busyRetries = 0;
            return;
          }
          logger.info("db.erasure_checkpoint_busy", { ...answer, retry: this.busyRetries });
          this.owe();
          return;
        }
        this.busyRetries = 0;
        if (generation !== null) await this.port.clearOwed(generation);
        logger.info("db.erasure_checkpoint", {
          ...answer,
          owed_ms: owedSince === null ? null : started - owedSince,
          ran_ms: this.timers.now() - started,
        });
      })
      .catch(err => {
        this.busyRetries = 0;
        logger.error("db.erasure_checkpoint_failed", err, {});
      });
    return this.running;
  }
}
