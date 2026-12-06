/**
 * iOS call-audio driver — CallKit activates the audio session, the AnchatCallAudio
 * native module owns it.
 *
 * Every iOS call (outgoing + incoming, foreground + background) goes through
 * CallKit. CallKit activates the audio session and fires didActivateAudioSession;
 * CallKeepService forwards it to the module, which configures the session once,
 * hands it to WebRTC (the handoff that was once missing) and puts the wanted
 * route on it.
 *
 * Why one owner. The speaker toggle did not hold, because four parties wrote the
 * shared AVAudioSession during a call, each with its own configuration (RNCallKeep,
 * WebRTC's audio device module, the ringback player, InCallManager's speaker
 * switch), and a route override lasts only until the next category, mode, option
 * or route change (Apple QA1754). A JS "re-apply when the route drifts" backstop
 * only fed that cycle. So this file keeps no route state and no backstop: it tells
 * the module the call type, the wanted route and the ringback, and reports the
 * route the module observes. RNCallKeep's own configureAudioSession is neutralised
 * (patches/react-native-callkeep.patch) and InCallManager is not used on iOS.
 *
 * Ringback: CallKit plays the INCOMING ringtone, but it does NOT play OUTGOING
 * ringback — the app must (per react-native-callkeep docs). For an outgoing call
 * we reportConnectingOutgoingCall (→ CallKit activates the session); the module
 * loops the ringback on that session once it is active and we stop it on connect/end.
 * Incoming ring + busy/ended treatment are handled by CallKit.
 *
 * ⛔ NEVER add an AVAudioSession `setActive(true)` to this file, the module, or
 * anywhere else on the call path, as a workaround for silent capture. Apple DTS is
 * explicit about the CallKit "SessionID 0x0" defect (radar r.157725305 /
 * FB19429215): an app must not drive setActive on a CallKit-owned session, and
 * doing so "is also very likely to introduce failures somewhere else". We tried it
 * during the investigation and reverted it. The DTS-endorsed prevention is
 * instead a `setConfiguration` immediately before every call report, which ships
 * as a native re-apply inside react-native-callkeep
 * (patches/react-native-callkeep.patch) and needs nothing from this file.
 */

import {
  onCallAudioError,
  onCallRouteChanged,
  onCallRouteDecision,
  prepareCallAudio,
  releaseCallAudio,
  setCallAudioRoute,
  startCallRingback,
  stopCallRingback,
  type CallAudioOutput,
  type CallAudioSubscription,
} from "anchat-call-audio";
import { logger } from "@/infrastructure/logger";
import { getCallKeepService } from "../native/CallKeepService";
import { CallEndReason } from "../types/CallTypes";
import type {
  CallAudioDriver,
  CallAudioContext,
  TerminalTone,
  ContinuousTone,
} from "./CallAudioDriver";
import type { AudioRoute } from "./audioReconcile";

/**
 * Where the audio really goes, as the module observed it. `external` is any
 * output that is neither the loudspeaker nor the phone's own receiver
 * (Bluetooth, wired, CarPlay, AirPlay): hardware the user did not choose through
 * the speaker button.
 */
export type ObservedRoute = "speaker" | "earpiece" | "external";

function observedFrom(output: CallAudioOutput): ObservedRoute {
  if (output === "speaker") return "speaker";
  return output === "receiver" ? "earpiece" : "external";
}

export class IosCallAudioDriver implements CallAudioDriver {
  /**
   * A call's session is up (ensureSession ran, releaseSession did not). Route
   * reports outside it are ignored: they belong to no call.
   */
  private armed = false;
  private readonly nativeSubscriptions: CallAudioSubscription[];

  constructor(private readonly onObservedRoute: (route: ObservedRoute) => void) {
    this.nativeSubscriptions = [
      onCallRouteChanged(({ output }) => {
        if (this.armed) this.onObservedRoute(observedFrom(output));
      }),
      onCallRouteDecision(e => {
        logger.info("call.audio_route", { ...e });
      }),
      onCallAudioError(e => {
        logger.error("IosCallAudioDriver: native audio session call failed", { ...e });
      }),
    ];
  }

  ensureSession(ctx: CallAudioContext, route: AudioRoute): void {
    this.armed = true;
    // Type and wanted route first, so the module has both before CallKit activates
    // the session (an answered call may be activated already: the module applies
    // them at once).
    prepareCallAudio(ctx.isVideo);
    setCallAudioRoute(route);
    // Every call is a CallKit call: CallKit is the only one that activates the audio
    // session, and the native module enables WebRTC's audio unit only on that
    // activation. A 1:1 incoming call is already one (presentIncomingCall or the VoIP
    // push), and startCall dedups by callId. A Space joined from another member's
    // invitation is INCOMING too but has no CallKit call; without one nothing
    // activated the session and the Space was silent on iOS (iPhone 13).
    const ck = getCallKeepService();
    // Register the call (dedup-by-callId in CallKeepService.startCall), then report
    // it connecting so CallKit activates the audio session and the ringback can play
    // during the CALLING phase. This CXStartCallAction + reportOutgoingCall flow is
    // the canonical CallKit outgoing-call sequence and draws NO system surface by
    // itself for a foreground call — confirmed on a device (a native call
    // app on the same iPhone shows no banner). If a banner appears over our UI, the
    // suspect is a GHOST native CallKit call surviving a JS reload/crash and turning
    // this start into a "second call" (the system shows its surface for multi-call)
    // — see CallKeepService.sweepStaleNativeCalls + the maximumCallGroups: 1 config.
    // Never "fix" a banner by un-reporting or delaying the CallKit call: that
    // forfeits AVAudioSession ownership and cellular-call
    // preemption.
    ck.startCall(ctx.callId, ctx.displayName, ctx.isVideo);
    ck.reportOutgoingConnecting(ctx.callId);
  }

  reportConnected(ctx: CallAudioContext): void {
    getCallKeepService().reportCallConnected(ctx.callId);
  }

  releaseSession(ctx: CallAudioContext, _terminalTone: TerminalTone, reason?: CallEndReason): void {
    stopCallRingback();
    // Disarm everything BEFORE CallKit ends the call. The module stops
    // watching the route and forgets the call, and the reports we ignore from here
    // belong to no call. Nothing re-applies a route after the call: an earlier
    // JS backstop did, in a loop, in the window where the user records a voice memo.
    this.armed = false;
    releaseCallAudio();
    // CallKit plays the appropriate end/busy treatment from the mapped reason and
    // releases its session (firing didDeactivateAudioSession). terminalTone is
    // Android-only.
    getCallKeepService().reportCallEnded(ctx.callId, reason ?? CallEndReason.ENDED_BY_USER);
  }

  startTone(ctx: CallAudioContext, tone: ContinuousTone): void {
    if (tone === "incoming_ringtone") {
      // CallKit presents the incoming call (system ringtone + native UI).
      // Dedup-by-callId guards against a VoIP-push report for the same call.
      getCallKeepService().presentIncomingCall({
        callId: ctx.callId,
        callerName: ctx.displayName,
        isVideo: ctx.isVideo,
        ringId: ctx.ringId,
      });
      return;
    }
    // ringback: the module plays it on the CallKit session, now if that is active
    // and on activation otherwise (it remembers the wish; nothing to track here).
    startCallRingback();
  }

  stopTone(): void {
    stopCallRingback();
  }

  setRoute(route: AudioRoute): void {
    // The module remembers it, applies it when the session is active, and
    // re-applies it after anything that wipes it; there is nothing to repeat here.
    setCallAudioRoute(route);
  }

  resetIdleSession(): void {
    // No-op on iOS: CallKit + AVAudioSession own the call session, and there is
    // no MODE_IN_COMMUNICATION-style global mic leak to undo (the Android-only
    // failure this guards against). AVAudioSession deactivates when CallKit ends
    // the call; a process with no CallKit call holds no mic.
  }

  dispose(): void {
    this.nativeSubscriptions.forEach(s => s.remove());
    this.armed = false;
    stopCallRingback();
    releaseCallAudio();
  }
}
