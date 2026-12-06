/**
 * When to ask senders again — the scheduling around
 * `evaluateRetries`.
 *
 * Evaluated after something that could have opened a shut message finishes
 * (each `retry_barrier` fact noted), when the server has heard this device's
 * acknowledgements, and when the user opens a conversation (a user action:
 * presence is not required for that conversation). Kicks are merged: one
 * evaluation runs at a time, and a kick while it runs runs it again after.
 *
 * What a waiting version waits on is STARTED here, not merely waited for — a
 * roster check, a key pull, a catch-up — so a shut message never depends on
 * some unrelated event happening to run them. Each is noted as a fact when it
 * finishes, which kicks the next evaluation; one that fails notes nothing, so
 * a failure never turns into a loop. A catch-up is the heavy one, started at
 * most once a minute — and when one is needed inside that minute, or the one
 * started did not finish, the evaluation comes back when the minute is up
 * rather than wait for an unrelated event. So does one owed by time alone — a
 * hold passing, a request falling unanswered (`nextAtMs`).
 */
import { deviceStopOfError } from "@/infrastructure/crypto/deviceRemoved";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { isStopError } from "@/infrastructure/infraLifetime";
import type {
  EvaluateRetriesInput,
  EvaluateRetriesResult,
} from "@/core/use-cases/messages/evaluateRetries";

const KICK_DELAY_MS = 2_000;
const CATCH_UP_EVERY_MS = 60_000;

interface RetryEvaluatorDeps {
  evaluate: (input: EvaluateRetriesInput) => Promise<EvaluateRetriesResult>;
  /** Check a sender's roster, then reopen what waited on it. */
  requestRoster: (userId: string) => void;
  /** Reopen what waited on a sender, without checking its roster again. */
  requestReopen: (userId: string) => void;
  /** Pull a conversation's keys, then reopen what waited on them. */
  requestKeys: (conversationId: string) => void;
  /** A full catch-up of every topic and of the owed queue. */
  requestCatchUp: () => void;
  /** The asked rows are queued: send them. */
  flush: () => void;
  now?: () => number;
}

export class RetryEvaluator {
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** One timer back, at the earliest moment any evaluation is owed by time. */
  private recheckTimer: ReturnType<typeof setTimeout> | null = null;
  private recheckAtMs = Infinity;
  private running = false;
  /** The evaluation running now, for `stop()` to be waited on. */
  private runDone: Promise<void> | null = null;
  private rerun = false;
  private stopped = false;
  private lastCatchUpAt = -Infinity;
  /** Conversations the user opened since the last run: asked for without presence. */
  private opened = new Set<string>();

  constructor(private readonly deps: RetryEvaluatorDeps) {}

  kick(): void {
    if (this.stopped || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, KICK_DELAY_MS);
  }

  /** The user opened this conversation: evaluate now, as a user action for it. */
  conversationOpened(conversationId: string): void {
    if (this.stopped) return;
    this.opened.add(conversationId);
    void this.run();
  }

  /**
   * Nothing more is started. Returns once the evaluation running now has ended:
   * it reads and writes the database, which the caller closes next.
   */
  stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckTimer = null;
    this.recheckAtMs = Infinity;
    this.opened.clear();
    return this.runDone ?? Promise.resolve();
  }

  private run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.rerun = true;
      return this.runDone ?? Promise.resolve();
    }
    this.running = true;
    this.runDone = this.runUntilQuiet().finally(() => {
      this.running = false;
      this.runDone = null;
    });
    return this.runDone;
  }

  private async runUntilQuiet(): Promise<void> {
    do {
      this.rerun = false;
      const opened = [...this.opened];
      this.opened.clear();
      // One evaluation per conversation the user opened, then one for the
      // rest: a user action reaches exactly the conversation it was taken in.
      for (const conversationId of opened.length > 0 ? opened : [null]) {
        if (this.stopped) return;
        await this.evaluateOnce(conversationId);
      }
    } while (this.rerun && !this.stopped);
  }

  /** Come back at `atMs`, unless an earlier return is already armed. */
  private armRecheck(atMs: number, now: number): void {
    // A time already past owes nothing now: whatever it held was evaluated.
    if (this.stopped || atMs <= now || atMs >= this.recheckAtMs) return;
    if (this.recheckTimer) clearTimeout(this.recheckTimer);
    this.recheckAtMs = atMs;
    this.recheckTimer = setTimeout(
      () => {
        this.recheckTimer = null;
        this.recheckAtMs = Infinity;
        this.kick();
      },
      Math.max(atMs - now, 0),
    );
  }

  private async evaluateOnce(userActionIn: string | null): Promise<void> {
    let result: EvaluateRetriesResult;
    try {
      result = await this.deps.evaluate({
        nowIso: new Date((this.deps.now ?? Date.now)()).toISOString(),
        userAction: userActionIn ? { conversationId: userActionIn } : null,
      });
    } catch (err) {
      // The stack closed under the evaluation: it was ended, it did not fail.
      if (this.stopped && isStopError(err)) {
        teardownLog.info("retry.evaluate_ended_by_stop", {
          error: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      // This device was stopped by its account (removed, displaced, lapsed, its
      // account deleted): there is nothing to evaluate for, and the same fact
      // would be met on every pass. Said at info once, and the evaluator ends
      // like the responder does.
      const deviceStop = deviceStopOfError(err);
      if (deviceStop) {
        logger.info("retry.evaluate_stopped_device", { stop: deviceStop });
        void this.stop();
        return;
      }
      // A read or a write of the local database failed: nothing was asked,
      // and the next fact noted evaluates again.
      logger.error("retry.evaluate_failed", err);
      return;
    }
    // Stopped while it ran (teardown): nothing more is started for a stack
    // that is closing.
    if (this.stopped) return;
    if (result.asked > 0) this.deps.flush();
    for (const userId of result.needs.rosters) this.deps.requestRoster(userId);
    for (const userId of result.needs.reopens) this.deps.requestReopen(userId);
    for (const conversationId of result.needs.conversations) this.deps.requestKeys(conversationId);
    const now = (this.deps.now ?? Date.now)();
    if (result.needs.catchUp) {
      if (now - this.lastCatchUpAt >= CATCH_UP_EVERY_MS) {
        this.lastCatchUpAt = now;
        this.deps.requestCatchUp();
      }
      // Come back when the next one may start: a catch-up that did not reach
      // the end notes nothing, and nothing else would bring this back.
      this.armRecheck(this.lastCatchUpAt + CATCH_UP_EVERY_MS, now);
    }
    if (result.nextAtMs !== null) this.armRecheck(result.nextAtMs, now);
    if (result.asked > 0 || result.waiting > 0 || result.withoutPresence > 0) {
      logger.info("retry.evaluated", {
        userAction: userActionIn !== null,
        asked: result.asked,
        waiting: result.waiting,
        withoutPresence: result.withoutPresence,
        rosters: result.needs.rosters.length,
        reopens: result.needs.reopens.length,
        conversations: result.needs.conversations.length,
        catchUp: result.needs.catchUp,
      });
    }
  }
}
