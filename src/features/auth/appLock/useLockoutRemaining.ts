/**
 * The lock screen's live view of a PIN lockout: re-renders when the
 * displayed second changes and when the lockout ends, and returns the time left
 * from `retryAt` and the clock at the moment of the render.
 */
import { useEffect, useState } from "react";
import { AppState } from "react-native";
import { lockoutRemainingMs } from "./lockoutCountdown";
import { startLockoutTicker, type LockoutClock } from "./lockoutTicker";

const realClock: LockoutClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** Milliseconds left in the lockout, or null when none is running. */
export function useLockoutRemaining(retryAt: number | null): number | null {
  const [, setTicks] = useState(0);
  useEffect(() => {
    if (retryAt === null) return;
    const ticker = startLockoutTicker(retryAt, realClock, () => setTicks(n => n + 1));
    const sub = AppState.addEventListener("change", next => {
      if (next === "active") ticker.retick();
    });
    return () => {
      sub.remove();
      ticker.stop();
    };
  }, [retryAt]);
  return lockoutRemainingMs(retryAt, Date.now());
}
