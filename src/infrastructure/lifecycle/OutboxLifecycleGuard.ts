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
}

export class OutboxLifecycleGuard {
  private subscription: { remove: () => void } | null = null;
  private lastState: AppStateStatus = AppState.currentState;
  private readonly flushTimeoutMs: number;
  private readonly backgroundTimeoutMs: number;

  constructor(
    private readonly flusher: OutboxFlusher,
    opts: OutboxLifecycleGuardOptions = {},
  ) {
    this.flushTimeoutMs = opts.flushTimeoutMs ?? 5000;
    this.backgroundTimeoutMs = opts.backgroundTimeoutMs ?? 25_000;
  }

  start(): void {
    if (this.subscription) return;
    this.subscription = AppState.addEventListener("change", this.handleChange);
  }

  stop(): void {
    if (this.subscription) {
      this.subscription.remove();
      this.subscription = null;
    }
  }

  private handleChange = async (next: AppStateStatus): Promise<void> => {
    const prev = this.lastState;
    this.lastState = next;

    // Symmetric foreground edge: background/inactive → active. The flusher's
    // own onStateChange listener handles the WS-was-down case (clears
    // backoff on reconnect). This branch handles the WS-stayed-connected
    // case where rows landed during the suspend window need an immediate
    // kick instead of waiting for the 30s idle timer. Fire-and-forget;
    // foreground is not a time-bounded suspend window, no flushAndWait.
    if ((prev === "inactive" || prev === "background") && next === "active") {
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
    const started = Date.now();
    // Asked for BEFORE the drain starts: the grace iOS gives without it is
    // what the drain would otherwise race. Not having it is said, never
    // assumed away — and the drain still runs in whatever time there is.
    let taskId: string | null = null;
    try {
      taskId = await beginBackgroundTime("outbox-drain");
    } catch (err) {
      logger.warn("outbox.background_time_unavailable", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      const result = await this.flusher.drainDue(
        taskId ? this.backgroundTimeoutMs : this.flushTimeoutMs,
      );
      logger.info("outbox.flush_before_background", {
        prev,
        next,
        drained: result.drained,
        due: result.due,
        waiting: result.waiting,
        background_time: taskId !== null,
        seconds_left: taskId ? await backgroundSecondsRemaining() : null,
        elapsed_ms: Date.now() - started,
      });
    } catch (err) {
      logger.warn("outbox.flush_before_background_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (taskId) endBackgroundTime(taskId);
    }
  };
}
