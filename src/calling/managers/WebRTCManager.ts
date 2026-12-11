/**
 * WebRTC Manager
 * Manages WebRTC peer connections for voice and video calls
 */

import {
  VideoQualityProbe,
  type DegradationPreferenceReading,
} from "@/calling/media/videoQualityProbe";
import {
  ONE_TO_ONE_VIDEO_BUDGET,
  captureConstraintsOf,
  withVideoSenderPolicy,
  type VideoSendBudget,
  type VideoSendParameters,
} from "@/calling/media/videoSenderPolicy";
import { withVideoStartBitrate } from "@/calling/media/sdpStartBitrate";
import { resizeCamera, type ResizableTrack } from "@/calling/media/meshCapture";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";
import { AudioFlowProbe } from "@/calling/media/audioFlowProbe";
import { obtain, type PermissionKind } from "@/infrastructure/permissions";
import { ICE_GATHERING_CAP_MS } from "./constants";
import { redactTurnUrls } from "@/shared/redactTurnUrl";
import { CallMediaAfterEndError, releaseLocalStream } from "../media/releaseLocalStream";
import { MicrophoneGate } from "../media/microphoneGate";
import { EventEmitter } from "@/shared/EventEmitter";
import {
  MediaStream,
  RTCPeerConnection,
  RTCRtpSender,
  RTCSessionDescription,
  RTCIceCandidate,
  mediaDevices,
} from "react-native-webrtc";
import type {
  WebRTCConfig,
  MediaConstraints,
  ParticipantConnectionState,
} from "../types/CallTypes";

// =============================================================================
// Media permissions
// =============================================================================

/**
 * Obtain a media permission for a call and throw an ACTIONABLE error on denial.
 *
 * `getUserMedia` rejects with an opaque `SecurityError: Permission denied` when
 * the OS permission was ever declined — a dead-end the user can't recover from
 * in-app. This gate goes through the permissions module: it reads the
 * status first, asks only for what was never asked (an Android request always
 * goes through the foreground Activity, which a call answered from the
 * notification does not have yet), and tags the failure
 * (`reason="media_permission_denied"`, `media="microphone"|"camera"`) so the
 * call UI can show the module's "Open Settings" sheet.
 *
 * Call it BEFORE any outward-facing call side effect: the outgoing path runs
 * it before the `call.start` ring trigger so the callee is never rung while
 * the caller stares at (or denies) the permission dialog.
 */
async function ensureMediaPermission(
  kind: Extract<PermissionKind, "microphone" | "camera">,
): Promise<void> {
  const result = await obtain(kind);
  if (result.state === "granted") return;
  const err = new Error(
    `${kind === "camera" ? "Camera" : "Microphone"} permission denied`,
  ) as Error & {
    reason?: string;
    media?: string;
  };
  err.reason = "media_permission_denied";
  err.media = kind;
  throw err;
}

/**
 * The single media-permission gate for a 1:1 call of the given type: mic always,
 * camera only for video calls. Run it BEFORE any outward-facing call side
 * effect (the ring trigger on the caller, the accept transition on the
 * callee) so the peer is never ringing/waiting while this user sits on — or
 * denies — an OS permission dialog.
 *
 * A Space has no type that needs the camera at join: it asks the microphone
 * (`ensureMicrophonePermission`) and the camera only when the person turns it
 * on (`ensureCameraPermission`).
 */
export async function ensureMediaPermissions(callType: string): Promise<void> {
  await ensureMicrophonePermission();
  if (callType === "VIDEO") {
    await ensureCameraPermission();
  }
}

/** The microphone, with the actionable denial of `ensureMediaPermission`. */
export function ensureMicrophonePermission(): Promise<void> {
  return ensureMediaPermission("microphone");
}

/** The camera, with the actionable denial of `ensureMediaPermission`. */
export function ensureCameraPermission(): Promise<void> {
  return ensureMediaPermission("camera");
}

// =============================================================================
// Types
// =============================================================================

interface PeerConnectionState {
  peerId: string;
  connection: RTCPeerConnection;
  connectionState: string;
  iceConnectionState: string;
  iceGatheringState: string;
  localStream?: MediaStream;
  remoteStream?: MediaStream;
  dataChannel?: RTCDataChannel;
  // Perfect-negotiation state (MDN pattern). `polite` is deterministic: the
  // original CALLEE is polite, the caller impolite — zero extra signaling to
  // agree roles. The polite peer rolls back its own in-flight offer on glare;
  // the impolite peer ignores the colliding remote offer.
  polite: boolean;
  /**
   * This side's first description of the pair will be an ANSWER (a mesh pair
   * this phone answers). Its audio sender then comes from the
   * offer's audio section (`openOfferedAudio`), never from a transceiver of its
   * own added before the offer.
   */
  answersFirstOffer: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  /**
   * A video sender had no encodings yet when the policy came (a camera added before its
   * negotiation finished): the policy is written when the pair is next "stable".
   */
  videoPolicyOwed?: boolean;
}

/** Why an ICE restart is asked for: the connection dropped, or its quality is poor. */
export type IceRestartReason = "drop" | "quality";

// Connection quality levels
type ConnectionQuality = "excellent" | "good" | "fair" | "poor";

interface ConnectionStats {
  packetLoss: number;
  rtt: number;
  jitter: number;
  bitrate: number;
  quality: ConnectionQuality;
}

// =============================================================================
// WebRTC Manager Class
// =============================================================================

export class WebRTCManager extends EventEmitter {
  private peers: Map<string, PeerConnectionState> = new Map();
  private localStream: MediaStream | null = null;
  // True when a VIDEO call started its local media as AUDIO-ONLY because the
  // app was backgrounded (iOS/Android block camera capture in the background —
  // a track acquired there is "live" but emits black frames and is never
  // restarted on foreground). CallManager's AppState→active handler clears this
  // by running addVideoTrack() (camera acquire + renegotiation) once foregrounded.
  private videoDeferred = false;
  private config: WebRTCConfig;
  private isInitialized = false;
  /**
   * Set by cleanup() and never unset: one manager serves one call. Capture
   * that completes after it must be released, not adopted — getUserMedia can
   * outlive the call it was asked for (the permission dialog, a slow camera),
   * and the stream it hands back after the end would hold the mic or camera
   * with nothing left to release it.
   */
  private disposed = false;
  /**
   * What each video sender may spend and what the camera captures: the 1:1
   * call's, until a mesh call sets its own for the number of connections it
   * holds (`applySendBudget`).
   */
  private budget: VideoSendBudget = ONE_TO_ONE_VIDEO_BUDGET;
  /** What the call's first capture asked the microphone for: an unmute asks the same. */
  private audioConstraints: boolean | object = true;
  /**
   * A mute frees the microphone and an unmute captures it again:
   * the OS privacy indicator is out while nothing listens.
   */
  private readonly mic = new MicrophoneGate({
    engine: "webrtc",
    stopsDeviceModule: Platform.OS === "android",
    callId: () => this.callId,
    stream: () => this.localStream,
    isOver: () => this.disposed,
    audioSenders: () => this.audioSenders(),
    constraints: () => this.audioConstraints,
    ensurePermission: () => ensureMicrophonePermission(),
  });

  // Quality monitoring
  private qualityMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private peerStats: Map<string, ConnectionStats> = new Map();
  private iceRestartAttempts: Map<string, number> = new Map();
  private readonly MAX_ICE_RESTART_ATTEMPTS = 3;
  /**
   * Restarts poor quality asks for, kept apart from the budget above. That
   * budget is for one outage and is given back when the connection comes back;
   * a quality restart happens while it is up, so it was never given back, and
   * three of them left none for the first real drop. Their own limit instead:
   * a few per call, well apart — loss is measured over the whole call, so a
   * call back from an outage reads "poor" for minutes after it.
   */
  private qualityRestarts = new Map<string, { count: number; lastAt: number }>();
  private readonly MAX_QUALITY_RESTARTS = 3;
  private readonly QUALITY_RESTART_COOLDOWN_MS = 60_000;
  private readonly QUALITY_MONITOR_INTERVAL = 2000; // 2 seconds

  /** One per peer: what the video actually was, logged. */
  private readonly videoProbes = new Map<string, VideoQualityProbe>();
  private readonly audioProbes = new Map<string, AudioFlowProbe>();

  constructor(
    config: WebRTCConfig,
    /** The call this connection carries — only to label the quality log. */
    private readonly callId: string | null = null,
  ) {
    super();
    this.config = config;
  }

  // ===========================================================================
  // Initialization
  // ===========================================================================

  /**
   * Initialize local media stream
   */
  async initializeLocalMedia(constraints: MediaConstraints): Promise<MediaStream> {
    // Media permission backstop — the primary gates run EARLIER in the call
    // flow (P2PCallHandler.runOutgoingSetup before the ring trigger;
    // acceptCall / GroupCallHandler before their transitions) so the peer is
    // never waiting while this user sits on an OS permission dialog. This
    // re-check covers any other entry into local media. Throw-only: the
    // call-flow catch emits call:error exactly once.
    if ((constraints as { audio?: unknown }).audio) {
      await ensureMediaPermission("microphone");
    }
    if ((constraints as { video?: unknown }).video) {
      await ensureMediaPermission("camera");
    }
    try {
      console.log(
        "[WebRTCManager] Requesting media with constraints:",
        JSON.stringify(constraints),
      );
      const stream = (await mediaDevices.getUserMedia(constraints as any)) as MediaStream;
      this.refuseIfDisposed(stream, "webrtc.initializeLocalMedia.after_cleanup");
      this.localStream = stream;
      this.audioConstraints = (constraints as { audio?: boolean | object }).audio ?? true;
      this.isInitialized = true;
      // Muted before the capture existed (the intent is the gate's): the
      // capture the call just made is freed again.
      if (this.mic.isMuted()) await this.mic.setMuted(true);

      const audioTracks = this.localStream.getAudioTracks();
      const videoTracks = this.localStream.getVideoTracks();

      console.log("[WebRTCManager] Local media initialized:", {
        audioTracks: audioTracks.length,
        videoTracks: videoTracks.length,
      });

      // Log track details
      audioTracks.forEach((track: any, i: number) => {
        console.log(
          `[WebRTCManager] Audio track ${i}: enabled=${track.enabled}, readyState=${track.readyState}`,
        );
      });
      videoTracks.forEach((track: any, i: number) => {
        console.log(
          `[WebRTCManager] Video track ${i}: enabled=${track.enabled}, readyState=${track.readyState}`,
        );
      });

      return this.localStream;
    } catch (error) {
      // The call ended first; the capture was released. Nothing failed.
      if (error instanceof CallMediaAfterEndError) throw error;
      console.error("[WebRTCManager] Failed to initialize local media:", error);
      const e = error as Error & { name?: string; reason?: string; media?: string };
      // Mic is pre-checked above, so a permission rejection HERE is the camera
      // (video calls). Tag it actionably instead of leaking the raw SecurityError.
      if (!e.reason && (e.name === "SecurityError" || /permission denied/i.test(e.message ?? ""))) {
        e.reason = "media_permission_denied";
        e.media = (constraints as { video?: unknown }).video ? "camera" : "microphone";
      }
      // Throw-only: the call-flow caller (runOutgoingSetup / acceptCall catch)
      // emits call:error exactly once. Emitting here TOO produced a double
      // call:error per failure (deduped at the Alert, but noisy + fragile).
      throw e;
    }
  }

  /** Mark this video call as having deferred its camera (started audio-only). */
  markVideoDeferred(): void {
    this.videoDeferred = true;
  }

  /** The user chose camera-off before the deferred camera started: nothing is left to resume. */
  clearVideoDeferral(): void {
    this.videoDeferred = false;
  }

  /** True once the local media exists: a camera track can only be added to it. */
  hasLocalMedia(): boolean {
    return this.localStream !== null;
  }

  /** True iff the camera was deferred (audio-only) and not yet acquired. */
  isVideoDeferred(): boolean {
    return this.videoDeferred;
  }

  /**
   * Get local media stream
   */
  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  /**
   * Update WebRTC configuration (e.g., new TURN credentials)
   */
  updateConfig(config: Partial<WebRTCConfig>): void {
    this.config = { ...this.config, ...config };
  }

  // ===========================================================================
  // Peer Connection Management
  // ===========================================================================

  /**
   * Create a new peer connection
   */
  async createPeerConnection(
    peerId: string,
    opts?: { polite?: boolean; answersFirstOffer?: boolean },
  ): Promise<RTCPeerConnection> {
    // Check if peer already exists
    if (this.peers.has(peerId)) {
      console.warn(`[WebRTCManager] Peer ${peerId} already exists, returning existing connection`);
      return this.peers.get(peerId)!.connection;
    }

    try {
      // The config, MINUS the parts that are the secret and the server.
      //
      // This used to print `this.config` whole, which put a live TURN
      // credential — valid for the full 24h ttl — into the log on every single
      // call, next to the username and all four server hostnames. Anyone
      // holding it relays through our infrastructure until it expires.
      //
      // Only console today, and babel strips console from release bundles, so
      // it never reached a user's device. That is not the reason to leave it:
      // the day someone routes this line through `logger` to see it in a
      // support bundle — an entirely reasonable thing to want — the credential
      // lands in a buffer that survives release. And on every dev device it
      // already passes through Console.app and logcat as it is.
      //
      // What is left is what the line is actually read for: which rungs were
      // offered, and the policy that decides whether a direct path is even
      // allowed.
      console.log(`[WebRTCManager] Creating PeerConnection with config:`, {
        rungs: this.config.iceServers?.flatMap(s =>
          redactTurnUrls(Array.isArray(s.urls) ? s.urls : [s.urls]),
        ),
        iceTransportPolicy: this.config.iceTransportPolicy,
        bundlePolicy: this.config.bundlePolicy,
        rtcpMuxPolicy: this.config.rtcpMuxPolicy,
      });
      const connection = new RTCPeerConnection(this.config as any);

      const peerState: PeerConnectionState = {
        peerId,
        connection,
        connectionState: "new",
        iceConnectionState: "new",
        iceGatheringState: "new",
        polite: opts?.polite ?? false,
        answersFirstOffer: opts?.answersFirstOffer ?? false,
        makingOffer: false,
        ignoreOffer: false,
        isSettingRemoteAnswerPending: false,
      };

      // Setup event handlers
      this.setupPeerConnectionHandlers(peerState);

      // Add local tracks to the connection
      if (this.localStream) {
        const tracks = this.localStream.getTracks();
        console.log(
          `[WebRTCManager] Adding ${tracks.length} local tracks to peer connection for ${peerId}`,
        );
        tracks.forEach((track: any) => {
          console.log(
            `[WebRTCManager] Adding local track: ${track.kind}, enabled: ${track.enabled}`,
          );
          connection.addTrack(track, this.localStream!);
        });
        // A call that is muted has no microphone track to add, and the connection
        // still needs the audio sender the unmute puts the new track on.
        //
        // Not on a connection whose first description is an answer: a remote
        // offer's audio section is matched only to a transceiver made by
        // addTrack (JSEP), so one added here stays unmatched. The answer then
        // refused to send audio, the unmute put the microphone on the unmatched
        // transceiver (heard by nobody), and every stable state fired
        // negotiationneeded for it again — the renegotiation loop of a muted
        // party answering a newcomer. Such a connection
        // takes the offer's own audio section as its sender (`openOfferedAudio`).
        if (
          this.localStream.getAudioTracks().length === 0 &&
          this.mic.isMuted() &&
          !peerState.answersFirstOffer
        ) {
          connection.addTransceiver("audio", {
            direction: "sendrecv",
            streams: [this.localStream],
          } as never);
        }
        peerState.localStream = this.localStream;
      } else {
        console.warn(`[WebRTCManager] No local stream when creating peer connection for ${peerId}`);
      }

      this.peers.set(peerId, peerState);

      console.log(`[WebRTCManager] Created peer connection for ${peerId}`);
      return connection;
    } catch (error) {
      console.error(`[WebRTCManager] Failed to create peer connection for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      throw error;
    }
  }

  /**
   * Get an existing peer connection
   */
  getPeerConnection(peerId: string): RTCPeerConnection | undefined {
    return this.peers.get(peerId)?.connection;
  }

  /**
   * Get peer state
   */
  getPeerState(peerId: string): PeerConnectionState | undefined {
    return this.peers.get(peerId);
  }

  /**
   * Get all peer IDs
   */
  getPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  /**
   * Close a peer connection
   */
  closePeerConnection(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) {
      console.warn(`[WebRTCManager] No peer found with ID ${peerId}`);
      return;
    }

    try {
      // Close data channel if exists
      if (peer.dataChannel) {
        peer.dataChannel.close();
      }

      // Stop remote stream tracks. These stay on `stop()` deliberately: remote
      // media is owned by the peer connection and dies with it, and
      // MediaStreamTrack.release() early-returns on remote tracks anyway
      // (`if (this.remote) return`). The stop is only to flip the JS-visible
      // readyState for any view still holding one.
      if (peer.remoteStream) {
        peer.remoteStream.getTracks().forEach(track => track.stop());
      }

      // Close the connection
      peer.connection.close();

      this.peers.delete(peerId);
      console.log(`[WebRTCManager] Closed peer connection for ${peerId}`);
    } catch (error) {
      console.error(`[WebRTCManager] Error closing peer connection for ${peerId}:`, error);
    }
  }

  /**
   * Close all peer connections
   */
  closeAllConnections(): void {
    for (const peerId of this.peers.keys()) {
      this.closePeerConnection(peerId);
    }
  }

  // ===========================================================================
  // SDP Negotiation
  // ===========================================================================

  /**
   * Wait until ICE gathering completes on a connection, bounded by `capMs`.
   *
   * Vanilla-ICE leg of the offer path: with iceTransportPolicy:relay there is
   * exactly ONE candidate per m-line section and gathering completes in
   * ~0.3-1.5s (measured on devnet), so waiting is cheap. Resolves (never
   * rejects) on cap expiry — a TURN outage must surface as the existing ICE
   * failure path, not as an offer that never leaves the device.
   */
  private waitForIceGatheringComplete(connection: RTCPeerConnection, capMs: number): Promise<void> {
    const conn = connection as RTCPeerConnection & {
      addEventListener(type: string, listener: () => void): void;
      removeEventListener(type: string, listener: () => void): void;
    };
    if (conn.iceGatheringState === "complete") return Promise.resolve();
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        conn.removeEventListener("icegatheringstatechange", onChange);
        resolve();
      };
      const onChange = () => {
        if (conn.iceGatheringState === "complete") finish();
      };
      const timer = setTimeout(finish, capMs);
      conn.addEventListener("icegatheringstatechange", onChange);
    });
  }

  /**
   * Create an SDP offer — VANILLA ICE: returns the local description AFTER
   * ICE gathering completes (3s cap), so the relay candidates are embedded
   * in the SDP itself.
   *
   * WHY ("answered but caller still ringing"): the initial offer
   * rides the invite over EPHEMERAL pubsub. Trickled call.ice_candidate
   * frames sent before the callee can open them (push wake → answer → the
   * invite's session takes seconds on a locked device) are lost
   * forever — and with relay-only there is one candidate per side, so losing
   * it guarantees a dead first ICE attempt (15s) until the restart re-offers.
   * Embedding candidates in the offer means every invite RETRANSMIT
   * re-carries them — zero loss regardless of how late the callee subscribes.
   * Trickle stays active as a supplement for post-cap candidates. The ANSWER
   * stays trickle by design: the caller holds its call-signal inbox for the
   * life of its CallSignaling and the session before it sends
   * the invite, so callee→caller candidate frames cannot be lost.
   */
  async createOffer(peerId: string): Promise<RTCSessionDescriptionInit> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      throw new Error(`No peer connection found for ${peerId}`);
    }

    try {
      // No offerToReceive* overrides: m-lines derive from the tracks we
      // actually added (addTrack). A VOICE call's offer therefore carries an
      // audio m-line ONLY — the same as a SIP audio-only INVITE —
      // instead of advertising a video section it will never
      // feed. Video calls add both tracks → both m-lines. A later
      // audio→video upgrade adds the video m-line via renegotiation
      // (perfect negotiation, CallManager.enableVideo).
      const offer = withStartBitrate(await peer.connection.createOffer({}), this.budget);

      await peer.connection.setLocalDescription(offer);
      await this.waitForIceGatheringComplete(peer.connection, ICE_GATHERING_CAP_MS);

      const local = plainDescription(peer.connection.localDescription ?? offer);
      // THE observable TURN-allocation health signal on this platform:
      // react-native-webrtc never dispatches icecandidateerror, so a failed
      // relay allocation is otherwise indistinguishable from success. With
      // relay-only, a post-gathering offer with zero a=candidate lines means
      // no relay bound (a known platform incident class) — log it loudly.
      if (typeof local.sdp === "string" && !local.sdp.includes("a=candidate:")) {
        console.warn(
          `[WebRTCManager] Offer for ${peerId} has ZERO ICE candidates after gathering wait — TURN allocation failing`,
        );
      }

      console.log(`[WebRTCManager] Created offer for ${peerId}`);
      return local;
    } catch (error) {
      console.error(`[WebRTCManager] Failed to create offer for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      throw error;
    }
  }

  /**
   * Create an SDP answer
   */
  async createAnswer(peerId: string): Promise<RTCSessionDescriptionInit> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      throw new Error(`No peer connection found for ${peerId}`);
    }

    try {
      const answer = withStartBitrate(await peer.connection.createAnswer(), this.budget);
      await peer.connection.setLocalDescription(answer);

      console.log(`[WebRTCManager] Created answer for ${peerId}`);
      return answer;
    } catch (error) {
      console.error(`[WebRTCManager] Failed to create answer for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      throw error;
    }
  }

  /**
   * Set remote SDP description (offer or answer)
   */
  async setRemoteDescription(
    peerId: string,
    description: RTCSessionDescriptionInit,
  ): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      throw new Error(`No peer connection found for ${peerId}`);
    }

    try {
      await peer.connection.setRemoteDescription(new RTCSessionDescription(description as any));

      console.log(`[WebRTCManager] Set remote description for ${peerId}:`, description.type);
    } catch (error) {
      console.error(`[WebRTCManager] Failed to set remote description for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      throw error;
    }
  }

  // ===========================================================================
  // Perfect negotiation (MDN pattern) — mid-call renegotiation channel
  // ===========================================================================
  //
  // The INITIAL offer/answer ride the invite/accept envelopes (push-friendly,
  // deferred-answer aware) and do NOT use these methods. Everything after —
  // audio→video upgrade (addVideoTrack → onnegotiationneeded), ICE restarts,
  // future track changes — flows through this one glare-safe channel via the
  // signaling "offer"/"answer" messages.

  /**
   * Produce a renegotiation offer, glare-safe. Wraps the offer in the
   * `makingOffer` flag so a colliding remote offer is detected by
   * `handleRemoteOffer`. Returns the local description to send via signaling.
   */
  async renegotiate(
    peerId: string,
    opts?: { iceRestart?: boolean },
  ): Promise<RTCSessionDescriptionInit | null> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      console.warn(`[WebRTCManager] renegotiate: no peer for ${peerId}`);
      return null;
    }
    peer.makingOffer = true;
    try {
      const offer = withStartBitrate(
        await peer.connection.createOffer(opts?.iceRestart ? { iceRestart: true } : {}),
        this.budget,
      );
      await peer.connection.setLocalDescription(offer);
      if (opts?.iceRestart) {
        // ICE-restart offers are RECOVERY: embed the fresh relay candidates
        // (vanilla ICE, same rationale as createOffer) so the retry cannot
        // lose its candidate the way the first attempt may have. Ordinary
        // renegotiations (video upgrade) stay trickle — both peers are
        // connected + subscribed, and the upgrade should not pay the wait.
        await this.waitForIceGatheringComplete(peer.connection, ICE_GATHERING_CAP_MS);
        // Glare guard for the wait window: on SIMULTANEOUS restarts the
        // polite peer's handleRemoteOffer can roll back our in-flight offer
        // and set the ANSWER while we sat gathering — localDescription is
        // then no longer our offer, and shipping it in an offer envelope
        // violates the protocol. Yield with null (same contract as the
        // setLocalDescription-throw glare path): the impolite side's restart
        // proceeds and reconnects both ends.
        const desc = peer.connection.localDescription;
        if (peer.connection.signalingState !== "have-local-offer" || desc?.type !== "offer") {
          console.log(
            `[WebRTCManager] Restart offer superseded by glare during gathering wait for ${peerId} — yielding`,
          );
          return null;
        }
      }
      console.log(
        `[WebRTCManager] Renegotiation offer created for ${peerId}` +
          (opts?.iceRestart ? " (ICE restart)" : ""),
      );
      return plainDescription(peer.connection.localDescription ?? offer);
    } catch (error) {
      console.error(`[WebRTCManager] renegotiate failed for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      return null;
    } finally {
      peer.makingOffer = false;
    }
  }

  /**
   * Handle a remote renegotiation OFFER with glare handling. Returns the
   * answer to send back, or null when the offer was ignored (impolite peer
   * during a collision — the remote, polite, side will roll back and accept
   * OUR in-flight offer instead).
   */
  async handleRemoteOffer(
    peerId: string,
    offer: RTCSessionDescriptionInit,
  ): Promise<RTCSessionDescriptionInit | null> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      console.warn(`[WebRTCManager] handleRemoteOffer: no peer for ${peerId}`);
      return null;
    }

    // Canonical MDN predicate: an offer is acceptable when we're not mid-offer
    // AND (stable OR we're merely applying the peer's ANSWER right now —
    // `isSettingRemoteAnswerPending` — which is not a real collision; without
    // that allowance a legitimate follow-on offer arriving during the answer
    // apply was misclassified and dropped/wedged).
    const readyForOffer =
      !peer.makingOffer &&
      (peer.connection.signalingState === "stable" || peer.isSettingRemoteAnswerPending);
    const collision = !readyForOffer;
    peer.ignoreOffer = !peer.polite && collision;
    if (peer.ignoreOffer) {
      console.log(`[WebRTCManager] Glare: impolite peer ignoring colliding offer from ${peerId}`);
      return null;
    }

    try {
      if (collision && peer.connection.signalingState !== "stable") {
        // Polite peer with a LOCAL offer in flight: roll it back, then accept
        // theirs. Explicit rollback (supported by react-native-webrtc) — the
        // spec's implicit-rollback shorthand isn't guaranteed across RN
        // versions. Rollback is INVALID in "stable" (throws) — in the
        // makingOffer-but-still-stable window (their offer raced our
        // createOffer's native round-trip) we just accept theirs; our
        // in-flight setLocalDescription then fails inside renegotiate(),
        // whose catch returns null → no offer sent — the correct polite
        // outcome.
        await peer.connection.setLocalDescription({ type: "rollback" } as never);
        console.log(`[WebRTCManager] Glare: polite peer rolled back for ${peerId}`);
      }
      await peer.connection.setRemoteDescription(new RTCSessionDescription(offer as any));
      if (peer.answersFirstOffer) this.openOfferedAudio(peer);
      const answer = withStartBitrate(await peer.connection.createAnswer(), this.budget);
      await peer.connection.setLocalDescription(answer);
      console.log(`[WebRTCManager] Renegotiation answer created for ${peerId}`);
      return plainDescription(peer.connection.localDescription ?? answer);
    } catch (error) {
      console.error(`[WebRTCManager] handleRemoteOffer failed for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      throw error;
    }
  }

  /**
   * Take back the offer exchange this side is in the middle of — its own offer
   * not answered, or a remote offer it has not answered — so the pair is at rest
   * ("stable") and a fresh offer can be made (a mesh pair's recovery after a
   * failed step, `MeshCallHandler.recover`). At rest already: nothing to do.
   */
  async rollbackNegotiation(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) throw new Error(`No peer connection found for ${peerId}`);
    const state = peer.connection.signalingState;
    if (state === "stable") return;
    await peer.connection.setLocalDescription({ type: "rollback" } as never);
    logger.info("call.negotiation_rolled_back", { from: state });
  }

  /**
   * A muted phone answering an offer has no microphone track, so the offer's
   * audio section got a transceiver that only receives. It is opened to send
   * before the answer is made: the answer then carries this side's audio
   * sender, and the unmute's new track (`MicrophoneGate`, over `audioSenders`)
   * reaches the peer with no renegotiation. A live microphone's addTrack
   * transceiver was matched to the section already and is left alone.
   */
  private openOfferedAudio(peer: PeerConnectionState): void {
    if (!this.mic.isMuted() || (this.localStream?.getAudioTracks().length ?? 0) > 0) return;
    for (const t of peer.connection.getTransceivers()) {
      if (t.stopped || t.mid === null || t.receiver?.track?.kind !== "audio") continue;
      if (t.direction === "recvonly") t.direction = "sendrecv";
      else if (t.direction === "inactive") t.direction = "sendonly";
    }
  }

  /** The kinds this side sends to `peerId`: every sender with a track. */
  sendingKinds(peerId: string): Array<"audio" | "video"> {
    const peer = this.peers.get(peerId);
    if (!peer) return [];
    const kinds = new Set<"audio" | "video">();
    for (const t of peer.connection.getTransceivers()) {
      if (t.stopped) continue;
      // A muted microphone has no track on its sender and is still sent: the
      // direction is the fact for audio.
      if (
        t.receiver?.track?.kind === "audio" &&
        (t.direction === "sendrecv" || t.direction === "sendonly")
      ) {
        kinds.add("audio");
        continue;
      }
      const kind = t.sender?.track?.kind;
      if (kind === "audio" || kind === "video") kinds.add(kind);
    }
    return [...kinds];
  }

  /**
   * Make this side's next offer let the peer SEND each of `kinds` — the peer
   * asked for it (`call.renegotiate`). A transceiver of that kind that only
   * sends is opened to receive; with none, one that only receives is added,
   * which the peer's own track is matched to when it applies the offer (JSEP:
   * an m-section is associated with a transceiver added by addTrack).
   *
   * True when it changed a transceiver: the connection then fires
   * `negotiationneeded` itself, and that is what makes the offer.
   */
  ensureReceiving(peerId: string, kinds: readonly ("audio" | "video")[]): boolean {
    const peer = this.peers.get(peerId);
    if (!peer) return false;
    let changed = false;
    for (const kind of kinds) {
      const live = peer.connection
        .getTransceivers()
        .filter(t => !t.stopped && t.receiver?.track?.kind === kind);
      if (live.some(t => t.direction === "sendrecv" || t.direction === "recvonly")) continue;
      changed = true;
      const sendOnly = live.find(t => t.direction === "sendonly");
      if (sendOnly) sendOnly.direction = "sendrecv";
      else {
        const inactive = live.find(t => t.direction === "inactive");
        if (inactive) inactive.direction = "recvonly";
        else peer.connection.addTransceiver(kind, { direction: "recvonly" });
      }
    }
    return changed;
  }

  /**
   * Handle a remote renegotiation ANSWER. Returns false when the answer
   * belongs to an offer we abandoned (glare) and was safely dropped.
   */
  async handleRemoteAnswer(peerId: string, answer: RTCSessionDescriptionInit): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      console.warn(`[WebRTCManager] handleRemoteAnswer: no peer for ${peerId}`);
      return false;
    }
    // An answer is only valid in have-local-offer; anything else means our
    // offer was rolled back / superseded during glare — drop it.
    if (peer.connection.signalingState !== "have-local-offer") {
      console.log(
        `[WebRTCManager] Dropping stale renegotiation answer from ${peerId} (state=${peer.connection.signalingState})`,
      );
      return false;
    }
    peer.isSettingRemoteAnswerPending = true;
    try {
      await peer.connection.setRemoteDescription(new RTCSessionDescription(answer as any));
      console.log(`[WebRTCManager] Applied renegotiation answer from ${peerId}`);
      return true;
    } catch (error) {
      console.error(`[WebRTCManager] handleRemoteAnswer failed for ${peerId}:`, error);
      this.emit("error", { peerId, error: error as Error });
      throw error;
    } finally {
      peer.isSettingRemoteAnswerPending = false;
    }
  }

  // ===========================================================================
  // Mid-call video upgrade + sender policy
  // ===========================================================================

  /** True when the local stream has a live video track. */
  hasLiveVideoTrack(): boolean {
    return (
      this.localStream
        ?.getVideoTracks()
        .some(t => (t as { readyState?: string }).readyState === "live") ?? false
    );
  }

  /**
   * Add a camera track mid-call (audio→video upgrade). Captures video,
   * attaches it to the local stream AND every peer connection — which fires
   * `onnegotiationneeded`, driving the perfect-negotiation offer. Camera
   * permission must already be granted (callers gate via
   * `ensureMediaPermission("camera")`); the getUserMedia backstop still applies.
   */
  async addVideoTrack(constraints?: MediaConstraints["video"]): Promise<MediaStream> {
    await ensureMediaPermission("camera");
    const videoStream = (await mediaDevices.getUserMedia({
      video: (constraints as never) ?? true,
      audio: false,
    } as never)) as MediaStream;
    this.refuseIfDisposed(videoStream, "webrtc.addVideoTrack.after_cleanup");
    const track = videoStream.getVideoTracks()[0];
    if (!track) {
      throw new Error("Camera produced no video track");
    }
    try {
      if (!this.localStream) {
        // The upgrade stream BECOMES the local stream — it is not a wrapper to
        // discard, so nothing is released here.
        this.localStream = videoStream;
      } else {
        // Evict ended/dead video tracks first — getVideoTracks()[0] otherwise
        // keeps resolving the dead track and even a remounted RTCView binds it.
        for (const old of this.localStream.getVideoTracks()) {
          if ((old as { readyState?: string }).readyState !== "live") {
            this.localStream.removeTrack(old as never);
          }
        }
        this.localStream.addTrack(track as never);
      }
      for (const peer of this.peers.values()) {
        peer.connection.addTrack(track as never, this.localStream as never);
        // The connection is already "connected" — no state transition will
        // re-fire the policy hook, so cap the new sender here.
        void this.applyVideoSenderPolicy(peer.peerId);
      }
      if (this.localStream !== videoStream) {
        // The upgrade succeeded and the track now lives on this.localStream, so
        // the wrapper stream getUserMedia handed back has served its purpose.
        // Release the WRAPPER ONLY (releaseTracks = false) so the native stream
        // object does not linger in WebRTCModule's localStreams registry for the
        // life of the process. Passing `true` here would free the
        // camera we just attached. Done AFTER the peer loop so the catch below
        // always finds the wrapper still holding the track.
        videoStream.release(false);
      }
    } catch (error) {
      // Don't leave the camera captured (indicator on) for a failed upgrade.
      // `track.stop()` alone only MUTES — releaseLocalStream is what actually
      // frees the capture session and drops the track from WebRTCModule's
      // registry.
      if (this.localStream === videoStream) {
        // The upgrade stream had just become the local stream — undo that first.
        this.localStream = null;
      } else {
        this.localStream?.removeTrack(track as never);
      }
      releaseLocalStream(videoStream, "webrtc.addVideoTrack.failed");
      throw error;
    }
    // The camera is now live + attached; the deferral (if any) is satisfied.
    this.videoDeferred = false;
    console.log("[WebRTCManager] Video track added (upgrade) — renegotiation will follow");
    return this.localStream;
  }

  /** Release a capture that finished after the call ended, and say so. */
  private refuseIfDisposed(stream: MediaStream, context: string): void {
    if (!this.disposed) return;
    releaseLocalStream(stream, context);
    throw new CallMediaAfterEndError();
  }

  /**
   * The 1:1 video sender's policy (`media/videoSenderPolicy.ts`): the
   * relay budget (`VIDEO_MAX_BITRATE_BPS`), the capture's 30 fps, no scale, and
   * "balanced". Set when the connection connects (again after a reconnect) and
   * when a camera is added mid-call: a new sender, or one a renegotiation may
   * have reset. Never from a stats sample: what is sent within the policy is
   * libwebrtc's own adaptation, the one controller.
   *
   * A refusal from the platform is not tolerated: it is logged as an error and
   * emitted as this manager's "error" (→ `call:error`), like every other media
   * failure here. It is not thrown: both callers are fire-and-forget
   * (`void`), so a throw would only be an unhandled rejection, and the emit
   * does not end the call (mid-call, `call:error` is logged by the overlay).
   */
  async applyVideoSenderPolicy(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    for (const sender of this.videoSenders(peer.connection)) {
      const params = sender.getParameters();
      // A sender gets its encodings from its negotiation, and setParameters may not change
      // how many there are: before that, the policy is owed to the next "stable" state.
      // MUTATION (written now): the platform refuses "1 encodings for a sender that has 0".
      if (!params.encodings?.length) {
        peer.videoPolicyOwed = true;
        continue;
      }
      try {
        await sender.setParameters(withVideoSenderPolicy(params, this.budget));
        console.log(
          `[WebRTCManager] Video sender policy for ${peerId}: ${this.budget.maxBitrateBps / 1000}kbps, ${this.budget.maxFramerate}fps, balanced`,
        );
      } catch (error) {
        logger.error("call.video_sender_policy_refused", {
          operation: "RTCRtpSender.setParameters",
          callId: this.callId,
          peerId,
          error: String(error),
        });
        this.emit("error", { peerId, error: error as Error });
      }
    }
  }

  /**
   * A mesh call's budget for the number of connections it now holds: set, then written to EVERY video sender, since each one's cap
   * depends on how many there are. A changed capture is applied to the live
   * camera track (`resizeCamera`: no new track, no renegotiation). Called
   * on every join and leave, never from a stats sample.
   */
  async applySendBudget(budget: VideoSendBudget): Promise<void> {
    const captureChanged = JSON.stringify(budget.capture) !== JSON.stringify(this.budget.capture);
    this.budget = budget;
    if (captureChanged) await this.applyCaptureToCamera();
    for (const peerId of [...this.peers.keys()]) await this.applyVideoSenderPolicy(peerId);
  }

  /** The budget in force: the 1:1 call's unless a mesh call set one. */
  sendBudget(): VideoSendBudget {
    return this.budget;
  }

  /** What a camera turned on now is asked for: the budget's capture. */
  captureConstraints(): ReturnType<typeof captureConstraintsOf> {
    return captureConstraintsOf(this.budget.capture);
  }

  /** The live camera track, resized to the budget's capture. A refusal is the call's error. */
  private async applyCaptureToCamera(): Promise<void> {
    const track = this.localStream?.getVideoTracks()[0] as ResizableTrack | undefined;
    if (!track) return;
    try {
      await resizeCamera(track, this.budget.capture);
    } catch (error) {
      logger.error("call.mesh_capture_refused", {
        operation: "resizeCamera",
        callId: this.callId,
        error: String(error),
      });
      this.emit("error", { peerId: null, error: error as Error });
    }
  }

  /**
   * The degradation preference the platform reports for this peer's camera
   * sender, read back for `call.video_stats` (the iOS bridge set it as
   * Disabled while JS read back "balanced"). A sender that reports none is
   * `value: null`, never a preference.
   */
  private readDegradationPreference(peerId: string): DegradationPreferenceReading {
    const peer = this.peers.get(peerId);
    const sender = peer ? this.videoSenders(peer.connection)[0] : undefined;
    if (!sender) return { kind: "no_video_sender" };
    return { kind: "read", value: sender.getParameters().degradationPreference ?? null };
  }

  /** The senders of `connection` that carry a camera track. */
  private videoSenders(connection: RTCPeerConnection): Array<{
    getParameters: () => VideoSendParameters;
    setParameters: (p: unknown) => Promise<void>;
  }> {
    return (
      connection as never as {
        getSenders: () => Array<{
          track: { kind: string } | null;
          getParameters: () => VideoSendParameters;
          setParameters: (p: unknown) => Promise<void>;
        }>;
      }
    )
      .getSenders()
      .filter(sender => sender.track?.kind === "video");
  }

  // ===========================================================================
  // ICE Candidate Handling
  // ===========================================================================

  /**
   * Add an ICE candidate from remote peer
   */
  async addIceCandidate(peerId: string, candidate: RTCIceCandidateInit): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      throw new Error(`No peer connection found for ${peerId}`);
    }

    try {
      await peer.connection.addIceCandidate(new RTCIceCandidate(candidate as any));

      console.log(`[WebRTCManager] Added ICE candidate for ${peerId}`);
    } catch (error) {
      console.error(`[WebRTCManager] Failed to add ICE candidate for ${peerId}:`, error);
      // Don't throw on ICE candidate errors as they're non-fatal
    }
  }

  // ===========================================================================
  // ICE Restart
  // ===========================================================================

  /**
   * Attempt ICE restart for a peer connection
   * Returns the new offer SDP if successful, null if max attempts exceeded
   */
  async attemptIceRestart(
    peerId: string,
    reason: IceRestartReason = "drop",
  ): Promise<RTCSessionDescriptionInit | null> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      console.error(`[WebRTCManager] No peer connection found for ICE restart: ${peerId}`);
      return null;
    }

    if (reason === "quality") {
      if (!this.canAttemptIceRestart(peerId, "quality")) return null;
      const spent = this.qualityRestarts.get(peerId);
      this.qualityRestarts.set(peerId, { count: (spent?.count ?? 0) + 1, lastAt: Date.now() });
      return this.renegotiate(peerId, { iceRestart: true });
    }

    const attempts = this.iceRestartAttempts.get(peerId) || 0;
    if (attempts >= this.MAX_ICE_RESTART_ATTEMPTS) {
      console.warn(
        `[WebRTCManager] Max ICE restart attempts (${this.MAX_ICE_RESTART_ATTEMPTS}) reached for ${peerId}`,
      );
      return null;
    }

    this.iceRestartAttempts.set(peerId, attempts + 1);
    console.log(
      `[WebRTCManager] Attempting ICE restart for ${peerId} (attempt ${attempts + 1}/${this.MAX_ICE_RESTART_ATTEMPTS})`,
    );

    // Route through the perfect-negotiation offer path so an ICE-restart
    // offer colliding with a remote renegotiation (e.g. their video upgrade)
    // resolves via the same glare rules instead of a wrong-state throw.
    return this.renegotiate(peerId, { iceRestart: true });
  }

  /**
   * Reset ICE restart counter for a peer (call when connection recovers)
   */
  resetIceRestartAttempts(peerId: string): void {
    this.iceRestartAttempts.delete(peerId);
  }

  /**
   * Check if ICE restart is possible for a peer
   */
  canAttemptIceRestart(peerId: string, reason: IceRestartReason = "drop"): boolean {
    if (reason === "quality") {
      const spent = this.qualityRestarts.get(peerId);
      if (!spent) return true;
      return (
        spent.count < this.MAX_QUALITY_RESTARTS &&
        Date.now() - spent.lastAt >= this.QUALITY_RESTART_COOLDOWN_MS
      );
    }
    const attempts = this.iceRestartAttempts.get(peerId) || 0;
    return attempts < this.MAX_ICE_RESTART_ATTEMPTS;
  }

  // ===========================================================================
  // Quality Monitoring
  // ===========================================================================

  /**
   * Start monitoring connection quality for all peers
   */
  startQualityMonitoring(): void {
    if (this.qualityMonitorInterval) {
      return; // Already monitoring
    }

    console.log("[WebRTCManager] Starting quality monitoring");

    this.qualityMonitorInterval = setInterval(async () => {
      for (const [peerId] of this.peers) {
        await this.updatePeerQuality(peerId);
      }
    }, this.QUALITY_MONITOR_INTERVAL);
  }

  /**
   * Stop quality monitoring
   */
  stopQualityMonitoring(): void {
    if (this.qualityMonitorInterval) {
      clearInterval(this.qualityMonitorInterval);
      this.qualityMonitorInterval = null;
      console.log("[WebRTCManager] Stopped quality monitoring");
    }
    for (const probe of this.videoProbes.values()) probe.finish();
    this.videoProbes.clear();
    this.audioProbes.clear();
  }

  /**
   * Get current connection quality for a peer
   */
  getConnectionQuality(peerId: string): ConnectionStats | null {
    return this.peerStats.get(peerId) || null;
  }

  /**
   * Update quality stats for a peer
   */
  private async updatePeerQuality(peerId: string): Promise<void> {
    const stats = await this.getConnectionStats(peerId);
    if (!stats) return;

    let probe = this.videoProbes.get(peerId);
    if (!probe) {
      probe = new VideoQualityProbe(
        "p2p",
        () => this.callId,
        () => this.readDegradationPreference(peerId),
      );
      this.videoProbes.set(peerId, probe);
    }
    probe.sample(stats as never);
    let audio = this.audioProbes.get(peerId);
    if (!audio) {
      audio = new AudioFlowProbe(() => this.callId);
      this.audioProbes.set(peerId, audio);
    }
    audio.sample(stats as never);

    const quality = this.calculateQualityFromStats(stats);
    const previousStats = this.peerStats.get(peerId);

    this.peerStats.set(peerId, quality);

    // Emit quality change if it changed
    if (!previousStats || previousStats.quality !== quality.quality) {
      console.log(`[WebRTCManager] Quality changed for ${peerId}: ${quality.quality}`);
      this.emit("quality:changed", { peerId, quality: quality.quality });
    }

    // Check if ICE restart might be needed
    if (quality.quality === "poor" && quality.packetLoss > 0.15) {
      console.warn(
        `[WebRTCManager] Poor connection quality detected for ${peerId}, ICE restart may be needed`,
      );
      this.emit("ice:restart_needed", { peerId });
    }
  }

  /**
   * Calculate quality metrics from RTCStatsReport
   */
  private calculateQualityFromStats(statsReport: RTCStatsReport): ConnectionStats {
    let packetLoss = 0;
    let rtt = 0;
    let jitter = 0;
    let bitrate = 0;

    statsReport.forEach((report: any) => {
      if (report.type === "inbound-rtp" && report.kind === "video") {
        const packetsLost = report.packetsLost || 0;
        const packetsReceived = report.packetsReceived || 0;
        if (packetsReceived > 0) {
          packetLoss = packetsLost / (packetsLost + packetsReceived);
        }
        jitter = report.jitter || 0;
      }

      if (report.type === "candidate-pair" && report.state === "succeeded") {
        rtt = report.currentRoundTripTime ? report.currentRoundTripTime * 1000 : 0;
      }

      if (report.type === "outbound-rtp" && report.kind === "video") {
        const bytesSent = report.bytesSent || 0;
        const timestamp = report.timestamp;
        // Rough bitrate estimate (would need previous timestamp for accurate calc)
        bitrate = bytesSent > 0 ? bytesSent * 8 : 0;
      }
    });

    // Determine quality level
    let quality: ConnectionQuality = "excellent";

    if (packetLoss > 0.1 || rtt > 300 || jitter > 100) {
      quality = "poor";
    } else if (packetLoss > 0.05 || rtt > 200 || jitter > 50) {
      quality = "fair";
    } else if (packetLoss > 0.02 || rtt > 100 || jitter > 30) {
      quality = "good";
    }

    return { packetLoss, rtt, jitter, bitrate, quality };
  }

  // ===========================================================================
  // Media Control
  // ===========================================================================

  /**
   * Mute or unmute the microphone. A mute frees the capture, an unmute captures
   * it again (`MicrophoneGate`); it resolves when that is done. An unmute the OS
   * refuses rejects, with the call left muted.
   */
  setAudioMuted(muted: boolean): Promise<void> {
    return this.mic.setMuted(muted);
  }

  /**
   * Every sender that carries this side's audio, over all connections. Found by
   * the transceiver, not by the sender's track: a muted sender has none.
   */
  private audioSenders(): RTCRtpSender[] {
    const senders: RTCRtpSender[] = [];
    for (const peer of this.peers.values()) {
      for (const t of peer.connection.getTransceivers()) {
        if (t.stopped || t.receiver?.track?.kind !== "audio") continue;
        if (t.direction === "sendrecv" || t.direction === "sendonly") senders.push(t.sender);
      }
    }
    return senders;
  }

  /**
   * Toggle local video
   */
  toggleVideo(enabled: boolean): void {
    if (!this.localStream) {
      console.warn("[WebRTCManager] No local stream to toggle video");
      return;
    }

    this.localStream.getVideoTracks().forEach(track => {
      track.enabled = enabled;
    });

    console.log(`[WebRTCManager] Video ${enabled ? "enabled" : "disabled"}`);
  }

  /**
   * Get remote stream for a peer
   */
  getRemoteStream(peerId: string): MediaStream | undefined {
    return this.peers.get(peerId)?.remoteStream;
  }

  // ===========================================================================
  // Data Channel
  // ===========================================================================

  /**
   * Create a data channel for a peer connection
   */
  createDataChannel(peerId: string, label: string = "data"): RTCDataChannel | undefined {
    const peer = this.peers.get(peerId);
    if (!peer) {
      console.warn(`[WebRTCManager] No peer found for data channel: ${peerId}`);
      return undefined;
    }

    try {
      const channel = (peer.connection as any).createDataChannel(label, {
        ordered: true,
      });

      this.setupDataChannelHandlers(peerId, channel);
      peer.dataChannel = channel;

      console.log(`[WebRTCManager] Created data channel for ${peerId}`);
      return channel;
    } catch (error) {
      console.error(`[WebRTCManager] Failed to create data channel for ${peerId}:`, error);
      return undefined;
    }
  }

  /**
   * Send data through the data channel
   */
  sendData(peerId: string, data: any): boolean {
    const peer = this.peers.get(peerId);
    if (!peer?.dataChannel || peer.dataChannel.readyState !== "open") {
      console.warn(`[WebRTCManager] Data channel not ready for ${peerId}`);
      return false;
    }

    try {
      peer.dataChannel.send(JSON.stringify(data));
      return true;
    } catch (error) {
      console.error(`[WebRTCManager] Failed to send data to ${peerId}:`, error);
      return false;
    }
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  /**
   * Clean up all resources
   */
  cleanup(): void {
    this.disposed = true;
    // The native capture is given back first: while a
    // connection is still open Android applies it to the factory.
    this.mic.end().catch(error => {
      logger.error("call.mic_capture_restore_failed", {
        callId: this.callId,
        engine: "webrtc",
        cause: String(error),
      });
    });
    // Stop quality monitoring
    this.stopQualityMonitoring();

    // Close all peer connections
    this.closeAllConnections();

    // Release local stream. `track.stop()` alone only MUTES — the native mic /
    // camera stay held for the life of the process; see
    // releaseLocalStream for the source-level explanation.
    releaseLocalStream(this.localStream, "webrtc.cleanup");
    this.localStream = null;

    // Clear stats and restart attempts
    this.peerStats.clear();
    this.iceRestartAttempts.clear();
    this.qualityRestarts.clear();

    this.isInitialized = false;
    this.removeAllListeners();

    console.log("[WebRTCManager] Cleaned up all resources");
  }

  // ===========================================================================
  // Connection Quality
  // ===========================================================================

  /**
   * Get connection stats for a peer
   */
  async getConnectionStats(peerId: string): Promise<RTCStatsReport | null> {
    const peer = this.peers.get(peerId);
    if (!peer) {
      return null;
    }

    try {
      return await peer.connection.getStats();
    } catch (error) {
      console.error(`[WebRTCManager] Failed to get stats for ${peerId}:`, error);
      return null;
    }
  }

  /**
   * Map WebRTC connection state to our participant connection state
   */
  mapToParticipantState(state: string): ParticipantConnectionState {
    switch (state) {
      case "new":
      case "connecting":
        return "CONNECTING" as ParticipantConnectionState;
      case "connected":
        return "CONNECTED" as ParticipantConnectionState;
      case "disconnected":
        return "DISCONNECTED" as ParticipantConnectionState;
      case "failed":
      case "closed":
        return "FAILED" as ParticipantConnectionState;
      default:
        return "CONNECTING" as ParticipantConnectionState;
    }
  }

  // ===========================================================================
  // Private Methods
  // ===========================================================================

  /**
   * Setup event handlers for a peer connection
   */
  private setupPeerConnectionHandlers(peerState: PeerConnectionState): void {
    const { peerId, connection } = peerState;
    const conn = connection as any;

    // ICE candidate events
    conn.onicecandidate = (event: any) => {
      if (event.candidate) {
        this.emit("ice:candidate", { peerId, candidate: event.candidate });
      } else {
        // ICE gathering complete
        this.emit("ice:gathering_complete", { peerId });
      }
    };

    // NOTE: no onicecandidateerror handler — react-native-webrtc (124.x)
    // declares the event but never dispatches it, so a handler here is dead
    // code that reads as a working diagnostic. The real TURN-allocation
    // health signal is the zero-candidate check after the vanilla-ICE
    // gathering wait in createOffer.

    // Connection state change
    conn.onconnectionstatechange = () => {
      peerState.connectionState = conn.connectionState;
      this.emit("connection:state_changed", {
        peerId,
        state: conn.connectionState,
      });

      console.log(`[WebRTCManager] Connection state for ${peerId}: ${conn.connectionState}`);
      // "failed" is a state, reported above, and not an error of its own: an
      // ICE restart usually recovers it, and the call handler that owns that
      // decision reports the failure when the call is given up. Emitted here
      // as well, every recovered restart read as a call error on screen.
    };

    // ICE connection state change
    conn.oniceconnectionstatechange = () => {
      peerState.iceConnectionState = conn.iceConnectionState;
      this.emit("ice:connection_state_changed", {
        peerId,
        state: conn.iceConnectionState,
      });

      console.log(`[WebRTCManager] ICE state for ${peerId}: ${conn.iceConnectionState}`);

      // Log connection type when connected
      if (conn.iceConnectionState === "connected" || conn.iceConnectionState === "completed") {
        this.logSelectedCandidatePair(peerId);
      }
    };

    // A negotiation finished: a video sender that had no encodings when the policy came
    // has them now, and gets the policy it was owed.
    conn.onsignalingstatechange = () => {
      if (conn.signalingState !== "stable" || !peerState.videoPolicyOwed) return;
      peerState.videoPolicyOwed = false;
      void this.applyVideoSenderPolicy(peerId);
    };

    // ICE gathering state change
    conn.onicegatheringstatechange = () => {
      peerState.iceGatheringState = conn.iceGatheringState;
      console.log(`[WebRTCManager] ICE gathering state for ${peerId}: ${conn.iceGatheringState}`);
    };

    // Track events (remote media)
    conn.ontrack = (event: any) => {
      console.log(
        `[WebRTCManager] Received track from ${peerId}:`,
        event.track.kind,
        "enabled:",
        event.track.enabled,
        "readyState:",
        event.track.readyState,
      );

      // Get or create remote stream
      if (!peerState.remoteStream) {
        peerState.remoteStream = new MediaStream(undefined);
        console.log(`[WebRTCManager] Created new remote stream for ${peerId}`);
      }

      // Add track to remote stream
      peerState.remoteStream.addTrack(event.track);
      console.log(
        `[WebRTCManager] Remote stream for ${peerId} now has ${peerState.remoteStream.getTracks().length} tracks`,
      );

      this.emit("track:added", {
        peerId,
        track: event.track,
        stream: peerState.remoteStream,
      });

      // Handle track ended
      event.track.onended = () => {
        console.log(`[WebRTCManager] Track ended from ${peerId}:`, event.track.kind);
        this.emit("track:removed", { peerId, track: event.track });
      };
    };

    // Negotiation needed (for renegotiation)
    conn.onnegotiationneeded = () => {
      console.log(`[WebRTCManager] Negotiation needed for ${peerId}`);
      this.emit("negotiation:needed", { peerId });
    };

    // Data channel events (for incoming data channels)
    conn.ondatachannel = (event: any) => {
      console.log(`[WebRTCManager] Received data channel from ${peerId}`);
      peerState.dataChannel = event.channel;
      this.setupDataChannelHandlers(peerId, event.channel as any);
    };
  }

  /**
   * Log the selected ICE candidate pair type (P2P vs TURN relay)
   */
  private async logSelectedCandidatePair(peerId: string): Promise<void> {
    const peer = this.peers.get(peerId);
    if (!peer) return;

    try {
      const stats = await peer.connection.getStats();

      let selectedLocalCandidate: any = null;
      let selectedRemoteCandidate: any = null;
      let selectedPair: any = null;

      // Find the selected candidate pair
      stats.forEach((report: any) => {
        if (report.type === "candidate-pair" && report.state === "succeeded") {
          selectedPair = report;
        }
      });

      if (!selectedPair) {
        // Try finding nominated pair as fallback
        stats.forEach((report: any) => {
          if (report.type === "candidate-pair" && report.nominated) {
            selectedPair = report;
          }
        });
      }

      if (selectedPair) {
        // Find the local and remote candidates
        stats.forEach((report: any) => {
          if (report.type === "local-candidate" && report.id === selectedPair.localCandidateId) {
            selectedLocalCandidate = report;
          }
          if (report.type === "remote-candidate" && report.id === selectedPair.remoteCandidateId) {
            selectedRemoteCandidate = report;
          }
        });
      }

      if (selectedLocalCandidate && selectedRemoteCandidate) {
        const localType = selectedLocalCandidate.candidateType; // host, srflx, prflx, relay
        const remoteType = selectedRemoteCandidate.candidateType;

        // Determine connection type
        let connectionType = "UNKNOWN";
        if (localType === "relay" || remoteType === "relay") {
          connectionType = "🔄 TURN RELAY";
        } else if (localType === "host" && remoteType === "host") {
          connectionType = "🏠 P2P DIRECT (host-to-host)";
        } else if (localType === "srflx" || remoteType === "srflx") {
          connectionType = "🌐 P2P (STUN reflexive)";
        } else if (localType === "prflx" || remoteType === "prflx") {
          connectionType = "🔀 P2P (peer reflexive)";
        }

        console.log(`[WebRTCManager] ═══════════════════════════════════════`);
        console.log(`[WebRTCManager] 📡 CONNECTION TYPE: ${connectionType}`);
        // Type and port, not the address. The question this block answers is
        // "did the call go through the relay" and the candidate TYPE is the
        // whole of that answer — which is why CONNECTION TYPE above is derived
        // from nothing else. The address only ever identified a machine.
        console.log(
          `[WebRTCManager] Local candidate: ${localType} (:${selectedLocalCandidate.port})`,
        );
        console.log(
          `[WebRTCManager] Remote candidate: ${remoteType} (:${selectedRemoteCandidate.port})`,
        );
        if (selectedPair.currentRoundTripTime) {
          console.log(
            `[WebRTCManager] RTT: ${(selectedPair.currentRoundTripTime * 1000).toFixed(0)}ms`,
          );
        }
        console.log(`[WebRTCManager] ═══════════════════════════════════════`);
      } else {
        console.log(`[WebRTCManager] Could not determine connection type for ${peerId}`);
      }
    } catch (error) {
      console.error(`[WebRTCManager] Error getting candidate pair info:`, error);
    }
  }

  /**
   * Setup event handlers for a data channel
   */
  private setupDataChannelHandlers(peerId: string, channel: RTCDataChannel): void {
    channel.onopen = () => {
      console.log(`[WebRTCManager] Data channel opened for ${peerId}`);
      this.emit("data_channel:open", { peerId, channel });
    };

    channel.onmessage = event => {
      try {
        const data = JSON.parse(event.data);
        this.emit("data_channel:message", { peerId, data });
      } catch {
        this.emit("data_channel:message", { peerId, data: event.data });
      }
    };

    channel.onerror = error => {
      console.error(`[WebRTCManager] Data channel error for ${peerId}:`, error);
    };

    channel.onclose = () => {
      console.log(`[WebRTCManager] Data channel closed for ${peerId}`);
    };
  }
}

// =============================================================================
// WebRTCManager has NO module-level singleton. It is constructed per-call
// by CallManager (via P2PCallHandler.initializeWebRTC for 1:1 calls; group
// calls use SFUClient instead). Lifecycle bound to the active Call —
// cleaned up on call end via CallManager.cleanup().
//
// Industry pattern: peer-connection state is per-call, not module-scoped —
// mature WebRTC stacks construct the peer connection per call and never share
// its state across calls.

/**
 * A local description with libwebrtc's start bitrate on every video codec
 * (`media/sdpStartBitrate.ts`). Every 1:1 offer and answer passes
 * through it before `setLocalDescription`; the description sent to the peer is
 * the one set.
 */
function withStartBitrate(
  desc: {
    type?: string | null;
    sdp?: string | null;
  },
  budget: VideoSendBudget,
): RTCSessionDescriptionInit & { sdp: string } {
  const plain = plainDescription(desc);
  return { type: plain.type, sdp: withVideoStartBitrate(plain.sdp, budget.startBitrateKbps) };
}

/**
 * An offer or answer as a plain object. Built, never spread: react-native-webrtc's
 * `RTCSessionDescription` keeps its fields behind getters. Anything else throws.
 */
function plainDescription(desc: {
  type?: string | null;
  sdp?: string | null;
}): RTCSessionDescriptionInit & { sdp: string } {
  const { type, sdp } = desc;
  if ((type !== "offer" && type !== "answer") || typeof sdp !== "string") {
    throw new Error(`local description is not an offer or answer with SDP: ${String(type)}`);
  }
  return { type, sdp };
}
