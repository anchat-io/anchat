/**
 * CallAudioController — the single owner of call audio feedback.
 *
 * Owned by the CallManager singleton (instantiated in initialize(), disposed in
 * cleanup()). Subscribes to the manager's call events and drives the per-platform
 * CallAudioDriver declaratively: on every transition it re-derives the complete
 * desired audio (deriveDesiredAudio) and applies the minimal diff. Idempotent, so
 * a missed intermediate event self-heals and no exit path leaks a tone.
 *
 * Replaces the audio logic that was scattered across GlobalCallOverlay event
 * handlers + RingtoneService.
 */

import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";
import {
  Call,
  CallState,
  CallEndReason,
  CallType,
  CallDirection,
  getCaller,
  getCallee,
  nativeCallIdOf,
} from "../types/CallTypes";
import { meshCallTitle } from "../mesh/meshParticipants";
import { useCallStore } from "../state/callStore";
import { deriveDesiredAudio, type DesiredAudio, type AudioRoute } from "./audioReconcile";
import type { CallAudioDriver, CallAudioContext } from "./CallAudioDriver";
import { IosCallAudioDriver, type ObservedRoute } from "./IosCallAudioDriver";
import { AndroidCallAudioDriver } from "./AndroidCallAudioDriver";
import type { CallManager } from "../managers/CallManager";

const SILENT: DesiredAudio = { sessionActive: false, route: "earpiece", feedbackTone: "none" };

/** The states a placed call is in once the other side answered. */
const LIVE_AFTER_ANSWER: ReadonlySet<CallState> = new Set([
  CallState.CONNECTING,
  CallState.CONNECTED,
  CallState.RECONNECTING,
  CallState.ON_HOLD,
]);

export class CallAudioController {
  private readonly driver: CallAudioDriver;
  private current: DesiredAudio = SILENT;
  /** User's in-call speaker choice; overrides the derived default route until call end. */
  private userRouteOverride: AudioRoute | null = null;

  private readonly onStateChangedBound = (p: { call: Call; previousState: CallState }) =>
    this.onStateChanged(p.call, p.previousState);
  private readonly onEndedBound = (p: { call: Call; reason: CallEndReason }) =>
    this.onCallEnded(p.call, p.reason);

  constructor(private readonly source: CallManager) {
    this.driver =
      Platform.OS === "ios"
        ? new IosCallAudioDriver(route => this.onObservedRoute(route))
        : new AndroidCallAudioDriver(route => this.onObservedRoute(route));
  }

  attach(): void {
    // Boot-time audio reconcile: if NO call is live when the CallManager
    // initializes (the normal cold-open case), force the audio stack back to its
    // idle/normal state. This releases a session that leaked from a prior
    // process-life — e.g. a GrapheneOS re-bootstrap that dropped the call object
    // before `call:ended` could fire `releaseSession`, leaving Android in
    // MODE_IN_COMMUNICATION with the mic held open on every subsequent app open.
    // Guarded on a live call so a cold-boot-INTO-a-call (answer-from-push) or a
    // re-bootstrap mid-call is never silenced — the live call's own transitions
    // own the session.
    if (!useCallStore.getState().currentCall) {
      this.driver.resetIdleSession();
    }

    // Non-terminal transitions are driven by call:state_changed; the terminal
    // tone is driven by call:ended (whose payload carries the authoritative
    // reason — not read from mutable call.endReason at a fragile moment).
    this.source.on("call:state_changed", this.onStateChangedBound);
    this.source.on("call:ended", this.onEndedBound);
  }

  /** User toggled the in-call speaker button. */
  setSpeaker(on: boolean): void {
    this.userRouteOverride = on ? "speaker" : "earpiece";
    if (this.current.sessionActive) {
      this.driver.setRoute(this.userRouteOverride);
      this.current = { ...this.current, route: this.userRouteOverride };
    }
  }

  /**
   * The native audio owner reports where the audio really goes (iOS: the user
   * pressed speaker in CallKit's own UI, a headset or Bluetooth took over, or our
   * own route landed; Android: the route the system's call stack settled a call it
   * owns on). The controller follows it and never writes it back, so the
   * speaker button always shows the real route and nothing loops.
   *
   * External hardware is recorded as "not the speaker": the user's forced route is
   * dropped, and the earpiece override also keeps a later state change (a video
   * call's CONNECTED) from forcing the loudspeaker over a headset.
   */
  private onObservedRoute(observed: ObservedRoute): void {
    const route: AudioRoute = observed === "speaker" ? "speaker" : "earpiece";
    this.userRouteOverride = route;
    if (this.current.sessionActive) this.current = { ...this.current, route };
    this.mirrorSpeakerState(route === "speaker");
  }

  /**
   * The UI's speaker button reads callStore.isSpeakerOn, and CallManager.toggleSpeaker
   * flips the live call's flag: both follow the observed route. (Both are state the
   * controller can reach without touching the manager's code.)
   */
  private mirrorSpeakerState(on: boolean): void {
    useCallStore.getState().setSpeakerOn(on);
    const call = this.source.getCurrentCall();
    if (call) call.isSpeakerEnabled = on;
  }

  dispose(): void {
    this.source.off("call:state_changed", this.onStateChangedBound);
    this.source.off("call:ended", this.onEndedBound);
    try {
      this.driver.stopTone();
      this.driver.dispose();
    } catch (err) {
      logger.warn("CallAudioController.dispose failed", { err: String(err) });
    }
    this.current = SILENT;
    this.userRouteOverride = null;
  }

  // ===========================================================================
  // Event handlers
  // ===========================================================================

  private onStateChanged(call: Call, previousState: CallState): void {
    // ENDED is handled exclusively by onCallEnded (which has the authoritative
    // reason for the terminal tone). Ignore the ENDED state-change here.
    if (call.state === CallState.ENDED) return;

    const ctx = this.contextFrom(call);
    const desired = deriveDesiredAudio({
      state: call.state,
      direction: call.direction,
      isGroupCall: call.isGroupCall,
      callType: call.callType,
    });

    this.reconcileLive(desired, ctx);

    // A placed call the other side answered (Android: the system's call becomes active).
    if (
      previousState === CallState.CALLING &&
      call.direction === CallDirection.OUTGOING &&
      LIVE_AFTER_ANSWER.has(call.state)
    ) {
      this.driver.reportAnswered?.(ctx);
    }

    // CallKit must be told the moment media actually flows (iOS no-op on Android).
    if (call.state === CallState.CONNECTED && previousState !== CallState.CONNECTED) {
      this.driver.reportConnected(ctx);
    }
  }

  private onCallEnded(call: Call, reason: CallEndReason): void {
    // Stale-clobber guard (audio sibling of the GlobalCallOverlay guard). On a
    // back-to-back call, a previous call's `call:ended` fires while a NEWER call
    // is already RINGING. `this.current` (singleton) now reflects the new call's
    // incoming_ringtone, so the stopTone()/releaseSession() below would silence
    // the LIVE new call's ringtone — the proven "ring plays while locked, then
    // stops the instant the screen/UI comes up" bug (the old call's end landed as
    // the FSI foregrounded the app). If a different call is the live one, this
    // ended call must not touch the shared audio; the new call's own transitions
    // own it. Its native call is still ended: left on CallKit, it stayed there,
    // and so did its audio state in the native module. Unless the live call is
    // carried by the same native call (a 1:1 call that grew into the live group
    // call keeps its CallKit call), which must not end.
    const live = useCallStore.getState().currentCall;
    if (live && live.callId !== call.callId) {
      if (nativeCallIdOf(live) !== nativeCallIdOf(call)) {
        this.driver.endBehind?.(this.contextFrom(call), reason);
      }
      return;
    }

    const ctx = this.contextFrom(call);

    // Stop any continuous tone first, then play the terminal one-shot + release.
    if (
      this.current.feedbackTone === "ringback" ||
      this.current.feedbackTone === "incoming_ringtone"
    ) {
      this.driver.stopTone();
    }

    const desired = deriveDesiredAudio({
      state: CallState.ENDED,
      direction: call.direction,
      isGroupCall: call.isGroupCall,
      callType: call.callType,
      endReason: reason,
      wasConnected: call.connectedAt != null,
    });
    const terminal =
      desired.feedbackTone === "busy" || desired.feedbackTone === "ended"
        ? desired.feedbackTone
        : "none";

    // Always release on end — even from RINGING with no media session, an iOS
    // CallKit call may need reportCallEnded to dismiss its UI.
    this.driver.releaseSession(ctx, terminal, reason);

    this.current = SILENT;
    this.userRouteOverride = null;
  }

  // ===========================================================================
  // Internals
  // ===========================================================================

  private reconcileLive(desired: DesiredAudio, ctx: CallAudioContext): void {
    const cur = this.current;
    const route = this.effectiveRoute(desired.route);

    // 1. Continuous feedback tone diff (terminal tones are handled on end only).
    if (cur.feedbackTone !== desired.feedbackTone) {
      if (cur.feedbackTone === "ringback" || cur.feedbackTone === "incoming_ringtone") {
        this.driver.stopTone();
      }
      if (desired.feedbackTone === "ringback" || desired.feedbackTone === "incoming_ringtone") {
        this.driver.startTone(ctx, desired.feedbackTone);
      }
    }

    // 2. Session diff. Live states never deactivate the session (only ENDED does).
    if (!cur.sessionActive && desired.sessionActive) {
      this.driver.ensureSession(ctx, route);
    } else if (cur.sessionActive && desired.sessionActive && cur.route !== route) {
      this.driver.setRoute(route);
    }

    this.current = {
      sessionActive: desired.sessionActive,
      route: desired.sessionActive ? route : "earpiece",
      feedbackTone: desired.feedbackTone,
    };
  }

  private effectiveRoute(defaultRoute: AudioRoute): AudioRoute {
    return this.userRouteOverride ?? defaultRoute;
  }

  private contextFrom(call: Call): CallAudioContext {
    const isVideo = call.callType === CallType.VIDEO || call.callType === CallType.GROUP_VIDEO;
    const displayName = call.mesh
      ? meshCallTitle(call, this.source.getUserId(), "Unknown")
      : call.direction === CallDirection.OUTGOING
        ? getCallee(call)?.displayName || call.calleeId || "Unknown"
        : getCaller(call)?.displayName || call.callerId || "Unknown";
    return {
      // The native surface's id: an escalated call keeps its 1:1 CXCall.
      callId: nativeCallIdOf(call),
      isVideo,
      direction: call.direction,
      isGroupCall: call.isGroupCall,
      displayName,
      callerName:
        call.direction === CallDirection.INCOMING ? getCaller(call)?.displayName : undefined,
      ringId: call.mesh?.ringId ?? null,
    };
  }
}
