/**
 * The timing of the lock screen's countdown, apart from React and the
 * real clock so a test can drive it: it fires at every change of the shown second
 * until the lockout ends, each wait computed from the clock when it is set.
 */
import { nextLockoutTickMs } from "./lockoutCountdown";

/** What the ticker needs from the outside, so a test can drive it without React. */
export interface LockoutClock {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
}

/**
 * Calls `onTick` now and at every change of the shown second until the lockout
 * ends. Returns the function that stops it (and `retick`, to re-aim the next wait
 * after the app returns from the background, when a timer may have been held).
 */
export function startLockoutTicker(
  retryAt: number,
  clock: LockoutClock,
  onTick: () => void,
): { stop: () => void; retick: () => void } {
  let handle: unknown = null;
  let stopped = false;
  const tick = () => {
    if (stopped) return;
    if (handle !== null) clock.clearTimer(handle);
    handle = null;
    onTick();
    const wait = nextLockoutTickMs(retryAt, clock.now());
    if (wait !== null) handle = clock.setTimer(tick, wait);
  };
  tick();
  return {
    stop: () => {
      stopped = true;
      if (handle !== null) clock.clearTimer(handle);
      handle = null;
    },
    retick: tick,
  };
}
