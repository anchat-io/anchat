/**
 * Privacy-shield policy — WHEN the JS background shield covers the app, and on
 * WHICH platforms it is allowed to exist at all.
 *
 * Pure: no React, no react-native, no I/O. The gate component is a thin adapter
 * over these two functions, so the decision is testable without a device.
 *
 * Written during the investigation but NOT its fix: those reporters
 * describe an unresponsive screen, and this overlay passes touches through. It
 * is the separate defect that investigation surfaced.
 *
 * ── WHY iOS ONLY ──────────────────────────────────────────────────────────────
 *
 * iOS captures its app-switcher snapshot on `inactive`, AFTER JS has painted, so
 * a JS overlay genuinely protects it. Android captures the task snapshot
 * natively BEFORE any JS runs — a JS overlay can never win that race, which is
 * exactly why the Android answer is native (`setRecentsScreenshotEnabled(false)`
 * in plugins/withRecentsPrivacy.js, verified on device). Rendering the shield on
 * Android therefore buys ZERO privacy.
 *
 * It is not merely useless there, it is actively harmful, for two reasons that
 * are both properties of the platform, not of our code:
 *
 *   1. It is not a blur. expo-blur defaults `blurMethod` to "none",
 *      and on Android that path is a flat `setBackgroundColor(...)`
 *      (ExpoBlurView.kt) — with tint "dark" at intensity 72 that is #191919 at
 *      ~49% alpha. On a dark-themed app it reads as a dead screen.
 *
 *   2. It can never be reliably taken back down. The shield is raised by an
 *      AppState event and can only be lowered by another one, and RN's Android
 *      AppStateModule drops those events silently whenever the react instance is
 *      being torn down or re-attached (`hasActiveReactInstance()` guard,
 *      AppStateModule.kt) — its own source comment calls that "an extremely
 *      common race condition". Pressing Back destroys the Activity while the JS
 *      context survives, so the `background` event lands and the `active` one on
 *      return may not (facebook/react-native#32720). Nothing re-derives it.
 *
 * And re-deriving from `AppState.currentState` does NOT rescue it: RN seeds that
 * field once from `getConstants().initialAppState`, queries native exactly once
 * in the AppState constructor, and thereafter only mutates it from the very same
 * lossy event stream (Libraries/AppState/AppState.js). The JS-visible value IS
 * the dropped-event cache. The native module's own field stays correct — it is
 * assigned in `onHostResume` before the send that may no-op — but RN exposes no
 * way to read it again from JS. (The app lock no longer reads AppState on
 * Android at all — it reads the native module's process visibility,
 * lockAppStateSource.ts — but the shield stays iOS-only for the reasons above.)
 *
 * So on Android there is no correct version of this overlay, only its absence.
 * Do not re-enable it there "now that it's level-triggered" — level-triggering
 * has nothing to reconcile against.
 */

/** Mirrors react-native's `AppStateStatus` without importing it (keeps this pure). */
export type ShieldAppState = "active" | "background" | "inactive" | "extension" | "unknown";

/**
 * May the JS shield render on this platform at all?
 *
 * Pass `Platform.OS`. Android is excluded by design (see the header) — its
 * recents privacy is owned natively and is unaffected by this returning false.
 */
export function isShieldSupported(platform: string): boolean {
  return platform === "ios";
}

/**
 * Should the shield be up for this app state?
 *
 * `lockEngaged` is read at EVENT time by the caller (from a ref, not from
 * render) and only matters for `inactive`: iOS fires `inactive` both for a
 * genuine leave AND for the Face ID sheet — including the dismiss right after a
 * successful unlock, which flips the lock off while still inactive. Deciding
 * from the value AT THAT MOMENT is what stops the blur flashing on every Face ID
 * unlock (commit 196a4b54). While the lock is engaged the lock screen already
 * hides content, so skipping the shield leaks nothing.
 *
 * `background` always shields, as the floor.
 */
export function shieldStateFor(appState: ShieldAppState, lockEngaged: boolean): boolean {
  if (appState === "active") return false;
  if (appState === "background") return true;
  return !lockEngaged;
}
