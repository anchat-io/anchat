/**
 * Platform driver for call audio. The `CallAudioController` computes WHAT audio
 * should be active (via `deriveDesiredAudio`) and diffs it; the driver realizes
 * the transitions against the platform's native audio subsystem.
 *
 * There is exactly ONE implementation per platform — not a fallback chain:
 *   - iOS    → CallKit activates the session; the AnchatCallAudio native module owns it
 *              (configuration, WebRTC handoff, route, ringback)
 *   - Android → the system's call stack for a call it took, else react-native-incall-manager
 *               (AndroidCallAudioDriver decides once per call; tones are synthesized by
 *               ToneGenerator)
 * The asymmetry is intrinsic to the two telephony models, not a dual path.
 */

import type { AudioRoute } from "./audioReconcile";
import type { CallDirection, CallEndReason } from "../types/CallTypes";

/** One-shot tone played while a call is being torn down. */
export type TerminalTone = "none" | "busy" | "ended";

/** Continuous tone that plays until the next transition stops it. */
export type ContinuousTone = "incoming_ringtone" | "ringback";

/**
 * Everything a driver needs to drive native telephony for the current call.
 * Resolved by the controller from the live `Call` on each transition.
 */
export interface CallAudioContext {
  callId: string;
  isVideo: boolean;
  direction: CallDirection;
  isGroupCall: boolean;
  /** Callee name (outgoing) or caller name (incoming) — for the native call UI. */
  displayName: string;
  /**
   * The INCOMING caller's name when this device holds one, else undefined: never
   * the id or "Unknown" that `displayName` falls back to. Android's ring
   * notification shows it, and a missing name must be said as missing (the native
   * side then shows its generic one and logs it), not drawn as a made-up name.
   */
  callerName?: string;
  /**
   * A group ring's invitation, null otherwise: iOS presents each ring
   * of a group call under a CallKit UUID of its own, derived from it.
   */
  ringId: string | null;
}

export interface CallAudioDriver {
  /**
   * Bring the full-duplex call media session up with the given output route.
   * iOS: tells the audio module the call type and route; for outgoing calls,
   * registers the call with CallKit, whose didActivateAudioSession the module
   * turns into the WebRTC handoff. Android: InCallManager.start().
   */
  ensureSession(ctx: CallAudioContext, route: AudioRoute): void;

  /**
   * A call that is not the live one ended (a newer call took its place): end its
   * native call, touching neither the shared audio nor the live call's tones.
   * iOS: CallKit's end of that call. Absent on Android.
   */
  endBehind?(ctx: CallAudioContext, reason: CallEndReason): void;

  /** Mark the call connected (iOS: CallKit setCurrentCallActive). No-op on Android. */
  reportConnected(ctx: CallAudioContext): void;

  /**
   * A placed call was answered by the other side (it left CALLING). Android: the call told to
   * the system's call stack becomes active. Absent on iOS.
   */
  reportAnswered?(ctx: CallAudioContext): void;

  /**
   * End the call: stop any tone, play the terminal one-shot if any, release the
   * session. Safe to call even if no media session was ever active (an incoming
   * call may have only a native ringing UI). iOS: reportEndCallWithUUID(reason).
   * Android: InCallManager.stop({busytone}) for terminal tones, else stop().
   */
  releaseSession(ctx: CallAudioContext, terminalTone: TerminalTone, reason?: CallEndReason): void;

  /**
   * Start a continuous feedback tone. iOS: incoming → CallKit displayIncomingCall;
   * ringback → the audio module loops a ringback asset on the CallKit session
   * (CallKit does NOT play outgoing ringback itself). Android: startRingtone /
   * startRingback('_DTMF_').
   */
  startTone(ctx: CallAudioContext, tone: ContinuousTone): void;

  /** Stop the continuous feedback tone. */
  stopTone(): void;

  /** Apply earpiece/speaker output route on the active session. */
  setRoute(route: AudioRoute): void;

  /**
   * Unconditionally return the audio stack to its idle/normal state — release any
   * leaked call session WITHOUT a terminal tone. Called once on CallManager boot
   * when no call is live, so a session leaked by a prior process-life (e.g. a
   * GrapheneOS re-bootstrap that dropped the call object before `call:ended`
   * could fire `releaseSession`) can't keep MODE_IN_COMMUNICATION + the mic open.
   * Idempotent and safe when nothing was ever started. Android: InCallManager.stop()
   * → MODE_NORMAL + mic released. iOS: no-op (CallKit/AVAudioSession own the
   * session; no equivalent leak).
   */
  resetIdleSession(): void;

  /** Force-release everything (controller/manager teardown). */
  dispose(): void;
}
