/**
 * Call Types
 * Core type definitions for voice and video calling
 */

// =============================================================================
// Enums
// =============================================================================

/**
 * Call state machine states
 */
export enum CallState {
  /** No active call */
  IDLE = "IDLE",
  /** Outgoing call initiated, waiting for response */
  CALLING = "CALLING",
  /** Incoming call, device is ringing */
  RINGING = "RINGING",
  /** Call accepted, establishing WebRTC connection */
  CONNECTING = "CONNECTING",
  /** WebRTC connection established, media flowing */
  CONNECTED = "CONNECTED",
  /** Call is on hold */
  ON_HOLD = "ON_HOLD",
  /** Reconnecting after network interruption */
  RECONNECTING = "RECONNECTING",
  /** Call ended normally or due to error */
  ENDED = "ENDED",
}

/**
 * Call type
 */
export enum CallType {
  AUDIO = "AUDIO",
  VIDEO = "VIDEO",
  GROUP_AUDIO = "GROUP_AUDIO",
  GROUP_VIDEO = "GROUP_VIDEO",
}

/**
 * Call direction
 */
export enum CallDirection {
  INCOMING = "INCOMING",
  OUTGOING = "OUTGOING",
}

/**
 * What a block stops: the whole person (their messages, requests and calls), or
 * only their calls. Two blocks, two reasons for the end of a call.
 */
export type CallBlockScope = "USER" | "CALLS";

/** A call's end that the server records as a block's: whose block, and which. */
export interface CallEndedByBlock {
  blockerUserId: string;
  scope: CallBlockScope;
}

/**
 * Call end reason
 */
export enum CallEndReason {
  /** Normal hang up by local user */
  LOCAL_HANGUP = "LOCAL_HANGUP",
  /** Normal hang up by remote user */
  REMOTE_HANGUP = "REMOTE_HANGUP",
  /** Call ended by remote party */
  ENDED_BY_REMOTE = "ENDED_BY_REMOTE",
  /** Call ended by user */
  ENDED_BY_USER = "ENDED_BY_USER",
  /** Call was rejected */
  REJECTED = "REJECTED",
  /** Call was declined */
  DECLINED = "DECLINED",
  /** Call was not answered (timeout) */
  NO_ANSWER = "NO_ANSWER",
  /** Call timed out */
  TIMEOUT = "TIMEOUT",
  /** Caller cancelled before answer */
  CANCELLED = "CANCELLED",
  /** Remote user is busy on another call */
  BUSY = "BUSY",
  /** Call answered on another device */
  ANSWERED_ELSEWHERE = "ANSWERED_ELSEWHERE",
  /**
   * Declined on another device of this account: a decline of the account, kept here
   * as one (DECLINED, seen) and never told to the caller from here — the declining device did.
   */
  DECLINED_ELSEWHERE = "DECLINED_ELSEWHERE",
  /** Network error */
  NETWORK_ERROR = "NETWORK_ERROR",
  /** Call failed */
  FAILED = "FAILED",
  /** Media error (camera/mic access) */
  MEDIA_ERROR = "MEDIA_ERROR",
  /** WebRTC connection failed */
  CONNECTION_FAILED = "CONNECTION_FAILED",
  /** This account blocked the other person: a block ends the 1:1 call */
  BLOCKED_BY_YOU = "BLOCKED_BY_YOU",
  /** The other person blocked this account: a block ends the 1:1 call */
  BLOCKED_BY_THEM = "BLOCKED_BY_THEM",
  /**
   * This account blocked CALLS from the other person: a call it was rung by
   * ends. A reason of its own — the text says what was blocked —
   * and there is no one for the other side: the person blocked is never told
   * (their call ends as any remote hang-up).
   */
  CALLS_BLOCKED_BY_YOU = "CALLS_BLOCKED_BY_YOU",
  /** A moderator removed this user from the Space */
  REMOVED_FROM_SPACE = "REMOVED_FROM_SPACE",
  /**
   * This user's membership of the group the Space runs in ended — they left
   * it (on any device) or were removed from it — while in the Space. Its own fact: not a kick from the Space, and the event that
   * says it (participant.removed-self) does not say which of the two it was.
   */
  GROUP_MEMBERSHIP_ENDED = "GROUP_MEMBERSHIP_ENDED",
  /**
   * Nobody was rung: every device of the person refused the ring as over its
   * hour's ring budget (`RATE_LIMITED` `door_ring_budget`).
   * Not a failure of the call and not the person's answer: a limit, said as one.
   */
  RING_LIMITED = "RING_LIMITED",
  /**
   * The other person's device in the call was removed from their verified roster while the call
   * was on: this phone drops it at once. The gateway no longer closes a
   * removed device's sockets, so the call ends here by this name, and nothing is sent to it.
   */
  PEER_DEVICE_REMOVED = "PEER_DEVICE_REMOVED",
  /**
   * The group call's host removed this phone's seat: its part is over, and the seat can
   * never be joined again. Said as its own fact.
   */
  REMOVED_FROM_CALL = "REMOVED_FROM_CALL",
  /** Call ended due to unknown error */
  ERROR = "ERROR",
}

/**
 * Participant role in group calls
 */
export enum CallParticipantRole {
  /** Call initiator */
  HOST = "HOST",
  /** Regular participant */
  PARTICIPANT = "PARTICIPANT",
}

/**
 * Participant connection state
 */
export enum ParticipantConnectionState {
  CONNECTING = "CONNECTING",
  CONNECTED = "CONNECTED",
  DISCONNECTED = "DISCONNECTED",
  FAILED = "FAILED",
}

// =============================================================================
// Interfaces
// =============================================================================

/**
 * Call participant info — unified for caller, callee, group hosts, group
 * members. Single source of truth for per-user data in the Call object:
 * displayName + avatar (incl. encryption settings) live here once, every UI
 * consumer reads through `getCaller(call) / getCallee(call) / participants`.
 *
 * Resolved once at call construction (outgoing) or incoming-call envelope
 * arrival (incoming) by `CallManager.resolveUserProfile`. Snapshot semantics:
 * does not update mid-call if the user changes their profile.
 */
export interface CallParticipant {
  /** User ID */
  userId: string;
  /** Display name (display_name → username → undefined) */
  displayName?: string;
  /** Avatar URL (typically an IPFS CID for encrypted, full URL for plain) */
  avatarUrl?: string;
  /**
   * Per-user avatar encryption key. Required to decrypt avatars stored as
   * encrypted blobs on IPFS (`avatar_encryption_key` column on users table).
   * Absent for plain avatars.
   */
  avatarEncryptionKey?: string;
  /**
   * True when avatar comes from custom user upload (vs NFT or default).
   * Drives UI fallback rendering.
   */
  isUserAvatar?: boolean;
  /** Role in the call */
  role: CallParticipantRole;
  /** Connection state */
  connectionState: ParticipantConnectionState;
  /** Whether audio is muted */
  isAudioMuted: boolean;
  /** Whether video is enabled */
  isVideoEnabled: boolean;
  /** Whether screen sharing is active */
  isScreenSharing: boolean;
  /** Whether this participant is speaking (voice activity) */
  isSpeaking: boolean;
  /** Audio level (0-1) for voice activity indicator */
  audioLevel: number;
  /** Remote video stream */
  videoStream?: MediaStream;
  /** Remote audio stream */
  audioStream?: MediaStream;
  /** When the participant joined */
  joinedAt: number;
  /**
   * A mesh call's tile state: rung, didn't answer, or its pair's
   * connection. Absent on a 1:1 or Space participant.
   */
  meshStatus?: MeshPartyStatus;
}

/**
 * What a mesh call's party is beyond its media: rung, its pair's state, or — for a moment before
 * the tile leaves — that a rung person did not answer or declined.
 * `unnamed`: someone is in the call on a seat this phone shows nobody on (its
 * roster cannot name it, or it refused the person): a tile with no name and no
 * picture, never paired.
 */
export type MeshPartyStatus =
  "ringing" | "no_answer" | "declined" | "connecting" | "connected" | "reconnecting" | "unnamed";

/**
 * What a tile says: a party's status, or "adding" — a person of the add this phone is running
 * who is no party of the call yet (`callTilesOf`). "adding" is a tile's alone: no participant
 * ever holds it.
 */
export type MeshTileStatus = MeshPartyStatus | "adding";

/** The participant key of the tile of seat `seatId` that this phone shows nobody on. */
export function unnamedTileKey(seatId: string): string {
  return `unnamed:${seatId}`;
}

/** A rung person who did not come (no answer, or declined): shown briefly, then gone, holding no seat. */
export function isDepartingTile(status: MeshTileStatus | undefined): boolean {
  return status === "no_answer" || status === "declined";
}

/**
 * Call session info
 */
export interface Call {
  /** Unique call ID */
  callId: string;
  /** Conversation ID this call belongs to */
  conversationId: string;
  /** Call type (audio/video) */
  callType: CallType;
  /** Call direction */
  direction: CallDirection;
  /** Current call state */
  state: CallState;
  /**
   * Call initiator user ID. Display info lives on the corresponding
   * `participants.get(callerId)` entry — use `getCaller(call)` helper.
   */
  callerId: string;
  /**
   * Call recipient user ID (for 1:1 calls). Display info lives on the
   * corresponding `participants.get(calleeId)` entry — use `getCallee(call)`.
   * Undefined for group calls.
   */
  calleeId?: string;
  /** Whether this is a group call */
  isGroupCall: boolean;
  /**
   * The seat this device holds in the Space (group calls), once the server gave
   * it one: what the heartbeat and the leave name. `callId` is the Space id.
   */
  space?: { deviceId: string; seatKey: string };
  /**
   * Present on a mesh call of up to 4: a 1:1 call that a
   * party added people to, and the call an added person joined. Absent on a
   * 1:1 call nobody added to, and on a Space. See `callKind`.
   */
  mesh?: MeshCallInfo;
  /** Participants in the call */
  participants: Map<string, CallParticipant>;
  /** Local participant info */
  localParticipant?: CallParticipant;
  /** When the call was initiated */
  startedAt: number;
  /** When the call was connected (media started) */
  connectedAt?: number;
  /**
   * When the media was lost and the call went RECONNECTING; unset again once it
   * reconnects. A call that ends without reconnecting lasted until here: the
   * screen said "Reconnecting…" from then on, and nobody talked.
   */
  reconnectingSince?: number;
  /** When the call ended */
  endedAt?: number;
  /** Call end reason */
  endReason?: CallEndReason;
  /** Call duration in seconds */
  duration: number;
  /** Whether local audio is muted */
  isLocalAudioMuted: boolean;
  /** Whether local video is enabled */
  isLocalVideoEnabled: boolean;
  /** Whether speaker is enabled */
  isSpeakerEnabled: boolean;
  /** Network quality indicator (0-5, 5 is best) */
  networkQuality: number;
}

/**
 * Call invite payload (sent via PubSub)
 */
export interface CallInvitePayload {
  /** Unique call ID */
  callId: string;
  /** Conversation ID */
  conversationId: string;
  /** Caller user ID */
  callerId: string;
  /** Caller display name */
  callerName?: string;
  /** Caller avatar URL */
  callerAvatar?: string;
  /** Call type */
  callType: CallType;
  /** Whether this is a group call */
  isGroupCall: boolean;
  /** WebRTC SDP offer (encrypted) */
  sdpOffer?: string;
  /** Timestamp */
  timestamp: number;
  /**
   * "mesh": a push ring into a mesh call this person was added to (the wake's `callKind`). Never a Space, whatever the conversation; its
   * `callerId` is the one who added them and `conversationId` their DM.
   */
  callKind?: "mesh";
  /** A mesh ring's seat (the ring seal's `ring_id`, carried to JS as the wake's `startedAt`). */
  ringId?: string;
}

/**
 * Call accept payload
 */
export interface CallAcceptPayload {
  callId: string;
  conversationId: string;
  accepterId: string;
  /** WebRTC SDP answer (encrypted) */
  sdpAnswer: string;
  timestamp: number;
}

/**
 * Call reject payload
 */
export interface CallRejectPayload {
  callId: string;
  conversationId: string;
  rejecterId: string;
  reason?: CallEndReason;
  timestamp: number;
}

/**
 * ICE candidate payload
 */
export interface ICECandidatePayload {
  callId: string;
  conversationId: string;
  senderId: string;
  /** ICE candidate (encrypted) */
  candidate: string;
  /** SDP mid */
  sdpMid?: string;
  /** SDP m-line index */
  sdpMLineIndex?: number;
  timestamp: number;
}

/**
 * Call end payload
 */
export interface CallEndPayload {
  callId: string;
  conversationId: string;
  enderId: string;
  reason: CallEndReason;
  duration?: number;
  timestamp: number;
}

/**
 * Media state change payload (mute/video toggle)
 */
export interface MediaStatePayload {
  callId: string;
  conversationId: string;
  userId: string;
  isAudioMuted?: boolean;
  isVideoEnabled?: boolean;
  timestamp: number;
}

/**
 * A reaction in a Space ("likes"): a moment, not a record — sealed per member
 * like every group frame, never stored. `emoji` is one of SPACE_REACTIONS.
 */
export interface ReactionPayload {
  callId: string;
  conversationId: string;
  userId: string;
  emoji: string;
  timestamp: number;
}

/** The reactions a Space shows; anything else received is dropped. */
export const SPACE_REACTIONS = ["❤️"] as const;

/**
 * Group call participant join/leave payload
 */
export interface ParticipantChangePayload {
  callId: string;
  conversationId: string;
  userId: string;
  displayName?: string;
  avatarUrl?: string;
  action: "join" | "leave";
  /** Initial audio mute state when joining */
  isAudioMuted?: boolean;
  /** Initial video enabled state when joining */
  isVideoEnabled?: boolean;
  timestamp: number;
}

/**
 * Video consent request - sent from host to participant
 * When host grants video permission, participant must consent to enable camera
 */
export interface VideoConsentRequestPayload {
  callId: string;
  conversationId: string;
  /** Host who is requesting consent */
  hostId: string;
  /** Target participant who must consent */
  targetUserId: string;
  timestamp: number;
}

/**
 * Video consent response - sent from participant to host
 * Participant accepts or declines the video permission
 */
export interface VideoConsentResponsePayload {
  callId: string;
  conversationId: string;
  /** Participant responding to the request */
  userId: string;
  /** What the participant answered: see VideoConsentAnswer. */
  answer: VideoConsentAnswer;
  timestamp: number;
}

/**
 * What a participant tells the host about a request for their camera. Three
 * facts, three words: they said yes (`accepted`), they said no (`declined`), or
 * they said yes and could not, because a moderator's camera-off holds (`held`) — which the host must not read as a refusal.
 */
export type VideoConsentAnswer = "accepted" | "declined" | "held";

/**
 * What answering a request for the camera did here (CallManager.respondToVideoConsent):
 * the camera `opened`, the request was `declined`, a moderator's decision kept
 * it `held` off, the person said yes and the camera did not open (`failed`:
 * the permission or the capture was refused, and `call:error` said so), or
 * there was no call to answer (`gone`).
 */
export type VideoConsentResult = "opened" | "declined" | "held" | "failed" | "gone";

/**
 * What a mesh call is beyond a call. `callId` on the Call is the
 * group call's id; `originCallId` the 1:1 call it grew from, kept so the screen
 * and CallKit (which keeps the 1:1's CXCall) do not flicker — null on the phone
 * of a person who was added, which never had the 1:1 call.
 */
export interface MeshCallInfo {
  originCallId: string | null;
  /** The added person's ring hangs on the DM with the one who added them. */
  ringConversationId: string | null;
  /**
   * Which ring rings here: the seat this person was rung onto,
   * the ring seal's `ring_id` and its sealed `group.seat` alike — a person added
   * again is rung onto a new seat. Names the ring's CallKit UUID and its decline.
   * Null on a call this phone did not join by a ring (the 1:1 call it grew from).
   */
  ringId: string | null;
}

/**
 * The id the native call surface knows this call by: the 1:1 call's for a call
 * that grew into a mesh (CallKit keeps its CXCall), else the call's.
 */
export function nativeCallIdOf(call: Pick<Call, "callId" | "mesh">): string {
  return call.mesh?.originCallId ?? call.callId;
}

/**
 * Whether `callId`, as a word about a ring names it (a sibling's answer or decline, a caller's
 * `call.taken`), is `call`: its own id, or the id its native ring carries. One reading for every
 * such word, so an answer and a decline naming the same ring end the same call.
 */
export function ringIsCall(call: Pick<Call, "callId" | "mesh">, callId: string): boolean {
  return call.callId === callId || nativeCallIdOf(call) === callId;
}

/** The three kinds of call: a 1:1, a mesh of up to 4, a Space (SFU). */
export type CallKind = "direct" | "mesh" | "space";

/**
 * Which kind `call` is. `isGroupCall` keeps meaning "a Space" everywhere it is
 * read; a mesh call is never `isGroupCall` (design 1.2 item 4).
 */
export function callKind(call: Pick<Call, "mesh" | "isGroupCall">): CallKind {
  if (call.mesh) return "mesh";
  return call.isGroupCall ? "space" : "direct";
}

// =============================================================================
// WebRTC Configuration
// =============================================================================

/**
 * WebRTC peer connection configuration
 */
export interface WebRTCConfig {
  /** ICE servers (STUN/TURN) */
  iceServers: RTCIceServer[];
  /** ICE transport policy */
  iceTransportPolicy?: RTCIceTransportPolicy;
  /** Bundle policy */
  bundlePolicy?: RTCBundlePolicy;
  /** RTCP mux policy */
  rtcpMuxPolicy?: RTCRtcpMuxPolicy;
}

/**
 * Media constraints for getUserMedia
 */
export interface MediaConstraints {
  audio: boolean | MediaTrackConstraints;
  video: boolean | MediaTrackConstraints;
  /** Video width (for custom constraints) */
  videoWidth?: number;
  /** Video height (for custom constraints) */
  videoHeight?: number;
  /** Frame rate (for custom constraints) */
  frameRate?: number;
}

// =============================================================================
// Pure-function accessors
// =============================================================================

/**
 * Get the call initiator's participant entry. Returns undefined if the
 * caller hasn't been resolved yet (cold-boot race, missing local user row).
 * UI consumers fall back to `call.callerId` (a UUID) or "Unknown" string.
 *
 * Co-located with the Call type per DDD convention — pure function, no DI.
 */
export function getCaller(call: Call): CallParticipant | undefined {
  return call.participants.get(call.callerId);
}

/**
 * Get the call recipient's participant entry (1:1 calls only). Returns
 * undefined for group calls or when callee hasn't been resolved yet.
 */
export function getCallee(call: Call): CallParticipant | undefined {
  if (!call.calleeId) return undefined;
  return call.participants.get(call.calleeId);
}

/**
 * Convenience: the resolved display name for the caller, with fallback
 * chain (participant.displayName → undefined). UI typically maps undefined
 * to "Unknown" at the render layer.
 */
export function getCallerName(call: Call): string | undefined {
  return getCaller(call)?.displayName;
}

/**
 * Convenience: the resolved display name for the callee (1:1 calls).
 */
export function getCalleeName(call: Call): string | undefined {
  return getCallee(call)?.displayName;
}

/**
 * True when this Call represents an incoming invite awaiting accept/reject.
 * Replaces the legacy duplicate `IncomingCallInfo` state in callStore — the
 * Call domain object IS the single source of truth, the RINGING state IS
 * the pre-pickup phase. UI surfaces that used to read `incomingCall.X` now
 * gate on `isIncomingRinging(currentCall) && getCaller(currentCall)?.X`.
 */
export function isIncomingRinging(call: Call | null | undefined): boolean {
  if (!call) return false;
  return call.direction === CallDirection.INCOMING && call.state === CallState.RINGING;
}
