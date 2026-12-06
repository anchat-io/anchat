/**
 * The PIN lockout as the lock screen holds it: an instant (`retryAt`,
 * epoch ms) or none, never a string and never a decremented counter. Everything
 * the screen shows or decides is computed from that instant and the clock at the
 * moment of asking, so a background and return, or a JS thread that ran late,
 * cannot make the number drift.
 *
 * Pure: no React, no timers, no clock of its own. `pinLock.verifyPin` stays the
 * judge of whether an entry is allowed; these decide only what the screen draws.
 */
import type { PinVerifyResult } from "./types";

const MS_PER_SECOND = 1_000;
const SECONDS_PER_MINUTE = 60;
const SECOND_DIGITS = 2;

/**
 * Milliseconds left in the lockout, or null when none is running. Null is not
 * zero: "no lockout" and "a lockout with nothing left" are the same state to the
 * pad (open), but a running lockout always has at least 1 ms, so a caller that
 * gets a number knows the pad must be shut.
 */
export function lockoutRemainingMs(retryAt: number | null, now: number): number | null {
  if (retryAt === null) return null;
  const left = retryAt - now;
  return left > 0 ? left : null;
}

/**
 * `m:ss`, rounded UP to a whole second so the screen never reads 0:00 while the
 * pad is still shut. One format at every length: 0:27, 1:05, 30:00.
 */
export function formatLockoutCountdown(remainingMs: number): string {
  const totalSeconds = Math.ceil(remainingMs / MS_PER_SECOND);
  const minutes = Math.floor(totalSeconds / SECONDS_PER_MINUTE);
  const seconds = totalSeconds % SECONDS_PER_MINUTE;
  return `${minutes}:${String(seconds).padStart(SECOND_DIGITS, "0")}`;
}

/**
 * The PIN pad is shut exactly while a lockout is running, i.e. while the time
 * left (`lockoutRemainingMs`, read once for the render) is a number.
 */
export function padShut(remainingMs: number | null): boolean {
  return remainingMs !== null && remainingMs > 0;
}

/**
 * How long until the displayed second changes (or the lockout ends), or null when
 * no lockout is running. The wait is computed from the clock each time, so a late
 * timer lands on the right second instead of carrying its lateness forward.
 */
export function nextLockoutTickMs(retryAt: number | null, now: number): number | null {
  const left = lockoutRemainingMs(retryAt, now);
  if (left === null) return null;
  const shownSeconds = Math.ceil(left / MS_PER_SECOND);
  return left - (shownSeconds - 1) * MS_PER_SECOND;
}

/**
 * The lockout a PIN entry's result leaves running: the one it found
 * (`lockedOut`) or the one it started (a counted wrong PIN, a duress PIN, a
 * destruct that erased nothing). A PIN that matched leaves none.
 */
export function lockoutAfterEntry(res: PinVerifyResult): number | null {
  return res.kind === "ok" ? null : res.retryAt;
}
