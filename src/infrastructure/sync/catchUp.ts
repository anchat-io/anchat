import { logger } from "@/infrastructure/logger";

/**
 * THE catch-up: every trigger that brings a device up to date —
 * boot, a reconnect, the foreground, a retry, an admission, a session binding,
 * a prekey drain, a pull-to-refresh — runs this and nothing else.
 *
 * "Catch up from where I stand" and "I stand nowhere yet" are two facts. A
 * device whose initial backfill is not complete has seeded no cursor: every
 * topic is at 0, and a `sync.deltas` pass would replay the whole 7-day events
 * window as if it were new (a week-old call shown as missed, a notification for
 * a message read on another phone) BEFORE the snapshot could say where each
 * topic stands. So the snapshot comes first — resumed, or joined when another
 * trigger is already running it (`runInitialBackfill` hands every caller the one
 * run) — and the cursors it seeds (`finishSnapshotRun`) are what the delta pass
 * starts from. Nothing waits on a timer: the snapshot's own run is what is
 * awaited.
 *
 * A backfill that cannot finish (offline; a device still waiting for its
 * approval, which the gateway refuses) is said by name, and the delta pass
 * follows regardless: a device not yet allowed to read is the awaiting-admission
 * wait, which `admitted()` resumes through this same function.
 */
export interface CatchUpDeps {
  /**
   * Runs or joins the account's initial backfill; settles when that run ends, with
   * how it ended: "incomplete" when it stopped short (its resume point kept).
   */
  backfill: () => Promise<"done" | "incomplete">;
  /** The delta pass: `SyncEngine.fullSync`. */
  fullSync: () => Promise<void>;
  /** The stack is closing: a failure then is the job's owner's to report. */
  closing: () => boolean;
}

export function makeCatchUp(deps: CatchUpDeps): () => Promise<void> {
  return async () => {
    try {
      // MUTATION: the run's answer ignored — a backfill that stopped short is never named.
      if ((await deps.backfill()) === "incomplete") {
        logger.info("sync.catch_up_backfill_incomplete");
      }
    } catch (err) {
      if (deps.closing()) throw err;
      logger.warn("sync.catch_up_backfill_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await deps.fullSync();
  };
}
