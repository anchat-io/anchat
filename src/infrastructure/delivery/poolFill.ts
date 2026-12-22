/**
 * The door pool's fill at the account's start, and its retries: what makes a door ready when
 * the account opens.
 *
 * The serving run starts the fill right after the mailbox's register (`serveInOrder`), never
 * awaited. Until it lands, a person's request, accept or unblock that found the pool empty waits
 * at the keeper's gate (`DoorKeeper.withFirstDoors`), which asks `dueInMs` when the next fill
 * runs. So the schedule keeps that in memory, and tells the keeper each time it changes.
 *
 * What a fill's failure decides:
 * - no answer (offline, a timeout, the socket closed, never sent): tried again on
 *   `POOL_FILL_RETRY_MS`, still owed;
 * - the server's "come back in N s" (`RATE_LIMITED` with a whole `retry_after` of at most
 *   `POOL_FILL_RATE_LIMIT_WAIT_MAX_MS`): tried again at that time, still owed;
 * - any other refusal: not owed, nothing scheduled; the door pass's own pool step asks again on
 *   its schedule.
 *
 * A retry is the same `door.mint` the door pass sends, at fixed steps or at the server's own
 * time: never caused by anything the person does.
 */
import { POOL_FILL_RATE_LIMIT_WAIT_MAX_MS, POOL_FILL_RETRY_MS } from "@/config/deliveryTiming";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";

export interface PoolFillDeps {
  /** The keeper's fill (`DoorKeeper.ensurePool`): one flight, joined by the door pass's. */
  ensurePool(): Promise<unknown>;
  /** The stack's job runner (`InfraLifetime.run`). */
  run(label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void): void;
  /** The stack's timer (`InfraLifetime.after`): ends with the stack. */
  after(ms: number, fn: () => void): () => void;
  /** This device is a member of its account's roster: only a member's fill is answered. */
  isMember(): boolean;
  /** The stack is closing: nothing more is scheduled. */
  closing(): boolean;
  /** The clock a scheduled retry's time is read on. */
  now(): number;
  /** When the next fill runs changed: the keeper's waiting gates read again (`poolChanged`). */
  owedChanged(): void;
  /**
   * A fill landed (or found the pool full): the start-up mark, and a pull again when a page
   * stopped for the first doors meanwhile.
   */
  ready(): void;
}

/** How a fill that failed is followed. */
export type PoolFillFailure =
  { kind: "no_answer" } | { kind: "server_wait"; waitMs: number } | { kind: "refused" };

/** The ONE reading of a fill's failure. */
export function poolFillFailureOf(err: unknown): PoolFillFailure {
  if (err instanceof RequestNeverSentError) return { kind: "no_answer" };
  if (err instanceof RpcError) {
    if (err.code === "NOT_CONNECTED" || err.code === "TIMEOUT" || err.code === "INTERRUPTED") {
      return { kind: "no_answer" };
    }
    if (err.code === "RATE_LIMITED") {
      const seconds = err.details?.retry_after;
      if (
        typeof seconds === "number" &&
        Number.isSafeInteger(seconds) &&
        seconds >= 1 &&
        seconds * 1_000 <= POOL_FILL_RATE_LIMIT_WAIT_MAX_MS
      ) {
        return { kind: "server_wait", waitMs: seconds * 1_000 };
      }
    }
  }
  return { kind: "refused" };
}

export class PoolFill {
  private isOwed = false;
  private attempt = 0;
  private cancelRetry: (() => void) | null = null;
  /** When the scheduled retry runs (the clock's ms), while one is scheduled. */
  private retryAtMs: number | null = null;

  constructor(private readonly deps: PoolFillDeps) {}

  /** A fill is about to run or will be tried again. */
  get owed(): boolean {
    return this.isOwed;
  }

  /**
   * When the next fill runs: null when none is coming, 0 when one is about to run or running
   * (owed, no retry scheduled), else the time left until the scheduled retry.
   * MUTATION: 0 while a retry waits — a person waits out a five-minute backoff.
   */
  dueInMs(): number | null {
    if (!this.isOwed) return null;
    if (this.retryAtMs === null) return 0;
    return Math.max(0, this.retryAtMs - this.deps.now());
  }

  /**
   * The serving run began: its fill is coming. Set before the relations are built, by the
   * serving run alone — a push wake builds the relations too, with no fill behind it. The
   * keeper counts it only while the socket is open (`DoorKeeperDeps.connected`): offline the
   * run's listing and register hang, and no fill is on its way.
   */
  servingStarted(): void {
    this.setOwed(true);
  }

  /** The serving run failed before its fill started (a listing or a register): none is coming. */
  servingFailed(): void {
    if (this.cancelRetry) return;
    this.setOwed(false);
  }

  /** Start a fill now (the serving run's, or a retry's). Never throws. */
  fill(reason: "serving" | "retry"): void {
    this.cancelRetry?.();
    this.cancelRetry = null;
    if (this.retryAtMs !== null) {
      this.retryAtMs = null;
      this.deps.owedChanged();
    }
    if (!this.deps.isMember() || this.deps.closing()) {
      this.setOwed(false);
      return;
    }
    this.deps.run(
      "doors.pool_fill",
      async () => {
        await this.deps.ensurePool();
        this.succeeded();
      },
      err => this.failed(err, reason),
    );
  }

  /** A fill landed, this schedule's or the door pass's pool step. */
  succeeded(): void {
    this.cancelRetry?.();
    this.cancelRetry = null;
    this.retryAtMs = null;
    this.attempt = 0;
    this.setOwed(false);
    this.deps.ready();
  }

  private failed(err: unknown, reason: "serving" | "retry"): void {
    const failure = poolFillFailureOf(err);
    logger.warn("doors.pool_fill_failed", {
      reason,
      kind: failure.kind,
      error: err instanceof Error ? err.message : String(err),
      code: err instanceof RpcError ? err.code : undefined,
    });
    if (failure.kind === "refused" || !this.deps.isMember() || this.deps.closing()) {
      this.retryAtMs = null;
      this.setOwed(false);
      return;
    }
    let waitMs: number;
    if (failure.kind === "server_wait") {
      waitMs = failure.waitMs;
    } else {
      waitMs = POOL_FILL_RETRY_MS[Math.min(this.attempt, POOL_FILL_RETRY_MS.length - 1)];
      this.attempt += 1;
    }
    this.retryAtMs = this.deps.now() + waitMs;
    this.cancelRetry = this.deps.after(waitMs, () => {
      this.cancelRetry = null;
      this.fill("retry");
    });
    // Owed, and now with a time: the keeper's gates read again either way.
    if (this.isOwed) this.deps.owedChanged();
    else this.setOwed(true);
  }

  private setOwed(owed: boolean): void {
    if (this.isOwed === owed) return;
    this.isOwed = owed;
    this.deps.owedChanged();
  }
}
