/**
 * When the session-recovery banner may be drawn (#17, Seeker, Play release).
 *
 * An incoming call on a LOCKED phone, cold start: the call's trampoline launched the app over
 * the keyguard. The wallet's internal password is sealed under the history key (`pwdh1:`), which
 * is readable only while the phone is unlocked, so the SessionRecoveryController parks in
 * `locked`, correctly. The banner drew that over the call screen for the whole call. Nothing the
 * person can do on a call over the keyguard needs the session and the call does not depend on it.
 *
 * So the banner is not drawn while the call surface covers the app, by the same two facts the
 * App Lock uses (BiometricAuthGate): the seated call's surface covers the app
 * (`selectCallSurfaceCoversApp`), or a launch of the app for a ringing call is still unsettled
 * (`useCallLaunchUnsettled`, before the call is seated). Every other state is unchanged: the
 * banner is for `locked` alone, and the recovery itself is not touched. Once neither fact holds
 * and `locked` still does, the banner comes back after its usual delay.
 */
import type { RecoveryState } from "@/infrastructure/auth/SessionRecoveryController";

export function sessionRecoveryBannerEligible(
  state: RecoveryState,
  callSurfaceCoversApp: boolean,
  callLaunchUnsettled: boolean,
): boolean {
  return state === "locked" && !callSurfaceCoversApp && !callLaunchUnsettled;
}
