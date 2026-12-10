/**
 * When a lock body runs its prompt: the biometric prompt, the PIN pad's lockout read, the check
 * that failed run again. Once when the body is shown (after `shownAfterMs`, at once for 0, never
 * for null), on every return to the foreground, and when a hold ends.
 *
 * Never while `held`. The gate draws the lock held while the device's keyguard is locked
 * (gateSurfaces' `lockMayPrompt`): the lock is the screen that is up at the unlock, and no prompt
 * may start over the keyguard. There is then no timer and no listener at all, so no path of the
 * body can reach the prompt. When the hold ends the prompt runs at once, as a return to the
 * foreground runs it: the keyguard opening is the return of a held lock.
 *
 * The effect runs again when `prompt` changes, as each body's own effect did.
 */
import { useEffect, useRef } from "react";
import { AppState } from "react-native";

export function useLockPrompt(
  prompt: () => void,
  held: boolean,
  shownAfterMs: number | null,
): void {
  // Whether the body has been held since it last ran its prompt: the next run is a release.
  const wasHeld = useRef(held);

  useEffect(() => {
    if (held) {
      wasHeld.current = true;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (wasHeld.current) {
      wasHeld.current = false;
      prompt();
    } else if (shownAfterMs === 0) {
      prompt();
    } else if (shownAfterMs !== null) {
      timer = setTimeout(prompt, shownAfterMs);
    }
    const subscription = AppState.addEventListener("change", next => {
      if (next === "active") prompt();
    });
    return () => {
      if (timer !== null) clearTimeout(timer);
      subscription.remove();
    };
  }, [prompt, held, shownAfterMs]);
}
