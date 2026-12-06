/**
 * The App Lock PIN, asked for as a step-up rather than to
 * unlock the app.
 *
 * The verifier is the App Lock's own `verifyPin`, not a copy: the salted hash,
 * the kill-proof fail counter and the escalating lockout all stay in one place,
 * and a wrong PIN here counts against the same budget as a wrong PIN on the
 * lock screen. Otherwise the step-up would be a second place to guess the PIN,
 * with no limit at all.
 *
 * Two of `verifyPin`'s outcomes mean something different here:
 *
 *  - DURESS. On the lock screen the duress PIN "unlocks" and runs the chosen
 *    destruct. Here it is a wrong PIN and nothing else: no destruct, no
 *    success, and a message indistinguishable from any other wrong PIN — so
 *    not even the log names it.
 *
 *  - DESTRUCT (the opt-in failed-attempts threshold). This one IS run: the
 *    owner chose "after N wrong PINs, wipe", and the counter is shared. (The
 *    escalating lockout is a separate protection, armed on every path.)
 *
 * The lockout is a FACT, not a sentence: a wrong or refused entry
 * hands back the instant it ends (`retryAt`, the same `lockoutAfterEntry` the
 * lock screen reads), and the pad counts down from that instant and the clock
 * (`useStepUpLockout`). A string built here would read "30s" and stay "30s".
 * `verifyPin` stays the only judge of whether an entry is allowed.
 */

import { verifyPinOrUnreadable } from "@/features/auth/appLock/pinUnlock";
import { lockoutAfterEntry } from "@/features/auth/appLock/lockoutCountdown";
import { logger } from "@/infrastructure/logger";
import type { DestructAction } from "@/features/auth/appLock/types";
import { teardownLog } from "@/infrastructure/logger/teardownLog";

export type StepUpPinOutcome =
  | { kind: "ok" }
  /**
   * A counted wrong PIN: stay on the pad and show `message`. `retryAt` is the
   * lockout THIS attempt started, or null when it started none.
   */
  | { kind: "retry"; message: string; retryAt: number | null }
  /**
   * Refused because a lockout was already running: not a wrong PIN, so it has no
   * wrong-PIN line. The pad shows the lockout from `retryAt` (epoch ms).
   */
  | { kind: "lockedOut"; retryAt: number }
  /**
   * The PIN check itself could not run (a store that would not read). Not a
   * wrong PIN, and nothing passes: the pad says so and stays shut until the
   * lockout can be read again.
   */
  | { kind: "unreadable" }
  /** The failed-attempts threshold was reached: the caller runs `action`. */
  | { kind: "destruct"; action: DestructAction };

/** The lock screen's wording, so both places read the same (BiometricAuthContext). */
function wrongPinMessage(remaining: number | null): string {
  return remaining != null
    ? `Wrong PIN — ${remaining} attempt${remaining === 1 ? "" : "s"} left`
    : "Wrong PIN";
}

export async function checkStepUpPin(rootId: string, pin: string): Promise<StepUpPinOutcome> {
  const res = await verifyPinOrUnreadable(rootId, pin);
  if (res.kind === "unreadable") return { kind: "unreadable" };
  switch (res.kind) {
    case "ok":
      return { kind: "ok" };
    case "fail":
      logger.info("stepUp.pin_wrong", {});
      return {
        kind: "retry",
        message: wrongPinMessage(res.remaining),
        retryAt: lockoutAfterEntry(res),
      };
    case "duress":
      // Counted by `verifyPin` exactly as a wrong PIN — and, at the
      // failed-attempts threshold, it does what a wrong PIN there does.
      if (res.thresholdAction) {
        teardownLog.warn("stepUp.destruct_triggered", { action: res.thresholdAction });
        return { kind: "destruct", action: res.thresholdAction };
      }
      logger.info("stepUp.pin_wrong", {});
      return {
        kind: "retry",
        message: wrongPinMessage(res.remaining),
        retryAt: lockoutAfterEntry(res),
      };
    case "lockedOut":
      return { kind: "lockedOut", retryAt: res.retryAt };
    case "destruct":
      teardownLog.warn("stepUp.destruct_triggered", { action: res.action });
      return { kind: "destruct", action: res.action };
  }
}
