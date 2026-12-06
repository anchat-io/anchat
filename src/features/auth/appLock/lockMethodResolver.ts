/**
 * Resolves WHICH lock the active account has and whether it can hold on this
 * device. The provider (BiometricAuthContext) mirrors its results
 * into React state; everything that DECIDES lives here, so the decision can be
 * exercised without a renderer — which is what the bug needed, because it was a
 * race between two callers and nothing else.
 *
 * ── THE RULE ─────────────────────────────────────────────────────────────────
 *
 * A lock the owner set is never removed because a check was not ready, failed or
 * raced. An error never unlocks. So:
 *
 *   1. A method is never resolved against an availability that has not been
 *      read. `apply` waits for the read (single-flight, shared by every caller)
 *      instead of reading whatever the field held at that moment — which, before
 *      the first read returned, was `false`, i.e. "no biometrics on this device".
 *   2. This module never writes the stored method. There is no write to get
 *      wrong. Only Settings changes what the owner chose (lockGate.ts says why
 *      the old demotion to "off" is gone).
 *   3. "Could not read" and "read: none" are different facts (BiometricAvailability)
 *      with different log events, different verdicts and different screens.
 *   4. A stored lock that could not be READ is its own state (`unreadable`), not
 *      "off": the app stays covered and the read is made again. A SecureStore
 *      that is `WHEN_UNLOCKED_THIS_DEVICE_ONLY` refuses reads right after boot or
 *      while the device is locked, so this happens to a healthy phone. A record
 *      that reads but is not ours (corrupt) is the permanent kind of the same
 *      state, with the permanent kind of way out (appLockErrors.ts); so is a PIN
 *      record of the shape before the hardware binding ("outdated").
 *   5. Only the LATEST resolve reports, and only for the account that is active
 *      when it finishes. Account A's slow answer must not open (or lock) B.
 *   6. Changing account covers the app and locks it SYNCHRONOUSLY, before any
 *      store is read: the previous account's unlocked state is not the new one's.
 *
 * ── THE RACE (device) ─────────────────────────────────────────────────
 *
 * At launch the provider mounts and starts the availability read. The auth store
 * hydrates a moment later and its rootId changes from null to the account, which
 * is an "account switch": that path resolved the method at once, with the
 * availability field still at its initial `false`, found a biometric lock that
 * "could not gate", and wrote "off" over it.
 */
import { logger } from "@/infrastructure/logger";
import { AppLockStoreCorruptError, PinRecordOutdatedError } from "./appLockErrors";
import {
  AVAILABILITY_UNREAD,
  canGate,
  cannotGateReason,
  gatesViaDevicePasscode,
  lockVerdict,
  type BiometricAvailability,
  type LockUnreadable,
  type LockVerdict,
} from "./lockGate";
import type { AppLockMethod, AppLockSettings, PinLength, RequireUnlock } from "./types";

/**
 * The least time between two re-checks of a device that could not authenticate
 * its owner. The check runs on a genuine return from the background, and a call
 * flips the app between background and active many times in seconds (the storm
 * BiometricAuthContext's availability note describes), so the return alone is not
 * a bound.
 */
export const RECHECK_MIN_INTERVAL_MS = 15_000;

/** The platform questions behind "how can this device authenticate its owner". */
export interface BiometricProbe {
  hasHardware(): Promise<boolean>;
  isEnrolled(): Promise<boolean>;
  /** A device passcode / PIN / pattern is set (getEnrolledLevelAsync != NONE). */
  hasDeviceCredential(): Promise<boolean>;
}

/** One resolved state of the active account's lock, handed to the provider. */
export interface AppliedLock {
  method: AppLockMethod;
  requireUnlock: RequireUnlock;
  pinLength: PinLength | null;
  verdict: LockVerdict;
  /** Does this lock stand between the user and the app (lockGate.canGate)? */
  held: boolean;
  /** Re-lock the session (mount, account switch, a superseded one that asked) rather than only unlock. */
  lockNow: boolean;
}

/** Which part of resolving the lock could not be read. */
export type UnreadableStep = "settings" | "pin_length" | "resolve";

interface ResolverDeps {
  probe: BiometricProbe;
  /** The active account's rootId, or null when nobody is signed in. */
  getRootId(): string | null;
  /** The stored settings of the ACTIVE account (defaults when none). Rejects when the store cannot be read. */
  readSettings(): Promise<AppLockSettings>;
  /** The PIN's length, null when no PIN is stored. Rejects when the store cannot be read. */
  readPinLength(rootId: string): Promise<PinLength | null>;
  onAvailability(availability: BiometricAvailability): void;
  /**
   * The active account just changed. Called SYNCHRONOUSLY, before anything is
   * read: cover the app and lock the session now, the new account's lock is not
   * known yet.
   */
  onSwitching(): void;
  onApplied(applied: AppliedLock): void;
  /** The lock could not be resolved: it stands, the app stays covered, a transient one can be read again. */
  onUnreadable(kind: LockUnreadable, step: UnreadableStep): void;
  /**
   * Whether the phone's protected data can be read now (iOS: unlocked since the last lock).
   * A store refusal while it cannot is the phone being locked, not a failure.
   */
  protectedDataAvailable(): Promise<boolean>;
  /** Resolves at the next unlock (at once when unlocked). */
  whenProtectedDataAvailable(): Promise<void>;
  /** Clock, injectable for the bounded re-check. */
  now?: () => number;
}

/** A named step of a resolve failed; carries which one for the log and the state. */
class StepError extends Error {
  constructor(
    readonly step: UnreadableStep,
    readonly original: unknown,
  ) {
    super(`app lock step "${step}" failed: ${String(original)}`);
  }
}

interface Resolution {
  settings: AppLockSettings;
  availability: BiometricAvailability;
  verdict: LockVerdict;
  pinLength: PinLength | null;
}

export class AppLockResolver {
  private availabilityNow: BiometricAvailability = AVAILABILITY_UNREAD;
  private reading: Promise<BiometricAvailability> | null = null;
  /** When the last availability read finished; null = never (absent, not zero). */
  private lastReadAt: number | null = null;
  private rootIdNow: string | null = null;
  private methodNow: AppLockMethod = "off";
  private requireUnlockNow: RequireUnlock = "immediately";
  private unreadableNow: LockUnreadable | null = null;
  private switchingNow = false;
  /** Sequence of applies: only the latest one may report. */
  private seq = 0;
  /** A superseded apply asked to lock the session; the one that reports owes it. */
  private lockOwed = false;
  /** A return-triggered re-read of a transient failure is running. */
  private retryingTransient = false;

  constructor(private readonly deps: ResolverDeps) {}

  get availability(): BiometricAvailability {
    return this.availabilityNow;
  }

  get method(): AppLockMethod {
    return this.methodNow;
  }

  get requireUnlock(): RequireUnlock {
    return this.requireUnlockNow;
  }

  /** The stored lock could not be read on the last resolve (and not since), and why. */
  get unreadable(): LockUnreadable | null {
    return this.unreadableNow;
  }

  /** The verdict for the resolved lock is "the device can authenticate its owner by no means". */
  get cannotGate(): boolean {
    return lockVerdict(this.methodNow, this.availabilityNow) === "cannot_gate";
  }

  /**
   * Does a lock stand between the user and the app right now? A lock that could
   * not be READ stands, and so does one being resolved for a new account: not
   * knowing what the owner set is not permission to open.
   */
  get holdsLock(): boolean {
    return (
      this.switchingNow ||
      this.unreadableNow !== null ||
      canGate(this.methodNow, this.availabilityNow)
    );
  }

  /**
   * Ask the platform. Never rejects: a thrown check is recorded as `failed` (and
   * logged on its own event) rather than reported as "not available". Calls made
   * while a read is in flight share it; the entry is dropped when it settles, so
   * the next call asks again.
   */
  readAvailability(): Promise<BiometricAvailability> {
    if (this.reading) return this.reading;
    const reading = this.askPlatform();
    this.reading = reading;
    void reading.then(() => {
      if (this.reading === reading) this.reading = null;
    });
    return reading;
  }

  private async askPlatform(): Promise<BiometricAvailability> {
    let result: BiometricAvailability;
    try {
      const hardware = await this.deps.probe.hasHardware();
      const enrolled = await this.deps.probe.isEnrolled();
      const deviceCredential = await this.deps.probe.hasDeviceCredential();
      result = { status: "read", hardware, enrolled, deviceCredential };
    } catch (err) {
      // We learned NOTHING about the device. Not "unavailable": the lock keeps
      // standing and the lock screen offers the check again.
      logger.error("appLock.availability_check_failed", { err: String(err) });
      result = { status: "failed" };
    }
    this.availabilityNow = result;
    this.lastReadAt = this.clock();
    this.deps.onAvailability(result);
    return result;
  }

  private clock(): number {
    return (this.deps.now ?? Date.now)();
  }

  /**
   * A genuine return from the background on a device that could not authenticate
   * its owner: the answer was read once and cached for the process, and the owner
   * may have set a passcode since. Read again (bounded: RECHECK_MIN_INTERVAL_MS
   * and only while the verdict is `cannot_gate`), and if the lock can hold now,
   * resolve it so it arms.
   */
  async recheckIfCannotGate(): Promise<void> {
    if (!this.cannotGate) return;
    if (this.lastReadAt !== null && this.clock() - this.lastReadAt < RECHECK_MIN_INTERVAL_MS) {
      return;
    }
    await this.readAvailability();
    if (!this.cannotGate) await this.apply(true);
  }

  /**
   * A genuine return to the foreground while the stored lock could not be read
   * because the store would not answer: the keychain item is readable
   * only while the phone is unlocked, so a process a call woke on a locked phone
   * fails its first read, and the answer is there once the owner unlocks it.
   * Resolve again, as the lock screen's Try Again does, without waiting for a tap.
   *
   * Only a "transient" failure: a "corrupt" or "outdated" record reads the same
   * on every attempt and its way out is removing the account. Never while a call
   * owns the foreground (it flips the app between background and active many
   * times in seconds), and never twice at once: overlapping edges share the one
   * resolve in flight. Event-driven, no timer.
   */
  async retryTransientOnReturn(callOwnsForeground: boolean): Promise<void> {
    const rereadable =
      this.unreadableNow === "transient" || this.unreadableNow === "awaiting_unlock";
    if (callOwnsForeground || !rereadable || this.retryingTransient) {
      return;
    }
    this.retryingTransient = true;
    try {
      await this.apply(true);
    } finally {
      this.retryingTransient = false;
    }
  }

  /**
   * Resolve the active account's lock.
   *
   * `lockNow` is mount / account switch / retry from the lock screen: it
   * re-locks the session, and a failure to resolve is RECORDED as the
   * `unreadable` state (the app stays covered; the caller never sees a throw it
   * could mistake for permission to open). false is a Settings refresh on a
   * live session: it only ever unlocks, and a failure is thrown to the caller
   * that asked, leaving the state as it was.
   *
   * Only the latest call reports, and only for the account that is active when
   * it finishes; a call that was superseded passes on its `lockNow` to the one
   * that did. If the account moved while it ran, it runs again for the new one.
   */
  async apply(lockNow: boolean): Promise<void> {
    const seq = ++this.seq;
    if (lockNow) this.lockOwed = true;
    for (;;) {
      const rootId = this.deps.getRootId();
      this.rootIdNow = rootId;
      let resolution: Resolution | null = null;
      let failure: unknown = null;
      try {
        resolution = await this.resolve(rootId);
      } catch (err) {
        failure = err;
      }
      if (seq !== this.seq) return;
      if (this.deps.getRootId() !== rootId) continue;
      const mustLock = this.lockOwed;
      this.lockOwed = false;
      this.switchingNow = false;
      if (resolution) {
        this.report(resolution, mustLock);
        return;
      }
      if (mustLock && (await this.refusedWhileLocked(failure))) {
        if (seq !== this.seq) return;
        this.awaitUnlock();
        return;
      }
      this.reportFailure(failure, mustLock);
      return;
    }
  }

  /**
   * A store that would not answer while the phone is locked: a call or a
   * push woke the app on a locked phone, and the keychain serves the lock's settings only
   * unlocked. That is not a failure and draws none: the app stays covered and the lock is
   * read again at the unlock. Only the store's refusal counts; a damaged or outdated record
   * is said as itself whatever the phone's state.
   */
  private async refusedWhileLocked(failure: unknown): Promise<boolean> {
    const original = failure instanceof StepError ? failure.original : failure;
    if (
      original instanceof AppLockStoreCorruptError ||
      original instanceof PinRecordOutdatedError
    ) {
      return false;
    }
    return !(await this.deps.protectedDataAvailable());
  }

  private awaitUnlock(): void {
    logger.info("appLock.awaiting_unlock", {});
    this.unreadableNow = "awaiting_unlock";
    this.deps.onUnreadable("awaiting_unlock", "settings");
    void this.deps.whenProtectedDataAvailable().then(() => {
      if (this.unreadableNow !== "awaiting_unlock") return;
      void this.apply(true);
    });
  }

  private report(r: Resolution, lockNow: boolean): void {
    this.logVerdict(r.settings.method, r.verdict, r.availability);
    this.unreadableNow = null;
    this.methodNow = r.settings.method;
    this.requireUnlockNow = r.settings.requireUnlock;
    this.deps.onApplied({
      method: r.settings.method,
      requireUnlock: r.settings.requireUnlock,
      pinLength: r.pinLength,
      verdict: r.verdict,
      held: canGate(r.settings.method, r.availability),
      lockNow,
    });
  }

  private reportFailure(err: unknown, lockNow: boolean): void {
    const step: UnreadableStep = err instanceof StepError ? err.step : "resolve";
    const original = err instanceof StepError ? err.original : err;
    logger.error("appLock.resolve_failed", { step, err: String(original) });
    if (!lockNow) throw original;
    // A record that reads but is not ours will read the same tomorrow; a store
    // that would not answer may answer next time; a PIN record of the old shape
    // is ours and will never be checked. Three facts, three states.
    this.unreadableNow =
      original instanceof AppLockStoreCorruptError
        ? "corrupt"
        : original instanceof PinRecordOutdatedError
          ? "outdated"
          : "transient";
    this.deps.onUnreadable(this.unreadableNow, step);
  }

  private async resolve(rootId: string | null): Promise<Resolution> {
    // Started BEFORE the settings read so the two overlap, and AWAITED before any
    // decision: the method is never resolved against a read that has not returned
    // (the race above). A read already in flight is joined, not repeated.
    const pending =
      this.reading || this.availabilityNow.status === "unread" ? this.readAvailability() : null;
    const settings = await this.step("settings", () => this.deps.readSettings());
    const availability = pending ? await pending : this.availabilityNow;
    const verdict = lockVerdict(settings.method, availability);
    const pinLength =
      settings.method === "pin" && rootId
        ? await this.step("pin_length", () => this.deps.readPinLength(rootId))
        : null;
    return { settings, availability, verdict, pinLength };
  }

  private async step<T>(step: UnreadableStep, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      throw new StepError(step, err);
    }
  }

  /**
   * The auth store's rootId moved: another account is active. Cover and lock
   * NOW (`onSwitching`, before any await), then resolve that account's lock.
   */
  async onRootId(next: string | null): Promise<void> {
    if (next === this.rootIdNow) return;
    this.rootIdNow = next;
    this.switchingNow = true;
    this.deps.onSwitching();
    await this.apply(true);
  }

  private logVerdict(
    method: AppLockMethod,
    verdict: LockVerdict,
    availability: BiometricAvailability,
  ): void {
    if (verdict === "cannot_gate") {
      // The platform ANSWERED that nothing can authenticate the owner (no
      // biometric AND no device passcode). The stored method is left exactly as
      // the owner set it.
      logger.warn("appLock.cannot_gate", {
        method,
        reason: cannotGateReason(availability),
        ...(availability.status === "read"
          ? { hardware: availability.hardware, enrolled: availability.enrolled }
          : {}),
      });
    } else if (verdict === "unknown") {
      // The platform did NOT answer. The lock stands; this is not "unavailable".
      logger.error("appLock.lock_held_availability_unknown", {
        method,
        availability: availability.status,
      });
    } else if (method === "biometric" && gatesViaDevicePasscode(availability)) {
      // No biometric is enrolled, but the device has a passcode and the prompt
      // accepts it: the lock holds, through the passcode.
      logger.info("appLock.gates_via_device_passcode", {
        method,
        hardware: availability.status === "read" ? availability.hardware : null,
      });
    }
  }
}
