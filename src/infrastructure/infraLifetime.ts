/**
 * The background work a stack starts, owned by the stack.
 *
 * `shutdown()` closes the LocalDb as its last step, and the erase paths close it
 * before `shutdown()` runs. Work the stack started and nobody waited for would
 * run against the closed database and the stopped RPC. So the stack owns what it
 * starts:
 *
 *   - a job started through `run` is TRACKED, and a quiesce waits for every one
 *     before the database closes;
 *   - a timer started through `after` and a wait started through `wait` END at
 *     `close()` instead of at their own deadline;
 *   - nothing starts once `close()` has run. `run` says so
 *     (`infra.job_not_started`) in development builds, as every teardown line
 *     does (teardownLog); `after` starts nothing.
 *
 * A job that fails WHILE the stack is closing, with an error of the stop family
 * (`isStopError`: its RPC was stopped, its database closed), failed because the
 * stack is closing, and is reported as that at info. Any other failure, closing
 * or not, is the caller's and goes to the caller's own handler. Those are two
 * facts and they are never logged as one.
 *
 * A job that fails because THIS DEVICE can no longer act (`deviceStopOfError`:
 * removed, displaced, lapsed, its account deleted) is a third fact.
 * The stack is not closing and the job did not fail: the account stopped the
 * device, which every job of the stack will meet in turn. It is said once per
 * kind at info, the rest at debug, and `onFailure` is not asked — a removal is
 * not a warning from each of the dozen jobs that happened to be running.
 */

import { deviceStopOfError, type ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { RpcError } from "@/infrastructure/sync/types";

/** How long `idle` waits for the jobs still running before it names them and gives up. */
const IDLE_BUDGET_MS = 10_000;

/** What the modules a stack wires need to start work the stack can wait for. */
export interface JobScope {
  /**
   * Start `work` as a job of this stack. `onFailure` hears its failure, unless
   * the stack is closing and the failure is of the stop family (`isStopError`),
   * or this device was stopped by its account (`deviceStopOfError`). It is for
   * REPORTING only — it is skipped in those cases, so no compensation goes there.
   */
  run(label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void): void;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const STOP_MESSAGES = ["WsRpcClient stopped", "[LocalDb] not initialized", "is shutting down"];

/**
 * A seam of a stack asked after that stack closed (the Seeker): the profile
 * distribution started on `admitted` was still running when the wake profile's stack was torn
 * down, and reached `planeOf` after the delivery plane had unbound it — said as
 * `NotWiredError`, an ERROR, the same name as a seam that was never built. A closed stack's seam
 * refuses with THIS, so the job ends there (`infra.job_ended_by_shutdown`) instead of running on
 * into what the teardown already undid. Two facts, two names: `NotWiredError` stays "never built".
 */
export class StackClosedError extends Error {
  readonly seam: string;
  constructor(seam: string) {
    super(`${seam}: the stack it belongs to has closed`);
    this.name = "StackClosedError";
    this.seam = seam;
  }
}

/**
 * Did the stack's OWN end refuse this: a seam of the closed stack (`StackClosedError`), or the
 * delivery plane's door socket pool stopped under a door read? Unlike a socket that dropped
 * (`NOT_CONNECTED`, which a live stack meets too), each is said only by a stack that is ending
 * (the pool stops only when the delivery plane is disposed: the teardown, or the account ending,
 * whose writers stop with it). So code that runs outside the lifetime's jobs — a deposit page in
 * its transaction, the scheduler's and the outbox's rows — reads it without knowing `closing`:
 * an end by shutdown, never an ERROR, never an attempt spent; what it was doing is left as it
 * stands for the next stack.
 */
export function isStackEnd(err: unknown): boolean {
  if (err instanceof StackClosedError) return true;
  // MUTATION: not a stack end — a door read the teardown cut is reported as a failed read.
  return err instanceof DoorSocketError && err.failure === "stopped";
}

/**
 * Is this what work meets when the stack it belongs to is stopping: an RPC
 * stopped under it (`NOT_CONNECTED`), a closed LocalDb, a stack that is shutting
 * down, a seam of the closed stack (`StackClosedError`), the delivery plane's door
 * socket pool stopped under a door read? Work that fails with one of these while
 * the stack closes was ended by the close. Any other error is a real one, and is
 * reported as such.
 */
export function isStopError(err: unknown): boolean {
  if (err instanceof RpcError && err.code === "NOT_CONNECTED") return true;
  if (isStackEnd(err)) return true;
  const message = err instanceof Error ? err.message : "";
  return STOP_MESSAGES.some(stop => message.includes(stop));
}

export class InfraLifetime implements JobScope {
  private isClosing = false;
  private readonly jobs = new Map<Promise<void>, string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly waiters = new Set<() => void>();
  /** The device stops already said at info, so the next job meeting one says it at debug. */
  private readonly deviceStopsSaid = new Set<ThisDeviceStop["kind"]>();

  /** `close()` has run: nothing more starts for this stack. */
  get closing(): boolean {
    return this.isClosing;
  }

  run(label: string, work: () => Promise<unknown>, onFailure: (err: unknown) => void): void {
    void this.job(label, work, onFailure);
  }

  /**
   * `run`, answering the job itself: it settles when the work has (it never
   * rejects: a failure goes to `onFailure`), so a caller that must not start the
   * same work twice at once (a coalescer's single flight) can wait for it. A job
   * not started (the stack closing) is settled at once.
   */
  job(
    label: string,
    work: () => Promise<unknown>,
    onFailure: (err: unknown) => void,
  ): Promise<void> {
    if (this.isClosing) {
      teardownLog.info("infra.job_not_started", { label });
      return Promise.resolve();
    }
    const job = (async () => {
      try {
        await work();
      } catch (err) {
        if (this.isClosing && isStopError(err)) {
          teardownLog.info("infra.job_ended_by_shutdown", { label, error: errorText(err) });
        } else if (!this.endedByDeviceStop(label, err)) {
          try {
            onFailure(err);
          } catch (handlerErr) {
            // A job never rejects: one that did would be an unhandled rejection
            // and would end the wait for every other job. Said by name.
            logger.error("infra.job_failure_handler_threw", handlerErr, { label });
          }
        }
      }
    })();
    this.jobs.set(job, label);
    void job.finally(() => this.jobs.delete(job));
    return job;
  }

  /** Whether `err` is this device being stopped, saying so (once per kind at info). */
  private endedByDeviceStop(label: string, err: unknown): boolean {
    const stop = deviceStopOfError(err);
    if (!stop) return false;
    const fields = { label, stop, error: errorText(err) };
    if (this.deviceStopsSaid.has(stop)) {
      logger.debug("infra.job_ended_by_device_stop", fields);
    } else {
      this.deviceStopsSaid.add(stop);
      logger.info("infra.job_ended_by_device_stop", fields);
    }
    return true;
  }

  /**
   * Call `fn` after `ms`, unless the stack closes first. `fn` that starts work
   * starts it through `run`, which is what makes that work awaited. Answers how
   * to cancel it (a no-op once it fired, or the stack closed).
   */
  after(ms: number, fn: () => void): () => void {
    if (this.isClosing) return () => undefined;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      fn();
    }, ms);
    this.timers.add(timer);
    return () => {
      clearTimeout(timer);
      this.timers.delete(timer);
    };
  }

  /**
   * Resolves when `arm`'s callback fires, after `timeoutMs`, or when the stack
   * closes — whichever is first. `arm` registers the callback and returns how
   * to unregister it. The caller reads `closing` afterwards to tell the first
   * two from the third.
   */
  wait(arm: (done: () => void) => () => void, timeoutMs: number): Promise<void> {
    if (this.isClosing) return Promise.resolve();
    return new Promise<void>(resolve => {
      let ended = false;
      // Known only once `arm` returns; `finish` may run before that.
      const armed: { disarm?: () => void } = {};
      const finish = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        armed.disarm?.();
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.waiters.add(finish);
      armed.disarm = arm(finish);
      // Fired while arming, before `disarm` was known.
      if (ended) armed.disarm();
    });
  }

  /** No new work from here on; the timers and waits still pending end now. */
  close(): void {
    this.isClosing = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const finish of [...this.waiters]) finish();
  }

  /**
   * Resolves once every job has finished. Past `IDLE_BUDGET_MS` it names the
   * jobs still running (an error: they will touch whatever is closed next) and
   * returns, because a logout that never ends is the worse failure.
   */
  async idle(budgetMs: number = IDLE_BUDGET_MS): Promise<void> {
    let outlived = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        outlived = true;
        resolve();
      }, budgetMs);
    });
    try {
      while (this.jobs.size > 0 && !outlived) {
        // allSettled: a job that rejects (its failure handler threw) is over,
        // and must not abort the wait for the others.
        await Promise.race([Promise.allSettled([...this.jobs.keys()]), budget]);
      }
    } finally {
      clearTimeout(timer);
    }
    if (outlived && this.jobs.size > 0) {
      teardownLog.error("infra.shutdown_jobs_outlived", undefined, {
        jobs: [...this.jobs.values()],
        budgetMs,
      });
    }
  }
}

/** The one budget every wait in a quiesce or a shutdown shares. */
export const QUIESCE_BUDGET_MS = IDLE_BUDGET_MS;

/**
 * What `settleWithin` found: the pieces still running at the budget, and the
 * pieces that rejected. Two lists, because "still running" and "failed" are two
 * facts; both empty is "every piece settled".
 */
export interface SettleOutcome {
  outlived: string[];
  failed: string[];
}

/**
 * Wait for each named piece of background work, all under ONE budget.
 *
 * A quiesce sits on the single lifecycle chain and in front of every erase: a
 * stop that never settles (a stalled native or file call) must not hold the
 * next account from building. So:
 *   - a piece that is still running at the budget is NAMED (error) and left
 *     behind — loud, never silent, and never a hang;
 *   - a piece that REJECTS is reported by name and does not stop the others
 *     being waited for, nor the caller going on to close the database. A stop
 *     that failed is a failure to report, not a reason to leave the rest of the
 *     teardown undone.
 * `null` is a piece with nothing running. The outcome is returned so a caller
 * can say whether it settled everything.
 */
export async function settleWithin(
  budgetMs: number,
  pieces: Record<string, Promise<unknown> | null | undefined>,
): Promise<SettleOutcome> {
  const running = new Set(Object.keys(pieces).filter(name => pieces[name]));
  const failed: string[] = [];
  const waited = Object.entries(pieces).map(async ([name, work]) => {
    if (!work) return;
    try {
      await work;
    } catch (err) {
      failed.push(name);
      teardownLog.error("infra.teardown_step_failed", err, { step: name });
    } finally {
      running.delete(name);
    }
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<void>(resolve => {
    timer = setTimeout(resolve, budgetMs);
  });
  try {
    await Promise.race([Promise.all(waited), budget]);
  } finally {
    clearTimeout(timer);
  }
  const outlived = [...running];
  if (outlived.length > 0) {
    teardownLog.error("infra.teardown_outlived", undefined, { steps: outlived, budgetMs });
  }
  return { outlived, failed };
}

/** What a stack hands `quiesceStack`: the steps of its quiesce, by name. */
interface QuiesceParts {
  /** Synchronous, first: nothing starts from here on (`self = null`, `lifetime.close()`). */
  begin: () => void;
  /** Stops to START, in order — all begun before any is waited for. */
  start: Record<string, () => Promise<unknown>>;
  /** Further work to wait for, read when the stops have begun. */
  wait: Record<string, () => Promise<unknown> | null | undefined>;
  /** Undoings run last, each attempted whatever an earlier one did. */
  undo: Record<string, () => void>;
}

/**
 * The quiesce of a stack, and it NEVER REJECTS (security gate): every
 * erase path calls it in front of `db.wipeAccount()` and `shutdown()` calls it
 * in front of `db.close()`, so a throw out of it would skip the wipe or the
 * close. Each step is attempted whatever an earlier one did — a stop that
 * throws before it returns a promise, a stop that rejects, an undo that throws
 * — and a failure is NAMED (`infra.teardown_step_failed`), never swallowed.
 */
export async function quiesceStack(
  parts: QuiesceParts,
  budgetMs: number = QUIESCE_BUDGET_MS,
): Promise<SettleOutcome> {
  try {
    attemptEach({ begin: parts.begin });
    const pieces: Record<string, Promise<unknown> | null | undefined> = {};
    // `async () => …` runs its body at once, in order, and turns a step that
    // throws before it returns a promise into a rejected one — which
    // `settleWithin` names — instead of unwinding past the steps after it.
    for (const [name, start] of Object.entries(parts.start)) {
      pieces[name] = (async () => start())();
    }
    for (const [name, wait] of Object.entries(parts.wait)) {
      pieces[name] = (async () => wait())();
    }
    const outcome = await settleWithin(budgetMs, pieces);
    attemptEach(parts.undo);
    return outcome;
  } catch (err) {
    teardownLog.error("infra.teardown_step_failed", err, { step: "quiesce" });
    return { outlived: [], failed: ["quiesce"] };
  }
}

/** What a stack hands `closeStack`: everything `shutdown()` does around its quiesce. */
interface CloseParts {
  /** The stack's `quiesce()`, already started (it never rejects). */
  quiesced: Promise<unknown>;
  /** Synchronous undoings (unwires, the media account, the app-state guard), run first, all of them. */
  disposers: Record<string, () => void>;
  /** The outbox flusher's stop. */
  flusher: () => Promise<unknown>;
  /** The sync engine's stop. */
  sync: () => Promise<unknown>;
  /** The database's close. */
  db: () => Promise<unknown>;
}

/**
 * `shutdown()` after its quiesce was started, and the one place the database is
 * closed: the production shutdown and its specs run THIS function.
 * Whatever a disposer, the flusher's stop or the sync engine's stop does — throw,
 * reject, never settle — the database close still follows; each step is named
 * when it fails or outlives the budget.
 */
export async function closeStack(parts: CloseParts): Promise<void> {
  attemptEach(parts.disposers);
  await settleWithin(QUIESCE_BUDGET_MS, { quiesce: parts.quiesced });
  // Each under its own budget, in order: the flusher's RPCs are already
  // rejected, so its stop is quick, and the engine's follows it.
  await settleWithin(QUIESCE_BUDGET_MS, { "outbox flusher": (async () => parts.flusher())() });
  await settleWithin(QUIESCE_BUDGET_MS, { "sync engine": (async () => parts.sync())() });
  await settleWithin(QUIESCE_BUDGET_MS, { "db close": (async () => parts.db())() });
}

/**
 * Run each named step even when an earlier one throws; each failure is named
 * (`infra.teardown_step_failed`). A teardown is a list of independent undoings,
 * and the one that failed must not leave the ones after it undone.
 */
export function attemptEach(steps: Record<string, () => void>): void {
  for (const [step, run] of Object.entries(steps)) {
    try {
      run();
    } catch (err) {
      teardownLog.error("infra.teardown_step_failed", err, { step });
    }
  }
}
