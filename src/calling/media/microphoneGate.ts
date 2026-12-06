/**
 * MicrophoneGate — a mute RELEASES the microphone; an unmute captures it again.
 *
 * WHY. A mute that only sets `track.enabled = false` leaves the capture open: the
 * OS privacy indicator (Android's green dot, iOS's orange one) stays lit while
 * the person believes nothing listens. So a mute takes the track off the RTP
 * sender (`replaceTrack(null)`: no renegotiation, the m-line and the transceiver
 * stay) and then frees the capture (`track.stop()` + `track.release()`, the
 * native half — see `releaseLocalStream.ts`). An unmute captures again with the
 * constraints the call started with and puts the new track on the SAME sender.
 *
 * ONE MECHANISM FOR BOTH CALL KINDS. `WebRTCManager` (1:1) and `SFUClient`
 * (Spaces) each own one gate and tell it where their stream and senders are
 * (`MicrophoneHost`); every mute entry — the button, CallKit's action, a
 * moderator's forced mute, being taken off the stage, the Space's join — reaches
 * it through `CallManager.toggleMute` / `setMuted`.
 *
 * CONCURRENCY. A tap is synchronous for the person and the capture is not (the
 * permission read, the native open: about half a second). So every intent bumps
 * an epoch and the work runs one step at a time on a chain, like the camera's
 * `cameraInFlight` / `videoIntentEpoch`:
 *  - a step whose epoch is no longer the latest does nothing (the newer intent
 *    follows it on the chain);
 *  - a capture that finishes after a newer intent, or after the call ended, is
 *    released and never attached (`CallMediaAfterEndError` is for the latter);
 *  - the chain is why there are never two live captures: the next step starts
 *    only when the previous one has settled.
 *
 * THE OS INDICATOR. Freeing the track leaves the audio
 * device module recording, so the indicator stays lit. The gate also tells the
 * native side to stop capturing (`microphoneCapture.ts`): after a mute has freed
 * the track, and BEFORE an unmute captures again, so the first words are heard.
 * `end()` gives it back when the call is over, so the next call and other apps
 * never inherit a stopped device module or an app-level input mute.
 *
 * A REFUSED UNMUTE KEEPS THE CALL MUTED, and says so: the error carries the
 * permission reason (`media_permission_denied`, `media: "microphone"`) the
 * "access needed" sheet answers, and the gate's own intent goes back to muted —
 * never an unmuted-but-dead state.
 */

import { mediaDevices, type MediaStream, type RTCRtpSender } from "react-native-webrtc";
import { logger } from "@/infrastructure/logger";
import { setMicrophoneCaptureEnabled } from "./microphoneCapture";
import { CallMediaAfterEndError, releaseLocalStream } from "./releaseLocalStream";

export interface MicrophoneHost {
  /** Which manager, for the log. */
  readonly engine: "webrtc" | "sfu";
  callId(): string | null;
  /** The call's local stream, or null before the first capture / after the leave. */
  stream(): MediaStream | null;
  /** The call is over: nothing may be captured or attached any more. */
  isOver(): boolean;
  /** Every RTP sender that carries the call's audio, over all of its connections. */
  audioSenders(): RTCRtpSender[];
  /** What the call's first capture asked for: the same is asked again. */
  constraints(): boolean | object;
  /** The microphone permission, throwing the actionable denial (`media_permission_denied`). */
  ensurePermission(): Promise<void>;
  /**
   * Whether a mute stops the audio device module (and so the OS indicator).
   * Android only: libwebrtc's `PeerConnection.setAudioRecording`. iOS has no
   * such API in the WebRTC build we ship, and Apple's app-level input mute
   * (`AVAudioApplication.setInputMuted`) left the orange indicator on under
   * WebRTC's voice-processing unit; releasing it there needs
   * our own audio device (iOS half, its own ticket).
   */
  readonly stopsDeviceModule: boolean;
  /**
   * The call starts with nothing captured, so the gate starts muted: a Space is
   * joined muted. Absent, the call's first capture is live (a 1:1 call).
   */
  readonly startsMuted?: boolean;
}

/**
 * Starts or stops the sender's send stream (`encodings[].active`), no
 * renegotiation. The parameters the native side answers with are the proof:
 * an encoding left otherwise is thrown, never assumed.
 */
async function setSending(sender: RTCRtpSender, active: boolean): Promise<void> {
  const params = sender.getParameters();
  if (params.encodings.length === 0) {
    throw new Error("the audio sender has no encoding to start or stop");
  }
  if (params.encodings.every(e => e.active === active)) return;
  for (const encoding of params.encodings) encoding.active = active;
  await sender.setParameters(params);
  if (!sender.getParameters().encodings.every(e => e.active === active)) {
    throw new Error(`the audio sender's stream was not ${active ? "started" : "stopped"}`);
  }
}

export class MicrophoneGate {
  private muted = false;
  /** What the native side was last told and accepted: the device may capture. */
  private captureOn = true;
  private epoch = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly host: MicrophoneHost) {
    this.muted = host.startsMuted === true;
  }

  /** What the person last asked for. */
  isMuted(): boolean {
    return this.muted;
  }

  /**
   * Say what the person wants and settle the microphone to it. Resolves when
   * this intent has been carried out, or was overtaken by a newer one. Rejects
   * when the microphone could not be taken off, or (unmute) not be captured; an
   * unmute that is refused leaves the intent muted.
   */
  setMuted(muted: boolean): Promise<void> {
    const epoch = ++this.epoch;
    this.muted = muted;
    const step = this.chain.then(() => this.settle(epoch));
    // The chain goes on after a failed step; the failure itself goes to the caller.
    this.chain = step.catch(() => undefined);
    return step;
  }

  /**
   * The call is over: the native capture is given back (a no-op when it was
   * never stopped). Every step still queued becomes a no-op. Rejects with the
   * native refusal; the caller says so, the next call is not left to guess.
   */
  end(): Promise<void> {
    this.epoch++;
    const step = this.chain.then(() => this.setCapture(true));
    this.chain = step.catch(() => undefined);
    return step;
  }

  private async settle(epoch: number): Promise<void> {
    if (epoch !== this.epoch || this.host.isOver()) return;
    if (this.muted) {
      await this.release();
      return;
    }
    try {
      await this.acquire(epoch);
    } catch (error) {
      if (error instanceof CallMediaAfterEndError) return;
      if (epoch !== this.epoch) {
        // A newer intent owns the state now; this refusal is not its answer.
        logger.info("call.mic_reacquire_superseded", {
          callId: this.host.callId(),
          engine: this.host.engine,
          cause: String(error),
        });
        return;
      }
      // Refused: nothing listens and the call says so. The capture an unmute
      // enabled goes back off; if that fails too it was logged by setCapture and
      // the refusal below stays the answer.
      this.muted = true;
      await this.setCapture(false).catch(() => undefined);
      throw error;
    }
  }

  private async release(): Promise<void> {
    const stream = this.host.stream();
    if (!stream) return;
    const tracks = stream.getAudioTracks();
    let senderFailure: unknown = null;
    let notTakenOff: Error | null = null;
    if (tracks.length > 0) {
      try {
        for (const sender of this.host.audioSenders()) {
          await sender.replaceTrack(null);
          // react-native-webrtc answers a native refusal of replaceTrack with a
          // quiet return and leaves the sender as it was: the sender's own track
          // is the answer.
          if ((sender as { track?: unknown }).track) {
            notTakenOff = new Error("the microphone's track was not taken off the sender");
          }
        }
      } catch (error) {
        senderFailure = error;
      }
      // The capture goes whatever the sender did: privacy first. A sender that
      // kept the stopped track sends silence, and the failure below is thrown.
      for (const track of tracks) {
        stream.removeTrack(track);
        track.stop();
        track.release();
      }
      logger.info("call.mic_released", {
        callId: this.host.callId(),
        engine: this.host.engine,
      });
    }
    // Every audio sender's send stream stops, whether or not a track was on it.
    // Taking the track off is not enough: libwebrtc feeds what the audio device
    // module records to every SENDING audio stream, track or none, and a sender
    // that never had a track (a Space's, or a muted reconnect's) was never muted
    // by it — on an iPhone, whose device module keeps recording in a call, the
    // person was heard while the screen said muted. A stopped stream sends
    // nothing. It also makes the unmute START the stream again, which is what
    // initialises the device module a mute stopped (AudioState::AddSendingStream
    // → InitRecording + StartRecording): a recording re-enabled under a stream
    // that never stopped recorded nothing (seen on a Pixel).
    if (!senderFailure) {
      try {
        for (const sender of this.host.audioSenders()) await setSending(sender, false);
      } catch (error) {
        senderFailure = error;
      }
    }
    // The device module stops too (the OS indicator), also when an overtaken
    // unmute had enabled it and captured nothing.
    let captureFailure: unknown = null;
    try {
      await this.setCapture(false);
    } catch (error) {
      captureFailure = error;
    }
    if (senderFailure) throw senderFailure;
    if (notTakenOff) throw notTakenOff;
    if (captureFailure) throw captureFailure;
  }

  /** Tell the native side once per change; a rejection is logged and thrown. */
  private async setCapture(enabled: boolean): Promise<void> {
    if (!this.host.stopsDeviceModule || this.captureOn === enabled) return;
    try {
      const { applied, platform } = await setMicrophoneCaptureEnabled(enabled);
      this.captureOn = enabled;
      logger.info("call.mic_capture", {
        callId: this.host.callId(),
        engine: this.host.engine,
        enabled,
        platform,
        applied,
      });
    } catch (error) {
      logger.warn("call.mic_capture_failed", {
        callId: this.host.callId(),
        engine: this.host.engine,
        enabled,
        cause: String(error),
      });
      throw error;
    }
  }

  private async acquire(epoch: number): Promise<void> {
    const startedAt = Date.now();
    const stream = this.host.stream();
    if (!stream) return;
    if (stream.getAudioTracks().some(t => (t as { readyState?: string }).readyState === "live")) {
      return;
    }
    await this.host.ensurePermission();
    if (this.overtaken(epoch, stream)) return;
    // Before the capture is asked for, so the first words are heard.
    await this.setCapture(true);
    if (this.overtaken(epoch, stream)) return;

    let capture: MediaStream;
    try {
      capture = (await mediaDevices.getUserMedia({
        audio: this.host.constraints(),
        video: false,
      } as never)) as MediaStream;
    } catch (error) {
      // The permission was read first, so a refusal here is the OS taking it
      // back between the read and the capture (or another app holding the mic).
      const e = error as Error & { name?: string; reason?: string; media?: string };
      if (!e.reason && (e.name === "SecurityError" || /permission denied/i.test(e.message ?? ""))) {
        e.reason = "media_permission_denied";
        e.media = "microphone";
      }
      logger.warn("call.mic_reacquire_refused", {
        callId: this.host.callId(),
        engine: this.host.engine,
        reason: e.reason ?? null,
        name: e.name ?? null,
      });
      throw e;
    }

    const track = capture.getAudioTracks()[0];
    if (!track) {
      releaseLocalStream(capture, `${this.host.engine}.mic.no_track`);
      throw new Error("Microphone produced no audio track");
    }
    if (this.overtaken(epoch, stream)) {
      // A newer intent (or the end of the call) came while the capture was
      // being granted: it is released, never attached.
      releaseLocalStream(capture, `${this.host.engine}.mic.late_capture`);
      if (this.host.isOver()) throw new CallMediaAfterEndError();
      return;
    }

    stream.addTrack(track);
    try {
      const senders = this.host.audioSenders();
      if (senders.length === 0) {
        throw new Error("the call has no audio sender to put the microphone on");
      }
      for (const sender of senders) {
        await sender.replaceTrack(track);
        if ((sender as { track?: { id?: string } }).track?.id !== (track as { id?: string }).id) {
          throw new Error("the microphone's track was not put on the sender");
        }
        // After the track: the stream starts with its source (a mute, or a
        // sender added without a track, left it stopped), and its start is what
        // initialises and starts the device module the mute stopped.
        await setSending(sender, true);
      }
    } catch (error) {
      stream.removeTrack(track);
      releaseLocalStream(capture, `${this.host.engine}.mic.attach_failed`);
      throw error;
    }
    // The track lives on the call's stream; the wrapper getUserMedia handed back
    // has served its purpose (WebRTCManager.addVideoTrack).
    capture.release(false);
    logger.info("call.mic_reacquired", {
      callId: this.host.callId(),
      engine: this.host.engine,
      ms: Date.now() - startedAt,
    });
  }

  private overtaken(epoch: number, stream: MediaStream): boolean {
    return epoch !== this.epoch || this.host.isOver() || this.host.stream() !== stream;
  }
}
