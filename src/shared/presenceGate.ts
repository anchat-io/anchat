/**
 * Whether this device may show its account online.
 *
 * Online used to mean "the app is in front". With App Lock on, the app is in
 * front while the lock still covers it, so opening the app announced its owner
 * online before anyone had unlocked anything, and whoever picked the phone up
 * showed the owner as present (seen on a phone, with PIN and with biometric).
 *
 * Online now means: in the foreground AND the lock is not standing between the
 * user and the app AND not Ghost Trail. This module is the ONE place that
 * answers it. The lifecycle (foreground, heartbeat, reconnect, unlock), and the
 * deliverer that really sends, read it; nothing else decides.
 *
 * Pure of React and the SDK: the lock provider publishes into the store, the
 * rest reads it.
 *
 * ── THREE FACTS, NEVER ONE ───────────────────────────────────────────────────
 *
 * "The lock is up", "the lock is not known yet" and "the lock is passed" are
 * different facts with different log lines, and neither of the first two may
 * ever read as the third:
 *
 *   - `locked`     the lock stands and has not been passed (a re-lock, a manual
 *                  lock, a lock that could not be READ included).
 *   - `resolving`  the provider has not yet worked out which lock this account
 *                  has (launch, an account switch). Not knowing is not
 *                  permission to show the account online.
 *   - `unlocked`   the lock stands and was passed.
 *   - `no_lock`    no lock stands between the user and the app (App Lock off,
 *                  or a device that cannot hold one: lockGate.canGate).
 *
 * A duress / destruct PIN is none of the last two: it does not unlock, it wipes,
 * so the standing stays `locked` until the account is gone and `resolving`
 * after.
 */

import { logger } from "@/infrastructure/logger";

export type LockStanding = "no_lock" | "unlocked" | "locked" | "resolving";

/** Which of the four the provider's state amounts to. */
export function lockStandingOf(input: {
  /** The initial resolve of which lock this account has is still in flight. */
  resolving: boolean;
  /** A lock stands between the user and the app (BiometricAuthContext.canGate). */
  holdsLock: boolean;
  /** The session was unlocked (BiometricAuthContext.isAuthenticated). */
  unlocked: boolean;
}): LockStanding {
  if (input.resolving) return "resolving";
  if (!input.holdsLock) return "no_lock";
  return input.unlocked ? "unlocked" : "locked";
}

/** The lock lets the account be shown online: it is off, or it was passed. */
export function standingAllowsOnline(standing: LockStanding): boolean {
  return standing === "no_lock" || standing === "unlocked";
}

type OnlineWithheldReason = "background" | "resolving" | "locked" | "incognito";

type OnlineVerdict = { online: true } | { online: false; reason: OnlineWithheldReason };

/**
 * May this device show its account online now? `reason` names the first thing
 * that says no, so "locked" and "not resolved yet" stay two answers.
 */
export function onlineVerdict(input: {
  foreground: boolean;
  incognito: boolean;
  standing: LockStanding;
}): OnlineVerdict {
  if (!input.foreground) return { online: false, reason: "background" };
  if (input.standing === "resolving") return { online: false, reason: "resolving" };
  if (input.standing === "locked") return { online: false, reason: "locked" };
  if (input.incognito) return { online: false, reason: "incognito" };
  return { online: true };
}

export type LockStandingListener = (previous: LockStanding, next: LockStanding) => void;

/**
 * Would the lock spring if the app came back to the front right now? The lock
 * decides on the RETURN from the background (appStateLock.ts), and on Android
 * its source (the native process-visibility stream) can report the return after
 * React Native's AppState has told presence the app is active. The provider
 * hands the store the SAME rule it is about to apply (`lockWouldSpringOnReturn`),
 * so the standing is honest at the leave and not only once the decision lands.
 * It is asked at read time, so "away for longer than the
 * threshold" turns true by itself as time passes.
 */
type ReturnProbe = () => boolean;

/**
 * The standing of the active account's lock, as the provider last published it.
 * Starts `resolving`: before the provider has said anything, nothing is known.
 *
 * What `get()` and the listeners see is the EFFECTIVE standing: an open session
 * whose return would lock reads `locked` already. A listener hears only a change
 * of that, so the lock deciding what the probe had already said sends nothing.
 */
export class LockStandingStore {
  private raw: LockStanding = "resolving";
  private returnProbe: ReturnProbe | null = null;
  /** The probe alone is making the standing read `locked` (logged once). */
  private probeSaysLocked = false;
  private readonly listeners = new Set<LockStandingListener>();

  get(): LockStanding {
    return this.effective();
  }

  private effective(): LockStanding {
    if (this.raw === "unlocked" && this.returnProbe?.()) {
      // Time passing alone made it locked: no listener is called for that, so
      // this line is the only trace of why an ONLINE was withheld. Once per
      // episode, not per read.
      if (!this.probeSaysLocked) {
        this.probeSaysLocked = true;
        logger.info("presence.lock_standing_probe", { from: "unlocked", to: "locked" });
      }
      return "locked";
    }
    this.probeSaysLocked = false;
    return this.raw;
  }

  set(next: LockStanding): void {
    const previous = this.effective();
    this.raw = next;
    this.announce(previous);
  }

  setReturnProbe(probe: ReturnProbe | null): void {
    const previous = this.effective();
    this.returnProbe = probe;
    this.announce(previous);
  }

  private announce(previous: LockStanding): void {
    const next = this.effective();
    if (next === previous) return;
    for (const listener of [...this.listeners]) listener(previous, next);
  }

  /**
   * The lock just came down on a session that was open (a leave that reached
   * its threshold, a manual lock). Published at the moment of the decision, not
   * a render later. Never turns a standing that is not yet known into "locked".
   */
  lock(): void {
    if (this.raw === "unlocked" || this.raw === "no_lock") this.set("locked");
  }

  /** The active account changed: its lock is not known yet. */
  switching(): void {
    this.set("resolving");
  }

  /**
   * The resolver settled the lock (AppLockResolver.onApplied). Published here
   * and not only by the provider's effect: an account switch and its result can
   * land in one React batch whose net state is the one before it, and an effect
   * keyed on state then never runs, leaving `resolving` behind.
   * Mirrors what the provider does with the same result: a lock that cannot
   * hold opens the session; a re-lock locks it; a refresh on a live session
   * leaves it as it is, an open one staying open.
   */
  applied(result: { held: boolean; lockNow: boolean }): void {
    if (!result.held) {
      this.set("no_lock");
    } else if (result.lockNow || this.raw === "resolving") {
      // Not knowing whether the session is open is not permission: locked.
      this.set("locked");
    } else if (this.raw === "no_lock") {
      this.set("unlocked");
    }
  }

  /** The lock could not be read: it stands and the app stays covered. */
  unreadable(): void {
    this.set("locked");
  }

  subscribe(listener: LockStandingListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** The device's one store: BiometricAuthProvider writes it, presence reads it. */
export const lockStanding = new LockStandingStore();
