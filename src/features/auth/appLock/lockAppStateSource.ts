/**
 * The app-state stream the app lock decides on (appStateLock.ts), per platform.
 *
 * iOS: React Native's AppState. It is reliable there, and its `inactive` — the
 * app on screen with something over it — is what the rule is written around.
 *
 * Android: the app's own visibility, counted from its activities' start/stop
 * in the native module (AppVisibility.kt) — with no delay, so a quick
 * home-and-back is a leave too. React Native's AppState on Android follows
 * one activity's pause/resume and DROPS events while the react instance is
 * re-attached (facebook/react-native#32720). A dropped `active` after a picker
 * left the lock believing the app was still away: the next real leave was not
 * recorded, and the app reopened unlocked. The native source misses nothing,
 * and ignores our own trampoline activity, which is not a leave. It maps to the
 * two states the rule acts on: visible → `active`, not → `background`.
 *
 * There is no fallback between the two. An Android build without the native
 * source is an old build, and a lock that silently reverts to the stream that
 * drops events is the bug this file exists to close.
 */

import { AppState, Platform } from "react-native";
import { addNtfyAppVisibilityListener, isNtfyAppVisible } from "anchat-ntfy";
import type { LockAppState } from "./appStateLock";

function missingOnAndroid(): Error {
  return new Error(
    "app lock: the native app-visibility source is missing — this Android build predates it; rebuild the app",
  );
}

/** Where the app is now, from the same source the stream comes from. */
export function currentLockAppState(): LockAppState {
  if (Platform.OS === "android") {
    const visible = isNtfyAppVisible();
    if (visible === null) throw missingOnAndroid();
    return visible ? "active" : "background";
  }
  return AppState.currentState as LockAppState;
}

/** Every change of where the app is. Returns the unsubscribe. */
export function subscribeLockAppState(handler: (next: LockAppState) => void): () => void {
  if (Platform.OS === "android") {
    const dispose = addNtfyAppVisibilityListener(visible =>
      handler(visible ? "active" : "background"),
    );
    if (!dispose) throw missingOnAndroid();
    return dispose;
  }
  const sub = AppState.addEventListener("change", next => handler(next as LockAppState));
  return () => sub.remove();
}
