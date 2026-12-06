/**
 * The lock screen's PIN check, with the one thing `verifyPin` cannot say for
 * itself: that the CHECK failed to run.
 *
 * `verifyPin` throws when a store will not read (a Keychain that refuses while
 * the device is locked or just restarted) or holds a record that is not ours.
 * That is not a wrong PIN and must never be drawn as one, and it must never
 * unlock: it becomes `{ kind: "unreadable" }`, which the lock screen shows as
 * its own message. A wrong PIN that reached this point has already been counted
 * (verifyPin bumps the counter before it reads anything else). A check that does
 * not finish within the caller's wait (a Keychain call that never settles) is the
 * same answer: the pad offers it again instead of spinning for good.
 */
import { logger } from "@/infrastructure/logger";
import { readPinLockout, verifyPin } from "./pinLock";
import type { PinLockoutRead, PinUnlockResult } from "./types";

export async function verifyPinOrUnreadable(
  rootId: string,
  pin: string,
  now?: number,
  callerWaitMs?: number,
): Promise<PinUnlockResult> {
  try {
    return await verifyPin(rootId, pin, now, callerWaitMs);
  } catch (err) {
    logger.error("appLock.pin_check_failed", { err: String(err) });
    return { kind: "unreadable" };
  }
}

/**
 * The lock screen's read of a lockout that is already running (a cold start, a
 * return to the foreground). Three facts, three shapes: a lockout is running,
 * none is, or the counter could not be read. The last is never "none": the pad
 * would then look open on a counter nobody could check, and the screen shows the
 * same "couldn't check your PIN" state a failed entry does.
 */
export async function readPinLockoutOrUnreadable(
  rootId: string,
  now?: number,
  callerWaitMs?: number,
): Promise<PinLockoutRead> {
  try {
    const retryAt = await readPinLockout(rootId, now, callerWaitMs);
    return retryAt === null ? { kind: "open" } : { kind: "locked", retryAt };
  } catch (err) {
    logger.error("appLock.pin_lockout_read_failed", { err: String(err) });
    return { kind: "unreadable" };
  }
}
