/**
 * The delivery steps' writes, sharing turns on the write connection.
 *
 * A copy's seal (its session step and its sealed row), the membership floor before it and the
 * "deposited" after it each took a turn of their own on the one write connection. A sender-key
 * rotation is one outbox row per recipient device, and a flusher pass starts ~20 of them at
 * once: each turn queued behind the others, and every other write of the app behind all of them
 * (a chat took 9.8 s to open, waits on the lane to 6.5 s).
 *
 * `run(work)` queues one write. When a turn comes, the writes waiting then — and those that
 * arrive while it runs, up to `SEAL_BATCH` — run one after another in that ONE transaction:
 *
 * - **Each under its own SAVEPOINT.** A write that throws takes back its own statements alone
 *   (`ROLLBACK TO`) and is rejected with its own error; the others of the turn go on. So one
 *   failing seal never takes back its neighbours' session steps, nor the one-time prekeys they
 *   already claimed for them (`targetOf`, before the seal).
 * - **Answered only after the COMMIT.** A write's promise resolves once its turn committed, so
 *   whatever its caller does after (a session's anchor raise; the deposit of the sealed
 *   copy) follows a commit, never a write that may still roll back. A turn that does not commit
 *   (a refused COMMIT, the lane's bound, a SAVEPOINT the database dropped) rejects every write it
 *   took — the one in flight when it failed included — with `WriteTurnFailedError`: none of them
 *   was kept, and the failure is the turn's, not theirs. A caller does not charge it to the copy
 *   (the scheduler runs the seal again, then waits the row out without spending an attempt).
 *   The writes it never took stay queued for the next turn; only a turn that took none (its
 *   BEGIN refused) fails the queue, or the flush would spin on a database that refuses.
 * - **Its change events only if it was kept.** A write's `tx.emit` is held and handed to the
 *   turn only when its savepoint was released; a rolled-back write announces nothing.
 * - **Bounded.** No write is taken into a turn that already holds `maxWrites` or has run
 *   `holdMs` (on a monotonic clock: a wall clock set back would hold the lane): a turn is at most `holdMs` plus one write, far under `LANE_TURN_BOUND_MS`, and the
 *   writes after it wait their next turn behind whoever queued meanwhile. A turn never waits for
 *   a write to arrive: it takes what is queued, and ends when nothing is.
 *
 * Crash safety is the transaction's: a kill before the COMMIT keeps none of the turn's writes
 * (no session stepped, no copy SEALED or DEPOSITED), and the next run does each again.
 *
 * **The wrap key is read before the turn, never inside it.** A write that opens or saves a
 * session asks for it (`run(work, { wrapKey: true })`). A turn that begins while such a write is
 * queued, or while a seal is on its way to the queue (`sealComing`: the seal's step reads its
 * target first), reads the key once, before its BEGIN (`holdWrapKey`), hands it to every write it
 * takes, and wipes it when the turn ends. So the seals of a burst join the turn that is running,
 * as they always did, and open their sessions with the key it holds: no seal waits a turn more
 * than before, and none reads the Keychain while the turn holds the write connection. Only a seal
 * nobody said was coming can meet a turn without the key; it joins it all the same and reads
 * the key itself, as before. A key that cannot be read fails the writes that wanted it with that
 * failure, as their own read would have; the others go on.
 *
 * NEVER call `run` from inside a write: the inner write waits for a turn the outer one holds.
 */

import type { Tx } from "@/infrastructure/db";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { ChangePayload } from "@/infrastructure/db/types";
import { SEAL_BATCH } from "@/config/deliveryTiming";
import { logger } from "@/infrastructure/logger";

/**
 * The write's turn did not commit, for a reason of the turn's (a COMMIT or SAVEPOINT refused, the
 * lane's bound, the database ending the transaction under another write): nothing of this write
 * was kept, and nothing about it was judged. `cause`: the turn's failure.
 */
export class WriteTurnFailedError extends Error {
  constructor(readonly cause: unknown) {
    super(
      `delivery: the write's turn did not commit: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "WriteTurnFailedError";
  }
}

interface QueuedWrite {
  work: (tx: Tx, held?: HeldWrapKey) => Promise<unknown>;
  /** The write opens or saves a session: its turn holds the wrap key. */
  wantsKey: boolean;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
}

/** Run `work` with the account's wrap key read before it and wiped after (`withWrapKeyHeld`). */
export type WrapKeyHold = <T>(work: (held: HeldWrapKey) => Promise<T>) => Promise<T>;

export interface WriteBatchBounds {
  maxWrites: number;
  holdMs: number;
}

export class DeliveryWriteBatch {
  private readonly queue: QueuedWrite[] = [];
  private flushing = false;
  /** Seals on their way to the queue (`sealComing`): a turn begun meanwhile holds the key. */
  private sealsComing = 0;
  private savepoints = 0;

  constructor(
    private readonly db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> },
    private readonly bounds: WriteBatchBounds = SEAL_BATCH,
    /** Monotonic; injected by tests. */
    private readonly holdClock: () => number = () => performance.now(),
    /**
     * The account's wrap key for a turn (`withWrapKeyHeld`). Absent: a write that wants it is
     * handed none and reads it itself.
     */
    private readonly holdWrapKey?: WrapKeyHold,
  ) {}

  /**
   * A seal's step has begun: until the returned release, every turn that begins holds the key, so
   * the seal can join whichever turn is running when it is queued. Released once, when the step
   * ends (its write queued, or nothing to seal).
   * MUTATION: not counted — a seal queued while a key-less turn runs reads the Keychain in it.
   */
  sealComing(): () => void {
    this.sealsComing += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.sealsComing -= 1;
    };
  }

  /**
   * One write, in the next turn that has room for it; answered after that turn commits.
   * `wrapKey`: the write opens or saves a session, and is handed the key its turn holds.
   */
  run<T>(
    work: (tx: Tx, held?: HeldWrapKey) => Promise<T>,
    opts?: { wrapKey?: boolean },
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        work,
        wantsKey: opts?.wrapKey === true,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      if (!this.flushing) void this.flush();
    });
  }

  private async flush(): Promise<void> {
    this.flushing = true;
    try {
      while (this.queue.length > 0) await this.turn();
    } finally {
      this.flushing = false;
    }
  }

  /**
   * One turn: with the wrap key held when a write queued at its start wants it, or a seal is
   * coming.
   * MUTATION: the key read inside the transaction — every seal of a turn waits on the Keychain
   *   while the write connection is held.
   */
  private async turn(): Promise<void> {
    const hold = this.holdWrapKey;
    if (!hold || (this.sealsComing === 0 && !this.queue.some(w => w.wantsKey))) {
      return this.transact(null);
    }
    let read = false;
    try {
      await hold(async held => {
        read = true;
        await this.transact(held);
      });
    } catch (err) {
      // `transact` settles every write it took and never throws: this is the key's read. Each
      // write that wanted it fails with that failure, as its own read would have.
      if (read) throw err;
      const waiting = this.queue.splice(0);
      for (const w of waiting) {
        if (w.wantsKey) w.reject(err);
        else this.queue.push(w);
      }
      // The others run now without it: never a key asked again for them, or the flush would spin.
      if (this.queue.length > 0) await this.transact(null);
    }
  }

  /** `held`: the key this turn holds, or null when it holds none (`turn`). */
  private async transact(held: HeldWrapKey | null): Promise<void> {
    const kept: Array<{ write: QueuedWrite; value: unknown }> = [];
    const refused: Array<{ write: QueuedWrite; err: unknown }> = [];
    let heldMs = 0;
    // The write taken and not yet kept or refused: a turn that fails under it settles it too.
    let current: QueuedWrite | null = null;
    let taken = 0;
    // Set when the turn is over (failed, or the lane gave up on it while a write still ran): an
    // abandoned turn's loop takes no further write — it would run where nothing can answer it.
    // MUTATION: not checked — a write taken by a stalled turn after its failure is never settled.
    let over = false;
    try {
      await this.db.runInTransaction(async tx => {
        const startedAt = this.holdClock();
        // MUTATION: no bound — a stream of rotations holds the lane past every other write.
        while (
          !over &&
          this.queue.length > 0 &&
          kept.length + refused.length < this.bounds.maxWrites &&
          (kept.length + refused.length === 0 || this.holdClock() - startedAt < this.bounds.holdMs)
        ) {
          const write = this.queue.shift() as QueuedWrite;
          current = write;
          taken += 1;
          const name = `delivery_write_${++this.savepoints}`;
          const events: Array<{ topic: string; payload?: ChangePayload }> = [];
          const own: Tx = {
            get: (sql, args) => tx.get(sql, args),
            getAll: (sql, args) => tx.getAll(sql, args),
            execute: (sql, args) => tx.execute(sql, args),
            emit: (topic, payload) => void events.push({ topic, payload }),
          };
          await tx.execute(`SAVEPOINT ${name}`);
          let value: unknown;
          try {
            // Handed the key only when it asked for it (`run`'s `wrapKey`).
            value = await write.work(own, write.wantsKey ? (held ?? undefined) : undefined);
          } catch (err) {
            // Its own writes taken back; the turn goes on. A ROLLBACK TO that fails (the database
            // ended the transaction under the failure) ends the turn: nothing of it was kept.
            // MUTATION: no ROLLBACK TO — a failed seal's session step commits with its neighbours.
            await tx.execute(`ROLLBACK TO ${name}`);
            await tx.execute(`RELEASE ${name}`);
            refused.push({ write, err });
            current = null;
            continue;
          }
          await tx.execute(`RELEASE ${name}`);
          for (const e of events) tx.emit(e.topic, e.payload);
          kept.push({ write, value });
          current = null;
        }
        heldMs = this.holdClock() - startedAt;
      });
    } catch (turnErr) {
      over = true;
      // The turn did not commit: no write of it was kept, whatever it answered inside.
      logger.warn("delivery.write_turn_failed", {
        writes: taken,
        error_name: turnErr instanceof Error ? turnErr.name : typeof turnErr,
      });
      const failed = new WriteTurnFailedError(turnErr);
      for (const k of kept) k.write.reject(failed);
      for (const r of refused) r.write.reject(r.err);
      // MUTATION: not settled — its caller awaits for ever, holding its turn and its row.
      if (current !== null) (current as QueuedWrite).reject(failed);
      if (taken === 0) {
        // The turn took no write (its BEGIN refused, the lane stalled before it): the writes
        // waiting fail with it, each as its own turn would have — never a loop of failing turns.
        // MUTATION: left queued — a refused BEGIN spins the flush for ever.
        for (const w of this.queue.splice(0)) w.reject(failed);
      }
      return;
    }
    if (kept.length + refused.length > 1) {
      logger.info("delivery.write_turn", {
        writes: kept.length + refused.length,
        failed: refused.length,
        hold_ms: heldMs,
      });
    }
    for (const k of kept) k.write.resolve(k.value);
    for (const r of refused) r.write.reject(r.err);
  }
}
