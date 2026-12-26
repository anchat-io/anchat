/**
 * Android call audio run by the app itself — InCallManager owns the call audio SESSION + output
 * routing + the outgoing ringBACK (the bundled looping asset, `_BUNDLE_`) and the
 * busy tone (ToneGenerator `_DTMF_`). The session of a call the system's call stack does not own
 * (AndroidCallAudioDriver decides, once per call): a device without the call stack, or a call
 * the system did not take while no other call was live. The incoming ring is played from here
 * for every call.
 *
 * Android has no CallKit; WebRTC auto-manages the audio device. The ringback
 * asset is shipped as `res/raw/incallmanager_ringback` by
 * plugins/withCallRingbackAsset.js; busy stays DTMF-synthesized.
 *
 * INCOMING RINGTONE — single native source. The incoming-call ring (looping
 * system ringtone + vibration) is played by the native CallRingtonePlayer
 * (modules/anchat-ntfy), driven here via getCallKeepService().startIncomingCallRing()
 * for BOTH foreground and background, and stopped via stopIncomingCallRing().
 * The native player holds RINGTONE audio focus so the OS can't duck it, and it is
 * the SAME player the FSI/ntfy-push path starts (idempotent → one ring). We do NOT
 * drive InCallManager.startRingtone / JS Vibration here: that second, focus-less
 * source double-rang with the native player on a bg→fg transition (the FSI brings
 * the app foreground while the native ring is already playing), the OS ducked it,
 * and the process-global Vibration.cancel() cross-killed the native vibration —
 * the "rings once then goes silent" bug. One source, native, focus-held.
 */

import InCallManager from "react-native-incall-manager";
import { logger } from "@/infrastructure/logger";
import { getCallKeepService } from "../native/CallKeepService";
import type {
  CallAudioDriver,
  CallAudioContext,
  TerminalTone,
  ContinuousTone,
} from "./CallAudioDriver";
import type { AudioRoute } from "./audioReconcile";

export class AndroidAppAudioSession implements CallAudioDriver {
  private sessionMedia: "audio" | "video" | null = null;

  ensureSession(ctx: CallAudioContext, route: AudioRoute): void {
    const media = ctx.isVideo ? "video" : "audio";
    if (this.sessionMedia !== media) {
      InCallManager.start({ media });
      this.sessionMedia = media;
    }
    this.setRoute(route);
  }

  reportConnected(_ctx: CallAudioContext): void {
    // No CallKit on Android; nothing to report.
  }

  releaseSession(_ctx: CallAudioContext, terminalTone: TerminalTone): void {
    this.stopTone();
    this.sessionMedia = null;
    if (terminalTone === "busy" || terminalTone === "ended") {
      // Native plays the short busytone, then performs the actual session
      // release (restoreOriginalAudioSetup). No JS timer / teardown race.
      InCallManager.stop({ busytone: "_DTMF_" });
    } else {
      InCallManager.stop();
    }
  }

  startTone(ctx: CallAudioContext, tone: ContinuousTone): void {
    if (tone === "incoming_ringtone") {
      // Surface the call when backgrounded/locked: presentIncomingCall posts the
      // CallStyle full-screen-intent (no-op in foreground — the in-app overlay
      // shows there). This only POSTS the notification; it does not ring.
      getCallKeepService().presentIncomingCall({
        callId: ctx.callId,
        callerName: ctx.callerName,
        isVideo: ctx.isVideo,
        ringId: ctx.ringId,
      });
      // SINGLE ring source: the native CallRingtonePlayer (loops the system
      // ringtone + vibration, holds RINGTONE audio focus so the OS can't duck it).
      // It runs in BOTH foreground and background. We deliberately do NOT also
      // drive InCallManager.startRingtone / JS Vibration: that second source
      // double-rang with the native player (which the FSI/push path also starts on
      // a bg→fg transition), the OS then ducked the previously-focus-less native
      // MediaPlayer, and the process-global Vibration.cancel() cross-killed the
      // native vibration → the "rings once then goes silent" bug. Idempotent
      // native-side, so this and the FSI/push start coalesce to one ring.
      getCallKeepService().startIncomingCallRing(ctx.callId);
    } else {
      // ringback — the bundled looping asset (plugins/withCallRingbackAsset.js).
      // "_DTMF_" is a ToneGenerator that plays one cycle and goes silent; "_BUNDLE_" loops on the voice-communication stream.
      InCallManager.startRingback("_BUNDLE_");
    }
  }

  stopTone(): void {
    try {
      InCallManager.stopRingback();
    } catch (err) {
      logger.warn("AndroidCallAudioDriver.stopRingback failed", { err: String(err) });
    }
    try {
      InCallManager.stopRingtone();
    } catch (err) {
      logger.warn("AndroidCallAudioDriver.stopRingtone failed", { err: String(err) });
    }
    // Also stop the native incoming-call ring (CallRingtonePlayer), which is started
    // natively when the FSI notification is posted (backgrounded/locked). stopTone
    // fires on RINGING→CONNECTING (accept) and on end, so this is the JS-side stop
    // for the overlay path. No-op natively if nothing is ringing.
    try {
      getCallKeepService().stopIncomingCallRing();
    } catch (err) {
      logger.warn("AndroidCallAudioDriver: stopIncomingCallRing failed", { err: String(err) });
    }
  }

  setRoute(route: AudioRoute): void {
    // boolean → native: true forces speaker, false forces earpiece.
    InCallManager.setForceSpeakerphoneOn(route === "speaker");
  }

  resetIdleSession(): void {
    // UNCONDITIONAL stop (not gated on this.sessionMedia): a leak from a prior
    // process-life leaves the OS in MODE_IN_COMMUNICATION with the mic held even
    // though this fresh driver instance's sessionMedia is null. InCallManager.stop()
    // restores MODE_NORMAL and releases the mic; it's a safe no-op when nothing is
    // active. This is the boot-time enforcement of "no live call ⇒ no audio session".
    try {
      this.stopTone();
      InCallManager.stop();
    } catch (err) {
      logger.warn("AndroidCallAudioDriver: resetIdleSession failed", { err: String(err) });
    }
    this.sessionMedia = null;
  }

  dispose(): void {
    this.stopTone();
    if (this.sessionMedia) {
      InCallManager.stop();
      this.sessionMedia = null;
    }
  }
}
