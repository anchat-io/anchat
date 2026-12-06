/**
 * The OS's reduced-motion setting, LIVE.
 *
 * reanimated 4.5's `useReducedMotion()` is a constant read once when the module
 * loads (`hook/useReducedMotion.ts`: "whether the reduced motion setting was
 * enabled when the app started"), and the setting that `ReduceMotion.System`
 * consults is seeded at the same moment and never re-read. A user who turns the
 * setting on while the app runs would keep every animation. So the setting is
 * read here from `AccessibilityInfo.isReduceMotionEnabled()` and followed by its
 * `reduceMotionChanged` event, for the app's lifetime.
 *
 * Two readers:
 * - `useReducedMotion()` re-renders its component on every change. Until the OS
 *   has answered the first read, it gives reanimated's value from the app's
 *   start: the same setting, read earlier, never a guess.
 * - `ReducedMotionSync` (mounted once in AppProviders) hands every change to
 *   reanimated through its public `ReducedMotionConfig`, which calls
 *   `ReducedMotionManager.setEnabled`: the value `ReduceMotion.System` reads on
 *   the UI thread (`animation/util.ts`, `getReduceMotionFromConfig`).
 *   `ReducedMotionManager` itself is not exported by the package.
 */
import { useSyncExternalStore } from "react";
import { AccessibilityInfo } from "react-native";
import { useReducedMotion as useReducedMotionAtStart } from "react-native-reanimated";
import { logger } from "@/infrastructure/logger";

let known: boolean | null = null;
let following = false;
const listeners = new Set<() => void>();

function learn(enabled: boolean): void {
  if (known === enabled) return;
  known = enabled;
  for (const listener of listeners) listener();
}

/** Starts reading the setting, once; the subscription lives as long as the app. */
function follow(): void {
  if (following) return;
  following = true;
  let changed = false;
  AccessibilityInfo.addEventListener("reduceMotionChanged", enabled => {
    changed = true;
    learn(enabled);
  });
  // A change heard before the first read answers is newer than that answer.
  AccessibilityInfo.isReduceMotionEnabled().then(
    enabled => {
      if (!changed) learn(enabled);
    },
    (error: unknown) => {
      logger.warn("motion.reduce_motion_read_failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
}

/** Follows the setting (started on the first subscriber); returns the unsubscribe. */
export function subscribeReducedMotion(listener: () => void): () => void {
  follow();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** The setting as the OS last said it, or null before its first answer. */
export function reducedMotionKnown(): boolean | null {
  return known;
}

/** Whether the OS asks for reduced motion, now. */
export function useReducedMotion(): boolean {
  const atStart = useReducedMotionAtStart();
  const now = useSyncExternalStore(subscribeReducedMotion, reducedMotionKnown, reducedMotionKnown);
  return now ?? atStart;
}
