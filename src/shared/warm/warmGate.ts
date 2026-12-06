/**
 * When a background warm runs.
 *
 * A warm fills what a screen reads first (the wallet's balance cache, the own
 * profile's tier and avatar file) before the person opens the screen. It starts
 * on two events and no others: the device serving its account, and the app
 * returning to the foreground. There is no timer: the stale window below only
 * decides whether a foreground is worth a pass.
 *
 *   start       once per key. A start that is running or has completed asks for
 *               nothing more.
 *   foreground  a pass that is not already running, when the key was never
 *               warmed (the start failed or found nothing to warm) or its last
 *               completed warm is `staleMs` old.
 *
 * Pure: the clock is an argument, so a spec drives the rule without time.
 * `warmed` and `begun` are two facts and stay two: "a pass was started" is not
 * "the data is warm" — a failed pass leaves the key begun and not warm, and
 * only a completed pass makes `isWarm` true (a screen reads it to tell its own
 * paint apart).
 */

export type WarmReason = "start" | "foreground";

export interface WarmGate {
  /** Whether a pass for `key` should run for `reason` now. True claims the key: the caller owes `finish` or `fail`. */
  begin(key: string, reason: WarmReason): boolean;
  /** The pass completed: the data is warm as of now. */
  finish(key: string): void;
  /** The pass failed: the key is no longer running and is not warm. */
  fail(key: string): void;
  /** A completed pass exists for this key. */
  isWarm(key: string): boolean;
  /** Forget the key (the account's stack went away): the next start runs again. */
  reset(key: string): void;
}

export function createWarmGate(options: { staleMs: number; now: () => number }): WarmGate {
  const { staleMs, now } = options;
  const begun = new Set<string>();
  const running = new Set<string>();
  const warmedAt = new Map<string, number>();

  return {
    begin(key, reason) {
      if (running.has(key)) return false;
      const last = warmedAt.get(key);
      if (reason === "start") {
        if (begun.has(key)) return false;
      } else if (last !== undefined && now() - last < staleMs) {
        return false;
      }
      begun.add(key);
      running.add(key);
      return true;
    },
    finish(key) {
      running.delete(key);
      warmedAt.set(key, now());
    },
    fail(key) {
      running.delete(key);
    },
    isWarm(key) {
      return warmedAt.has(key);
    },
    reset(key) {
      begun.delete(key);
      running.delete(key);
      warmedAt.delete(key);
    },
  };
}
