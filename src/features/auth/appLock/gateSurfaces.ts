/**
 * What the App Lock's gate (BiometricAuthGate) draws over the app: the lock and whether it may
 * prompt, the neutral cover and why it is up, or neither. One pure rule, so every term is stated once and held
 * by a spec (tests/specs/android-keyguard-security.test.ts, android-call-launch-lock.test.ts).
 */

export interface GateInputs {
  /** A user is signed in. */
  isAppAuthenticated: boolean;
  /** The account's lock method can ACTUALLY gate on this device (lockGate.ts). */
  canGate: boolean;
  /** The method's first resolve (SecureStore reads) is still running. */
  isResolving: boolean;
  /** The session has been unlocked. */
  isUnlocked: boolean;
  /** The full-screen call surface covers the app (selectCallSurfaceCoversApp). */
  callSurfaceCoversApp: boolean;
  /** A launch of the app for a ringing call has not settled (Android, callLaunchHold.ts). */
  callLaunchUnsettled: boolean;
  /** The device's keyguard is locked (Android, keyguardLocked.ts; false on iOS). */
  keyguardLocked: boolean;
}

/**
 * Why the neutral cover is up, or null when it is not. Three different facts, each with its own
 * surface (BiometricAuthGate): they used to share one boolean and one spinner, so a locked
 * keyguard — where nothing is loading and nothing changes until the user unlocks — drew a
 * spinner with no way on (Pixel).
 *
 *  - `"call_launch"`: a launch of the app for a ringing call has not settled;
 *  - `"keyguard"`: the device's keyguard is locked, no call surface covers the app and the lock is
 *    not what is drawn;
 *  - `"resolving"`: the App Lock method's first resolve is still running.
 *
 * When several hold, the first in that order is the reason.
 */
export type CoverReason = "call_launch" | "keyguard" | "resolving";

export interface GateSurfaces {
  showLock: boolean;
  /**
   * The lock may start its prompt (biometric, PIN pad). False while the keyguard is locked: the
   * lock is then drawn held, at rest, so the screen that is up the moment the keyguard opens is
   * already the right one; the prompt starts when the keyguard is known to be open.
   */
  lockMayPrompt: boolean;
  cover: CoverReason | null;
}

export function gateSurfaces(i: GateInputs): GateSurfaces {
  // A launch of the app for a ringing call whose replay has not settled yet: on a true cold
  // start the JS boots from nothing, and before the call is seated from the persisted action
  // `callSurfaceCoversApp` is still false. The lock prompted in front of the call (Seeker). Until a fact settles it (the call seated, the action refused or stale, the
  // ring over) the lock neither prompts nor draws: the neutral cover is shown instead, whatever
  // the lock's method. Once it settles, the lock gates at once unless the seated call's surface
  // covers.
  const callLaunchHolds = i.callLaunchUnsettled && !i.callSurfaceCoversApp;

  // INVARIANT (security), held by a fact: while the device's keyguard is locked the app
  // draws only the call surface, the lock held at rest, or the neutral cover. Whatever the App
  // Lock's setting — off, or a method that cannot gate (`canGate` false) — and whoever is signed
  // in or not: the over-keyguard grant is a call's (KeyguardCallGrant.kt), and nothing else of
  // the app may ever be seen through it. The lock is opaque and shows no user content; it never
  // prompts there (`lockMayPrompt`).
  //
  // Why the lock and not the cover when it is engaged: the frame on screen the moment the
  // keyguard opens was drawn before it opened, because JS learns of the unlock only a turn later.
  // A cover there is what the user saw first after the unlock, before the lock replaced it.
  const keyguardCovers = i.keyguardLocked && !i.callSurfaceCoversApp;

  // Show the lock ONLY if: the user is logged in, the account's method can ACTUALLY gate, the
  // initial resolve is done, the session isn't unlocked yet, no full-screen live call is
  // covering the app, and no call launch is unsettled. The keyguard does not hide it: under the
  // keyguard it is drawn held (`lockMayPrompt` false).
  //
  // `canGate` (lockGate.ts) replaces what was `method !== "off"`. That test was weaker in exactly
  // one state and it is the state the black lock screen lived in: a stored "biometric" on a device with no
  // enrolment is not "off", so a lock nobody could satisfy was allowed on screen.
  // `!isResolving`, NOT "no prompt running". The lock screen must STAY on screen while it
  // authenticates: it owns that state, it has a spinner for it, and after 5s it grows a "Try
  // Again" escape. Gating this on the prompt is what produced the black screen.
  const showLock =
    i.isAppAuthenticated &&
    i.canGate &&
    !i.isResolving &&
    !i.isUnlocked &&
    !i.callSurfaceCoversApp &&
    !i.callLaunchUnsettled;

  // No biometric or PIN prompt is ever started while the keyguard is locked.
  const lockMayPrompt = !i.keyguardLocked;

  // SECURITY (fail-safe): the method resolves ASYNCHRONOUSLY on boot/account switch (SecureStore
  // reads). Until it resolves, cover the app rather than flash chat before the lock arrives.
  // ONLY the initial resolve: it used to also cover every biometric prompt, which is how an
  // empty black surface came to replace the lock screen.
  //
  // The keyguard term stands alone, outside `isAppAuthenticated` and `canGate`: the invariant
  // above holds whatever the account and its lock. It yields only to the lock itself, which is
  // as opaque and is the screen wanted at the unlock.
  //
  // The reason, in precedence: a call launch first (its call is about to cover the app, so the
  // waiting cover is the truthful one), then the keyguard (it needs the user, nothing else will
  // end it), then the resolve.
  const cover: CoverReason | null =
    i.isAppAuthenticated && callLaunchHolds
      ? "call_launch"
      : keyguardCovers && !showLock
        ? "keyguard"
        : i.isAppAuthenticated && i.isResolving && !i.callSurfaceCoversApp
          ? "resolving"
          : null;

  return { showLock, lockMayPrompt, cover };
}
