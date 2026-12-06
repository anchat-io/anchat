/**
 * Decisions of the recovery screens, pure so they are tested on their own.
 *
 * An account whose verified head lists no device has nothing to keep and
 * nobody to stop a recovery: the server makes it due the moment it starts
 * (`recovery-start`). The screens follow from those two facts and from nothing
 * else — the count is the verified head's, the deadline is the server's.
 */

import { isDeviceLimit } from "@/shared/deviceLimit";
import { humanizeRecoveryStartError, type FriendlyError } from "@/shared/errorMessages";

/** Is there a "Keep any devices?" to ask — does the verified head list any device? */
export function hasDevicesToKeep(listed: readonly unknown[]): boolean {
  return listed.length > 0;
}

/**
 * Has a recovery's moment come? The hook's first check completes one that has,
 * so the screen says it is finishing rather than describing a wait. `null` is
 * a deadline the start's answer did not give: not due, never read as 0.
 */
export function recoveryDueNow(executeAfterMs: number | null, nowMs: number): boolean {
  return executeAfterMs !== null && executeAfterMs <= nowMs;
}

/**
 * Where a start that failed goes: back to the step it came from, to try
 * again — or, for a refusal no retry can change, to a screen that says it with
 * no "Try again". Another recovery already open stays open whatever this phone
 * does. The account being full is final for the same choice, but from the
 * device step a start can keep fewer devices and make room, so it goes back
 * there; with nothing to choose it is final too.
 */
export function afterRecoveryStartFailure<S extends string>(
  err: unknown,
  failedStep: S,
  devicesStep: S,
): { problem: FriendlyError; step: S | "start-refused" } {
  const problem = humanizeRecoveryStartError(err);
  const choiceCanChange = failedStep === devicesStep && isDeviceLimit(err);
  return {
    problem,
    step: problem.retryable === false && !choiceCanChange ? "start-refused" : failedStep,
  };
}
