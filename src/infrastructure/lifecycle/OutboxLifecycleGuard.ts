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
 *
 * Nor only rows already queued: the work that queues them may still be under
 * way when the app leaves, or start behind it. A join request's answer sets
 * going the grants to the group's admins, and they are queued only once their
 * devices are read and the grants sealed — on iOS the app was suspended before
 * that, with nothing due, and the drain at leaving let its time go. Such work
 * is handed here (`holdWhilePreparing`) and held for, within the same rounds
 * and the same budget: a round waits for it to settle and then sends what it
 * queued, in the same background time.
 */

import { AppState, type AppStateStatus } from "react-native";

import {
  backgroundSecondsRemaining,
  beginBackgroundTime,
  endBackgroundTime,
  onBackgroundTimeExpired,
} from "anchat-background-task";
import { logger } from "@/infrastructure/logger";
import { forgetSendCapsulesAtTimeEnd } from "@/shared/sendCapsules";
import {
  historyHeldThroughLock,
  historyOpeningSettled,
  holdHistoryOpen,
  holdHistoryThroughLock,
  onDeviceUnlockedForHolds,
  setDeviceLockDeferrer,
} from "@/infrastructure/db/historyBackgroundHold";
import {
  resetUserSends,
  userSendsDelivered,
  userSendsInFlight,
  userSendsPreparing,
  whenUserSendsPrepared,
} from "./userSends";
import type { DrainDueResult, OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";

/**
 * How long before iOS's deadline a round stops, and lets the history vault go: the expiry report
 * may never reach JavaScript before the app is suspended, so the round bounds itself first.
 */
export const BACKGROUND_EXPIRY_MARGIN_MS = 3_000;

/** How long a round waits for the vault's read when its hold opened it again. */
const HISTORY_OPENING_BOUND_MS = 2_000;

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
  /**
   * The history vault held open for the drains (`historyBackgroundHold.ts`): every send opens its
   * planned event from the history, and mail that arrives meanwhile is opened as in front, so it
   * stays open for exactly as long as the OS grants background time to the drains, across every
   * round they chain (`backgroundBudgetMs`). Each round with time takes a hold before it lets the
   * previous one go; the hold ends at the round's window (a margin before iOS's deadline), at the
   * OS's expiry report, when a round gets no time, or when the chain ends. Then the vault closes.
   *
   * `leavingHold`: taken at once when the app leaves, before any time is asked for, so the close
   * at leaving waits for the round that asks; handed to that round, let go if none takes it.
   */
  private leavingHold: (() => void) | null = null;
  /**
   * The hold of the round running now (or just ended, until the next takes over), its OS task
   * (`onExpire` names it), and the timer that ends it at the window.
   */
  private chainHold: {
    taskId: string;
    release: () => void;
    timer: ReturnType<typeof setTimeout> | undefined;
  } | null = null;
  /**
   * The OS task of a round that ended, kept until the next round has asked for its own (or the
   * chain ends): the time is never given back between two rounds, so the vault held across them
   * is never held without it.
   */
  private endingTask: string | null = null;
  private offExpired: (() => void) | null = null;
  /**
   * The round run at a device lock for the sends in flight (`holdThroughLock`): its hold, and
   * how it is ended before its bound (the device unlocked, the guard stopped).
   */
  private lockRound: { release: () => void; end: () => void } | null = null;
  private readonly lockDeferrer = () => this.holdThroughLock();
  private offUnlocked: (() => void) | null = null;
  /** Work that will queue rows when it settles, by name (`holdWhilePreparing`). */
  private readonly preparing = new Map<Promise<void>, string>();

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
    setDeviceLockDeferrer(this.lockDeferrer);
    this.offUnlocked = onDeviceUnlockedForHolds(this.endLockRound);
    this.offExpired = onBackgroundTimeExpired(taskId => {
      if (this.chainHold?.taskId !== taskId) return;
      logger.warn("outbox.background_time_expired", { held_history: true });
      this.releaseChainHold();
      this.backgroundTimeEnded();
    });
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
    this.offExpired?.();
    this.offExpired = null;
    setDeviceLockDeferrer(null);
    this.offUnlocked?.();
    this.offUnlocked = null;
    // Stopped (the stack goes): nothing it held keeps the vault open, a lock waiting for the sends
    // included, and the sends it waited for are not the next account's.
    this.endLockRound();
    resetUserSends();
    this.releaseChainHold();
    this.takeLeavingHold()?.();
  }

  /**
   * Work that will queue outbox rows when it settles — a join request's grants, set going by
   * the server's answer. While the app is active nothing is held: the rows go as the flusher
   * kicks. Not active, now or before the work settles, a round holds background time until it
   * does and then drains what it queued; a failure settles it as well as a success.
   */
  holdWhilePreparing(name: string, work: Promise<unknown>): void {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.preparing.set(settled, name);
    void settled.then(() => {
      this.preparing.delete(settled);
    });
    if (this.lastState === "active") return;
    this.drain({ prev: this.lastState, next: this.lastState, kind: "preparing" });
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
    this.drain({ prev, next, kind: "leaving" });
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
    this.drain({ prev: this.lastState, next: this.lastState, kind: "queued" });
  };

  /**
   * Start a drain, the only one: what is queued while it runs starts one more
   * after it, and only while the app is still not active — and so does work
   * still being prepared (`holdWhilePreparing`), first. Each round is started
   * by a write or by such work, so this ends when they do — or when the OS
   * gives no more time, which ends the round that asked.
   *
   * Bounded besides the OS, which may never refuse (the APK's push service
   * keeps the process in the foreground state): a round that reached its
   * deadline with rows still due starts no next one — what it could not send
   * (the socket down) another round would only watch — nor does one whose
   * preparing work outlasted its window, and all rounds together hold at most
   * `backgroundBudgetMs` until the app comes back. Past that, a row queued
   * behind, or work prepared behind, waits for the foreground.
   */
  private drain(round: DrainRound): void {
    // Leaving: the vault is held from now, so the close at leaving waits for the round that asks
    // for time (handed to it), whether a drain runs now or this one is chained after it.
    if (round.kind === "leaving" && !this.leavingHold && !this.chainHold) {
      this.leavingHold = holdHistoryOpen("outbox-drain");
    }
    if (this.draining) {
      this.queuedDuringDrain = true;
      return;
    }
    this.draining = (async () => {
      let next: DrainRound | null = round;
      while (next) {
        this.queuedDuringDrain = false;
        const stalled = await this.drainOnce(next);
        const kind: DrainRound["kind"] | null =
          this.lastState === "active"
            ? null
            : // The app left again while this ran: a leaving round of its own, with its hold.
              this.leavingHold
              ? "leaving"
              : stalled
                ? null
                : this.preparing.size > 0
                  ? "preparing"
                  : this.queuedDuringDrain
                    ? "queued"
                    : null;
        next = kind ? { prev: this.lastState, next: this.lastState, kind } : null;
      }
    })().finally(() => {
      this.draining = null;
      // The chain is over: its time is given back, and so is the vault. A leaving hold no round
      // took (the app came back first) goes too.
      this.endPendingTask();
      this.releaseChainHold();
      this.takeLeavingHold()?.();
      this.backgroundTimeEnded();
    });
  }

  /**
   * The background time the drains held is over (the chain ended and gave it back, the OS's
   * expiry, a round that got none): nothing keeps the process running, so what the sends on their
   * way kept in memory goes (`sendCapsules.ts`). Their rows go at the unlock. In front, the
   * process runs on its own: nothing goes.
   */
  private backgroundTimeEnded(): void {
    if (this.lastState === "active") return;
    forgetSendCapsulesAtTimeEnd();
  }

  /**
   * Asked at a device lock (the screen off, a screensaver, the keyguard): when a send the user
   * started is in flight (`userSends.ts`), the vault is held open through the lock for it and a
   * round sends it, in background time the OS grants and bounded by it (iOS's deadline less the
   * margin, its expiry report; Android's round window, inside its service's limit). True when
   * held; the lock is carried out when the round lets go. Nothing in flight: false, at once.
   */
  holdThroughLock(): boolean {
    // A round already running holds only while its hold stands: one let go (its bound, the OS's
    // expiry) holds nothing, and a lock heard then goes at once.
    // MUTATION: true while the round runs — a lock after its bound is never carried out.
    if (this.lockRound) return historyHeldThroughLock();
    if (!userSendsInFlight()) return false;
    const release = holdHistoryThroughLock("sends-at-lock");
    let end!: () => void;
    const ended = new Promise<"ended">(resolve => {
      end = () => resolve("ended");
    });
    const round = { release, end };
    this.lockRound = round;
    void this.runLockRound(release, ended).finally(() => {
      if (this.lockRound === round) this.lockRound = null;
    });
    return true;
  }

  /**
   * The round at a lock ends before its bound: the device unlocked (the lock it held is moot, and
   * the next lock starts a window of its own), or the guard stopped. Its hold goes at once and its
   * waits are abandoned; what it did not send goes as any row does, in front or in the next round.
   */
  private readonly endLockRound = (): void => {
    const round = this.lockRound;
    this.lockRound = null;
    round?.end();
    round?.release();
  };

  private async runLockRound(release: () => void, ended: Promise<"ended">): Promise<void> {
    const started = Date.now();
    let deadline = started + this.backgroundTimeoutMs;
    const left = () => deadline - Date.now();
    // Bounded from its first moment, before anything is awaited: an answer from the OS that is
    // slow to come never leaves the hold without an end.
    // MUTATION: armed after the awaits — a lock round whose OS answer never comes holds forever.
    let timer = setTimeout(release, left());
    let taskId: string | null = null;
    let expired = false;
    const offExpired = onBackgroundTimeExpired(id => {
      if (id !== taskId) return;
      logger.warn("outbox.background_time_expired", { at_lock: true });
      expired = true;
      release();
    });
    const until = <T>(work: Promise<T>): Promise<T | "ended"> => Promise.race([work, ended]);
    let result: DrainDueResult | null = null;
    try {
      try {
        taskId = await beginBackgroundTime("outbox-at-lock");
      } catch {
        taskId = null;
      }
      // No time: nothing keeps the app from being suspended or frozen, so nothing is held.
      if (!taskId) {
        logger.info("outbox.lock_hold_without_time", {});
        return;
      }
      const seconds = await backgroundSecondsRemaining();
      if (typeof seconds === "number") {
        // iOS says how long it gives: the hold ends a margin before that.
        deadline = Math.min(deadline, Date.now() + seconds * 1000 - BACKGROUND_EXPIRY_MARGIN_MS);
        clearTimeout(timer);
        timer = setTimeout(release, Math.max(0, left()));
      }
      if (left() <= 0) return;
      // The taps' own work first (it writes the rows), then the rows it queued.
      if ((await until(whenUserSendsPrepared(left()))) === "ended") return;
      // The screen went off a moment ago: the socket may have died with it, or wait out a
      // reconnect its stopped timers never ran. It proves itself before the round spends its time.
      this.flusher.checkConnection();
      for (;;) {
        if (left() <= 0 || expired) break;
        const drained = await until(this.flusher.drainDue(left()));
        if (drained === "ended") return;
        result = drained;
        if (result.stopped || result.waiting === 0) break;
        // Rows not sent yet: one on a short recheck (a send that failed for a moment) comes due
        // within the time held, and the round waits for it; one backing off past it waits for the
        // unlock, as does one held by something no wait brings.
        // MUTATION: no recheck — a send that failed once at the lock waits for the unlock.
        const next = await this.flusher.msUntilNextRetry();
        if (next === null || next >= left()) break;
        const slept = await until(
          new Promise<void>(resolve => setTimeout(resolve, Math.max(next, 50))),
        );
        if (slept === "ended") return;
      }
      // Delivered only when no row is left at all, none in flight or backing off, and the round
      // spoke for a running outbox: a drain of nothing due leaves a row on its recheck unsent.
      // MUTATION: drained taken for delivered — the next lock holds nothing for a row still owed.
      if (result && !result.stopped && result.waiting === 0 && !userSendsPreparing()) {
        userSendsDelivered();
      }
      logger.info("outbox.flush_at_lock", {
        drained: result?.drained ?? false,
        due: result?.due ?? null,
        waiting: result?.waiting ?? null,
        elapsed_ms: Date.now() - started,
      });
    } catch (err) {
      logger.warn("outbox.flush_at_lock_failed", {
        err: err instanceof Error ? err.message : String(err),
      });
    } finally {
      clearTimeout(timer);
      offExpired();
      release();
      if (taskId) endBackgroundTime(taskId);
    }
  }

  private takeLeavingHold(): (() => void) | null {
    const hold = this.leavingHold;
    this.leavingHold = null;
    return hold;
  }

  /** A round got no background time: nothing keeps the app running, so no vault is held. */
  private letHistoryGo(kind: DrainRound["kind"]): void {
    if (kind === "leaving") this.takeLeavingHold()?.();
    this.releaseChainHold();
    this.backgroundTimeEnded();
  }

  private releaseChainHold(): void {
    const held = this.chainHold;
    this.chainHold = null;
    clearTimeout(held?.timer);
    held?.release();
  }

  /** The hold ends `ms` from now, if it is still the chain's (iOS told its time only behind). */
  private rearmHoldTimer(release: () => void, ms: number): void {
    const held = this.chainHold;
    if (held?.release !== release) return;
    clearTimeout(held.timer);
    held.timer = setTimeout(() => {
      if (this.chainHold?.release === release) this.releaseChainHold();
    }, ms);
  }

  /** The previous round's time, given back once the next has asked for its own. */
  private endPendingTask(): void {
    const id = this.endingTask;
    this.endingTask = null;
    if (id) endBackgroundTime(id);
  }

  /**
   * One round. True when no round should follow it: it reached its deadline with
   * rows still due, it got no background time, or its preparing work outlasted it.
   */
  private async drainOnce({ prev, next, kind }: DrainRound): Promise<boolean> {
    const queued = kind !== "leaving";
    const preparing = kind === "preparing";
    let offBehind: (() => void) | null = null;
    const budgetLeft = this.backgroundBudgetMs - this.heldMs;
    if (queued && budgetLeft <= 0) {
      logger.info("outbox.background_budget_spent", { held_ms: this.heldMs });
      return true;
    }
    const started = Date.now();
    // Asked for BEFORE the drain starts: the grace iOS gives without it is
    // what the drain would otherwise race, and on Android it is what keeps the
    // timers every wait of the outbox runs on. Not having it is said, never
    // assumed away.
    let taskId: string | null = null;
    try {
      taskId = await beginBackgroundTime(preparing ? "outbox-preparing" : "outbox-drain");
      this.endPendingTask();
      // No time held (`null`: no OS module): nothing keeps the app from being suspended or
      // frozen, so the history vault is not held open for this round.
      if (!taskId) this.letHistoryGo(kind);
    } catch (err) {
      this.endPendingTask();
      this.letHistoryGo(kind);
      // Behind, an ordinary answer: a process woken by a push, with no screen
      // of its own, is refused on every write it queues.
      const fields = { queued, kind, err: err instanceof Error ? err.message : String(err) };
      if (queued) logger.info("outbox.background_time_unavailable", fields);
      else logger.warn("outbox.background_time_unavailable", fields);
      // At leaving the drain runs in whatever time there is. A row queued
      // later, with no time left to ask for, waits for the foreground: there
      // is none to run it in; so does work prepared behind, as before it was held for.
      // MUTATION: chained on — a refused round starts another that asks again.
      if (queued) return true;
    }
    let windowMs = taskId
      ? Math.min(this.backgroundTimeoutMs, Math.max(0, budgetLeft))
      : this.flushTimeoutMs;
    if (taskId) {
      // iOS says how long it gives: the round ends, and lets the vault go, a margin before it.
      const seconds = await backgroundSecondsRemaining();
      if (typeof seconds === "number") {
        windowMs = Math.min(windowMs, Math.max(0, seconds * 1000 - BACKGROUND_EXPIRY_MARGIN_MS));
      }
      // This round's hold, taken before the previous one goes (the vault stays open between
      // rounds of the chain); bounded by a timer at the window's end as well as by the chain's,
      // so it never outlasts the time the OS granted even if the round still waits on the network.
      const hold =
        (kind === "leaving" ? this.takeLeavingHold() : null) ?? holdHistoryOpen("outbox-drain");
      const previous = this.chainHold;
      this.chainHold = { taskId, release: hold, timer: undefined };
      if (previous) {
        clearTimeout(previous.timer);
        previous.release();
      }
      this.rearmHoldTimer(hold, windowMs);
      if (seconds === "foreground") {
        // Asked while the app was still in front (inactive): iOS gives no figure then. Asked
        // again once it is behind, and the hold ends a margin before that deadline.
        const sub = AppState.addEventListener("change", state => {
          if (state !== "background") return;
          offBehind?.();
          void backgroundSecondsRemaining().then(behind => {
            if (typeof behind !== "number") return;
            this.rearmHoldTimer(
              hold,
              Math.min(windowMs, Math.max(0, behind * 1000 - BACKGROUND_EXPIRY_MARGIN_MS)),
            );
          });
        });
        offBehind = () => {
          sub.remove();
          offBehind = null;
        };
      }
      // A hold taken behind opens the vault with a read: the sends wait for its answer, briefly.
      await historyOpeningSettled(HISTORY_OPENING_BOUND_MS);
    }
    try {
      if (preparing) {
        // Nothing to hold where there is no time to ask for (`null`: no OS module).
        if (!taskId) return true;
        const names = [...new Set(this.preparing.values())];
        const settled = await this.untilPrepared(windowMs);
        logger.info("outbox.held_while_preparing", {
          work: names,
          settled,
          queued: this.queuedDuringDrain,
          elapsed_ms: Date.now() - started,
        });
        // MUTATION: chained on — work that never settles holds round after round to the budget.
        if (!settled) return true;
        // Nothing queued: nothing to send, and the time goes back now.
        if (!this.queuedDuringDrain) return false;
        // Sent in the same time, not in a round of its own.
        this.queuedDuringDrain = false;
      }
      // At leaving the socket was in use a moment ago; a row queued later may
      // find it dead, or waiting for a reconnect its stopped timers never ran.
      if (queued) this.flusher.checkConnection();
      const result = await this.flusher.drainDue(Math.max(0, windowMs - (Date.now() - started)));
      // No row left at all, none backing off either, from a running outbox: the sends the user
      // started are delivered. Nothing due is not that: a row on its recheck is still owed.
      if (!result.stopped && result.waiting === 0 && !userSendsPreparing()) userSendsDelivered();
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
      offBehind?.();
      if (taskId) {
        // Given back when the next round has asked for its own time, or when the chain ends
        // (`endPendingTask`); its hold's timer runs on until then.
        this.endingTask = taskId;
        this.heldMs += Date.now() - started;
      }
    }
  }

  /**
   * Until every piece of work being prepared now has settled (true), or `windowMs`
   * has passed (false): the one bound of a hold that waits for work, not for rows.
   */
  private async untilPrepared(windowMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), windowMs);
    });
    try {
      return await Promise.race([Promise.all(this.preparing.keys()).then(() => true), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * What started a drain: the app leaving (`prev` → `next`), a write queued
 * behind, or work that will queue rows still being prepared behind.
 */
interface DrainRound {
  prev: AppStateStatus;
  next: AppStateStatus;
  kind: "leaving" | "queued" | "preparing";
}
