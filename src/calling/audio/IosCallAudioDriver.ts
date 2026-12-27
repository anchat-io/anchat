/**
 * iOS call-audio driver — CallKit activates the audio session, the AnchatCallAudio
 * native module owns it.
 *
 * Every iOS call (outgoing + incoming, foreground + background) goes through
 * CallKit. The callkeep patch tells the module CallKit's moments natively, with no
 * JavaScript: at the start or answer of a call the module configures the session
 * for it, at CallKit's activation it hands the session to WebRTC (the handoff that
 * was once missing) and puts the wanted route on it, and at CallKit's end it
 * forgets the call. This file only names the call's type, wanted route and
 * ringback, by the call's CallKit UUID.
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
   * The call whose session is up (ensureSession ran, releaseSession did not), with
   * the CallKit UUID the CallKeep service knows it by: every call to the module
   * names it. Route reports outside it are ignored: they belong to no call.
   */
  private call: { callId: string; callUUID: string } | null = null;
  /**
   * The ringback was asked for: the controller starts the tone before the session,
   * so the wish waits here until ensureSession knows the call's UUID.
   */
  private ringbackWanted = false;
  private readonly nativeSubscriptions: CallAudioSubscription[];

  constructor(private readonly onObservedRoute: (route: ObservedRoute) => void) {
    this.nativeSubscriptions = [
      onCallRouteChanged(({ output }) => {
        if (this.call) this.onObservedRoute(observedFrom(output));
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
    //
    // The UUID is the service's, never the call id: an incoming call keeps the one
    // CallKit was given (a group ring's own), an outgoing call gets one here.
    const callUUID = ck.startCall(ctx.callId, ctx.displayName, ctx.isVideo);
    // No CallKit call (the service refused a group call's id, and said so): no
    // session comes up, and the module is told nothing.
    if (callUUID === null) return;
    this.call = { callId: ctx.callId, callUUID };
    // Type and wanted route next. CallKit performs the start asynchronously, so
    // they normally reach the module before CallKit configures the session for the
    // call (the module keeps them for it until then); an answered call may be
    // activated already, and the module applies them at once. The route sent here
    // (the user's in-app choice, or the call type's default) replaces the one the
    // module holds, a route chosen in CallKit's own UI before JavaScript ran
    // included.
    prepareCallAudio(callUUID, ctx.isVideo);
    setCallAudioRoute(callUUID, route);
    if (this.ringbackWanted) startCallRingback(callUUID);
    ck.reportOutgoingConnecting(ctx.callId);
  }

  reportConnected(ctx: CallAudioContext): void {
    getCallKeepService().reportCallConnected(ctx.callId);
  }

  releaseSession(ctx: CallAudioContext, _terminalTone: TerminalTone, reason?: CallEndReason): void {
    // Disarm everything BEFORE CallKit ends the call: the reports we ignore from
    // here belong to no call. Nothing re-applies a route after the call: an earlier
    // JS backstop did, in a loop, in the window where the user records a voice memo.
    // The module forgets the call when CallKit ends it (the end reported below, or
    // CallKit's own), never on a word from here.
    this.ringbackWanted = false;
    if (this.call) stopCallRingback(this.call.callUUID);
    this.call = null;
    // CallKit plays the appropriate end/busy treatment from the mapped reason and
    // releases its session (firing didDeactivateAudioSession). terminalTone is
    // Android-only.
    getCallKeepService().reportCallEnded(ctx.callId, reason ?? CallEndReason.ENDED_BY_USER);
  }

  endBehind(ctx: CallAudioContext, reason: CallEndReason): void {
    // The live call's ringback wish and session stay as they are; only a session
    // still armed for the ended call is disarmed. CallKit's end of the call tells
    // the module, which forgets it.
    if (this.call?.callId === ctx.callId) this.call = null;
    getCallKeepService().reportCallEnded(ctx.callId, reason);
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
    // and on activation otherwise. Asked before the session, it is sent by
    // ensureSession once the call's UUID is known.
    this.ringbackWanted = true;
    if (this.call?.callId === ctx.callId) startCallRingback(this.call.callUUID);
  }

  stopTone(): void {
    this.ringbackWanted = false;
    if (this.call) stopCallRingback(this.call.callUUID);
  }

  setRoute(route: AudioRoute): void {
    // The module remembers it, applies it when the session is active, and
    // re-applies it after anything that wipes it; there is nothing to repeat here.
    if (this.call) setCallAudioRoute(this.call.callUUID, route);
  }

  resetIdleSession(): void {
    // No-op on iOS: CallKit + AVAudioSession own the call session, and there is
    // no MODE_IN_COMMUNICATION-style global mic leak to undo (the Android-only
    // failure this guards against). AVAudioSession deactivates when CallKit ends
    // the call; a process with no CallKit call holds no mic.
  }

  dispose(): void {
    this.nativeSubscriptions.forEach(s => s.remove());
    this.ringbackWanted = false;
    if (this.call) stopCallRingback(this.call.callUUID);
    this.call = null;
  }
}
