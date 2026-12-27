/**
 * SFU Client
 * Pion WebRTC client for group calls
 * Handles media via self-hosted SFU using standard WebRTC signaling
 */

import { VideoQualityProbe } from "@/calling/media/videoQualityProbe";
import { AudioFlowProbe } from "@/calling/media/audioFlowProbe";
import { EventEmitter } from "@/shared/EventEmitter";
import { redactTurnUrl } from "@/shared/redactTurnUrl";
import { judgeCandidate, sdpTransport } from "./iceCandidateGeneration";
import {
  MediaStream,
  RTCPeerConnection,
  RTCRtpSender,
  RTCSessionDescription,
  RTCIceCandidate,
  mediaDevices,
} from "react-native-webrtc";
import { Platform } from "react-native";
import { CallMediaAfterEndError, releaseLocalStream } from "../media/releaseLocalStream";
import { MicrophoneGate } from "../media/microphoneGate";
import { getCallKeepService } from "../native/CallKeepService";
import type { TurnService } from "@/infrastructure/turn";
import { ENV } from "@/config/env";
import { logger } from "@/infrastructure/logger";
import { callTag } from "@/infrastructure/logger/callTag";
import { getAuthToken } from "@/auth/getAuthToken";
import { getJwtAccountId } from "@/auth/jwt";
import {
  SfuAuthRequiredError,
  SfuIdentityError,
  SfuReadmitRefusedError,
  SfuServerError,
} from "./sfuErrors";

/** Reconnects tried before a lost room is given up, and their longest wait. */
const MAX_RECONNECT_ATTEMPTS = 5;
const MAX_RECONNECT_DELAY_MS = 16_000;

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * The resident user's real JWT for the SFU socket, minting one if none is
 * live, and naming `userId` as its account. The SFU is a data-plane route:
 * since the scoped-key split the bundled api_key only names the
 * namespace, and the caller's identity is the user JWT — without it the
 * gateway answers the upgrade 401 (seen on a phone, opening the first Space).
 * Same contract as the rpc socket (WsRpcClient) and storage writes
 * (storageAuth).
 *
 * The account is the token's `account_id` (auth-claims-provider), which the
 * SFU names the participant by and the Space admitted. A token minted before
 * the account existed carries none: one refresh, then the answer.
 */
async function sfuJwt(userId: string): Promise<string> {
  const refresh = async () => {
    try {
      // Imported here, as WsRpcClient does: the session manager pulls in the
      // network SDK, which nothing that only loads the call stack should need.
      const { getJwtSessionManager } = await import("@/infrastructure/auth");
      await getJwtSessionManager().requestRefresh();
    } catch (err) {
      // Said, then the re-read below decides (as WsRpcClient does).
      logger.warn("sfu.refresh_failed_during_connect", {
        err: err instanceof Error ? err.message : String(err),
      });
    }
  };
  let jwt = await getAuthToken();
  if (!jwt) {
    await refresh();
    jwt = await getAuthToken();
  }
  if (!jwt) throw new SfuAuthRequiredError();
  if (getJwtAccountId(jwt) !== userId) {
    await refresh();
    jwt = await getAuthToken();
    if (!jwt) throw new SfuAuthRequiredError();
    const account = getJwtAccountId(jwt);
    if (account !== userId) {
      logger.error("sfu.session_account_mismatch", { hasAccount: account !== null });
      throw new SfuIdentityError(account);
    }
  }
  return jwt;
}

// =============================================================================
// Types
// =============================================================================

/**
 * A peer as the SFU names it (Orama pkg/sfu signaling.go ParticipantInfo): the
 * connection's id and the account it belongs to. One per device in the room.
 */
interface SFUParticipant {
  peerId: string;
  userId: string;
}

/**
 * Why a client stopped: left by this device, lost (every reconnect failed),
 * or refused when it asked to be admitted again (`error` is the refusal — a
 * removal at the SFU ends this way, the application saying why).
 */
type SFUDisconnectReason = "user_left" | "connection_lost" | "refused";

// WebSocket message types (matching Pion backend)
interface WSMessage {
  type: string;
  data?: any;
}

interface WelcomeData {
  peerId: string;
  roomId: string;
  participants: SFUParticipant[];
}

// =============================================================================
// Quality Levels for Adaptive Bitrate
// =============================================================================

type QualityLevel = "high" | "medium" | "low";

interface QualityConfig {
  width: number;
  height: number;
  frameRate: number;
  maxBitrate: number;
}

// iOS can handle higher quality
const QUALITY_CONFIGS_IOS: Record<QualityLevel, QualityConfig> = {
  high: { width: 1280, height: 720, frameRate: 30, maxBitrate: 2500000 },
  medium: { width: 640, height: 480, frameRate: 24, maxBitrate: 1000000 },
  low: { width: 320, height: 240, frameRate: 15, maxBitrate: 500000 },
};

// Android: More conservative settings to prevent hardware encoding issues
const QUALITY_CONFIGS_ANDROID: Record<QualityLevel, QualityConfig> = {
  high: { width: 640, height: 480, frameRate: 24, maxBitrate: 1200000 },
  medium: { width: 480, height: 360, frameRate: 20, maxBitrate: 800000 },
  low: { width: 320, height: 240, frameRate: 15, maxBitrate: 400000 },
};

const QUALITY_CONFIGS = Platform.OS === "android" ? QUALITY_CONFIGS_ANDROID : QUALITY_CONFIGS_IOS;

// Quality monitoring thresholds
const QUALITY_THRESHOLDS = {
  packetLossHigh: 0.05, // 5% packet loss = downgrade
  packetLossLow: 0.01, // 1% packet loss = can upgrade
  rttHigh: 300, // 300ms RTT = downgrade
  rttLow: 100, // 100ms RTT = can upgrade
  jitterHigh: 50, // 50ms jitter = downgrade
};

export class SFUClient extends EventEmitter {
  private socket: WebSocket | null = null;
  private peerConnection: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStreams: Map<string, MediaStream> = new Map();

  private roomId: string | null = null;
  /** What the video actually was in this room, logged. */
  private videoProbe: VideoQualityProbe | null = null;
  /** Whether the Space's audio flows, each way — the same measure 1:1 calls log. */
  private audioProbe: AudioFlowProbe | null = null;
  private participantId: string | null = null;
  private userId: string;
  private gatewayBaseUrl: string;
  private turnService: TurnService;

  private isConnected: boolean = false;
  /** A reconnect is under way: one at a time, whatever said the room was lost. */
  private reconnecting = false;
  /**
   * The room is over for this client — refused when it asked again, every
   * reconnect failed. Nothing reconnects after it.
   */
  private over = false;
  /**
   * Asks the application to admit this device to the room again before a
   * reconnect (setReadmit): an admission ends, and an SFU that lost the room
   * takes only an admitted person back.
   */
  private readmit: (() => Promise<void>) | null = null;
  /**
   * Set by leaveRoom() and never unset: one client serves one call. A join
   * still under way when the call ends must not finish — the microphone it
   * captures afterwards would be held by a client nothing references, and the
   * room it connects to would carry a participant nobody sees.
   */
  private left = false;
  /**
   * Why each socket is about to close, said BEFORE it closes: a
   * kick or a drain the room announced, a socket this client drops or ends
   * itself. Its error and close events then arrive as the outcome they are
   * (`sfu.closed`, info), not as a failure; a socket with no entry that errors
   * or closes is the unexpected one, and stays an error. Two facts, two
   * representations.
   */
  private expectedClose = new WeakMap<object, string>();
  /**
   * Why the last connection's socket was let go, for the one thing that asks
   * after it is gone: a `leave` has no socket to go on (sendLeave).
   */
  private lastDropReason: string | null = null;
  private pendingCandidates: RTCIceCandidateInit[] = [];
  /** The ufrag of the SFU offer set aside in the last glare; null when none. */
  private setAsideUfrag: string | null = null;

  /**
   * The room's peers, by the id the SFU gives each connection, and the account
   * each belongs to. A person is one peer per device, and a device that
   * reconnects comes back as a NEW peer, so the old peer's participant-left can
   * land after the new one is in. Media and departures are settled per peer;
   * a person leaves only when the last of their peers has.
   */
  private peerUser: Map<string, string> = new Map();
  /**
   * Each peer's media. The SFU forwards a peer's tracks in a stream whose id is
   * that peer's id (Orama pkg/sfu room.go BroadcastTrack), so a track names its
   * sender exactly — nothing is guessed from a name or a user id.
   */
  private peerStreams: Map<string, MediaStream> = new Map();
  /** Which peer's stream `remoteStreams` shows for each person. */
  private shownPeer: Map<string, string> = new Map();
  /**
   * The RTP sender the camera's track rides on, once the camera has been on over
   * this connection. It outlives the track: turning the camera off detaches the
   * track from it, turning it on again puts a new one back on the same sender,
   * so the SFU's m-line is made once, not once per toggle.
   */
  private videoSender: RTCRtpSender | null = null;
  /**
   * What the Space's microphone was captured with: an unmute captures the same.
   */
  private static readonly AUDIO_CONSTRAINTS = {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  /**
   * A mute frees the microphone and an unmute captures it again:
   * the OS privacy indicator is out while nothing listens.
   */
  private readonly mic = new MicrophoneGate({
    engine: "sfu",
    stopsDeviceModule: Platform.OS === "android",
    callId: () => this.roomId,
    stream: () => this.localStream,
    isOver: () => this.left,
    audioSenders: () => this.audioSenders(),
    constraints: () => SFUClient.AUDIO_CONSTRAINTS,
    ensurePermission: () => this.microphonePermission(),
    // A Space is joined muted (initializeLocalMedia captures nothing).
    startsMuted: true,
  });
  /**
   * The microphone permission an unmute asks first, given by the application
   * (`setMicrophonePermission`): the permission module is not this client's.
   */
  private microphonePermission: () => Promise<void> = () =>
    Promise.reject(new Error("SFUClient: no microphone permission gate was given"));
  /** Every SDP and ICE step, one after another (negotiate). */
  private negotiation: Promise<void> = Promise.resolve();

  // Quality monitoring
  // Android starts lower for stability, iOS can handle medium
  private currentQuality: QualityLevel = Platform.OS === "android" ? "low" : "medium";
  private qualityMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private lastStats: { packetLoss: number; rtt: number; jitter: number } | null = null;

  // Voice activity detection
  private vadMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private speakingState: Map<string, boolean> = new Map();
  private static readonly VAD_THRESHOLD = 0.01; // Audio level threshold for speaking detection
  private static readonly VAD_INTERVAL_MS = 200; // Check audio levels every 200ms

  constructor(userId: string, turnService: TurnService, gatewayBaseUrl?: string) {
    super();
    this.userId = userId;
    this.turnService = turnService;
    this.gatewayBaseUrl = gatewayBaseUrl || this.getGatewayUrl();
  }

  // ===========================================================================
  // Connection
  // ===========================================================================

  /** The permission an unmute asks for first (`microphonePermission`). */
  setMicrophonePermission(gate: () => Promise<void>): void {
    this.microphonePermission = gate;
  }

  /**
   * What to ask before a reconnect: the application admitting this device to
   * the room again. It throws SfuReadmitRefusedError when the answer is no.
   */
  setReadmit(readmit: () => Promise<void>): void {
    this.readmit = readmit;
  }

  /**
   * Join a room with the microphone only. The camera is never part of a join:
   * it is captured and published when the person turns it on
   * (`addVideoTrack`).
   */
  async joinRoom(roomId: string): Promise<void> {
    if (this.roomId) {
      logger.warn("sfu.join_twice", {});
      return;
    }

    this.roomId = roomId;

    try {
      await this.connect();
      console.log(`[SFUClient] Joining room: ${callTag(roomId)}`);
    } catch (error) {
      // Left while joining: whatever was captured is released; nothing failed.
      // The leave itself is what fails a step under way — the SFU socket it
      // closed rejects "closed before welcome" — and reporting that as an
      // error would surface it on whichever call is current by then.
      if (this.left) {
        // A peer connection created after the leave had already closed the
        // client's (initializePeerConnection awaits TURN before creating it).
        this.peerConnection?.close();
        this.peerConnection = null;
        throw error instanceof CallMediaAfterEndError ? error : new CallMediaAfterEndError();
      }
      console.error("[SFUClient] Failed to join room:", error);
      this.emit("error", { error: error as Error, context: "joinRoom" });
      throw error;
    }
  }

  /**
   * One connection to the room: a peer connection, the call's media on it, the
   * socket, the welcome. The first join and every reconnect.
   */
  private async connect(): Promise<void> {
    const roomId = this.roomId;
    if (!roomId) throw new Error("SFUClient: no room to connect to");
    await this.initializePeerConnection();
    if (this.left) {
      // Created after the leave closed the client's (it awaits TURN first):
      // nothing else will close it.
      this.peerConnection?.close();
      this.peerConnection = null;
      throw new CallMediaAfterEndError();
    }

    // Local media is captured ONCE per call. A reconnect keeps the capture it
    // has and re-attaches it to the new peer connection: capturing again
    // opened a fresh microphone and camera whose tracks start ENABLED — after
    // an SFU restart the user was heard and seen while the screen showed both
    // off (seen on a phone) — and left the previous capture held.
    if (this.localStream) {
      this.attachLocalTracks();
    } else {
      this.initializeLocalMedia();
    }
    if (this.left) throw new CallMediaAfterEndError();

    await this.connectWebSocket(roomId);
    if (this.left) throw new CallMediaAfterEndError();
  }

  /**
   * Release local media immediately (used for fast cleanup before audio session release).
   * This should be called BEFORE InCallManager.stop() to properly release the microphone.
   *
   * This used to call `track.stop()`, which only mutes — the native mic
   * stayed held, so the comment above was aspirational. `releaseLocalStream` is
   * what actually frees it, and it is idempotent, so leaveRoom re-running it is
   * harmless.
   */
  stopLocalTracks(): void {
    releaseLocalStream(this.localStream, "sfu.stopLocalTracks");
    // Don't null the stream yet - leaveRoom will do that
  }

  /**
   * Leave the current room
   */
  async leaveRoom(): Promise<void> {
    this.left = true;
    // The native capture is given back first: while the
    // connection is still open Android applies it to the factory. Not awaited:
    // the leave must not wait on a native call, and the gate's chain orders it.
    this.mic.end().catch(error => {
      logger.error("call.mic_capture_restore_failed", {
        callId: this.roomId,
        engine: "sfu",
        cause: String(error),
      });
    });
    if (!this.roomId) {
      return;
    }

    console.log("[SFUClient] 🎤 leaveRoom() called");
    const roomId = this.roomId;

    // Before any cleanup: `left` (set above) already stops every reconnect;
    // nothing reads the room as live from here on.
    this.isConnected = false;
    this.roomId = null;
    this.participantId = null;

    try {
      // Stop quality monitoring
      this.stopQualityMonitoring();

      // Stop voice activity detection
      this.stopVADMonitoring();

      // Release local media FIRST - this frees the microphone hardware immediately
      // IMPORTANT: Must happen before sending leave message to avoid mic staying "hot"
      releaseLocalStream(this.localStream, "sfu.leaveRoom");
      this.localStream = null;

      // Send leave message AFTER tracks are stopped
      this.sendLeave();

      // Close peer connection
      if (this.peerConnection) {
        this.peerConnection.close();
        this.peerConnection = null;
      }

      // Close WebSocket — detached first, so its close is not read as the
      // room lost (connectWebSocket's onclose answers only its own socket).
      const socket = this.socket;
      this.socket = null;
      if (socket) this.closeSocket(socket, "user_left");

      this.remoteStreams.clear();
      this.pendingCandidates = [];
      this.setAsideUfrag = null;
      this.peerUser.clear();
      this.peerStreams.clear();
      this.shownPeer.clear();
      this.currentQuality = Platform.OS === "android" ? "low" : "medium"; // Reset quality

      this.emit("disconnected", { roomId, reason: "user_left" });
      console.log(`[SFUClient] Left room: ${callTag(roomId)}`);
    } catch (error) {
      console.error("[SFUClient] Error leaving room:", error);
    }
  }

  // ===========================================================================
  // Media Controls
  // ===========================================================================

  /**
   * Mute or unmute the microphone. A mute frees the capture, an unmute captures
   * it again (`MicrophoneGate`); it resolves when that is done. An unmute the OS
   * refuses rejects, with the Space left muted.
   *
   * Nothing is sent to the SFU: its protocol has no media-state message
   * (Orama pkg/sfu signaling.go — join/leave/offer/answer/ice-candidate), and
   * every "audio-state" came back as an unknown_message error. Peers learn mute
   * from the call's own `call.mute` frame. The track goes on and off the same
   * sender, so no renegotiation either.
   */
  setMuted(muted: boolean): Promise<void> {
    return this.mic.setMuted(muted);
  }

  /** The room connection's audio sender: found by its transceiver, a muted one has no track. */
  private audioSenders(): RTCRtpSender[] {
    const pc = this.peerConnection;
    if (!pc) return [];
    return pc
      .getTransceivers()
      .filter(
        t =>
          !t.stopped &&
          t.receiver?.track?.kind === "audio" &&
          (t.direction === "sendrecv" || t.direction === "sendonly"),
      )
      .map(t => t.sender);
  }

  /**
   * Un-pause the camera's track (the iOS foreground edge). Only a camera that
   * is on has one: opening the camera is `addVideoTrack`.
   */
  startVideo(): void {
    if (this.localStream) {
      const videoTracks = this.localStream.getVideoTracks();
      if (videoTracks.length === 0) {
        console.warn("[SFUClient] No video tracks to enable");
        return;
      }

      videoTracks.forEach((track: any) => {
        console.log(
          `[SFUClient] Enabling video track: ${track.id}, current enabled: ${track.enabled}, readyState: ${track.readyState}`,
        );
        track.enabled = true;
      });

      // As for audio: the SFU has no media-state message; peers learn it from
      // the call's `call.video_toggle` frame.
      console.log("[SFUClient] Video started (track enabled)");
    } else {
      console.warn("[SFUClient] startVideo called but no localStream");
    }
  }

  /**
   * Pause the camera's track (the iOS background edge): held, not sending.
   * Closing the camera is `releaseVideoTrack`.
   */
  stopVideo(): void {
    if (this.localStream) {
      this.localStream.getVideoTracks().forEach((track: any) => {
        console.log(
          `[SFUClient] Disabling video track: ${track.id}, current enabled: ${track.enabled}`,
        );
        track.enabled = false;
      });

      console.log("[SFUClient] Video stopped (track disabled)");
    }
  }

  /**
   * Open the camera in the room: capture it, put its track on the sender and
   * offer it to the SFU, which forwards it to the room (the client offers when
   * it publishes, core/pkg/sfu/negotiation.go). The first time over a connection
   * this adds a transceiver and renegotiates; after a `releaseVideoTrack` the
   * new track takes the sender it left and nothing renegotiates. The caller has
   * the camera permission (`ensureCameraPermission`); a refusal of the capture,
   * or of the offer, throws with nothing left captured.
   */
  async addVideoTrack(): Promise<MediaStream> {
    const stream = this.localStream;
    if (!stream || !this.peerConnection || this.left || !this.roomId) {
      throw new Error("SFUClient: no room media to open the camera in");
    }
    if (stream.getVideoTracks().length > 0) {
      throw new Error("SFUClient: the camera is already open");
    }
    const quality = QUALITY_CONFIGS[this.currentQuality];

    // The camera type of the Android foreground service BEFORE the capture, as
    // the microphone's is (initializeLocalMedia).
    getCallKeepService().startCallMediaService({ isVideo: true });
    let capture: MediaStream | null = null;
    try {
      capture = (await mediaDevices.getUserMedia({
        audio: false,
        video: {
          width: { ideal: quality.width, max: 1280 },
          height: { ideal: quality.height, max: 720 },
          frameRate: { ideal: quality.frameRate, max: 30 },
          facingMode: "user",
        },
      } as never)) as MediaStream;
      // Left (or the media dropped) while the capture was being granted.
      if (this.left || this.localStream !== stream) {
        throw new CallMediaAfterEndError();
      }
      const track = capture.getVideoTracks()[0];
      if (!track) throw new Error("Camera produced no video track");

      stream.addTrack(track);
      try {
        await this.publishVideoTrack(stream, track);
      } catch (error) {
        stream.removeTrack(track);
        throw error;
      }
      // The track now lives on the call's stream; the wrapper getUserMedia
      // handed back has served its purpose (WebRTCManager.addVideoTrack).
      capture.release(false);
      return stream;
    } catch (error) {
      // No camera indicator for a camera that did not open.
      releaseLocalStream(capture, "sfu.addVideoTrack.failed");
      if (!this.left) {
        getCallKeepService().startCallMediaService({ isVideo: false });
      }
      throw error;
    }
  }

  /** The track on the sender (replacing the last camera's) and, when new, offered. */
  private async publishVideoTrack(stream: MediaStream, track: any): Promise<void> {
    if (this.videoSender) {
      await this.videoSender.replaceTrack(track);
      // react-native-webrtc's replaceTrack answers a native refusal with a quiet
      // return and leaves the sender as it was: the sender's own track is the
      // answer.
      if ((this.videoSender as any).track?.id !== track.id) {
        throw new Error("the camera's track was not put on the sender");
      }
      return;
    }
    const pc = this.peerConnection;
    if (!pc) throw new Error("SFUClient: the room's connection is gone");
    const sender = pc.addTrack(track, stream);
    this.videoSender = sender;
    try {
      await this.negotiateStrict("publishCamera", async conn => {
        if (conn.signalingState !== "stable") {
          throw new Error(`cannot offer the camera in signaling state ${conn.signalingState}`);
        }
        const offer = await conn.createOffer();
        await conn.setLocalDescription(offer as any);
        this.sendMessage({ type: "offer", data: { sdp: offer.sdp } });
        logger.info("sfu.offer_sent", { for: "camera" });
      });
    } catch (error) {
      // The offer never went out: the transceiver made for it must not stay as
      // a sender the next try would find half-made.
      this.videoSender = null;
      pc.removeTrack(sender);
      throw error;
    }
  }

  /**
   * Close the camera: the track leaves the sender (nothing is sent, the sender
   * stays for the next time) and the capture is released, so the camera
   * indicator goes out. A no-op when the camera is not open.
   */
  async releaseVideoTrack(): Promise<void> {
    const stream = this.localStream;
    if (!stream) return;
    const tracks = stream.getVideoTracks();
    if (tracks.length === 0) return;
    if (this.videoSender) {
      await this.videoSender.replaceTrack(null);
      if ((this.videoSender as any).track) {
        throw new Error("the camera's track was not taken off the sender");
      }
    }
    for (const track of tracks) {
      stream.removeTrack(track);
      track.stop();
      track.release();
    }
    logger.info("call.local_media_released", {
      context: "sfu.releaseVideoTrack",
      tracks: ["video"],
    });
    if (!this.left) getCallKeepService().startCallMediaService({ isVideo: false });
  }

  /**
   * Get local stream
   */
  getLocalStream(): MediaStream | null {
    return this.localStream;
  }

  /**
   * Get remote streams
   */
  getRemoteStreams(): Map<string, MediaStream> {
    return this.remoteStreams;
  }

  // ===========================================================================
  // Private Methods - Initialization
  // ===========================================================================

  /** The primary gateway — the same one every other RPC path uses. */
  private getGatewayUrl(): string {
    return ENV.GATEWAY_URL;
  }

  /**
   * Initialize peer connection with ICE servers from Orama
   */
  private async initializePeerConnection(): Promise<void> {
    // Throws TurnUnavailableError when the room's call has no credential. GroupCallHandler
    // pre-flights before construction, under the same id (a Space's call id is its room id), so
    // this is the credential the pre-flight bound.
    const roomId = this.roomId;
    if (roomId === null) throw new Error("[SFUClient] no room to connect to");
    const iceServers = await this.turnService.getIceServers(roomId);

    const config: RTCConfiguration = {
      iceServers,
      // "all" allows P2P + TURN fallback
      iceTransportPolicy: "all",
      bundlePolicy: "max-bundle",
      rtcpMuxPolicy: "require",
    };

    // Log the actual ICE servers being used for TURN debugging
    console.log(
      "[SFUClient] 🔧 Creating RTCPeerConnection with config:",
      JSON.stringify(
        {
          iceServersCount: config.iceServers?.length || 0,
          iceTransportPolicy: config.iceTransportPolicy,
          iceServers: config.iceServers?.map((s: any) => ({
            urls: s.urls,
            username: s.username ? `${s.username.substring(0, 20)}...` : undefined,
            hasCredential: !!s.credential,
          })),
        },
        null,
        2,
      ),
    );

    // A new connection starts its own chain: a step of the old one that never
    // settles (its connection closed under it) must not hold this one's offer
    // back, and candidates the old one queued are not this one's.
    this.negotiation = Promise.resolve();
    this.pendingCandidates = [];
    this.setAsideUfrag = null;
    // The camera's sender belongs to the connection it was added to.
    this.videoSender = null;
    this.peerConnection = new RTCPeerConnection(config as any);
    const pc = this.peerConnection as any;

    // ICE gathering state changes - helps debug TURN issues
    pc.onicegatheringstatechange = () => {
      console.log(`[SFUClient] 🧊 ICE gathering state: ${pc.iceGatheringState}`);
    };

    // ICE candidate errors - CRITICAL for debugging TURN failures
    pc.onicecandidateerror = (event: any) => {
      console.error(`[SFUClient] ❌ ICE candidate error:`, {
        errorCode: event.errorCode,
        errorText: event.errorText,
        // The rung WITHOUT the server that serves it. Which one failed is the
        // diagnostic — 401 on the UDP rung and 401 on the stealth :443 rung mean
        // different things — and the scheme, port and transport say that. The
        // host says nothing this needs.
        rung: redactTurnUrl(event.url),
        // `hostCandidate` was here and is GONE. It is the device's own local
        // address and port: not a server detail that happened to leak, the
        // user's own network position, written on every failed candidate of
        // every call, in an app whose calls force-relay specifically so that
        // address is never exposed.
        // Common codes: 401 = auth failed, 701 = TURN allocation failed
      });
    };

    // ICE candidate handling
    pc.onicecandidate = (event: any) => {
      if (event.candidate) {
        // Log candidate type for debugging
        const candidateStr = event.candidate.candidate;
        const candidateType = candidateStr.includes("relay")
          ? "relay"
          : candidateStr.includes("srflx")
            ? "srflx"
            : candidateStr.includes("host")
              ? "host"
              : "unknown";
        console.log(
          `[SFUClient] ICE candidate (${candidateType}): ${candidateStr.substring(0, 80)}...`,
        );

        this.sendMessage({
          type: "ice-candidate",
          data: {
            candidate: event.candidate.candidate,
            sdpMid: event.candidate.sdpMid,
            sdpMLineIndex: event.candidate.sdpMLineIndex,
          },
        });
      } else {
        console.log("[SFUClient] ICE gathering complete");
      }
    };

    // Connection state changes. Media that failed under a live socket is
    // restarted over it; one that cannot be is the room lost, and reconnected.
    pc.onconnectionstatechange = () => {
      console.log(`[SFUClient] Connection state: ${pc.connectionState}`);
      if (pc.connectionState === "failed") void this.recoverMedia(pc);
    };

    // ICE connection state
    pc.oniceconnectionstatechange = () => {
      console.log(`[SFUClient] ICE state: ${pc.iceConnectionState}`);
    };

    // Track events - receiving remote media
    pc.ontrack = (event: any) => {
      const stream = event.streams[0];
      if (!stream) {
        logger.error("sfu.track_without_stream", { kind: event.track.kind });
        return;
      }
      this.receiveTrack(stream.id, stream, event.track);
    };

    console.log("[SFUClient] Peer connection initialized");
  }

  /**
   * The call's local stream, with NOTHING captured. A Space is joined muted, so
   * the join opens no microphone: capturing it here and muting after the join
   * left a live track on the sender for the whole join while the screen already
   * said muted. The audio sender is added without a track (the shape a muted
   * reconnect re-attaches, `attachLocalTracks`); the first unmute captures the
   * microphone onto it (MicrophoneGate). The camera is the person's to open
   * (`addVideoTrack`): a join asks for no camera permission and lights no
   * camera indicator.
   */
  private initializeLocalMedia(): void {
    // The Android call foreground service, without the camera type: a call's
    // media must survive backgrounding (Android 14+ kills a background mic
    // without a matching-typed FGS), and the unmute that captures may come from
    // the background. The camera type is added when the camera is
    // (`addVideoTrack`). No-op on iOS. Stop is shared with 1:1 via
    // CallManager.endCallInternal → stopCallMediaService.
    getCallKeepService().startCallMediaService({ isVideo: false });

    const stream = new MediaStream(undefined);
    this.localStream = stream;
    // Stopped from the start: a sender with no track is never muted by one, and
    // libwebrtc sends what the device module records to every sending stream
    // (MicrophoneGate, release). The first unmute starts it.
    this.peerConnection?.addTransceiver("audio", {
      direction: "sendrecv",
      streams: [stream],
      sendEncodings: [{ active: false }],
    } as never);

    this.startQualityMonitoring();
    console.log("[SFUClient] Local media initialized (nothing captured: joined muted)");
  }

  /**
   * Add the call's existing capture to the (new) peer connection, each track as
   * it is — a muted microphone stays muted, a stopped camera stays stopped.
   */
  private attachLocalTracks(): void {
    const stream = this.localStream;
    if (!stream || !this.peerConnection) return;
    stream.getTracks().forEach((track: any) => {
      const sender = this.peerConnection!.addTrack(track, stream);
      if (track.kind === "video") this.videoSender = sender;
    });
    // A muted microphone has no track to add; the connection still needs the
    // audio sender the unmute puts the new track on, in the stream the room
    // knows this peer by.
    if (stream.getAudioTracks().length === 0 && this.mic.isMuted()) {
      // Stopped, as at the join (initializeLocalMedia): no track, nothing sent.
      this.peerConnection.addTransceiver("audio", {
        direction: "sendrecv",
        streams: [stream],
        sendEncodings: [{ active: false }],
      } as never);
    }
    console.log("[SFUClient] Reconnect: re-attached the call's local tracks", {
      audioTracks: stream.getAudioTracks().length,
      videoEnabled: stream.getVideoTracks().map((t: any) => t.enabled),
    });
  }

  /**
   * Start quality monitoring for adaptive bitrate
   */
  private startQualityMonitoring(): void {
    if (this.qualityMonitorInterval) {
      clearInterval(this.qualityMonitorInterval);
    }

    this.qualityMonitorInterval = setInterval(async () => {
      if (!this.peerConnection || !this.isConnected) return;

      try {
        const stats = await this.getConnectionQuality();
        if (!stats) return;

        this.lastStats = stats;
        const shouldChange = this.evaluateQualityChange(stats);

        if (shouldChange) {
          await this.adjustQuality(shouldChange);
        }
      } catch (error) {
        console.warn("[SFUClient] Quality monitoring error:", error);
      }
    }, 5000); // Check every 5 seconds
  }

  /**
   * Get connection quality stats
   */
  private async getConnectionQuality(): Promise<{
    packetLoss: number;
    rtt: number;
    jitter: number;
  } | null> {
    if (!this.peerConnection) return null;

    try {
      const stats = await (this.peerConnection as any).getStats();
      if (!this.videoProbe) {
        // Captured: `leaveRoom` clears the room before the summary is written.
        const room = this.roomId;
        this.videoProbe = new VideoQualityProbe("sfu", () => room);
      }
      this.videoProbe.sample(stats);
      if (!this.audioProbe) {
        const room = this.roomId;
        this.audioProbe = new AudioFlowProbe(() => room);
      }
      this.audioProbe.sample(stats);
      let packetLoss = 0;
      let rtt = 0;
      let jitter = 0;
      let packetsLost = 0;
      let packetsReceived = 0;

      stats.forEach((report: any) => {
        if (report.type === "inbound-rtp" && report.kind === "video") {
          packetsLost = report.packetsLost || 0;
          packetsReceived = report.packetsReceived || 0;
          jitter = report.jitter ? report.jitter * 1000 : 0; // Convert to ms
        }
        if (report.type === "candidate-pair" && report.state === "succeeded") {
          rtt = report.currentRoundTripTime ? report.currentRoundTripTime * 1000 : 0;
        }
      });

      if (packetsReceived > 0) {
        packetLoss = packetsLost / (packetsLost + packetsReceived);
      }

      return { packetLoss, rtt, jitter };
    } catch {
      return null;
    }
  }

  /**
   * Evaluate if quality should change based on stats
   */
  private evaluateQualityChange(stats: {
    packetLoss: number;
    rtt: number;
    jitter: number;
  }): QualityLevel | null {
    const { packetLoss, rtt, jitter } = stats;

    // Check if we should downgrade
    if (
      packetLoss > QUALITY_THRESHOLDS.packetLossHigh ||
      rtt > QUALITY_THRESHOLDS.rttHigh ||
      jitter > QUALITY_THRESHOLDS.jitterHigh
    ) {
      if (this.currentQuality === "high") return "medium";
      if (this.currentQuality === "medium") return "low";
    }

    // Check if we can upgrade
    if (packetLoss < QUALITY_THRESHOLDS.packetLossLow && rtt < QUALITY_THRESHOLDS.rttLow) {
      if (this.currentQuality === "low") return "medium";
      if (this.currentQuality === "medium") return "high";
    }

    return null;
  }

  /**
   * Adjust video quality
   */
  private async adjustQuality(newQuality: QualityLevel): Promise<void> {
    if (newQuality === this.currentQuality) return;

    this.currentQuality = newQuality;

    const config = QUALITY_CONFIGS[newQuality];

    // Apply constraints to video track
    const videoTrack = this.localStream?.getVideoTracks()[0];
    if (videoTrack) {
      try {
        await (videoTrack as any).applyConstraints({
          width: { ideal: config.width },
          height: { ideal: config.height },
          frameRate: { ideal: config.frameRate },
        });
      } catch (error) {
        console.warn("[SFUClient] Failed to apply quality constraints:", error);
      }
    }
  }

  /**
   * Stop quality monitoring
   */
  private stopQualityMonitoring(): void {
    if (this.qualityMonitorInterval) {
      clearInterval(this.qualityMonitorInterval);
      this.qualityMonitorInterval = null;
    }
    this.videoProbe?.finish();
    this.videoProbe = null;
    this.audioProbe = null;
  }

  // ===========================================================================
  // Voice Activity Detection (VAD)
  // ===========================================================================

  /**
   * Start voice activity detection monitoring
   */
  private startVADMonitoring(): void {
    if (this.vadMonitorInterval) return;

    console.log("[SFUClient] Starting voice activity detection");

    this.vadMonitorInterval = setInterval(async () => {
      await this.checkAudioLevels();
    }, SFUClient.VAD_INTERVAL_MS);
  }

  /**
   * Stop voice activity detection monitoring
   */
  private stopVADMonitoring(): void {
    if (this.vadMonitorInterval) {
      clearInterval(this.vadMonitorInterval);
      this.vadMonitorInterval = null;
    }
    this.speakingState.clear();
  }

  /**
   * Check audio levels from inbound RTP stats
   */
  private async checkAudioLevels(): Promise<void> {
    if (!this.peerConnection) return;

    try {
      const stats = await (this.peerConnection as any).getStats();

      // Track audio levels by SSRC to participant mapping
      const audioLevels = new Map<string, number>();

      stats.forEach((report: any) => {
        // Look for inbound-rtp audio streams
        if (report.type === "inbound-rtp" && report.kind === "audio") {
          // audioLevel is a value between 0 and 1 (linear scale)
          const audioLevel = report.audioLevel ?? 0;
          const trackId = report.trackId || report.ssrc?.toString();

          if (trackId) {
            audioLevels.set(trackId, audioLevel);
          }
        }
      });

      // Check each remote stream for speaking state
      this.remoteStreams.forEach((stream, participantId) => {
        const audioTracks = stream.getAudioTracks();
        if (audioTracks.length === 0) return;

        // Find audio level for this stream
        let maxAudioLevel = 0;
        audioLevels.forEach(level => {
          if (level > maxAudioLevel) {
            maxAudioLevel = level;
          }
        });

        // Determine if speaking (with some hysteresis to avoid flickering)
        const wasSpeaking = this.speakingState.get(participantId) ?? false;
        const isSpeaking = maxAudioLevel > SFUClient.VAD_THRESHOLD;

        // Only emit if state changed
        if (isSpeaking !== wasSpeaking) {
          this.speakingState.set(participantId, isSpeaking);

          this.emit("participant:speaking", {
            participantId,
            isSpeaking,
            audioLevel: maxAudioLevel,
          });
        }
      });
    } catch (error) {
      // Silently ignore stats errors to avoid console spam
    }
  }

  // ===========================================================================
  // Private Methods - WebSocket
  // ===========================================================================

  /**
   * Connect WebSocket to SFU
   */
  private async connectWebSocket(roomId: string): Promise<void> {
    // Read on every connect, reconnects included: a JWT lives 15 minutes, a
    // Space far longer.
    const jwt = await sfuJwt(this.userId);
    // Left while the token was fetched (a refresh can take the SDK's whole
    // timeout offline): a socket opened now would join the room after the
    // leave — and leaveRoom, which found no socket, will not close it.
    if (this.left) throw new CallMediaAfterEndError();
    return new Promise((resolve, reject) => {
      // The JWT (`?jwt=`, the name the gateway's upgrade auth reads — a WS
      // constructor takes no headers) is who is calling, and names the
      // namespace too: the app holds no key. It is the only
      // identity the SFU takes (its account_id, sfuJwt): nothing the client
      // says of itself is sent.
      const wsBase = this.gatewayBaseUrl.replace(/^http/, "ws");
      const url = `${wsBase}/v1/webrtc/signal?room=${encodeURIComponent(roomId)}&jwt=${encodeURIComponent(jwt)}`;

      console.log("[SFUClient] Connecting to:", url.replace(encodeURIComponent(jwt), "***"));

      // Two facts, apart: the join is decided (welcomed, or failed before the
      // welcome), and the room took this device (welcomed). Only a socket that
      // was welcomed can lose the room; one that failed first is this join's
      // failure, closed and detached here, and says nothing more.
      let settled = false;
      let welcomed = false;
      const socket = new WebSocket(url);
      this.socket = socket;
      // This socket's events only: one this client replaced or closed itself
      // says nothing about the room.
      const current = () => this.socket === socket;
      const fail = (reason: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (current()) this.socket = null;
        this.closeSocket(socket, "join_failed");
        reject(reason);
      };

      // Single timeout covers both connection AND welcome message
      const timeout = setTimeout(() => {
        console.error("[SFUClient] Connection timeout - WebSocket state:", socket.readyState);
        fail(new Error("SFU connection timeout (no welcome received within 15s)"));
      }, 15000);

      socket.onopen = () => {
        if (!current()) return;
        // The room only: the SFU names this peer by the session's account.
        socket.send(JSON.stringify({ type: "join", data: { roomId } }));
        console.log("[SFUClient] WebSocket connected, sent join");
      };

      socket.onerror = (error: Event) => {
        // A refused upgrade (no admission, a revoked one, too many joins) is an
        // HTTP answer React Native does not expose: it arrives as this error
        // and a close with no code, and the reconnect asks for the admission
        // again (readmit) before trying.
        const errorEvent = error as any;
        const expected = this.expectedClose.get(socket);
        if (expected) {
          // A socket the room announced it would drop (kicked, draining) or
          // this client closed: its error is the close, not a fault.
          logger.info("sfu.closed", { reason: expected, event: "error" });
        } else {
          logger.error("sfu.socket_error", {
            message: errorEvent?.message || null,
            socketState: socket.readyState,
            welcomed,
          });
        }
        fail(new Error("WebSocket connection failed"));
      };

      socket.onclose = (event: WebSocketCloseEvent) => {
        // The SFU never sends a close frame (it drops the connection), so the
        // code says nothing beyond "closed": what the room said before closing
        // (`kicked`, `server-draining`) is what is acted on.
        const expected = this.expectedClose.get(socket);
        if (expected) {
          logger.info("sfu.closed", { reason: expected, event: "close", code: event.code ?? null });
        } else {
          logger.info("sfu.socket_closed", {
            code: event.code ?? null,
            reason: event.reason || null,
            current: current(),
            welcomed,
          });
        }
        if (!welcomed) {
          fail(new Error(`WebSocket closed before welcome: ${event.code ?? "no code"}`));
          return;
        }
        if (current()) this.connectionLost("socket_closed");
      };

      socket.onmessage = event => {
        if (!current()) return;
        let message: WSMessage;
        try {
          message = JSON.parse(event.data);
        } catch (error) {
          logger.error("sfu.message_unreadable", { error: String(error) });
          return;
        }
        this.handleMessage(
          message,
          value => {
            if (settled) return;
            settled = true;
            welcomed = true;
            clearTimeout(timeout);
            resolve(value);
          },
          fail,
        );
      };
    });
  }

  /**
   * Send message to server
   */
  private sendMessage(message: WSMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    } else {
      logger.warn("sfu.send_socket_not_open", { type: message.type });
    }
  }

  /**
   * Say goodbye to the room — only on a socket that is OPEN. After a kick, a
   * drain or a drop there is no socket to say it on, and the room already knows: skipped, with the reason the socket went, not warned about.
   */
  private sendLeave(): void {
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "leave" }));
      return;
    }
    logger.info("sfu.leave_skipped", {
      reason: socket ? "socket_not_open" : (this.lastDropReason ?? "no_socket"),
      socketState: socket?.readyState ?? null,
    });
  }

  /** Close a socket this client lets go of, naming why before it closes. */
  private closeSocket(socket: WebSocket, reason: string): void {
    this.expectedClose.set(socket, reason);
    this.lastDropReason = reason;
    socket.close();
  }

  /**
   * Handle incoming WebSocket message
   */
  private handleMessage(
    message: WSMessage,
    resolveJoin?: (value: void) => void,
    rejectJoin?: (reason: any) => void,
  ): void {
    console.log(`[SFUClient] Received message: ${message.type}`);

    switch (message.type) {
      case "welcome":
        this.handleWelcome(message.data as WelcomeData, resolveJoin, rejectJoin);
        break;

      case "offer":
        void this.negotiate("handleOffer", pc => this.handleOffer(pc, message.data));
        break;

      case "answer":
        void this.negotiate("handleAnswer", pc => this.handleAnswer(pc, message.data));
        break;

      case "ice-candidate":
        void this.negotiate("iceCandidate", pc => this.handleIceCandidate(pc, message.data));
        break;

      case "participant-joined":
        if (message.data.participant) {
          this.notePeer(message.data.participant.peerId, message.data.participant.userId);
        }
        this.emit("participant:joined", { participant: message.data.participant });
        break;

      case "participant-left":
        this.handleParticipantLeft(message.data.peerId);
        break;

      case "track-added":
        // A forwarded track's stream id is its sender's peer id; the message
        // says whose account that peer is. It precedes the offer that carries
        // the track, so the track's owner is known before the track arrives.
        this.notePeer(message.data.peerId, message.data.userId);
        this.emit("track:added", {
          participantId: message.data.peerId,
          userId: message.data.userId,
          trackId: message.data.trackId,
          streamId: message.data.streamId,
          kind: message.data.kind,
        });
        break;

      case "track-removed":
        this.emit("track:removed", {
          participantId: message.data.peerId,
          trackId: message.data.trackId,
          kind: message.data.kind,
        });
        break;

      // The SFU's own TURN credentials, and their renewal every 10 minutes.
      // Not used: the call's ICE servers are the
      // namespace's 24 h credential (TurnService), the same one every call
      // uses, set when the peer connection is made and kept for its life.
      case "turn-credentials":
      case "refresh-credentials":
        logger.info("sfu.turn_from_sfu_unused", {
          type: message.type,
          ttl: message.data?.ttl ?? null,
        });
        break;

      // The application let this device's person go from the room — removed
      // by a moderator, the Space over, the seat freed after a silence — or the
      // admission it joined on ended. Which of them is the application's to
      // say: the reconnect asks it at once (readmit), and a removal or an end
      // is its refusal. A seat freed after a silence (the app was suspended)
      // is taken again, and the call goes on.
      case "kicked":
        logger.warn("sfu.kicked", { code: message.data?.code ?? null });
        this.announceClose(`kicked:${message.data?.code ?? "unknown"}`);
        this.connectionLost(`kicked:${message.data?.code ?? "unknown"}`, true);
        break;

      // The SFU is shutting down: the room moves to another one, and this
      // device with it, before the drain closes the socket.
      case "server-draining":
        logger.info("sfu.server_draining", { timeoutMs: message.data?.timeoutMs ?? null });
        this.announceClose("server_draining");
        this.connectionLost("server_draining", true);
        break;

      case "participant-state": {
        const d = message.data;
        if (
          typeof d?.userId !== "string" ||
          (d.kind !== "audio" && d.kind !== "video") ||
          typeof d.enabled !== "boolean"
        ) {
          logger.warn("sfu.participant_state_unreadable", {});
          break;
        }
        this.emit("participant:state", {
          userId: d.userId,
          kind: d.kind,
          enabled: d.enabled,
          forced: d.forced === true,
        });
        break;
      }

      case "error": {
        const code = typeof message.data?.code === "string" ? message.data.code : "unknown";
        const err = new SfuServerError(code, message.data?.message ?? "");
        if (code === "offer_failed") {
          // The SFU refused our offer: this device's media is not in the room
          // until a later offer of ours is taken. Named on its own, since the
          // usual cause is the SFU's offer crossing ours (handleOffer).
          logger.error("sfu.offer_refused", {
            signalingState: this.peerConnection?.signalingState ?? null,
            message: message.data?.message ?? null,
          });
        } else {
          logger.error("sfu.server_error", { code, message: message.data?.message ?? null });
        }
        if (resolveJoin && !this.isConnected) {
          // Before the welcome: the join itself was refused.
          rejectJoin?.(err);
        } else {
          this.emit("error", { error: err, context: code });
        }
        break;
      }

      default:
        console.log(`[SFUClient] Unknown message type: ${message.type}`);
    }
  }

  /**
   * Handle welcome message (connection established)
   */
  private handleWelcome(
    data: WelcomeData,
    resolve?: (value: void) => void,
    reject?: (reason: unknown) => void,
  ): void {
    if (typeof data?.peerId !== "string" || !Array.isArray(data.participants)) {
      logger.error("sfu.welcome_unreadable", {});
      reject?.(new SfuServerError("invalid_welcome", "the SFU's welcome names no peer"));
      return;
    }
    if (data.roomId !== this.roomId) {
      logger.error("sfu.welcome_other_room", {});
      reject?.(new SfuServerError("room_mismatch", "the SFU welcomed this device to another room"));
      return;
    }
    this.participantId = data.peerId;
    this.isConnected = true;
    logger.info("sfu.welcome", { participants: data.participants.length });

    // The welcome is the room as it is. After a reconnect, the streams held
    // belong to the closed connection (each comes again on this one), and a
    // person who left while this device was away is gone without the
    // participant-left that would have said so.
    const before = new Set(this.peerUser.values());
    for (const userId of this.remoteStreams.keys()) {
      this.emit("remote:stream_removed", { participantId: userId });
    }
    this.peerUser.clear();
    this.peerStreams.clear();
    this.shownPeer.clear();
    this.remoteStreams.clear();
    for (const p of data.participants) this.notePeer(p.peerId, p.userId);
    const now = new Set(this.peerUser.values());
    for (const userId of before) {
      if (!now.has(userId)) this.emit("participant:left", { participantId: userId });
    }

    this.emit("connected", {
      roomId: data.roomId,
      participantId: data.peerId,
      participants: data.participants,
    });

    // Start voice activity detection
    this.startVADMonitoring();

    void this.createAndSendOffer();

    resolve?.();
  }

  // ===========================================================================
  // Negotiation
  // ===========================================================================

  /**
   * Run one SDP or ICE step after every step before it. The socket delivers in
   * order but each step awaits the native side; run as they arrived, a candidate
   * met a description still being set and an answer could overtake its offer.
   *
   * A step is bound to the connection it was queued for: after a reconnect the
   * old connection's leftovers are dropped, said, never applied to the new one.
   * A step that throws is reported as `error` with the step's name and does not
   * stop the ones after it.
   */
  private negotiate(step: string, run: (pc: RTCPeerConnection) => Promise<void>): Promise<void> {
    const pc = this.peerConnection;
    return this.negotiateStrict(step, run).catch((error: unknown) => {
      const err = error instanceof Error ? error : new Error(String(error));
      // A step the leave closed the connection under — the SFU's offer that
      // arrived as the Space ended or this device was removed. That is the
      // end of the call, not a failure of it: said as such, and not reported
      // as a call error after the call is gone.
      // A step whose connection was dropped under it (a reconnect closed it):
      // the new connection negotiates afresh, so this one has nothing to fail.
      if (!this.left && this.peerConnection !== pc) {
        logger.info("sfu.negotiation_cut_by_reconnect", {
          step,
          signalingState: pc?.signalingState,
          error: err.message,
        });
        return;
      }
      if (this.left) {
        logger.info("sfu.negotiation_cut_by_leave", {
          step,
          signalingState: pc?.signalingState,
          error: err.message,
        });
        return;
      }
      logger.error("sfu.negotiation_failed", {
        step,
        signalingState: pc?.signalingState,
        error: err.message,
      });
      this.emit("error", { error: err, context: step });
    });
  }

  /**
   * `negotiate`'s queue, with the step's failure handed to the caller instead of
   * reported: for a step whose caller has something to undo (the camera). The
   * chain goes on after a failure either way.
   */
  private negotiateStrict(
    step: string,
    run: (pc: RTCPeerConnection) => Promise<void>,
  ): Promise<void> {
    const pc = this.peerConnection;
    if (!pc) {
      logger.warn("sfu.negotiation_without_connection", { step });
      return Promise.resolve();
    }
    const done = this.negotiation.then(async () => {
      if (this.peerConnection !== pc) {
        logger.info("sfu.negotiation_stale", { step });
        return;
      }
      // The call is over (leaveRoom): a step still queued has no connection
      // to serve. Said by name, never applied.
      if (this.left) {
        logger.info("sfu.negotiation_after_leave", { step });
        return;
      }
      await run(pc);
    });
    this.negotiation = done.catch(() => undefined);
    return done;
  }

  /**
   * Offer this device's media to the SFU — once per connection, after the
   * welcome. Microphone and camera are switched by enabling their tracks, so
   * nothing renegotiates from this side again (an ICE restart aside).
   */
  private createAndSendOffer(): Promise<void> {
    return this.negotiate("createOffer", async pc => {
      if (pc.signalingState !== "stable") {
        logger.warn("sfu.offer_not_stable", { signalingState: pc.signalingState });
        return;
      }
      // No offerToReceive*: the m-lines are this device's own tracks, and the
      // SFU offers the room's media itself. A receive-only video m-line asked for
      // here (a Space joins without a camera) met an SFU
      // transceiver set to send with nothing to send, which the SFU's pion reads
      // as "renegotiation needed" on every return to stable: an offer, an
      // answer, again, for the whole call (1133 in a few minutes), and a video track in its answer that names no peer
      // (`sfu.track_from_unknown_peer`).
      const offer = await pc.createOffer({} as any);
      await pc.setLocalDescription(offer as any);
      this.sendMessage({ type: "offer", data: { sdp: offer.sdp } });
      logger.info("sfu.offer_sent", {});
    });
  }

  /**
   * The SFU offers whenever the room's media changes. If its offer crosses
   * ours (it offers the room's existing tracks right after the welcome, the
   * moment this device offers its own), one side has to give way. It is never
   * this one: giving way means rolling back our offer, and on iOS a rollback
   * left the phone sending no audio for the rest of the call (commit 85cda08e). Its offer is set aside, said; the SFU is the
   * side that rolls back and offers again once ours is answered.
   */
  private async handleOffer(pc: RTCPeerConnection, data: { sdp: string }): Promise<void> {
    if (pc.signalingState === "have-local-offer") {
      logger.warn("sfu.offer_glare", { kept: "local", setAside: "remote" });
      // Its ufrag is kept so the candidates it trickles for that offer are named
      // for what they are when they meet our answer.
      this.setAsideUfrag = sdpTransport(data.sdp).bundle?.ufrag ?? null;
      return;
    }
    await pc.setRemoteDescription(
      new RTCSessionDescription({ type: "offer", sdp: data.sdp } as any),
    );
    await this.flushPendingCandidates(pc);
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer as any);
    this.sendMessage({ type: "answer", data: { sdp: answer.sdp } });
    logger.info("sfu.answer_sent", {});
  }

  private async handleAnswer(pc: RTCPeerConnection, data: { sdp: string }): Promise<void> {
    if (pc.signalingState !== "have-local-offer") {
      // Not an answer to anything this connection asked: applying it throws.
      logger.warn("sfu.answer_unexpected", { signalingState: pc.signalingState });
      return;
    }
    await pc.setRemoteDescription(
      new RTCSessionDescription({ type: "answer", sdp: data.sdp } as any),
    );
    await this.flushPendingCandidates(pc);
    logger.info("sfu.answer_applied", {});
  }

  private async handleIceCandidate(
    pc: RTCPeerConnection,
    data: { candidate: string; sdpMid: string; sdpMLineIndex: number },
  ): Promise<void> {
    const candidate: RTCIceCandidateInit = {
      candidate: data.candidate,
      sdpMid: data.sdpMid,
      sdpMLineIndex: data.sdpMLineIndex,
    };
    if (!pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return;
    }
    await this.addJudgedCandidate(pc, candidate, false);
  }

  private async flushPendingCandidates(pc: RTCPeerConnection): Promise<void> {
    // Judged here, against the description just set, not the one current when
    // the candidate was queued: a renegotiation that changed the ufrag in
    // between makes the queued ones stale.
    const pending = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const candidate of pending) {
      await this.addJudgedCandidate(pc, candidate, true);
    }
  }

  /**
   * Every candidate is judged against the remote description it would be added
   * to. A stale one (an earlier ICE generation) is dropped by name; a refused
   * current one is the defect and names itself.
   */
  private async addJudgedCandidate(
    pc: RTCPeerConnection,
    candidate: RTCIceCandidateInit,
    queued: boolean,
  ): Promise<void> {
    const remote = pc.remoteDescription as { sdp?: string } | null;
    const judgement = judgeCandidate(candidate, remote?.sdp ?? "", this.setAsideUfrag);
    if (judgement.verdict === "unknown_mid") {
      logger.info(judgement.setAside ? "sfu.candidate_set_aside" : "sfu.candidate_unknown_mid", {
        mid: judgement.mid,
        ufrag: judgement.ufrag,
        remote_mids: judgement.remoteMids,
        bundle_ufrag: judgement.bundleUfrag,
        signalingState: pc.signalingState,
      });
      return;
    }
    if (judgement.verdict === "remap") {
      logger.info("sfu.candidate_remapped", {
        from_mid: judgement.fromMid,
        to_mid: judgement.toMid,
      });
      candidate = {
        ...candidate,
        sdpMid: judgement.toMid,
        sdpMLineIndex: judgement.toIndex,
      };
    }
    if (judgement.verdict === "stale") {
      logger.info("sfu.candidate_stale", {
        ufrag: judgement.ufrag,
        current_ufrag: judgement.currentUfrag,
        mid: candidate.sdpMid ?? null,
        // A candidate of the NEXT generation that beat its answer is told from
        // an old one by this: have-local-offer means a restart is in flight.
        signalingState: pc.signalingState,
      });
      return;
    }
    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate as any));
    } catch (error) {
      // One candidate the native side refuses leaves the others; ICE fails
      // visibly on its own if none is usable.
      logger.warn("sfu.candidate_refused", {
        error: String(error),
        queued,
        ufrag: judgement.ufrag,
        current_ufrag: judgement.verdict === "remap" ? judgement.ufrag : judgement.currentUfrag,
        mid: candidate.sdpMid ?? null,
        mLineIndex: candidate.sdpMLineIndex ?? null,
        remote_mids: judgement.remoteMids,
        signalingState: pc.signalingState,
      });
    }
  }

  // ===========================================================================
  // Peers
  // ===========================================================================

  /** Record whose account a peer is. Both come from the SFU, never inferred. */
  private notePeer(peerId: string | undefined, userId: string | undefined): void {
    if (!peerId || !userId) {
      logger.warn("sfu.peer_unnamed", { hasPeerId: !!peerId, hasUserId: !!userId });
      return;
    }
    this.peerUser.set(peerId, userId);
  }

  /**
   * A forwarded track arrived. Its stream id is its sender's peer id; the
   * person it shows is whoever that peer belongs to. A person on two devices
   * is shown by the peer whose media came last.
   */
  private receiveTrack(peerId: string, stream: MediaStream, track: any): void {
    const userId = this.peerUser.get(peerId);
    if (!userId) {
      // track-added names every peer before the offer that carries its track,
      // so this is the protocol broken, not a person to guess at.
      logger.error("sfu.track_from_unknown_peer", { kind: track.kind });
      return;
    }
    const known = this.peerStreams.get(peerId) === stream;
    this.peerStreams.set(peerId, stream);
    this.shownPeer.set(userId, peerId);
    this.remoteStreams.set(userId, stream);
    logger.info("sfu.track_received", { kind: track.kind, sameStream: known });
    // Emitted again for a track added to a stream already shown, so the screen
    // picks up the camera that arrived after the microphone.
    this.emit("remote:stream", { participantId: userId, stream });

    track.onended = () => {
      this.emit("track:removed", { participantId: peerId, trackId: track.id, kind: track.kind });
    };
  }

  /**
   * One peer left. The person leaves only if it was their last: a device that
   * reconnected is already back as a new peer, and its old peer's departure —
   * which can arrive after — must not take the person, their media or their
   * place on stage with it.
   */
  private handleParticipantLeft(peerId: string): void {
    const userId = this.peerUser.get(peerId);
    this.peerUser.delete(peerId);
    this.peerStreams.delete(peerId);
    if (!userId) {
      logger.warn("sfu.left_unknown_peer", {});
      return;
    }

    const remaining = [...this.peerUser.entries()].filter(([, u]) => u === userId);
    if (this.shownPeer.get(userId) === peerId) {
      this.shownPeer.delete(userId);
      this.remoteStreams.delete(userId);
      const next = remaining.map(([p]) => p).find(p => this.peerStreams.has(p));
      if (next) {
        const stream = this.peerStreams.get(next)!;
        this.shownPeer.set(userId, next);
        this.remoteStreams.set(userId, stream);
        this.emit("remote:stream", { participantId: userId, stream });
      } else {
        this.emit("remote:stream_removed", { participantId: userId });
      }
    }

    if (remaining.length > 0) {
      logger.info("sfu.peer_left_person_stays", { peersLeft: remaining.length });
      return;
    }
    this.emit("participant:left", { participantId: userId });
  }

  /**
   * The room has said it is about to drop the current socket (a kick, a
   * drain): recorded before the drop, so that the socket's error and close
   * are read as that and not as a fault.
   */
  private announceClose(reason: string): void {
    if (this.socket) this.expectedClose.set(this.socket, reason);
  }

  /**
   * The room is lost — the socket closed after the welcome, the admission
   * ended, the SFU is draining, media failed and could not be restarted.
   * Reconnects, one run at a time: whatever else says so meanwhile is the same
   * loss. `now`: the first try without waiting.
   */
  private connectionLost(why: string, now = false): void {
    // Before a welcome nothing was lost: the join under way fails on its own.
    if (this.left || this.over || this.reconnecting || !this.roomId || !this.isConnected) return;
    logger.warn("sfu.connection_lost", { why });
    this.isConnected = false;
    this.reconnecting = true;
    void this.reconnect(now, why);
  }

  /**
   * Each try: drop what is left of the last connection (the call's capture
   * stays), wait (1 s, 2 s, 4 s, 8 s, 16 s), be admitted again, connect. A
   * refusal to admit ends it; any other failure is the next try, and the last
   * one failing is the room lost for good.
   */
  private async reconnect(now: boolean, why: string): Promise<void> {
    for (let attempt = 1; attempt <= MAX_RECONNECT_ATTEMPTS; attempt++) {
      this.dropConnection(why);
      const delay =
        now && attempt === 1 ? 0 : Math.min(1000 * 2 ** (attempt - 1), MAX_RECONNECT_DELAY_MS);
      await sleep(delay);
      if (this.left || this.over) return;
      try {
        if (this.readmit) await this.readmit();
        if (this.left || this.over) return;
        await this.connect();
        this.reconnecting = false;
        logger.info("sfu.reconnected", { attempt });
        return;
      } catch (error) {
        if (this.left || this.over) return;
        if (error instanceof SfuReadmitRefusedError) {
          this.reconnecting = false;
          this.finish("refused", error);
          return;
        }
        logger.warn("sfu.reconnect_failed", { attempt, error: String(error) });
      }
    }
    this.reconnecting = false;
    this.finish("connection_lost");
  }

  /** Close the last connection's socket and peer connection; the call's capture stays. */
  private dropConnection(reason: string): void {
    this.isConnected = false;
    const socket = this.socket;
    this.socket = null;
    if (socket) this.closeSocket(socket, reason);
    this.peerConnection?.close();
    this.peerConnection = null;
    this.pendingCandidates = [];
    this.setAsideUfrag = null;
  }

  /**
   * The room is over for this client: said once, as `disconnected`. The call's
   * own end (CallManager) releases the media and leaves.
   */
  private finish(reason: SFUDisconnectReason, error?: Error): void {
    if (this.over || this.left) return;
    this.over = true;
    this.dropConnection(`finished:${reason}`);
    this.stopQualityMonitoring();
    this.stopVADMonitoring();
    this.emit("disconnected", { roomId: this.roomId ?? "", reason, error });
  }

  /**
   * Media failed under a socket that still stands: restarted over it (ICE
   * restart, keeping the peer), else the room is lost.
   */
  private async recoverMedia(pc: RTCPeerConnection): Promise<void> {
    if (this.peerConnection !== pc || !this.isConnected || this.reconnecting) return;
    logger.warn("sfu.media_failed", {});
    const restarted = await this.attemptIceRestart();
    if (this.peerConnection !== pc) return;
    if (restarted) {
      logger.info("sfu.ice_restarted", {});
      return;
    }
    this.connectionLost("media_failed");
  }

  /**
   * Attempt ICE restart without full reconnection
   */
  private async attemptIceRestart(): Promise<boolean> {
    if (!this.peerConnection || !this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }

    // Through the same chain as every other step: a restart offer made while
    // an answer is still being applied would cross it.
    let sent = false;
    await this.negotiate("iceRestart", async pc => {
      if (pc.signalingState !== "stable") {
        logger.warn("sfu.ice_restart_not_stable", { signalingState: pc.signalingState });
        return;
      }
      try {
        // No offerToReceive*, as in createAndSendOffer: the m-lines are the tracks.
        const offer = await pc.createOffer({ iceRestart: true } as any);
        await pc.setLocalDescription(offer as any);
        this.sendMessage({ type: "offer", data: { sdp: offer.sdp, iceRestart: true } });
        sent = true;
      } catch (error) {
        // Not the call's error: a restart that cannot be made goes on to the
        // reconnect (recoverMedia → connectionLost), which is what decides.
        logger.warn("sfu.ice_restart_failed", { error: String(error) });
      }
    });
    if (!sent) return false;

    return new Promise(resolve => {
      const checkState = setInterval(() => {
        const pc = this.peerConnection as any;
        if (pc?.iceConnectionState === "connected" || pc?.iceConnectionState === "completed") {
          clearTimeout(timeout);
          clearInterval(checkState);
          resolve(true);
        }
      }, 500);
      const timeout = setTimeout(() => {
        clearInterval(checkState);
        resolve(false);
      }, 10000);
    });
  }

  // ===========================================================================
  // Getters
  // ===========================================================================

  /**
   * Check if connected
   */
  getIsConnected(): boolean {
    return this.isConnected;
  }

  /**
   * Get current room ID
   */
  getRoomId(): string | null {
    return this.roomId;
  }

  /**
   * Get participant ID
   */
  getParticipantId(): string | null {
    return this.participantId;
  }

  // ===========================================================================
  // Cleanup
  // ===========================================================================

  /**
   * Full cleanup
   */
  async cleanup(): Promise<void> {
    await this.leaveRoom();
    this.removeAllListeners();
  }
}

// SFUClient has NO module-level singleton. It is constructed per group call
// by CallManager (via GroupCallHandler.initiateGroupCall / joinGroupCallById)
// and held as an instance field. Lifecycle bound to the active group Call
// — cleaned up on call end via CallManager.cleanup().
//
// Industry pattern: SFU room connection state is per-call — a per-call
// instance, never shared across calls.
