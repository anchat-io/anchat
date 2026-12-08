/**
 * OutboxLifecycleGuard — drains the outbox before iOS suspends the app.
 *
 * On iOS, `applicationWillResignActive` → `applicationDidEnterBackground`
 * happens within ~50-200ms of the user swiping home. The JS bridge is
 * suspended shortly after; pending `setTimeout` / WebSocket frames stop
 * executing. Any outbox row that hadn't yet been sent stays PENDING until
 * the user re-foregrounds the app.
 *
 * That window is what produced the "messages don't go" symptom: a user
 * sends + immediately backgrounds, the outbox row never reaches the server,
 * the recipient never sees the message. Other-device wakes that depend on
 * the same RPC (e.g. message-request.accept clearing a pending request on
 * the sender's UI) also stall.
 *
 * iOS gives ~5s of execution time between `willResignActive` and the
 * actual suspend on most builds, and ~30s to an app that asks for it with
 * `beginBackgroundTask` — which this now does (anchat-background-task). Five
 * seconds was not enough for what one tap can queue: an admin added a member
 * and put the phone down, and the app was suspended between the group's key
 * and the room's, so the newcomer read the group and not the room until that
 * phone was opened again.
 *
 * The drain waits for what is DUE (`drainDue`), not for every row: a row
 * backing off for minutes lands in none of these seconds, and waiting for it
 * would hold the app's background time to the deadline every time it leaves
 * the screen.
 *
 * Not only what was queued before the app left: what one tap set going can
 * queue its rows a moment after the drain ended — a join request's answer
 * arrives after Home, and the profile grants it owes the group's admins are
 * queued then. Those rows got no time at all: on Android every wait the outbox
 * makes is a JS timer, and React Native stops timers once the app is behind, so
 * they sat until the app was opened again while the admins saw the requester as
 * "User". A row queued while the app is not active asks for background time of
 * its own and is drained in it; when the OS has none left to give, it waits for
 * the foreground, as before. One drain at a time: a row queued during one is
 * sent by it, or by the next one it starts as it ends. Nothing polls in the
 * background — each drain is started by the app leaving or by a write queued.
 */

import { AppState, type AppStateStatus } from "react-native";

import {
  backgroundSecondsRemaining,
  beginBackgroundTime,
  endBackgroundTime,
} from "anchat-background-task";
import { logger } from "@/infrastructure/logger";
import type { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";

interface OutboxLifecycleGuardOptions {
  /** How long to drain without background time (Android, or iOS refused). Default 5000ms. */
  flushTimeoutMs?: number;
  /** How long to drain inside granted background time — under iOS's ~30s. Default 25000ms. */
  backgroundTimeoutMs?: number;
  /**
   * The most background time all drains together hold between leaving and the
   * next return to the foreground. Default 60000ms.
   */
  backgroundBudgetMs?: number;
}

export class OutboxLifecycleGuard {
  private subscription: { remove: () => void } | null = null;
  private offQueued: (() => void) | null = null;
  private lastState: AppStateStatus = AppState.currentState;
  private readonly flushTimeoutMs: number;
  private readonly backgroundTimeoutMs: number;
  private readonly backgroundBudgetMs: number;
  /** Background time held since the app last left the foreground. */
  private heldMs = 0;
  /** The drain running now, if any: at most one, whatever started it. */
  private draining: Promise<void> | null = null;
  /** A write was queued while the app was not active and a drain was running. */
  private queuedDuringDrain = false;

  constructor(
    private readonly flusher: OutboxFlusher,
    opts: OutboxLifecycleGuardOptions = {},
  ) {
    this.flushTimeoutMs = opts.flushTimeoutMs ?? 5000;
    this.backgroundTimeoutMs = opts.backgroundTimeoutMs ?? 25_000;
    this.backgroundBudgetMs = opts.backgroundBudgetMs ?? 60_000;
  }

  start(): void {
    if (this.subscription) return;
    this.subscription = AppState.addEventListener("change", this.handleChange);
    this.offQueued = this.flusher.onQueued(this.handleQueued);
  }

  stop(): void {
    if (this.subscription) {
      this.subscription.remove();
      this.subscription = null;
    }
    if (this.offQueued) {
      this.offQueued();
      this.offQueued = null;
    }
  }

  private handleChange = (next: AppStateStatus): void => {
    const prev = this.lastState;
    this.lastState = next;

    // Symmetric foreground edge: background/inactive → active. The flusher's
    // own onStateChange listener handles the WS-was-down case (clears
    // backoff on reconnect). This branch handles the WS-stayed-connected
    // case where rows landed during the suspend window need an immediate
    // kick instead of waiting for the 30s idle timer. Fire-and-forget;
    // foreground is not a time-bounded suspend window, no flushAndWait.
    if ((prev === "inactive" || prev === "background") && next === "active") {
      this.heldMs = 0;
      this.flusher.kick();
      return;
    }

    // We only care about the transition AWAY from "active" — that's the
    // window iOS gives before suspend. "inactive" fires on the lock screen
    // and on the home-swipe gesture before "background"; both are
    // suspend-imminent so drain on either.
    if (prev !== "active" || (next !== "inactive" && next !== "background")) {
      return;
    }
    this.drain({ prev, next, queued: false });
  };

  /**
   * A write was queued. In front, the flusher's own kick sends it. Behind, it
   * needs time the drain at leaving no longer holds: one is started, or the one
   * running is told, so that it, or the next it starts as it ends, takes the row.
   */
  private handleQueued = (): void => {
    if (this.lastState === "active") return;
    if (this.draining) {
      this.queuedDuringDrain = true;
      return;
    }
    this.drain({ prev: this.lastState, next: this.lastState, queued: true });
  };

  /**
   * Start a drain, the only one: what is queued while it runs starts one more
   * after it, and only while the app is still not active. Each round is started
   * by a write, so this ends when the writes do — or when the OS gives no more
   * time, which ends the round that asked.
   *
   * Bounded besides the OS, which may never refuse (the APK's push service
   * keeps the process in the foreground state): a round that reached its
   * deadline with rows still due starts no next one — what it could not send
   * (the socket down) another round would only watch — and all rounds together
   * hold at most `backgroundBudgetMs` until the app comes back. Past that, a
   * row queued behind waits for the foreground.
   */
  private drain(round: DrainRound): void {
    if (this.draining) {
      this.queuedDuringDrain = true;
      return;
    }
    this.draining = (async () => {
      let next: DrainRound | null = round;
      while (next) {
        this.queuedDuringDrain = false;
        const stalled = await this.drainOnce(next);
        next =
          this.queuedDuringDrain && !stalled && this.lastState !== "active"
            ? { prev: this.lastState, next: this.lastState, queued: true }
            : null;
      }
    })().finally(() => {
      this.draining = null;
    });
  }

  /** One round. True when it reached its deadline with rows still due. */
  private async drainOnce({ prev, next, queued }: DrainRound): Promise<boolean> {
    const budgetLeft = this.backgroundBudgetMs - this.heldMs;
    if (queued && budgetLeft <= 0) {
      logger.info("outbox.background_budget_spent", { held_ms: this.heldMs });
      return false;
    }
    const started = Date.now();
    // Asked for BEFORE the drain starts: the grace iOS gives without it is
    // what the drain would otherwise race, and on Android it is what keeps the
    // timers every wait of the outbox runs on. Not having it is said, never
    // assumed away.
    let taskId: string | null = null;
    try {
      taskId = await beginBackgroundTime("outbox-drain");
    } catch (err) {
      // Behind, an ordinary answer: a process woken by a push, with no screen
      // of its own, is refused on every write it queues.
      const fields = { queued, err: err instanceof Error ? err.message : String(err) };
      if (queued) logger.info("outbox.background_time_unavailable", fields);
      else logger.warn("outbox.background_time_unavailable", fields);
      // At leaving the drain runs in whatever time there is. A row queued
      // later, with no time left to ask for, waits for the foreground: there
      // is none to run it in.
      if (queued) return false;
    }
    // At leaving the socket was in use a moment ago; a row queued later may
    // find it dead, or waiting for a reconnect its stopped timers never ran.
    if (queued) this.flusher.checkConnection();
    try {
      const result = await this.flusher.drainDue(
        taskId ? Math.min(this.backgroundTimeoutMs, Math.max(0, budgetLeft)) : this.flushTimeoutMs,
      );
      logger.info(queued ? "outbox.flush_queued_in_background" : "outbox.flush_before_background", {
        prev,
        next,
        drained: result.drained,
        due: result.due,
        waiting: result.waiting,
        background_time: taskId !== null,
        seconds_left: taskId ? await backgroundSecondsRemaining() : null,
        elapsed_ms: Date.now() - started,
      });
      return !result.drained && result.due > 0;
    } catch (err) {
      logger.warn("outbox.flush_before_background_failed", {
        queued,
        err: err instanceof Error ? err.message : String(err),
      });
      return false;
    } finally {
      if (taskId) {
        endBackgroundTime(taskId);
        this.heldMs += Date.now() - started;
      }
    }
  }
}

/** What started a drain: the app leaving (`prev` → `next`), or a write queued behind. */
interface DrainRound {
  prev: AppStateStatus;
  next: AppStateStatus;
  queued: boolean;
}
