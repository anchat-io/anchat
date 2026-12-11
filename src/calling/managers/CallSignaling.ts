/**
 * CallSignaling — live, ephemeral signaling channel for 1:1 + group calls.
 *
 * Sits on top of `infra.signaling` (the persistent-WS rpc-router pubsub).
 * Payloads are sealed before they leave the device — the transport does not
 * encrypt.
 *
 * A 1:1 CALL IS SEALED PER DEVICE, ON SESSIONS OF ITS OWN, AND
 * TRAVELS THROUGH DOORS (`CallOverDoors`, `CallInbox`). The
 * caller handshakes, in the call domain, with every device behind the callee's
 * contact door, and each rings from its own stored deposit (`call.ring`, with the
 * ring seal `r` its push opens); a device the account removed is not addressed
 * and neither rings nor reads. The first device to answer takes the call: from
 * then on every frame travels only between the caller's device and that one, and
 * the others are told `call.taken` (stored, `r` phase end). The answer, the ring,
 * its end and a decline are stored; every other frame is relayed through the
 * door (`mailbox.relay`), never stored. Each frame carries the call id and a
 * counter per sending device inside the seal; a frame taken already is dropped as
 * `CALL_FRAME_REPLAYED` (`CallFrameCounter`). The server holds no call row, no
 * party and no grant: nothing names the pair. The sessions live in the call's
 * context and go with it.
 *
 * A GROUP call's control frames ride the pairwise message sessions, per
 * device, to the members this device holds (3A.4). Not the group's sender
 * keys, which every past member of a public group still holds.
 *
 * What flows through here:
 *   - call.invite (per-user calls topic)
 *   - call.accept / reject / busy / cancel / timeout / end (sent to the call)
 *   - call.offer / answer / ice_candidate / renegotiate (WebRTC SDP/ICE)
 *   - call.mute / video_toggle / participant_join / leave (mid-call state)
 *   - call.video_consent_request / response (group ops)
 *
 * A Space's own state — that it started or ended, who hosts it, who holds a
 * seat, when it began — is the server's, delivered as `space.*` events on each
 * member's feed. It is never announced peer to peer here.
 *
 * A CALL'S FRAMES ARE SENT TO THE CALL, NOT TO A TOPIC.
 * signaling-relay delivers each to each CURRENT party of the call but the
 * sender, on that party's own inbox `user/<uid>/call-signal`, deciding who the
 * parties are when the frame is sent; this device hears every call of its
 * account there, each frame naming the call the relay delivered it for. There
 * is no `call/<id>` subscription to take or keep: one checked once and held
 * for the life of a socket is what let a party whose partyhood ended go on
 * hearing a call. The inbox is subscribed with the incoming-calls
 * topic, for the life of this CallSignaling.
 *
 * A party whose partyhood ended — the call ended, a block ended it, the seat
 * was kicked or freed, the group membership ended — is refused a frame by name
 * (`no_longer_a_party`, CallPartyEndedError) and receives none. It does not end
 * the call here: the refusal cannot say why, and the ending's own event does,
 * on every device of the account (call.ended → CallManager.endedOnServer;
 * space.ended / space.kicked → onSpaceIntent; participant.removed-self →
 * membershipEnded). A Space seat freed by a silence is taken again by the
 * heartbeat, and frames flow again from that commit.
 *
 * What does NOT flow through here: call history, which is LOCAL to the device
 * the call was on (`CallHistoryService`), never sent anywhere.
 *
 * A GROUP CALL OF UP TO FOUR travels through doors too:
 * every pair frame is a `group.*` call event sealed to that party's joined device
 * (`MeshSignaling`) and relayed through that party's contact door; an invitee is
 * rung by a stored deposit carrying its seat (`group.seat`, with the ring seal
 * `r`); the veto round's asks and the origin peer's seat ride the 1:1 call the
 * group call grows from. The server's call names nobody and routes nothing.
 *
 * The call-signal inbox below (`signaling-relay`) serves Spaces alone; neither a
 * 1:1 call nor a group call touches it.
 */

import { EventEmitter } from "@/shared/EventEmitter";
import { getCallSignalTopic } from "@/calling/topics";
import { getLocalFirstInfra, type LocalFirstInfra } from "@/infrastructure/CompositionRoot";
import type { ISignaling, SignalingMessage } from "@/infrastructure/signaling";
import { CallSessionStore, type CallCrypto } from "@/infrastructure/crypto/CallCrypto";
import { callFrameChannel, doorFrame, parseCallFrame } from "@/data/crypto/v2/callFrame";
import {
  CallEventError,
  CallFrameCounter,
  CallFrameSequence,
  decodeCallEvent,
  encodeCallEvent,
  type CallEvent,
  type CallEventBodies,
  type CallEventType,
  type GroupRosterSeat,
} from "@/data/crypto/v2/callEvent";
import {
  ringHash,
  type RingCallKind,
  type RingFields,
  type RingMedia,
} from "@/data/crypto/v2/ringSeal";
import {
  readContact,
  readRecordBody,
  type RecordReader,
} from "@/infrastructure/delivery/doorKeeper";
import {
  NoDeviceRungError,
  type CallDevice,
  type CallLink,
  type CallOverDoors,
  type CallRoute,
} from "@/calling/delivery/CallOverDoors";
import type { CallFrameSink, CallInbox, InboundCallFrame } from "@/calling/delivery/CallInbox";
import {
  CallEndReason,
  CallType,
  type CallInvitePayload,
  type CallAcceptPayload,
  type CallRejectPayload,
  type ICECandidatePayload,
  type CallEndPayload,
  type MediaStatePayload,
  type ParticipantChangePayload,
  type VideoConsentRequestPayload,
  type VideoConsentResponsePayload,
  type ReactionPayload,
} from "../types/CallTypes";
import { logger } from "@/infrastructure/logger";
import type { RatchetTarget } from "@/core/use-cases/messages/encryptDirectMessage";
import { RpcError } from "@/infrastructure/sync/types";
import { generateUUID } from "@/shared/uuid";
import {
  MeshNoRingSessionError,
  MeshSignaling,
  type MeshInbound,
} from "@/calling/mesh/MeshSignaling";
import {
  endOwedRings,
  RingEndLedger,
  type RingEndOutcome,
  type SealedRingEnd,
} from "./ringEndLedger";
import {
  newDeviceRingTiming,
  newRingTiming,
  ringViaOf,
  stopwatch,
  type DeviceRingTiming,
  type RingTiming,
  type RingVia,
} from "./callTiming";

/** signaling-relay's reason for a frame from a former party. */
const NO_LONGER_A_PARTY = "no_longer_a_party";

/**
 * A frame this device sent for a call it is no longer a party to: the call or
 * the Space ended, the seat was left or kicked, the group membership ended.
 * The relay delivered it to nobody. Its own error, apart from a failure to
 * reach the relay (retried by nobody, the moment passed) and from a call the
 * server never named this account in (`not_a_party_to_the_call`, a fault).
 */
export class CallPartyEndedError extends Error {
  constructor(
    readonly callId: string,
    readonly type: string,
  ) {
    super(`${type} for call ${callId} not sent: this account is no longer a party to it`);
    this.name = "CallPartyEndedError";
  }
}

/**
 * Say why a frame a caller awaited did not go out. A call the server already
 * ended (a block, the other side's decline committed first) is an expected
 * outcome, named `call.frame_not_sent` at info: the call's own `call.ended`
 * event is how this device learns it. Any other failure keeps its WARN name.
 */
export function logFrameFailure(
  failedEvent: string,
  fields: Record<string, unknown>,
  err: unknown,
): void {
  if (err instanceof CallPartyEndedError) {
    logger.info("call.frame_not_sent", { ...fields, reason: "party_ended" });
    return;
  }
  logger.warn(failedEvent, { ...fields, error: String(err) });
}

/**
 * Fire-and-forget a best-effort signaling send (ring ack, mute state, ICE
 * trickle, …). These signals are time-bounded: by the time a transport
 * timeout fires the moment has passed, so there is no caller that could
 * meaningfully react — but the rejection must not escape as an unhandled
 * promise. Failures are logged, never silently dropped.
 *
 * Sends whose outcome the caller DOES act on (invite, end, awaited
 * consent requests) must keep calling the CallSignaling methods directly
 * with await + try/catch — this wrapper is only for sites that cannot await.
 */
export function sendBestEffort(signal: string, send: Promise<void> | undefined): void {
  send?.catch((err: unknown) => {
    if (err instanceof CallPartyEndedError) {
      // The frames racing a call's end: expected, and named apart from a
      // failure. The ending's own event ends the call.
      logger.info("signaling.best_effort_after_party_ended", { signal, callId: err.callId });
      return;
    }
    logger.warn("signaling.best_effort_send_failed", { signal, error: String(err) });
  });
}

/** One kind of media-state frame of one call: the newest state waiting behind the one sent. */
interface MediaStateLane {
  waiting: {
    payload: MediaStatePayload;
    callers: { resolve: () => void; reject: (error: unknown) => void }[];
  } | null;
}

/** Signaling envelope as it arrives on `event.data` from the server. */
interface SignalingFrame {
  topic: string;
  data: unknown;
}

/**
 * What a peer's roster advance took out of this phone's calls (`removedFromRoster`):
 * the 1:1 calls bound to a device it no longer lists, and the group call's party whose joined
 * device it no longer lists.
 */
export interface RosterRemoval {
  direct: string[];
  mesh: { callId: string; userId: string } | null;
}

/**
 * One 1:1 call as this device takes part in it.
 *
 * The sessions are the call's own and nothing else holds them: dropping the
 * context is ending them.
 */
interface CallContext {
  store: CallSessionStore;
  /** The other party — the callee on the caller's side, the caller on the callee's. */
  peerUserId: string | null;
  /**
   * The callee device that accepted, on the caller's side. Once set, frames go
   * to it alone and frames from the callee's other devices are not acted on.
   */
  boundDeviceId: string | null;
  /** Which side of the call this device is on: null until the ring is sent or opened. */
  role: "caller" | "callee" | null;
  /**
   * The caller's side: an answer bound a device (`boundDeviceId`). The callee's side: this device
   * answered. Before it, a hang-up is a ring's end (`call.cancel`) or a decline (`call.reject`).
   */
  answered: boolean;
  /** The conversation the call is about (the contact's), named in what the handlers are told. */
  conversationId: string | null;
  /** The peer's door and devices, read once (the caller's: the callee's; the callee's: the caller's). */
  link: Promise<CallLink> | null;
  /** The caller's side: the callee devices rung (their ring deposit landed). */
  rung: string[];
  /**
   * The caller's side: each rung device's ring end (`call.cancel` / `call.taken`, `r` phase end):
   * owed, on its way, or answered (`RingEndLedger`). A hang-up while the ring is still being
   * placed ends the devices rung so far; the ring loop ends the rest itself, none twice.
   */
  ringEnds: RingEndLedger;
  /** `sendInviteToUser` is waiting on `ringing`: the context is dropped by it, not by a clear. */
  ringInFlight: boolean;
  /** The ring's fields as sealed in `r` (the caller's), for the end's `r`. */
  ringFields: Omit<RingFields, "ringDepositId" | "phase"> | null;
  /** The callee's side: hex SHA-256 of the `r` the caller sent THIS device (a locked ring's match). */
  rHash: string | null;
  /** This device's frame counter in this call (`n`, from 0). */
  seq: CallFrameSequence;
  /**
   * A group call's pair frames (and media) that the origin peer sent on this 1:1
   * call before this device took the call over as a group call (it joined first,
   * and offered or muted at once): opened here, handed to the group call's
   * signaling at the hand-over (`handOverToMesh`).
   */
  groupEarly: Array<{ deviceId: string; data: Record<string, unknown> }>;
  /** The ring is being placed: one ring per call, however often it is asked for. */
  ringing: Promise<void> | null;
  /**
   * Frames sent before this device held a session with the peer — a decline
   * from a callee whose ring came by push before the ring deposit was opened.
   * Sent the moment a session exists.
   */
  waiting: Array<Record<string, unknown>>;
  /**
   * The call ended on this device while frames were still waiting for its
   * invite — a decline tapped on a push ring before the invite arrived. The
   * context stays until the invite comes, so the decline reaches the caller,
   * and is dropped after it is sent (or when idle).
   */
  ended: boolean;
  /**
   * The callee's side: the word this device already said of the call to the account's other
   * devices (`call.ring-word`), once — a decline that waited for a session is sent again by
   * `flushWaiting`, and its word must not be.
   */
  ownWord: "answered" | "declined" | null;
  createdAt: number;
}

/**
 * Fields that name who wrote a frame. The session proves which account sent it;
 * each of these is the writer's own claim, and must be that same account.
 * (`targetUserId` is not here: it names who a host frame is ABOUT.)
 */
const SENDER_FIELDS = [
  "userId",
  "senderId",
  "callerId",
  "enderId",
  "cancellerId",
  "rejecterId",
  "accepterId",
  "ringerId",
  "hostId",
] as const;

/**
 * What a group call hears, by who may send it. An ALLOW-list: every other type
 * is dropped on a group call. A deny-list left the 1:1 endings — cancel,
 * timeout, busy, reject — open to any member, and each of them ends the call.
 */
const GROUP_MEMBER_FRAMES = new Set([
  "call.participant_join",
  "call.participant_leave",
  "call.mute",
  "call.video_toggle",
  "call.video_consent_response",
  "call.reaction",
]);
const GROUP_HOST_FRAMES = new Set(["call.video_consent_request"]);
/** What a group call's pair handler hears: its pair frames. */
const MESH_PAIR_FRAMES = new Set([
  "call.mesh.offer",
  "call.mesh.answer",
  "call.mesh.ice",
  "call.mesh.renegotiate",
]);

/**
 * A group call's control frames: the veto round, the roster, a seat handed over, and the origin
 * peer's word that it joined its seat (a wake for the adder).
 */
const GROUP_CONTROL_TYPES: ReadonlySet<string> = new Set([
  "group.veto-ask",
  "group.veto-answer",
  "group.roster",
  "group.seat",
  "group.joined",
]);

/** A group call's control frame, to the call manager's `MeshCalls` (`group_event`). */
export interface GroupCallEvent {
  /** The call it rides: the group call's, or the 1:1 call's it grows from. */
  callId: string;
  from: string;
  type: "group.veto-ask" | "group.veto-answer" | "group.roster" | "group.seat" | "group.joined";
  body: Record<string, unknown>;
}

/** An invitee's ring into a group call, opened: its seat and its people. */
export interface GroupCallRing {
  callId: string;
  /** The adder, and the device that rang. */
  from: string;
  fromDeviceId: string;
  /** The DM this device shares with the adder (the contact's). */
  conversationId: string;
  body: CallEventBodies["group.seat"];
  /** How the ring came: a pulled deposit, or relayed on the socket. */
  via?: RingVia;
}

/** How an invitee's ring is sealed: the fields of `r` and of its `group.seat`. */
export interface MeshRingInput {
  callId: string;
  invitee: string;
  seatId: string;
  seatSecret: string;
  media: RingMedia;
  startedAtMs: number;
  roster: GroupRosterSeat[];
  adderTierCert: string;
  /** The other people of the call, as `r` names them. */
  partyUserIds: string[];
  /** Filled as the ring is placed: its waits (`call.mesh.add_timing`). */
  timing?: RingTiming;
}

/** A group ring being placed: its call and seat, an end that came meanwhile, a settlement. */
interface MeshRingFlight {
  callId: string;
  seatId: string;
  cancelled: boolean;
  settled: boolean;
}

/** At most this many group frames wait on a 1:1 call for its hand-over to the group call. */
const MAX_GROUP_EARLY = 50;

/** How long a context no call is using is kept for a late frame. */
const IDLE_CONTEXT_MS = 10 * 60_000;

/**
 * Rings this device lets one caller ring in an hour: the server's own figure for
 * a door into one mailbox (`oh.RingsPerDoorPerHour`), held again here for a ring that reached the
 * device without the server's ring gate (deposited with no `ring`, so no budget was charged).
 */
export const DEVICE_RINGS_PER_CALLER_PER_HOUR = 20;
const RING_LIMIT_WINDOW_MS = 60 * 60_000;

/** The server's reason for a ring over its door's or mailbox's hour budget (`oh.ReasonDoorRingBudget`). */
export const RING_BUDGET_REASON = "door_ring_budget";
/**
 * The server's reason for a call key's claim over its door's hour budget into the device
 * (`oh.ReasonDoorKeyClaimBudget`): a ring's handshake claims its key before the ring is
 * deposited, so this is the call limit a caller meets first. The same limit, the same text.
 */
export const CALL_KEY_CLAIM_BUDGET_REASON = "door_key_claim_budget";

/**
 * No device of the person was rung, and the only refusals were the ring budget (`RATE_LIMITED`
 * `door_ring_budget`, `oh.RingsPerDoorPerHour` / `oh.RingsPerMailboxPerHour`): a limit, not a
 * failure. Retryable, after `retryAfterSeconds` (the longest the server named; null when it named
 * none). The call ends `RING_LIMITED` and the caller is told.
 */
export class RingBudgetSpentError extends Error {
  readonly code = "RING_BUDGET_SPENT";
  constructor(readonly retryAfterSeconds: number | null) {
    super("RING_BUDGET_SPENT: every device of the person refused the ring over its hour budget");
    this.name = "RingBudgetSpentError";
  }
}

/**
 * A ring's refusal as the call limit — the ring budget, or the call key's claim budget —
 * with the wait the server named; null for anything else.
 * MUTATION: the ring budget alone — the claim limit ends the call as "no device rung".
 */
export function ringBudgetRefusal(err: unknown): { retryAfterSeconds: number | null } | null {
  if (!(err instanceof RpcError) || err.code !== "RATE_LIMITED") return null;
  const reason = err.details?.reason;
  if (reason !== RING_BUDGET_REASON && reason !== CALL_KEY_CLAIM_BUDGET_REASON) return null;
  const after = err.details?.retry_after;
  return { retryAfterSeconds: typeof after === "number" && after >= 0 ? after : null };
}

/**
 * `deviceId` as `link`'s door lists it. A door read again (`throughDoor`) that no longer lists
 * the device fails the send by name.
 */
function deviceBehind(link: CallLink, deviceId: string): CallDevice {
  const device = link.devices.find(d => d.deviceId === deviceId);
  if (!device) throw new DeviceNotBehindDoorError();
  return device;
}

/** A door read again no longer lists the device a frame was sealed for. */
export class DeviceNotBehindDoorError extends Error {
  readonly code = "DEVICE_NOT_BEHIND_DOOR";
  constructor() {
    super("DEVICE_NOT_BEHIND_DOOR: the door read again does not list the device");
    this.name = "DeviceNotBehindDoorError";
  }
}

/** The server's answer that a door opens nothing any more (revoked, expired, or renewed). */
function isDoorClosed(err: unknown): boolean {
  return err instanceof RpcError && (err.code as string) === "DOOR_CLOSED";
}

/** What a failed ring of one device logs: the server's code and reason, when it named them. */
function ringFailureFields(err: unknown): Record<string, unknown> {
  if (err instanceof RpcError) {
    return {
      error: err.name,
      code: err.code,
      reason: typeof err.details?.reason === "string" ? err.details.reason : null,
      retryable: err.retryable,
      retryAfter: typeof err.details?.retry_after === "number" ? err.details.retry_after : null,
    };
  }
  return { error: err instanceof Error ? err.name : "unknown" };
}

// =============================================================================
// Types
// =============================================================================

type SignalingEventType =
  | "call.invite"
  | "call.ring"
  | "call.accept"
  | "call.reject"
  | "call.busy"
  | "call.cancel"
  | "call.timeout"
  | "call.end"
  | "call.ice_candidate"
  | "call.offer"
  | "call.answer"
  | "call.renegotiate"
  | "call.mute"
  | "call.video_toggle"
  | "call.participant_join"
  | "call.participant_leave"
  | "call.video_consent_request"
  | "call.video_consent_response"
  | "call.reaction";

/**
 * Inbound signaling envelope as it lives in `event.data` after the
 * persistent WS delivers it. The signaling-relay server function publishes
 * the raw `SignalingMessage` JSON via PubSubPublish, so subscribers see
 * the full envelope on `event.data`.
 */
interface InboundEnvelope {
  type: SignalingEventType | string;
  conversationId?: string;
  userId?: string;
  /** The call signaling-relay delivered the frame for (call-signal inbox only). */
  callId?: string;
  data?: unknown;
  timestamp?: number;
  eventId?: string;
}

/** What signaling reads from the infra: the transport, the crypto, the membership. */
export type CallSignalingInfra = Pick<
  LocalFirstInfra,
  | "signaling"
  | "callCrypto"
  | "roomRepo"
  | "participantRepo"
  | "blockRepo"
  | "spaceRepo"
  | "db"
  | "callDoors"
  | "callInbox"
>;

/** Which 1:1 frames are stored, and which relayed. */
const STORED_FRAMES: ReadonlySet<CallEventType> = new Set([
  "call.ring",
  "call.reject",
  "call.cancel",
  "call.taken",
]);

/** This device's own media state, as `call.media` (1:1) and `group.media` (mesh) carry it whole. */
export type OwnMediaReader = (callId: string) => { audio: boolean; video: boolean } | null;

/** The live local media state of a call, as the call manager holds it. */
export interface LiveLocalMedia {
  callId: string;
  isLocalAudioMuted: boolean;
  isLocalVideoEnabled: boolean;
}

/**
 * This device's own media state in `call` (when it is `callId`): the call's live
 * local state, the one the microphone and camera controls flip, and nothing else.
 * Never a participant entry: a person who joined a group call by ring holds none
 * of their own, and none is kept current by the controls. Null for any other
 * call: the state is unknown, and a frame is not sent on an invented one.
 *
 * Video is said on only while a live camera track exists (`hasLiveVideoTrack`): a
 * video call answered in the background has the intent on and no camera yet, and
 * a mute then said `video: true` — the others drew a black picture. When the camera
 * starts, its track's arrival turns the picture on at the others, as it always did.
 * MUTATION: the intent reported — a mute while the camera is deferred says video.
 */
export function ownMediaOf(
  call: LiveLocalMedia | null,
  callId: string,
  hasLiveVideoTrack: boolean,
): { audio: boolean; video: boolean } | null {
  if (!call || call.callId !== callId) return null;
  return { audio: !call.isLocalAudioMuted, video: call.isLocalVideoEnabled && hasLiveVideoTrack };
}

// =============================================================================
// CallSignaling
// =============================================================================

export class CallSignaling extends EventEmitter implements CallFrameSink {
  private userId: string;
  /** The 1:1 frames taken per (call, sending device): a 64-wide anti-replay window each. */
  private readonly counter = new CallFrameCounter();
  /** When each caller rang this device in the last hour, in memory. */
  private readonly ringsHeard = new Map<string, number[]>();
  /** The inbox this reader is attached to (the account's `CallInbox`), and how to let go. */
  private detachInbox: (() => void) | null = null;
  private attachedInbox: CallInbox | null = null;
  /** This device's own audio and video, as the call manager holds them live (`ownMediaOf`). */
  private ownMedia: OwnMediaReader = () => null;
  private activeSubscriptions: Map<string, () => void> = new Map();
  /** The signaling stack the incoming-calls topic is subscribed on. */
  private incomingOn: ISignaling | null = null;
  /** Set by cleanup(): a closed CallSignaling subscribes to nothing, ever again. */
  private closed = false;
  /** The pending infra-not-ready retry of subscribeToIncomingCalls. */
  private incomingRetry: ReturnType<typeof setTimeout> | null = null;
  private processedMessages: Set<string> = new Set();
  private readonly MESSAGE_DEDUP_TTL = 30000;

  private activeCallId: string | null = null;
  private isGroupCall = false;
  private groupConversationId: string | null = null;
  /** The Space's host, from the server's `spaces` row — the only sender of its host frames. */
  private groupHostId: string | null = null;
  /**
   * The Space's seats as this device heard them announced: the members
   * whose own `call.participant_join` reached it, less those whose leave did.
   * A seat the relay already delivers to can reach this device's database later
   * than the newcomer's own join frame; sealed to only the database's seats, the
   * frames in between would carry no envelope for the newcomer.
   */
  private heardSeats = new Set<string>();
  /**
   * What this device last said of its own media in the group call: its
   * join's and every `sendMediaState` since, merged. Re-sealed to a member whose
   * join this device hears, so a newcomer learns the state of a device that
   * sent its last mute before the newcomer held a seat. Who is speaking is the
   * SFU's (`participant:speaking`) and a moderator's mute the SFU's too
   * (`participant:state`): neither is a frame.
   */
  private ownMediaState: { isAudioMuted?: boolean; isVideoEnabled?: boolean } = {};
  private readonly calls = new Map<string, CallContext>();
  /**
   * The mesh call this device is in: its pairs, devices, joins and
   * sessions. One call per phone, so at most one.
   */
  private mesh: MeshSignaling | null = null;
  /** The doors of the group call's parties, read once per party per call. */
  private meshLinks = new Map<string, Promise<CallLink>>();
  /**
   * The group rings being placed now, by invitee: its seat, whether an end came for one
   * meanwhile, and whether the server's word settled it (`settleMeshRings`).
   */
  private readonly meshRinging = new Map<string, MeshRingFlight>();
  /**
   * Door reads started for an add to the 1:1 call they are keyed by, before it became a group
   * call (`warmMeshLinks`): the group call it becomes takes them (`handOverToMesh`).
   */
  private readonly warmedForAdd = new Map<string, Map<string, Promise<CallLink>>>();
  /**
   * The rings this device sent into the group call it is in (the adder's side), by
   * invitee: their `r` fields and the devices rung, for the ring's end; kept until the ring is
   * settled (`settleMeshRings`) or ended.
   */
  private meshRung = new Map<
    string,
    { fields: Omit<RingFields, "ringDepositId" | "phase">; devices: string[]; ends: RingEndLedger }
  >();
  /**
   * Group rings opened here (the invitee's side), by call: the session the ring
   * made with the adder's device, kept for the call if this device joins it, and
   * for the ring's end (`call.cancel`) the adder may send.
   */
  private meshRings = new Map<
    string,
    { store: CallSessionStore; from: string; fromDeviceId: string; at: number }
  >();
  /** `<callId>:<frame type>` → the media-state frame on its way and the newest state behind it. */
  private readonly mediaStateLanes = new Map<string, MediaStateLane>();
  /**
   * Ring ends on their way, by call (`sendRingEnd`, `cancelMeshRings`): sealed on the call's
   * session store, which `clearPeer` therefore keeps until they settled.
   */
  private readonly ringEnds = new Map<string, Set<Promise<void>>>();

  private readonly dedupSweep: ReturnType<typeof setInterval>;

  /**
   * `infra` is read on every use, not captured: signaling can be constructed
   * before bootstrap has built the infra, and the infra is rebuilt on an
   * account switch.
   */
  constructor(
    userId: string,
    private readonly infra: () => CallSignalingInfra = getLocalFirstInfra,
  ) {
    super();
    this.userId = userId;
    this.dedupSweep = setInterval(() => this.cleanupDedupCache(), this.MESSAGE_DEDUP_TTL);
  }

  // ---------------------------------------------------------------------------
  // Peer / group state for E2EE
  // ---------------------------------------------------------------------------

  setPeer(callId: string, peerUserId: string): void {
    this.activeCallId = callId;
    this.isGroupCall = false;
    this.groupConversationId = null;
    const ctx = this.context(callId);
    ctx.peerUserId = peerUserId;
    // Verify the peer's roster now, while the call is being set up, rather than
    // on the first frame. Reads and verifies only — no prekey is spent.
    this.callCrypto()
      .targetsFor(peerUserId)
      .catch((err: unknown) => {
        logger.warn("call.signaling.peer_roster_unavailable", {
          callId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  /**
   * The call `callId` ended on this device. Names the call rather than meaning
   * "the current one": teardown awaits its end signals first, and a newer call
   * can be seated meanwhile — whose sessions must not go with this one's.
   */
  clearPeer(callId: string): void {
    this.warmedForAdd.delete(callId);
    const mesh = this.mesh?.callId === callId ? this.mesh : null;
    // The call is over here at once (no frame of it is opened any more); only its sessions wait.
    if (mesh) this.mesh = null;
    const ctx = this.calls.get(callId);
    if (this.activeCallId === callId) {
      this.activeCallId = null;
      this.isGroupCall = false;
      this.groupConversationId = null;
      this.groupHostId = null;
      this.heardSeats = new Set();
      this.ownMediaState = {};
    }
    const inFlight = this.ringEnds.get(callId);
    if (inFlight && inFlight.size > 0) {
      // A ring's end is still being sealed on these sessions (cleared under
      // it, the end went as a fresh handshake, dropped by the callee as "a handshake that is no
      // ring"). The sessions go when the ring ends settled — each bounded by its own requests —
      // and only the ones of THIS call as it was: a call seated again meanwhile keeps its own.
      // MUTATION: cleared at once — "the sessions stay until the ring's end is out" fails.
      void Promise.allSettled([...inFlight]).then(() => this.releaseSessions(callId, mesh, ctx));
      return;
    }
    this.releaseSessions(callId, mesh, ctx);
  }

  /** The sessions of `callId` as `clearPeer` found them go, unless the call was seated again. */
  private releaseSessions(
    callId: string,
    mesh: MeshSignaling | null,
    ctx: CallContext | undefined,
  ): void {
    mesh?.clear();
    // The group call's rings go with it: their ends owed any more ride sessions just cleared.
    if (mesh && this.mesh === null) this.meshRung = new Map();
    if (ctx && this.calls.get(callId) === ctx && this.activeCallId !== callId) {
      const noSessionYet = !ctx.peerUserId || ctx.store.devicesOf(ctx.peerUserId).length === 0;
      if (ctx.ringInFlight) {
        // The ring is still being placed: it stops at the next device, ends what
        // it rang since the hang-up, and `sendInviteToUser` drops the context after it.
        // MUTATION: dropped here — the loop rings on, and the callee rings with nothing to end it.
        ctx.ended = true;
      } else if (ctx.waiting.length > 0 && noSessionYet) {
        ctx.ended = true;
      } else {
        this.dropContext(callId);
      }
    }
  }

  /** Run `work`, a ring's end of `callId`, held as in flight until it settles (`clearPeer`). */
  private trackRingEnd(callId: string, work: Promise<void>): Promise<void> {
    const set = this.ringEnds.get(callId) ?? new Set<Promise<void>>();
    this.ringEnds.set(callId, set);
    set.add(work);
    const done = () => {
      set.delete(work);
      if (set.size === 0 && this.ringEnds.get(callId) === set) this.ringEnds.delete(callId);
    };
    work.then(done, done);
    return work;
  }

  setGroupCall(callId: string, conversationId: string, hostUserId: string): void {
    // One reader per call id: a group call's id may not also be a 1:1 context
    // (one an invite under that id would otherwise have made).
    this.dropContext(callId);
    this.activeCallId = callId;
    this.isGroupCall = true;
    this.groupConversationId = conversationId;
    this.groupHostId = hostUserId;
    this.heardSeats = new Set();
    this.ownMediaState = {};
  }

  /**
   * The 1:1 call `originCallId` became the mesh call `meshCallId` (once both origin seats are joined). Its sessions
   * move with it, unopened and unstepped: the pair of the two original parties
   * goes on under the mesh call's id with no new handshake (the call-frame label
   * does not bind the call id). Its peer is the mesh's first party, on the device
   * the 1:1 call was bound to, under its seat's join (`peerJoinSeq`). What the
   * peer sent for the group call before this hand-over is handed on now.
   */
  handOverToMesh(originCallId: string, meshCallId: string, peerJoinSeq: number): MeshSignaling {
    const ctx = this.calls.get(originCallId);
    if (!ctx?.peerUserId || !ctx.boundDeviceId) {
      throw new Error(
        `[CallSignaling] the 1:1 call ${originCallId} has no bound peer to hand over`,
      );
    }
    this.calls.delete(originCallId);
    const mesh = this.openMesh(meshCallId, ctx.store);
    // The invitees' doors read when the add was tapped are the group call's.
    for (const [userId, link] of this.warmedForAdd.get(originCallId) ?? []) {
      this.meshLinks.set(userId, link);
    }
    this.warmedForAdd.delete(originCallId);
    const peer = ctx.peerUserId;
    const early = ctx.groupEarly.splice(0);
    void mesh
      .partyJoined({ userId: peer, deviceId: ctx.boundDeviceId, joinSeq: peerJoinSeq })
      .then(async () => {
        for (const e of early) {
          for (const opened of await mesh.receiveOpened(peer, e.deviceId, e.data)) {
            this.dispatchMesh(opened);
          }
        }
      })
      .catch((err: unknown) => this.receiveFailed("doors", err));
    return mesh;
  }

  /**
   * A group call this device joined as an added person: the session its ring
   * opened with the adder's device comes with it; with anyone else, none yet.
   */
  startMesh(meshCallId: string): MeshSignaling {
    this.dropContext(meshCallId);
    const ring = this.meshRings.get(meshCallId);
    this.meshRings.delete(meshCallId);
    return this.openMesh(meshCallId, ring?.store ?? new CallSessionStore());
  }

  /** The mesh call `callId`, if it is the one this device is in. */
  meshOf(callId: string): MeshSignaling | null {
    return this.mesh?.callId === callId ? this.mesh : null;
  }

  /**
   * `userId`'s verified roster advanced: the devices of theirs this phone
   * is in a call with that it no longer lists are dropped here, now. The gateway no longer closes
   * a removed device's cap sockets, so a removed device could stay in a call for as long as it
   * liked; this is the line.
   *   - A 1:1 call bound to a removed device (the callee that answered, on the caller's side; the
   *     caller that rang, on the callee's) is named in `direct`: the caller ends it. Its frames
   *     open no more already (the open judges the sender by the verified roster), but its MEDIA
   *     does not ask the roster: without this it ran on until this phone next signalled.
   *   - A ring still out on several devices ends nothing: its end and every frame are sealed to the
   *     verified roster, and an answer from a removed device does not open.
   *   - The group call's party on a removed device is named in `mesh` (`MeshSignaling.deviceRemoved`
   *     refuses that device's frames from now on); the caller drops its pair.
   * Reads the verified roster (`targetsFor`), which the advance has just stored.
   */
  async removedFromRoster(userId: string): Promise<RosterRemoval> {
    const removal: RosterRemoval = { direct: [], mesh: null };
    const touched =
      [...this.calls.values()].some(c => c.peerUserId === userId && !c.ended) ||
      (this.mesh?.party(userId)?.deviceId ?? null) !== null;
    if (!touched) return removal;
    const live = new Set((await this.callCrypto().targetsFor(userId)).map(t => t.deviceId));
    for (const [callId, ctx] of this.calls) {
      if (ctx.peerUserId !== userId || ctx.ended) continue;
      // MUTATION: the bound device left in the call — a removed phone keeps its media with this one.
      if (ctx.boundDeviceId !== null && !live.has(ctx.boundDeviceId)) removal.direct.push(callId);
    }
    const mesh = this.mesh;
    const party = mesh?.party(userId);
    if (mesh && party?.deviceId && !live.has(party.deviceId)) {
      mesh.deviceRemoved(userId, party.deviceId);
      removal.mesh = { callId: mesh.callId, userId };
    }
    return removal;
  }

  /** A group ring of `callId` this device opened and did not join is over here: its session goes. */
  forgetMeshRing(callId: string): void {
    this.meshRings.get(callId)?.store.clear();
    this.meshRings.delete(callId);
  }

  private openMesh(meshCallId: string, store: CallSessionStore): MeshSignaling {
    this.mesh?.clear();
    this.meshLinks = new Map();
    this.meshRung = new Map();
    this.activeCallId = meshCallId;
    this.isGroupCall = false;
    this.groupConversationId = null;
    this.mesh = new MeshSignaling(
      meshCallId,
      store,
      () => this.callCrypto(),
      (to, type, _data, frame) => this.deliverMeshFrame(to, type, frame),
      (userId, joinSeq) => this.emit("mesh_unannounced", { callId: meshCallId, userId, joinSeq }),
    );
    return this.mesh;
  }

  /**
   * The doors of the people being added to `callId` (the group call, or the 1:1 call it grows
   * from), read now, not awaited: the ring finds them read. No key is claimed. A failed read is
   * not kept, as `meshLink`'s is not.
   */
  warmMeshLinks(callId: string, invitees: readonly string[]): void {
    if (this.mesh?.callId === callId) {
      for (const userId of invitees) void this.meshLink(userId).catch(() => undefined);
      return;
    }
    const held = this.warmedForAdd.get(callId) ?? new Map<string, Promise<CallLink>>();
    this.warmedForAdd.set(callId, held);
    for (const userId of invitees) {
      if (held.has(userId)) continue;
      const link = this.doors().openLink(userId);
      held.set(userId, link);
      link.catch(() => {
        if (held.get(userId) === link) held.delete(userId);
      });
    }
  }

  /**
   * The add to the 1:1 call `callId` did not become a group call (refused, lapsed, failed): the
   * doors read for it go. Kept, they waited for a hand-over that never comes.
   */
  forgetWarmedForAdd(callId: string): void {
    this.warmedForAdd.delete(callId);
  }

  /**
   * The callee's door of the 1:1 call `callId`, read now, not awaited (the call was tapped):
   * the ring finds it read, beside the camera and the connection. No key is claimed. A failed
   * read is not kept: the ring reads again (`linkOf`).
   */
  warmLink(callId: string, calleeId: string): void {
    const fresh = !this.calls.has(callId);
    const ctx = this.context(callId);
    if (fresh) {
      // The caller's context from its first moment: a hang-up before the ring takes the caller's
      // way (nothing rung, nothing to end), never a callee's decline.
      // MUTATION: left unset — a hang-up before the ring is read as a callee's, and sends.
      ctx.role = "caller";
      ctx.peerUserId = calleeId;
    }
    void this.linkOf(ctx, calleeId).catch(() => undefined);
  }

  /** A party's door and devices, read once per call. */
  private meshLink(userId: string): Promise<CallLink> {
    let link = this.meshLinks.get(userId);
    if (!link) {
      link = this.doors().openLink(userId);
      // A failed read is not kept: the next frame reads the door again.
      link.catch(() => this.meshLinks.delete(userId));
      this.meshLinks.set(userId, link);
    }
    return link;
  }

  /**
   * A group call's sealed frame to `to`: each device's envelope through `to`'s
   * door, relayed (never stored: a frame for a party that is not connected is
   * worth nothing a moment later). A frame larger than one relay class is stored
   * instead (`CallOverDoors.send`).
   */
  private async deliverMeshFrame(
    to: string,
    type: string,
    frame: Record<string, unknown>,
  ): Promise<void> {
    const doors = this.doors();
    const envelopes = parseCallFrame(frame).envelopes;
    const sent = new Set<string>();
    // One device's envelope through its door: the frame's declaration stays here.
    const sendThrough = async (link: CallLink) => {
      for (const [deviceId, { envelope }] of envelopes) {
        if (sent.has(deviceId)) continue;
        const device = link.devices.find(d => d.deviceId === deviceId);
        if (!device) {
          logger.warn("call.signaling.device_not_behind_door", { type });
          continue;
        }
        await doors.send(link, device, envelope, { kind: "relayed" });
        sent.add(deviceId);
      }
    };
    // MUTATION: sent without the rule — the pair's offers and candidates never arrive again
    // once the person's door renews mid-call.
    await this.throughDoor(type, this.meshDoorOf(to), sendThrough);
  }

  /**
   * `send` through the door `door.read` hands out. The one rule for a door that answers
   * DOOR_CLOSED (the person's door renewed or revoked mid-call), for every frame and ring: the
   * door is recorded closed, the cached read of it dropped (unless another send read a new one
   * meanwhile), the door read once more, and `send` tried once through the new one. A read that
   * hands out no other door, or a second DOOR_CLOSED, is the send's failure, by name.
   * MUTATION: read again on every DOOR_CLOSED — a door that stays closed loops for ever.
   */
  private async throughDoor<T>(
    type: string,
    door: { read: () => Promise<CallLink>; drop: (closed: CallLink) => Promise<void> },
    send: (link: CallLink) => Promise<T>,
  ): Promise<T> {
    const link = await door.read();
    try {
      return await send(link);
    } catch (err) {
      if (!isDoorClosed(err)) throw err;
      await this.doors().doorClosed(link);
      await door.drop(link);
      let next: CallLink | null = null;
      try {
        next = await door.read();
      } catch (readErr) {
        logger.info("call.door_reread_failed", {
          type,
          error: readErr instanceof Error ? readErr.name : "unknown",
        });
      }
      const reopened = next !== null && next.door.doorId !== link.door.doorId;
      logger.info("call.door_closed", { type, reopened });
      if (!next || !reopened) throw err;
      return send(next);
    }
  }

  /** A group call party's door, as `throughDoor` reads and drops it (`meshLink`). */
  private meshDoorOf(to: string) {
    return {
      read: () => this.meshLink(to),
      drop: async (closed: CallLink) => {
        const cached = this.meshLinks.get(to);
        const held = cached ? await cached.catch(() => null) : null;
        if (this.meshLinks.get(to) !== cached) return;
        if (!held || held.door.doorId === closed.door.doorId) this.meshLinks.delete(to);
      },
    };
  }

  /**
   * This account's own door to its other devices, as `throughDoor` reads and drops it: read once
   * for the sends it is made for, and read again after a DOOR_CLOSED.
   */
  private ownDoorOf() {
    let held: Promise<CallLink> | null = null;
    return {
      read: () => {
        const reading = held ?? this.doors().openLink(this.userId, { own: true });
        held = reading;
        reading.catch(() => {
          if (held === reading) held = null;
        });
        return reading;
      },
      drop: async (closed: CallLink) => {
        const cached = held;
        const now = cached ? await cached.catch(() => null) : null;
        if (held !== cached) return;
        if (!now || now.door.doorId === closed.door.doorId) held = null;
      },
    };
  }

  /** A 1:1 call's door to its peer, as `throughDoor` reads and drops it (`linkOf`). */
  private callDoorOf(ctx: CallContext, peer: string) {
    return {
      read: () => this.linkOf(ctx, peer),
      drop: async (closed: CallLink) => {
        const cached = ctx.link;
        const held = cached ? await cached.catch(() => null) : null;
        if (ctx.link !== cached) return;
        if (!held || held.door.doorId === closed.door.doorId) ctx.link = null;
      },
    };
  }

  /**
   * A group call's control event on the 1:1 call it grows from: the veto round's ask and
   * answer, the origin peer's word that it joined (`group.joined`, relayed), and its seat
   * (`group.seat`, stored and relayed: the peer must have it to join, and a relay is dropped by a
   * socket that blinked). The seat's relay is waited for; its stored copy, the same blob, goes
   * beside it and is not (its failure is said): the peer joins on the relay a round trip sooner.
   * MUTATION: the stored copy awaited first — the seat reaches the peer a round trip later.
   */
  async sendOriginGroupEvent<
    T extends "group.veto-ask" | "group.veto-answer" | "group.seat" | "group.joined",
  >(originCallId: string, type: T, body: CallEventBodies[T]): Promise<void> {
    const ctx = this.calls.get(originCallId);
    if (!ctx?.peerUserId || !ctx.boundDeviceId) {
      throw new Error(`[CallSignaling] no live 1:1 call to carry ${type}`);
    }
    await this.sendEvent(ctx, originCallId, type, body, {
      route: type === "group.seat" ? { kind: "both", storedBeside: true } : { kind: "relayed" },
    });
  }

  /**
   * Ring `input.invitee` into the group call this device is in: per device behind
   * the invitee's contact door, a stored deposit carrying a call handshake with
   * `group.seat` (its seat and secret, the roster, the adder's certificate) and
   * the ring seal `r` its push opens (call kind "mesh", ring id the seat). The
   * handshakes are the group call's own sessions: the device that joins answers
   * on its. `RING_KEY_MISSING` / `AWAITING_DOOR` when the person cannot be rung.
   * Resolves with how many devices rang.
   */
  async ringIntoMesh(input: MeshRingInput): Promise<number> {
    const mesh = this.meshOf(input.callId);
    if (!mesh) throw new Error("[CallSignaling] no group call to ring into");
    // Held as a ring end in flight (`trackRingEnd`): an end of the call meanwhile keeps the
    // sessions until this ring has ended the devices it rang after it.
    const flight: MeshRingFlight = {
      callId: input.callId,
      seatId: input.seatId,
      cancelled: false,
      settled: false,
    };
    this.meshRinging.set(input.invitee, flight);
    const run = this.ringIntoMeshRun(input, mesh, flight);
    void this.trackRingEnd(
      input.callId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    try {
      return await run;
    } finally {
      if (this.meshRinging.get(input.invitee) === flight) this.meshRinging.delete(input.invitee);
    }
  }

  private async ringIntoMeshRun(
    input: MeshRingInput,
    mesh: MeshSignaling,
    flight: MeshRingFlight,
  ): Promise<number> {
    const doors = this.doors();
    const timing = input.timing ?? newRingTiming();
    const key = await doors.requireRingKey(input.invitee);
    const linkWatch = stopwatch();
    const link = await this.meshLink(input.invitee);
    timing.link_ms = linkWatch.lap();
    timing.devices = link.devices.length;
    const crypto = this.callCrypto();
    const fields = {
      callerUserId: this.userId,
      callerDeviceId: await crypto.selfDeviceId(),
      callId: input.callId,
      media: input.media,
      startedAtMs: input.startedAtMs,
      callKind: "mesh" as RingCallKind,
      ringId: input.seatId,
      partyUserIds: input.partyUserIds,
    };
    const roster = new Map((await crypto.targetsFor(input.invitee)).map(t => [t.deviceId, t]));
    const rung: string[] = [];
    // Every device at once (the 1:1 ring's way): each counter value taken here, in device
    // order, before anything is awaited; the seals run in turn on the call's sessions.
    // MUTATION: one device after another — a person's second device rings seconds after the first.
    const attempts: Array<Promise<void>> = [];
    for (const device of link.devices) {
      const target = roster.get(device.deviceId);
      if (!target) continue;
      const times = newDeviceRingTiming();
      timing.per_device.push(times);
      const n = mesh.takeFrameNumber();
      attempts.push(
        (async () => {
          const watch = stopwatch();
          const depositId = doors.newDepositId();
          const r = await doors.sealRingFor(device, key, { ...fields, phase: "start" }, depositId);
          times.seal_ms = watch.lap();
          // The call handshake: its seal claims the device's call key (the server round trip).
          const frame = await mesh.sealEvent(
            [target],
            "group.seat",
            {
              call_id: input.callId,
              seat_id: input.seatId,
              seat_secret: input.seatSecret,
              media: input.media,
              started_at_ms: input.startedAtMs,
              origin_call_id: null,
              r_hash: ringHash(r),
              roster: input.roster,
              adder_tier_cert: input.adderTierCert,
            },
            n,
          );
          times.claim_ms = watch.lap();
          const envelope = parseCallFrame(frame).envelopes.get(device.deviceId)?.envelope;
          if (!envelope) throw new Error("[CallSignaling] the ring's seal carries no envelope");
          // The same sealed deposit through the door read again, should this one have closed.
          await this.throughDoor("group.seat", this.meshDoorOf(input.invitee), via =>
            doors.send(via, deviceBehind(via, device.deviceId), envelope, {
              kind: "stored",
              depositId,
              ring: { r, phase: "start" },
            }),
          );
          times.deposit_ms = watch.lap();
          rung.push(device.deviceId);
        })(),
      );
    }
    const onRoster = attempts.length;
    let refusal: RpcError | null = null;
    for (const result of await Promise.allSettled(attempts)) {
      if (result.status === "fulfilled") continue;
      const err = result.reason;
      // A refusal by name is the same for every device of the person: it ends the ring.
      if (err instanceof RpcError && !err.retryable) {
        refusal ??= err;
        continue;
      }
      // The server's code and reason, as the 1:1 ring says them (a limit reads as one).
      logger.warn("call.mesh.ring_device_failed", ringFailureFields(err));
    }
    if (refusal || flight.cancelled || this.mesh !== mesh) {
      // A refusal by name, or the call's end (or this ring's cancel) while it was being placed:
      // the devices this ring reached are ended here, on the group call this ring captured —
      // never one looked up by its id, which the end has already taken away.
      // MUTATION: ended through `cancelMeshRings(callId)` — with the call ended meanwhile, the
      // lookup finds no call and the device that rang rings on for its 30 s.
      if (rung.length > 0) {
        this.meshRung.set(input.invitee, { fields, devices: rung, ends: new RingEndLedger() });
        await this.sendMeshRingEnds(mesh, [input.invitee]);
      }
      if (refusal) throw refusal;
      logger.info("call.mesh.ring_stopped_by_end", { rung: rung.length });
      return rung.length;
    }
    if (rung.length === 0) throw new NoDeviceRungError(link.devices.length);
    // A ring the server's word settled while its last devices were being rung owes no end.
    // MUTATION: kept anyway — a person who answered is sent a ring end when this phone leaves.
    if (!flight.settled) {
      this.meshRung.set(input.invitee, { fields, devices: rung, ends: new RingEndLedger() });
    }
    // Rung: how many of the devices behind the door, and how many of those on the roster. A ring
    // that rang one device of three reads apart from one that rang all.
    logger.info("call.mesh.ring_sent", {
      devices: rung.length,
      behind_door: link.devices.length,
      on_roster: onRoster,
    });
    return rung.length;
  }

  /**
   * The seats of `seatIds` ring no more by the server's word (answered, declined, missed):
   * the rings this device sent for them are settled, and no end is owed for them.
   * MUTATION: nothing settled — a person who answered is sent a ring end when this phone leaves.
   */
  settleMeshRings(callId: string, seatIds: readonly string[]): void {
    if (this.mesh?.callId !== callId) return;
    const settled = new Set(seatIds);
    for (const [invitee, rung] of this.meshRung) {
      if (settled.has(rung.fields.ringId)) this.meshRung.delete(invitee);
    }
    for (const flight of this.meshRinging.values()) {
      if (flight.callId === callId && settled.has(flight.seatId)) flight.settled = true;
    }
  }

  /**
   * The people this device rang into `callId` whose ring nothing has settled yet: rung, or
   * being rung now. What it must end when its part of the call ends.
   */
  unsettledMeshRings(callId: string): string[] {
    if (this.mesh?.callId !== callId) return [];
    const open = new Set(this.meshRung.keys());
    for (const [invitee, flight] of this.meshRinging) {
      if (flight.callId === callId && !flight.settled) open.add(invitee);
    }
    return [...open];
  }

  /**
   * The rings this device sent to `invitees` end: `call.cancel`, stored
   * with `r` phase end under each invitee's ring key, so a phone whose app is not
   * running stops ringing at its push. Best effort: a failure is said, and costs
   * that ring its 30 s.
   */
  cancelMeshRings(callId: string, invitees: readonly string[]): Promise<void> {
    const mesh = this.meshOf(callId);
    if (!mesh) return Promise.resolve();
    return this.trackRingEnd(callId, this.sendMeshRingEnds(mesh, invitees));
  }

  private async sendMeshRingEnds(mesh: MeshSignaling, invitees: readonly string[]): Promise<void> {
    const doors = this.doors();
    for (const invitee of invitees) {
      const rung = this.meshRung.get(invitee);
      if (!rung) {
        // Its ring still being placed: it ends what it rang once it is (`ringIntoMesh`).
        const ringing = this.meshRinging.get(invitee);
        if (ringing?.callId === mesh.callId) ringing.cancelled = true;
        continue;
      }
      // Kept until every device is ended: an end that failed is sent by the next cancel.
      // MUTATION: the entry deleted before the send — a failed end is never owed again.
      await endOwedRings({
        ledger: rung.ends,
        devices: rung.devices,
        prepare: async () => ({
          key: await doors.requireRingKey(invitee),
          link: await this.meshLink(invitee),
          targets: new Map(
            (await this.callCrypto().targetsFor(invitee)).map(t => [t.deviceId, t] as const),
          ),
        }),
        endOne: async ({ key, link, targets }, deviceId) => {
          let sealed = rung.ends.sealedFor(deviceId);
          if (!sealed) {
            const target = targets.get(deviceId);
            const device = link.devices.find(d => d.deviceId === deviceId);
            if (!target || !device) {
              logger.info("call.mesh.ring_end_device_gone", {
                why: target ? "not_behind_door" : "not_on_roster",
              });
              return "gone";
            }
            const depositId = doors.newDepositId();
            const r = await doors.sealRingFor(
              device,
              key,
              { ...rung.fields, phase: "end" },
              depositId,
            );
            let frame: Record<string, unknown>;
            try {
              frame = await mesh.sealEvent([target], "call.cancel", {});
            } catch (err) {
              if (!(err instanceof MeshNoRingSessionError)) throw err;
              logger.info("call.mesh.ring_end_device_gone", { why: "no_session" });
              return "gone";
            }
            const envelope = parseCallFrame(frame).envelopes.get(deviceId)?.envelope;
            if (!envelope)
              throw new Error("[CallSignaling] the ring end's seal carries no envelope");
            sealed = { envelope, depositId, r };
            rung.ends.keepSealed(deviceId, sealed);
          }
          return this.sendSealedEnd("call.cancel", this.meshDoorOf(invitee), deviceId, sealed);
        },
        failed: fields => logger.warn("call.mesh.ring_end_failed", fields),
      });
      if (rung.ends.allEnded(rung.devices) && this.meshRung.get(invitee) === rung) {
        this.meshRung.delete(invitee);
      }
    }
  }

  /**
   * One device's sealed ring end, through the door rule: the same deposit every attempt. A
   * device the door read again no longer lists is out of reach: ended, said.
   */
  private async sendSealedEnd(
    type: string,
    door: { read: () => Promise<CallLink>; drop: (closed: CallLink) => Promise<void> },
    deviceId: string,
    sealed: SealedRingEnd,
  ): Promise<RingEndOutcome> {
    const doors = this.doors();
    try {
      await this.throughDoor(type, door, via =>
        doors.send(via, deviceBehind(via, deviceId), sealed.envelope, {
          kind: "stored",
          depositId: sealed.depositId,
          ring: { r: sealed.r, phase: "end" },
        }),
      );
    } catch (err) {
      if (!(err instanceof DeviceNotBehindDoorError)) throw err;
      logger.info("call.ring_end_device_gone", { type, why: "not_behind_door" });
      return "gone";
    }
    return "sent";
  }

  /**
   * This device took its seat in the group call `callId`:
   * this account's OTHER devices, rung for the same seat, stop ringing — a quiet
   * own-door `call.taken`, stored, with `r` phase end under the own ring key. A
   * sibling that answers anyway is told `SEAT_TAKEN`. Best effort.
   */
  async tellOwnDevicesMeshTaken(
    callId: string,
    ring: { seatId: string; media: RingMedia; startedAtMs: number; partyUserIds: string[] },
  ): Promise<void> {
    const self = await this.callCrypto().selfDeviceId();
    await this.sendOwnTaken(
      callId,
      {
        callerUserId: this.userId,
        callerDeviceId: self,
        callId,
        media: ring.media,
        startedAtMs: ring.startedAtMs,
        callKind: "mesh",
        ringId: ring.seatId,
        partyUserIds: ring.partyUserIds,
      },
      new CallFrameSequence(),
    );
  }

  /** The peer's device a live 1:1 call is bound to (the one that answered, or rang), or null. */
  boundDeviceOf(callId: string): string | null {
    return this.calls.get(callId)?.boundDeviceId ?? null;
  }

  /** This device's roster id. */
  selfDeviceId(): Promise<string> {
    return this.callCrypto().selfDeviceId();
  }

  getPeerUserId(): string | null {
    return (this.activeCallId && this.calls.get(this.activeCallId)?.peerUserId) || null;
  }

  /**
   * True iff call `callId` has an encryption context (a 1:1 peer was
   * set for it, or it is the group call this device is in). The encrypted call signals (sendEnd,
   * ICE, media-state…) can only be published once context is established — a
   * call that ended before connecting (e.g. call.start timed out) has none,
   * and the recipient learns of the end via the durable call.end RPC
   * (→ call.ended on the user-calls topic) + the cancel push instead.
   */
  hasCallContext(callId: string): boolean {
    // Byte-mirrors publishToCall's guard, per call: an ended call's end frames
    // are sent after a newer call may have been seated, and must not count
    // that call's context as their own.
    return (
      this.isGroupCallNow(callId) ||
      this.mesh?.callId === callId ||
      !!this.calls.get(callId)?.peerUserId
    );
  }

  /**
   * True iff a frame for `callId` can be sealed and sent right now: this device
   * holds a session with the call's peer, opened from their invite. A frame sent
   * without one is HELD for the ring that creates it (sendEvent), which for a
   * call this device has already ended may never come.
   */
  hasSession(callId: string): boolean {
    const ctx = this.calls.get(callId);
    return !!ctx?.peerUserId && ctx.store.devicesOf(ctx.peerUserId).length > 0;
  }

  /** The group call this device is in is `callId`. */
  private isGroupCallNow(callId: string): boolean {
    return this.isGroupCall && this.activeCallId === callId && !!this.groupConversationId;
  }

  // ---------------------------------------------------------------------------
  // Subscribe
  // ---------------------------------------------------------------------------

  /**
   * What this device hears of calls, for the life of this CallSignaling: the
   * account's `CallInbox` (a 1:1 call's frames, stored and relayed through
   * doors) and the call-signal inbox topic (a Space's frames, and once a
   * group call's). Attached together, moved together,
   * released together.
   */
  async subscribeToIncomingCalls(): Promise<void> {
    // A cleaned-up CallSignaling belongs to a manager that is gone: a timer it
    // left behind must not subscribe it beside the new manager's.
    if (this.closed) return;
    const inbox = getCallSignalTopic(this.userId);
    if (this.activeSubscriptions.has(inbox)) return;

    const signaling = this.tryGetSignaling();
    if (!signaling) {
      // Bootstrap hasn't completed yet (CallManager init can race ahead of
      // useLocalFirstBootstrap). Self-retry until infra is ready, capped at
      // 30s so we don't leak a timer if signup is abandoned.
      console.log("[CallSignaling] subscribeToIncomingCalls: infra not ready, retrying in 500ms");
      const start = Date.now();
      const retry = () => {
        this.incomingRetry = null;
        if (Date.now() - start > 30_000) {
          console.warn("[CallSignaling] subscribeToIncomingCalls: gave up after 30s");
          return;
        }
        if (this.tryGetSignaling()) {
          void this.subscribeToIncomingCalls();
        } else {
          this.incomingRetry = setTimeout(retry, 500);
        }
      };
      this.incomingRetry = setTimeout(retry, 500);
      return;
    }
    const disposeInbox = signaling.subscribe(inbox, (event: SignalingFrame) => {
      this.handleCallSignalingEvent(event).catch(err => this.receiveFailed("call_signal", err));
    });
    this.activeSubscriptions.set(inbox, disposeInbox);
    this.incomingOn = signaling;
    this.attachToCallInbox();
  }

  /** Read the account's 1:1 call frames (`CallInbox`): the infra's, rebuilt on an account switch. */
  private attachToCallInbox(): void {
    let inbox: CallInbox | undefined;
    try {
      inbox = this.infra().callInbox;
    } catch {
      return; // no infra yet: the subscribe's own retry comes back here
    }
    if (!inbox) {
      logger.warn("call.signaling.no_call_inbox", {});
      return;
    }
    if (this.attachedInbox === inbox) return;
    this.detachInbox?.();
    this.attachedInbox = inbox;
    this.detachInbox = inbox.attach(this);
  }

  /** How this device's own media is read for `call.media` and `group.media` (the call manager's). */
  setOwnMediaReader(read: OwnMediaReader): void {
    this.ownMedia = read;
  }

  /**
   * The signaling stack the incoming-calls subscription is on, or null while it
   * is not subscribed (infra not up yet, or released).
   */
  incomingCallsStack(): ISignaling | null {
    return this.activeSubscriptions.has(getCallSignalTopic(this.userId)) ? this.incomingOn : null;
  }

  /**
   * Move the account's subscriptions — the incoming-calls topic and the
   * call-signal inbox — to the stack current now.
   */
  async resubscribeIncomingCalls(): Promise<void> {
    for (const topic of [getCallSignalTopic(this.userId)]) {
      const dispose = this.activeSubscriptions.get(topic);
      if (!dispose) continue;
      // The old stack may be the reason we are here: its unsubscribe can throw.
      // Said, as unsubscribeAll says it, and the entry goes either way, or it
      // would stay on the dead stack for good.
      try {
        dispose();
      } catch (err) {
        console.warn(`[CallSignaling] dispose of the old ${topic} subscription threw:`, err);
      }
      this.activeSubscriptions.delete(topic);
    }
    this.incomingOn = null;
    await this.subscribeToIncomingCalls();
  }

  unsubscribeAll(): void {
    this.detachInbox?.();
    this.detachInbox = null;
    this.attachedInbox = null;
    for (const dispose of this.activeSubscriptions.values()) {
      try {
        dispose();
      } catch (err) {
        console.warn("[CallSignaling] dispose threw:", err);
      }
    }
    this.activeSubscriptions.clear();
  }

  /** Optional debug surface — kept as a no-op so existing callers compile. */
  debugSubscriptions(): void {
    console.log(
      `[CallSignaling] active subscriptions (${this.activeSubscriptions.size}): ${Array.from(
        this.activeSubscriptions.keys(),
      ).join(", ")}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Send
  // ---------------------------------------------------------------------------

  /**
   * Ring `recipientUserId`: per device behind their contact door, a call handshake
   * carrying `call.ring` with the offer, stored as a deposit with the ring seal `r` its push opens.
   * Once per call: asked again (a retry of the caller's setup), it waits for the ring placed.
   * `RING_KEY_MISSING` / `AWAITING_DOOR` when the person cannot be rung: nothing is sent.
   */
  async sendInviteToUser(
    recipientUserId: string,
    payload: CallInvitePayload,
    timing: RingTiming = newRingTiming(),
  ): Promise<void> {
    const ctx = this.context(payload.callId);
    ctx.peerUserId ??= recipientUserId;
    ctx.role = "caller";
    ctx.conversationId = payload.conversationId;
    ctx.ringing ??= this.ring(ctx, recipientUserId, payload, timing);
    ctx.ringInFlight = true;
    try {
      await ctx.ringing;
    } catch (err) {
      // A ring that failed is not remembered: the caller's setup decides whether to try again.
      ctx.ringing = null;
      throw err;
    } finally {
      ctx.ringInFlight = false;
      if (ctx.ended) this.dropContext(payload.callId);
    }
  }

  private async ring(
    ctx: CallContext,
    recipientUserId: string,
    payload: CallInvitePayload,
    timing: RingTiming,
  ): Promise<void> {
    const doors = this.doors();
    const key = await doors.requireRingKey(recipientUserId);
    const linkWatch = stopwatch();
    const link = await this.linkOf(ctx, recipientUserId);
    timing.link_ms = linkWatch.lap();
    timing.devices = link.devices.length;
    const crypto = this.callCrypto();
    const selfDeviceId = await crypto.selfDeviceId();
    const media: RingMedia = payload.callType === CallType.VIDEO ? "VIDEO" : "AUDIO";
    const fields = {
      callerUserId: this.userId,
      callerDeviceId: selfDeviceId,
      callId: payload.callId,
      media,
      startedAtMs: payload.timestamp,
      callKind: "p2p" as RingCallKind,
      ringId: "",
      partyUserIds: [] as string[],
    };
    ctx.ringFields = fields;
    const roster = new Map((await crypto.targetsFor(recipientUserId)).map(t => [t.deviceId, t]));
    // Every device at once: its ring seal, its call handshake (the seal claims the device's call
    // key; seals on one call's sessions run in turn, `CallSessionStore.exclusive`) and its
    // deposit. A second device no longer rings after the first one's round trips. Each frame's
    // counter value is taken here, in device order, before anything is awaited.
    // MUTATION: one device after another — a person's second device rings seconds after the first.
    const attempts: Array<Promise<"rung" | "hung_up">> = [];
    let refused = 0;
    for (const device of link.devices) {
      const target = roster.get(device.deviceId);
      if (!target) {
        // Behind the door but not on the roster this device verified: not addressed.
        refused++;
        continue;
      }
      const times = newDeviceRingTiming();
      timing.per_device.push(times);
      attempts.push(
        this.ringDevice(ctx, link, device, target, key, fields, payload, ctx.seq.take(), times),
      );
    }
    const results = await Promise.allSettled(attempts);
    // The ring budget's refusals apart from every other failure: when it is the only thing that
    // kept every device from ringing, the call ends as that limit, said.
    let overBudget = 0;
    let otherFailures = 0;
    let budgetRetryAfter: number | null = null;
    // A refusal by name (`CALL_DECLINED_BY_RECIPIENT`, `RING_NEEDS_CONTACT`) is the same for
    // every device of the person: it ends the ring, as the old `call.start` did.
    let refusal: RpcError | null = null;
    for (const result of results) {
      if (result.status === "fulfilled") continue;
      const err = result.reason;
      // Every failure says what the server named: its code and reason, never only "RpcError"
      // (a ring budget read as a generic failure).
      // MUTATION: the class name alone — the ring budget is unreadable in the log again.
      logger.warn("call.ring_device_failed", ringFailureFields(err));
      if (err instanceof RpcError && !err.retryable) {
        refusal ??= err;
        continue;
      }
      refused++;
      const budget = ringBudgetRefusal(err);
      if (budget) {
        overBudget++;
        if (budget.retryAfterSeconds !== null) {
          budgetRetryAfter = Math.max(budgetRetryAfter ?? 0, budget.retryAfterSeconds);
        }
      } else {
        otherFailures++;
      }
    }
    if (ctx.ended || refusal) {
      // A hang-up: its own end went to the devices rung before it; the ones rung while it was
      // being sent are ended here. A refusal: the devices that rang meanwhile are ended, and the
      // ring fails by the refusal's name.
      // MUTATION: left out — a device rung after the hang-up, or beside a refusal, rings on.
      const left = ctx.rung.filter(d => !ctx.ringEnds.isEnded(d));
      if (left.length > 0) await this.sendRingEnd(ctx, payload.callId, "call.cancel", {}, left);
      if (refusal && !ctx.ended) throw refusal;
      logger.info("call.ring_stopped_by_hang_up", { rung: ctx.rung.length });
      return;
    }
    if (refused > 0) logger.info("call.ring_devices_refused", { refused, rung: ctx.rung.length });
    if (ctx.rung.length === 0) {
      // MUTATION: left out — a spent ring budget ends the call as "no device could be rung".
      if (overBudget > 0 && otherFailures === 0) throw new RingBudgetSpentError(budgetRetryAfter);
      throw new NoDeviceRungError(link.devices.length);
    }
    if (ctx.waiting.length > 0) await this.flushWaiting(payload.callId);
  }

  /**
   * One device's ring: `r` (phase start), the call handshake carrying `call.ring` with the
   * offer under the counter value `n`, and the stored deposit. A hang-up while it is being
   * sealed stops it before the deposit: nothing is rung after the hang-up.
   */
  private async ringDevice(
    ctx: CallContext,
    link: CallLink,
    device: CallDevice,
    target: RatchetTarget,
    key: string,
    fields: Omit<RingFields, "ringDepositId" | "phase">,
    payload: CallInvitePayload,
    n: number,
    times: DeviceRingTiming,
  ): Promise<"rung" | "hung_up"> {
    const doors = this.doors();
    const watch = stopwatch();
    const depositId = doors.newDepositId();
    const r = await doors.sealRingFor(device, key, { ...fields, phase: "start" }, depositId);
    times.seal_ms = watch.lap();
    // The call handshake: its seal claims the device's call key (the server round trip).
    const envelope = await this.sealEvent(
      ctx,
      payload.callId,
      "call.ring",
      {
        media: fields.media,
        started_at_ms: payload.timestamp,
        sdp_offer: payload.sdpOffer ?? "",
        r_hash: ringHash(r),
      },
      [target],
      ctx.store,
      n,
    );
    times.claim_ms = watch.lap();
    // Hung up while the ring was being sealed: this device is not rung.
    // MUTATION: read after the deposit — a device rings after the hang-up's end went out.
    if (ctx.ended) return "hung_up";
    // The same sealed deposit through the door read again, should this one have closed.
    await this.throughDoor("call.ring", this.callDoorOf(ctx, link.userId), via =>
      doors.send(via, deviceBehind(via, device.deviceId), envelope.get(device.deviceId)!, {
        kind: "stored",
        depositId,
        ring: { r, phase: "start" },
      }),
    );
    times.deposit_ms = watch.lap();
    ctx.rung.push(device.deviceId);
    return "rung";
  }

  /** Members and devices a group frame did not reach — never silent. */
  private reportUnaddressed(
    type: string,
    refused: ReadonlyArray<{ userId: string; deviceId: string; reason: string }>,
    unverifiedMembers: readonly string[],
  ): void {
    if (refused.length === 0 && unverifiedMembers.length === 0) return;
    logger.warn("call.signaling.group_frame_unaddressed", {
      type,
      refused: refused.map(r => `${r.userId}/${r.deviceId}:${r.reason}`),
      unverifiedMembers,
    });
  }

  async sendAccept(payload: CallAcceptPayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.accept", ...payload });
  }

  async sendReject(payload: CallRejectPayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.reject", ...payload });
  }

  /**
   * Busy is the one per-call signal sent while this instance's peer/group
   * state still belongs to a DIFFERENT (current) call, so it must NOT route
   * through publishToCall — that would encrypt for the current call's peer
   * (or group) instead of the new caller. The recipient is
   * passed explicitly by the busy branch, which has the new invite in hand.
   */
  async sendBusy(callId: string, conversationId: string, callerUserId: string): Promise<void> {
    const ctx = this.context(callId);
    if (ctx.peerUserId !== callerUserId) {
      throw new Error("[CallSignaling] busy for a call whose ring came from someone else");
    }
    await this.sendOneToOne(ctx, callId, {
      type: "call.busy",
      callId,
      conversationId,
      userId: this.userId,
    });
  }

  async sendCancel(callId: string, conversationId: string): Promise<void> {
    await this.publishToCall(callId, {
      type: "call.cancel",
      callId,
      conversationId,
      cancellerId: this.userId,
    });
  }

  async sendTimeout(callId: string, conversationId: string): Promise<void> {
    await this.publishToCall(callId, { type: "call.timeout", callId, conversationId });
  }

  async sendEnd(payload: CallEndPayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.end", ...payload });
  }

  async sendIceCandidate(payload: ICECandidatePayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.ice_candidate", ...payload });
  }

  async sendOffer(callId: string, conversationId: string, sdp: string): Promise<void> {
    await this.publishToCall(callId, {
      type: "call.offer",
      callId,
      conversationId,
      senderId: this.userId,
      sdp,
    });
  }

  /**
   * The callee asks the caller to offer (`kinds`: what the callee now sends).
   * Once a 1:1 call is set up only the caller offers, so nothing collides and
   * nothing is rolled back — see P2PCallHandler.requestOffer.
   */
  async sendRenegotiateRequest(
    callId: string,
    conversationId: string,
    kinds: readonly ("audio" | "video")[],
  ): Promise<void> {
    await this.publishToCall(callId, {
      type: "call.renegotiate",
      callId,
      conversationId,
      senderId: this.userId,
      kinds: [...kinds],
    });
  }

  async sendAnswer(callId: string, conversationId: string, sdp: string): Promise<void> {
    await this.publishToCall(callId, {
      type: "call.answer",
      callId,
      conversationId,
      senderId: this.userId,
      sdp,
    });
  }

  /**
   * A media state is a value, not an event: the peers need the LAST one. Each
   * mute tap used to send its own frame, one relay behind the other at 1-3 s
   * each, so a few quick taps built a queue that timed out 30 s later and was
   * refused once the call ended. One frame of a kind is on
   * its way at a time per call; a state set meanwhile replaces the one waiting
   * behind it, and its caller is answered by the frame that carries the newest.
   */
  sendMediaState(payload: MediaStatePayload): Promise<void> {
    const type = payload.isAudioMuted !== undefined ? "call.mute" : "call.video_toggle";
    this.noteOwnMediaState(payload.callId, payload);
    const key = `${payload.callId}:${type}`;
    const lane = this.mediaStateLanes.get(key);
    if (lane) {
      return new Promise<void>((resolve, reject) => {
        if (lane.waiting) {
          lane.waiting.payload = payload;
          lane.waiting.callers.push({ resolve, reject });
        } else {
          lane.waiting = { payload, callers: [{ resolve, reject }] };
        }
      });
    }
    const opened: MediaStateLane = { waiting: null };
    this.mediaStateLanes.set(key, opened);
    return this.sendMediaStateFrame(key, opened, type, payload);
  }

  private async sendMediaStateFrame(
    key: string,
    lane: MediaStateLane,
    type: "call.mute" | "call.video_toggle",
    payload: MediaStatePayload,
  ): Promise<void> {
    try {
      await this.publishToCall(payload.callId, { type, ...payload });
    } finally {
      const next = lane.waiting;
      lane.waiting = null;
      if (next) {
        this.sendMediaStateFrame(key, lane, type, next.payload).then(
          () => next.callers.forEach(c => c.resolve()),
          error => next.callers.forEach(c => c.reject(error)),
        );
      } else {
        this.mediaStateLanes.delete(key);
      }
    }
  }

  /** The group call's own media state, as this device says it (see `ownMediaState`). */
  private noteOwnMediaState(
    callId: string,
    state: { isAudioMuted?: boolean; isVideoEnabled?: boolean },
  ): void {
    if (!this.isGroupCallNow(callId)) return;
    if (state.isAudioMuted !== undefined) this.ownMediaState.isAudioMuted = state.isAudioMuted;
    if (state.isVideoEnabled !== undefined) {
      this.ownMediaState.isVideoEnabled = state.isVideoEnabled;
    }
  }

  /** A reaction ("like") in a Space, to every member in it. */
  async sendReaction(payload: ReactionPayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.reaction", ...payload });
  }

  async sendParticipantJoin(payload: ParticipantChangePayload): Promise<void> {
    this.noteOwnMediaState(payload.callId, payload);
    await this.publishToCall(payload.callId, { type: "call.participant_join", ...payload });
  }

  async sendParticipantLeave(payload: ParticipantChangePayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.participant_leave", ...payload });
  }

  async sendVideoConsentRequest(payload: VideoConsentRequestPayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.video_consent_request", ...payload });
  }

  async sendVideoConsentResponse(payload: VideoConsentResponsePayload): Promise<void> {
    await this.publishToCall(payload.callId, { type: "call.video_consent_response", ...payload });
  }

  // ---------------------------------------------------------------------------
  // Internals — encryption + publish
  // ---------------------------------------------------------------------------

  private getSignaling(): ISignaling {
    return this.infra().signaling;
  }

  private tryGetSignaling(): ISignaling | null {
    try {
      return this.infra().signaling;
    } catch {
      return null;
    }
  }

  private callCrypto(): CallCrypto {
    return this.infra().callCrypto;
  }

  /** The context of `callId`, created on first use. */
  private context(callId: string): CallContext {
    let ctx = this.calls.get(callId);
    if (!ctx) {
      this.pruneIdleContexts();
      ctx = {
        store: new CallSessionStore(),
        peerUserId: null,
        boundDeviceId: null,
        role: null,
        answered: false,
        conversationId: null,
        link: null,
        rung: [],
        ringEnds: new RingEndLedger(),
        ringInFlight: false,
        ringFields: null,
        rHash: null,
        seq: new CallFrameSequence(),
        groupEarly: [],
        ringing: null,
        waiting: [],
        ended: false,
        ownWord: null,
        createdAt: Date.now(),
      };
      this.calls.set(callId, ctx);
    }
    return ctx;
  }

  /**
   * The peer's door and devices for this call, read once — a read that FAILED is not kept: the next frame reads again, instead of every frame of the call failing on
   * one lost `door.keys`. MUTATION: `ctx.link ??= openLink(...)` — the rejection is the call's.
   */
  private linkOf(ctx: CallContext, peer: string): Promise<CallLink> {
    if (ctx.link) return ctx.link;
    const reading = this.doors().openLink(peer);
    ctx.link = reading;
    reading.catch(() => {
      if (ctx.link === reading) ctx.link = null;
    });
    return reading;
  }

  private dropContext(callId: string): void {
    const ctx = this.calls.get(callId);
    if (!ctx) return;
    // Anything still holding the context (a ring loop) sees it is over.
    ctx.ended = true;
    ctx.store.clear();
    this.calls.delete(callId);
    this.counter.forget(callId);
  }

  /**
   * A context is made for every invite this device opens, including ones it
   * never rings for (busy, stale, cancelled). Those are dropped once idle.
   */
  private pruneIdleContexts(): void {
    const cutoff = Date.now() - IDLE_CONTEXT_MS;
    for (const [callId, ctx] of this.calls) {
      if (callId !== this.activeCallId && ctx.createdAt < cutoff) this.dropContext(callId);
    }
  }

  /** The account's call transport: doors, ring seals, deposits and relays. */
  private doors(): CallOverDoors {
    return this.infra().callDoors;
  }

  /**
   * Seal one call event for each of `targets` on this call's sessions (a handshake where none is
   * held yet), each with its own counter value. Answers each device's envelope.
   */
  private async sealEvent<T extends CallEventType>(
    ctx: Pick<CallContext, "seq" | "store">,
    callId: string,
    type: T,
    body: CallEventBodies[T],
    targets: readonly RatchetTarget[],
    store: CallSessionStore = ctx.store,
    taken?: number,
  ): Promise<Map<string, Uint8Array>> {
    if (taken !== undefined && targets.length !== 1) {
      throw new Error("[CallSignaling] a counter value taken ahead seals one device");
    }
    const out = new Map<string, Uint8Array>();
    for (const target of targets) {
      const event = { call_id: callId, n: taken ?? ctx.seq.take(), type, body } as CallEvent;
      // Checked as the receiver will read it: a frame the receiver refuses is never sent.
      encodeCallEvent(event);
      const { frame } = await this.callCrypto().seal(
        store,
        event as unknown as Record<string, unknown>,
        [target],
      );
      const envelope = parseCallFrame(frame).envelopes.get(target.deviceId)?.envelope;
      if (!envelope) throw new Error("[CallSignaling] the seal carries no envelope for its device");
      out.set(target.deviceId, envelope);
    }
    return out;
  }

  /**
   * Send `type` to the peer's devices of this call: the device it is bound to once one answered
   * (or the caller's, on the callee's side), else every device rung. Stored or relayed by type
   * (`STORED_FRAMES`; the answer both ways). A frame sent before this device holds a session with
   * the peer (a decline tapped on a push ring whose deposit is not opened yet) waits for it.
   */
  private async sendEvent<T extends CallEventType>(
    ctx: CallContext,
    callId: string,
    type: T,
    body: CallEventBodies[T],
    opts: { devices?: readonly string[]; route?: CallRoute; queued?: Record<string, unknown> } = {},
  ): Promise<void> {
    const peer = ctx.peerUserId;
    if (!peer) throw new Error(`[CallSignaling] no peer for a call frame (type=${type})`);
    const devices =
      opts.devices ?? (ctx.boundDeviceId ? [ctx.boundDeviceId] : ctx.store.devicesOf(peer));
    if (devices.length === 0) {
      if (opts.queued) {
        ctx.waiting.push(opts.queued);
        logger.info("call.signaling.frame_waiting_for_session", {
          type,
          waiting: ctx.waiting.length,
        });
        return;
      }
      throw new Error(`[CallSignaling] no session with the peer for ${type}`);
    }
    const doors = this.doors();
    const link = await this.linkOf(ctx, peer);
    const crypto = this.callCrypto();
    const targets = (await crypto.targetsFor(peer)).filter(t => devices.includes(t.deviceId));
    if (targets.length === 0) {
      throw new Error(
        `[CallSignaling] none of the peer's devices in this call is on their roster any more (type=${type})`,
      );
    }
    const route: CallRoute =
      opts.route ??
      (type === "call.answer" && !ctx.answered && ctx.role === "callee"
        ? { kind: "both" }
        : STORED_FRAMES.has(type)
          ? { kind: "stored" }
          : { kind: "relayed" });
    const envelopes = await this.sealEvent(ctx, callId, type, body, targets);
    for (const [deviceId, envelope] of envelopes) {
      if (!link.devices.some(d => d.deviceId === deviceId)) {
        logger.warn("call.signaling.device_not_behind_door", { type });
        continue;
      }
      // MUTATION: sent without the rule — every frame of the call fails on a renewed door.
      await this.throughDoor(type, this.callDoorOf(ctx, peer), via =>
        doors.send(via, deviceBehind(via, deviceId), envelope, route),
      );
    }
  }

  /**
   * A ring's end to the callee devices that rang (`call.cancel`, or `call.taken` once one
   * answered): stored, with `r` phase end under the callee's ring key, so a phone whose app is not
   * running stops ringing at its push (spec X4).
   */
  private sendRingEnd(
    ctx: CallContext,
    callId: string,
    type: "call.cancel" | "call.taken",
    body: CallEventBodies["call.cancel"] | CallEventBodies["call.taken"],
    devices: readonly string[],
  ): Promise<void> {
    return this.trackRingEnd(callId, this.sealRingEnds(ctx, callId, type, body, devices));
  }

  private async sealRingEnds(
    ctx: CallContext,
    callId: string,
    type: "call.cancel" | "call.taken",
    body: CallEventBodies["call.cancel"] | CallEventBodies["call.taken"],
    devices: readonly string[],
  ): Promise<void> {
    const peer = ctx.peerUserId;
    const fields = ctx.ringFields;
    // Each rung device's ring is ended once: not while its end is on its way, and not after its
    // deposit was answered. An end that failed is owed again: one more pass here, then any
    // later end (the hang-up's or the ring's) sends it.
    // MUTATION: marked ended before the send — a failed end is never owed again, and the device
    // rings on.
    if (!peer || !fields || ctx.ringEnds.owed(devices).length === 0) return;
    const doors = this.doors();
    await endOwedRings({
      ledger: ctx.ringEnds,
      devices,
      prepare: async () => ({
        key: await doors.requireRingKey(peer),
        link: await this.linkOf(ctx, peer),
        targets: new Map(
          (await this.callCrypto().targetsFor(peer)).map(t => [t.deviceId, t] as const),
        ),
      }),
      endOne: async ({ key, link, targets }, deviceId) => {
        let sealed = ctx.ringEnds.sealedFor(deviceId);
        if (!sealed) {
          const target = targets.get(deviceId);
          const device = link.devices.find(d => d.deviceId === deviceId);
          if (!target || !device) {
            logger.info("call.ring_end_device_gone", {
              type,
              why: target ? "not_behind_door" : "not_on_roster",
            });
            return "gone";
          }
          if (!ctx.store.devicesOf(peer).includes(deviceId)) {
            // A ring's end rides the ring's session. With none held for this device, the seal
            // would open a fresh handshake that is no ring: the callee drops it ("a handshake
            // that is no ring") and spends a prekey on it. Refused by name. MUTATION: sealed
            // anyway — "a ring's end to a device with no session is refused by name, never sent
            // as a handshake" fails.
            logger.warn("call.ring_end_failed", { type, error: "RingEndNoSessionError" });
            return "gone";
          }
          const depositId = doors.newDepositId();
          const r = await doors.sealRingFor(device, key, { ...fields, phase: "end" }, depositId);
          const envelope = (
            await this.sealEvent(ctx, callId, type, body as CallEventBodies[typeof type], [target])
          ).get(deviceId)!;
          sealed = { envelope, depositId, r };
          ctx.ringEnds.keepSealed(deviceId, sealed);
        }
        return this.sendSealedEnd(type, this.callDoorOf(ctx, peer), deviceId, sealed);
      },
      failed: fields => logger.warn("call.ring_end_failed", { type, ...fields }),
    });
  }

  /**
   * The callee's device that answered or declined tells this account's OTHER devices: its `call.ring-word` (`ownRingWord.ts`), a control to the account's own
   * devices with a quiet wake, so a sibling the caller's ring end stops keeps the call as answered
   * or declined elsewhere, never as missed. Not the call's own seal (`sendOwnTaken`): that claims
   * a prekey through a contact door, and an account holds none of its own — it never left the
   * device (`NoDoorForCallError`). Once per call. Resolves once the word is
   * queued (its delivery holds background time, `sayOwnRingWord`), never rejects: a failure is said.
   * MUTATION: the own-door `call.taken` kept as the only word — no sibling ever hears it.
   */
  private tellOwnDevices(
    ctx: CallContext,
    callId: string,
    word: "answered" | "declined",
  ): Promise<void> {
    // The caller's side has no siblings to tell of a ring; a callee whose ring is not opened yet
    // (a decline tapped on the push) has no role yet, and tells them at once.
    // MUTATION: said again — a decline that waited for a session tells the siblings twice.
    if (ctx.role === "caller" || ctx.ownWord !== null) return Promise.resolve();
    ctx.ownWord = word;
    return import("@/calling/ownRingWord")
      .then(({ sayOwnRingWord }) => sayOwnRingWord(this.userId, callId, word))
      .catch((err: unknown) =>
        logger.warn("call.ring_word_failed", {
          word,
          error: err instanceof Error ? err.name : "unknown",
        }),
      );
  }

  /**
   * The call this device answered CONNECTED (its media flows): the caller bound this device's
   * answer, so the account answered — its other devices are told now. Not when the
   * answer is sent: a caller who cancelled a moment before never binds it, and a sibling's
   * genuine missed call would be taken back for an answer that never was.
   * MUTATION: said on `call.answer` — a cancel that overtook the answer leaves no missed call
   *   on the sibling.
   */
  ownAnswerConnected(callId: string): void {
    const ctx = this.calls.get(callId);
    if (!ctx?.answered) return;
    void this.tellOwnDevices(ctx, callId, "answered");
  }

  /**
   * `call.taken` to this account's other devices, stored through an own door with
   * `r` phase end (`fields`, under the own ring key), sealed on a store of its own:
   * a sibling's sessions are not the call's. Best effort: a failure is said.
   */
  private async sendOwnTaken(
    callId: string,
    fields: Omit<RingFields, "ringDepositId" | "phase">,
    seq: CallFrameSequence,
  ): Promise<void> {
    try {
      const doors = this.doors();
      const ownDoor = this.ownDoorOf();
      const link = await ownDoor.read();
      if (link.devices.length === 0) return;
      const crypto = this.callCrypto();
      const self = await crypto.selfDeviceId();
      const key = await doors.ownRingKey();
      const targets = (await crypto.targetsFor(this.userId)).filter(t =>
        link.devices.some(d => d.deviceId === t.deviceId),
      );
      const store = new CallSessionStore();
      try {
        for (const target of targets) {
          const device = link.devices.find(d => d.deviceId === target.deviceId)!;
          const depositId = doors.newDepositId();
          const r = await doors.sealRingFor(device, key, { ...fields, phase: "end" }, depositId);
          const envelope = (
            await this.sealEvent({ seq, store }, callId, "call.taken", { by_device: self }, [
              target,
            ])
          ).get(target.deviceId)!;
          // Sealed once; the same deposit through the own door read again, should it have closed.
          await this.throughDoor("call.taken", ownDoor, via =>
            doors.send(via, deviceBehind(via, device.deviceId), envelope, {
              kind: "stored",
              depositId,
              ring: { r, phase: "end" },
            }),
          );
        }
      } finally {
        store.clear();
      }
    } catch (err) {
      logger.warn("call.own_taken_failed", {
        error: err instanceof Error ? err.name : "unknown",
      });
    }
  }

  /**
   * A 1:1 frame, in the handlers' words (`{type: "call.accept", …}`), as the call event it is
   * on the wire.
   */
  private async sendOneToOne(
    ctx: CallContext,
    callId: string,
    data: Record<string, unknown>,
  ): Promise<void> {
    const type = String(data.type);
    switch (type) {
      case "call.accept": {
        await this.sendEvent(ctx, callId, "call.answer", { sdp: String(data.sdpAnswer) });
        // The siblings hear of the answer once it connects (`ownAnswerConnected`), not here.
        ctx.answered = true;
        return;
      }
      case "call.reject":
        // The person's own decline (`rejectCall`'s, a decline tapped before the ring opened) is
        // the account's, and its word is queued FIRST: it does not trail the caller's
        // frame, nor wait on it, nor go missing when that frame fails. Any other reject — an
        // answer's failed preflight (ERROR) — is this device's alone: nobody declined, and a
        // sibling keeps its missed call. Not a busy reject either (below): a device busy on
        // another call leaves its siblings ringing.
        // MUTATION: not told — the sibling the caller's end stops keeps a missed call.
        // MUTATION: told for any reason — an answer that failed here reads as declined elsewhere.
        if (data.reason === CallEndReason.DECLINED || data.reason === CallEndReason.REJECTED) {
          await this.tellOwnDevices(ctx, callId, "declined");
        }
        await this.sendEvent(ctx, callId, "call.reject", { reason: "declined" }, { queued: data });
        return;
      case "call.busy":
        await this.sendEvent(ctx, callId, "call.reject", { reason: "busy" }, { queued: data });
        return;
      case "call.cancel":
      case "call.timeout":
        if (ctx.role === "caller" && !ctx.answered) {
          // The ring is over: a ring loop still placing it stops.
          ctx.ended = true;
          await this.sendRingEnd(ctx, callId, "call.cancel", {}, ctx.rung);
          return;
        }
        await this.sendEvent(ctx, callId, "call.end", {});
        return;
      case "call.end":
        if (!ctx.answered) {
          // Before an answer, a hang-up is the ring's end (the caller's) or a decline (the callee's).
          if (ctx.role === "caller") {
            ctx.ended = true;
            await this.sendRingEnd(ctx, callId, "call.cancel", {}, ctx.rung);
          } else {
            // To the caller, a decline as before. To the siblings, nothing: an end here is not the
            // person's decline (that is `call.reject`) but this device's own — its ring timeout,
            // an error, a failed connection. The queued reject keeps no reason (`queued`), so it
            // tells no sibling when it goes either.
            // MUTATION: told "declined" — this phone's ring timeout turns the sibling's genuine
            //   missed call into a seen decline, and its notice is dropped.
            await this.sendEvent(
              ctx,
              callId,
              "call.reject",
              { reason: "declined" },
              {
                queued: { ...data, type: "call.reject", reason: undefined },
              },
            );
          }
          return;
        }
        await this.sendEvent(ctx, callId, "call.end", {});
        return;
      case "call.ice_candidate": {
        const c = JSON.parse(String(data.candidate)) as {
          candidate?: unknown;
          sdpMid?: unknown;
          sdpMLineIndex?: unknown;
        };
        await this.sendEvent(ctx, callId, "call.ice", {
          candidates: [
            {
              candidate: typeof c.candidate === "string" ? c.candidate : "",
              sdpMid: typeof c.sdpMid === "string" ? c.sdpMid : null,
              sdpMLineIndex: typeof c.sdpMLineIndex === "number" ? c.sdpMLineIndex : null,
            },
          ],
        });
        return;
      }
      case "call.offer":
        await this.sendEvent(ctx, callId, "call.renegotiate", { sdp: String(data.sdp) });
        return;
      case "call.answer":
        await this.sendEvent(ctx, callId, "call.answer", { sdp: String(data.sdp) });
        return;
      case "call.renegotiate":
        await this.sendEvent(ctx, callId, "call.offer-request", {
          kinds: (Array.isArray(data.kinds) ? data.kinds : []).filter(
            (k): k is "audio" | "video" => k === "audio" || k === "video",
          ),
        });
        return;
      case "call.mute":
      case "call.video_toggle": {
        // A media state is a value: the peer gets the whole of it, both kinds (`call.media`).
        const media = this.liveOwnMedia(callId, type);
        if (!media) return;
        await this.sendEvent(ctx, callId, "call.media", media);
        return;
      }
      case "call.reaction":
        await this.sendEvent(ctx, callId, "call.reaction", { emoji: String(data.emoji) });
        return;
      default:
        throw new Error(`[CallSignaling] ${type} is no 1:1 call frame`);
    }
  }

  /** Send what waited for a session, in the order it was sent. */
  private async flushWaiting(callId: string): Promise<void> {
    const ctx = this.calls.get(callId);
    if (!ctx?.peerUserId || ctx.waiting.length === 0) return;
    if (ctx.store.devicesOf(ctx.peerUserId).length === 0) return;
    const waiting = ctx.waiting.splice(0);
    for (const data of waiting) {
      try {
        await this.sendOneToOne(ctx, callId, data);
      } catch (err) {
        logger.warn("call.signaling.waiting_frame_failed", {
          type: String(data.type),
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /** The envelope a sealed frame travels in: no field of it names the call. */
  private envelope(
    type: string,
    data: { conversationId?: unknown },
    frame: Record<string, unknown>,
  ): SignalingMessage {
    return {
      type,
      userId: this.userId,
      conversationId: typeof data.conversationId === "string" ? data.conversationId : undefined,
      data: frame,
      timestamp: Date.now(),
      // Random, and nothing else: an id that named the call would hand its call
      // id to anyone reading the topic.
      eventId: generateUUID(),
    };
  }

  /**
   * A call's frame, to the call: the relay delivers it to each current party
   * but this account (a Space's alone). A refusal
   * because this account is no longer a party is its own error
   * (CallPartyEndedError).
   */
  private async deliverFrame(
    callId: string,
    type: string,
    data: { conversationId?: unknown },
    frame: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.getSignaling().sendToCall(callId, this.envelope(type, data, frame));
    } catch (err) {
      if (
        err instanceof RpcError &&
        err.code === "AUTH_FORBIDDEN" &&
        err.details?.reason === NO_LONGER_A_PARTY
      ) {
        throw new CallPartyEndedError(callId, type);
      }
      throw err;
    }
  }

  /**
   * This device's whole media state for a `call.media` or `group.media` frame,
   * both kinds: the call's live local state (`ownMediaOf`), read when the frame
   * leaves, so the kind a frame was not sent for is the current one too. A frame
   * of one kind used to fill the other from the sender's own participant entry,
   * which a person who joined by ring does not hold and the controls never update:
   * a mute said "camera off" while the camera was on. Unknown (no such call held
   * live): said by name, and nothing is sent.
   */
  private liveOwnMedia(callId: string, type: string): { audio: boolean; video: boolean } | null {
    const media = this.ownMedia(callId);
    if (!media) logger.warn("call.media.own_state_unknown", { callId, type });
    return media;
  }

  /** This device's whole media state to one party of the mesh call `callId` (a newcomer). */
  async sendOwnMediaTo(callId: string, userId: string): Promise<void> {
    if (this.mesh?.callId !== callId) return;
    const media = this.liveOwnMedia(callId, "group.media");
    if (!media) return;
    await this.mesh.send(userId, { type: "group.media", ...media });
  }

  private async publishToCall(callId: string, data: Record<string, unknown>): Promise<void> {
    if (this.mesh?.callId === callId) {
      // A group call's media state is a value: every joined party gets the whole
      // of it, both kinds (`group.media`), sealed for each.
      const type = String(data.type);
      if (type !== "call.mute" && type !== "call.video_toggle") {
        throw new Error(`[CallSignaling] ${type} is no frame of a group call`);
      }
      const media = this.liveOwnMedia(callId, type);
      if (!media) return;
      await this.mesh.broadcast({ type: "group.media", ...media });
      return;
    }
    if (this.isGroupCallNow(callId) && this.groupConversationId) {
      await this.publishGroupEncrypted(callId, data, this.groupConversationId);
      return;
    }
    const ctx = this.calls.get(callId);
    if (ctx?.peerUserId) {
      await this.sendOneToOne(ctx, callId, data);
      return;
    }
    // E2EE invariant: publishing without an encryption context
    // would leave the device as plaintext. A send racing call teardown (or a
    // call that never set peer/group state) is a bug to surface, not a frame
    // to leak — recipient-explicit signals (sendBusy) bypass this method.
    throw new Error(
      `[CallSignaling] no peer/group encryption context for a call frame (type=${String(
        data.type,
      )})`,
    );
  }

  /**
   * The members a group call frame is addressed to: accepted, not departed,
   * minus this account.
   *
   * Read per publish rather than cached for the length of a call. A call is
   * long enough for someone to be removed during it, and a cached list would
   * go on sealing to them — which is the failure the shared group key had
   * permanently. Reading it is a local SQLite query.
   *
   * Room conversations resolve to their parent group, because a room's
   * membership IS the group's and rooms carry no participant list of their own
   * worth ringing.
   */
  private async groupRecipients(conversationId: string): Promise<string[]> {
    const infra = this.infra();
    const parent = await infra.roomRepo.getParentGroupId(conversationId);
    const rows = await infra.participantRepo.listActive(parent ?? conversationId);
    return rows.map(r => r.user_id).filter(id => id && id !== this.userId);
  }

  /**
   * Whom a Space's frame is sealed to: the parties signaling-relay delivers it
   * to (`oh.CallPartiesOf`) — the members holding a seat in the Space, as this
   * device holds its seat list (the Space's own state, applied from the
   * server's space.* events), who are still current members of its group, minus
   * this account (the relay delivers to no device of the sender's).
   * Every frame used to be sealed to every member of the group, and each seal
   * steps the session with every device of every member, a one-time prekey
   * spent where there was none — for a frame the relay hands only to the
   * seated. An unseated member's session is not stepped.
   */
  private async spaceRecipients(spaceId: string, conversationId: string): Promise<string[]> {
    const [seated, members] = await Promise.all([
      this.infra().spaceRepo.listPeople(spaceId),
      this.groupRecipients(conversationId),
    ]);
    const current = new Set(members);
    const seats = new Set([...seated.map(p => p.user_id), ...this.heardSeats]);
    return [...seats].filter(id => current.has(id));
  }

  /**
   * A member announced its seat: heard from now on, and handed this
   * device's own media state, sealed to that member alone. The relay hands the
   * frame to every party; the others hold no envelope in it and drop it as not
   * theirs (`not-for-this-device`, not a failure). A member of no group is not
   * sealed to; nothing said yet is nothing to say.
   */
  private async welcomeSeat(spaceId: string, userId: string): Promise<void> {
    this.heardSeats.add(userId);
    const conversationId = this.groupConversationId;
    const state = { ...this.ownMediaState };
    if (!conversationId || Object.keys(state).length === 0) return;
    if (!(await this.groupRecipients(conversationId)).includes(userId)) return;
    const data: Record<string, unknown> = {
      type: "call.mute",
      callId: spaceId,
      conversationId,
      userId: this.userId,
      ...state,
      timestamp: Date.now(),
    };
    const sealed = await this.callCrypto().sealForMembers(data, [userId]);
    this.reportUnaddressed("call.mute", sealed.refused, sealed.unverifiedMembers);
    await this.deliverFrame(spaceId, "call.mute", data, sealed.whole);
    logger.info("call.group_frame.state_to_new_seat", { spaceId, userId });
  }

  private async publishGroupEncrypted(
    spaceId: string,
    data: Record<string, unknown>,
    conversationId: string,
  ): Promise<void> {
    // WHO IS ADDRESSED IS WHO THE RELAY DELIVERS TO, as this device holds it,
    // never a key that outlives it: the seated, current members (spaceRecipients).
    const parties = await this.spaceRecipients(spaceId, conversationId);
    if (parties.length === 0) {
      // Nobody else holds a seat: the relay would deliver the frame to no one,
      // so nothing is sealed (no session stepped) and nothing is sent. A fact of
      // the room, not a failure: said by name, apart from a frame that could
      // not be sealed.
      logger.info("call.group_frame.nobody_seated", { spaceId, type: String(data.type) });
      return;
    }

    // Every party this device holds, or the frame is not sent: a party left
    // out of a group frame is a party who never hears it, which reads exactly
    // like one who chose not to answer.
    const sealed = await this.callCrypto().sealForMembers(data, parties);
    this.reportUnaddressed(String(data.type), sealed.refused, sealed.unverifiedMembers);
    await this.deliverFrame(spaceId, String(data.type), data, sealed.whole);
  }

  // ---------------------------------------------------------------------------
  // Internals — receive
  // ---------------------------------------------------------------------------

  private extractEnvelope(event: SignalingFrame): InboundEnvelope | null {
    const data = event.data as Partial<InboundEnvelope> | undefined;
    if (!data || typeof data !== "object") return null;
    if (typeof data.type !== "string") return null;
    return data as InboundEnvelope;
  }

  // ---------------------------------------------------------------------------
  // A 1:1 call's frames, through doors (`CallInbox`)
  // ---------------------------------------------------------------------------

  /** A ringing or live call is here: only then is a relayed frame opened. */
  hasCall(): boolean {
    if (this.mesh !== null || (this.isGroupCall && this.activeCallId !== null)) return true;
    if (this.meshRings.size > 0) return true;
    for (const ctx of this.calls.values()) if (ctx.peerUserId && !ctx.ended) return true;
    return false;
  }

  /** One frame from the inbox: a ring (a handshake), or a frame of a call held here. */
  async receive(frame: InboundCallFrame): Promise<void> {
    if (this.closed) return;
    const self = await this.callCrypto().selfDeviceId();
    const callFrame = doorFrame(self, frame.envelope);
    // A party of the group call this device is in: its frames are the group
    // call's, opened on its sessions (a joiner's offer is a handshake among them).
    if (this.mesh?.party(frame.senderUserId)) {
      for (const opened of await this.mesh.receive({
        userId: frame.senderUserId,
        data: callFrame,
      })) {
        this.dispatchMesh(opened);
      }
      return;
    }
    if (frame.handshake) {
      await this.receiveHandshake(frame, callFrame);
      return;
    }
    const sender = frame.senderUserId;
    for (const [callId, ctx] of this.calls) {
      if (ctx.peerUserId !== sender) continue;
      if (!ctx.store.devicesOf(sender).includes(frame.senderDeviceId)) continue;
      const opened = await this.callCrypto().open(ctx.store, callFrame, sender, "session");
      if (!opened.ok) {
        // Another call with the same caller and device (an older one, not pruned yet) holds a
        // session too: the frame may be the next call's. MUTATION: `return`
        // — one stale context swallows every frame of the next call from that device.
        this.logUnopened("call.frame", opened, null);
        continue;
      }
      await this.dispatchCallEvent(callId, ctx, opened.data, opened.senderDeviceId);
      return;
    }
    if (await this.receiveMeshRingEnd(frame, callFrame)) return;
    // A frame of a call this device holds no session in: ended here, or never rung here.
    // What this device held when it came (states and counts only, no ids): the envelope's
    // kind is all that can be read of a frame with no session.
    logger.info("call.signaling.frame_no_call", {
      via: frame.via,
      handshake: frame.handshake,
      in_group_call: this.mesh !== null,
      rings_held: this.meshRings.size,
      calls_held: this.calls.size,
    });
  }

  /**
   * The adder's end of a group ring this device holds (`call.cancel`, on the
   * session the ring made): the ring stops here. True when the frame was one.
   */
  private async receiveMeshRingEnd(
    frame: InboundCallFrame,
    callFrame: Record<string, unknown>,
  ): Promise<boolean> {
    for (const [callId, ring] of this.meshRings) {
      if (ring.from !== frame.senderUserId || ring.fromDeviceId !== frame.senderDeviceId) continue;
      const opened = await this.callCrypto().open(ring.store, callFrame, ring.from, "session");
      if (!opened.ok) continue;
      const event = this.readEvent(opened.data);
      if (!event) return true;
      if (event.call_id !== callId || event.type !== "call.cancel") {
        this.dropFrame(event.type, "not a group ring's end");
        return true;
      }
      if (this.counter.take(callId, opened.senderDeviceId, event.n) !== "fresh") {
        logger.info("call.frame_replayed", { type: event.type, code: "CALL_FRAME_REPLAYED" });
        return true;
      }
      this.forgetMeshRing(callId);
      this.emit("cancel", { callId, conversationId: "", cancellerId: ring.from });
      return true;
    }
    return false;
  }

  /** The call event an opened payload is, or null (dropped by name). */
  private readEvent(data: Record<string, unknown>): CallEvent | null {
    try {
      return decodeCallEvent(new TextEncoder().encode(JSON.stringify(data)));
    } catch (err) {
      this.dropFrame("call.frame", err instanceof CallEventError ? err.reason : "not a call event");
      return null;
    }
  }

  /**
   * A handshake: the ring of a call from a contact (`call.ring`), or one of this account's own
   * devices saying it answered (`call.taken`, sealed on a store of its own). Anything else that
   * opens a session is refused: a session made by a frame that is no ring would let any account
   * holding a door start one inside someone else's call.
   */
  private async receiveHandshake(
    frame: InboundCallFrame,
    callFrame: Record<string, unknown>,
  ): Promise<void> {
    const sender = frame.senderUserId;
    const store = new CallSessionStore();
    let adopted = false;
    try {
      const opened = await this.callCrypto().open(store, callFrame, sender, "handshake");
      if (!opened.ok) {
        this.logUnopened("call.ring", opened, null);
        return;
      }
      const event = this.readEvent(opened.data);
      if (!event) return;
      if (sender === this.userId) {
        // An own sibling answered: the ring here ends as answered elsewhere.
        if (event.type !== "call.taken") {
          this.dropFrame(event.type, "an own device's handshake that is no call.taken");
          return;
        }
        if (event.body.by_device === (await this.callCrypto().selfDeviceId())) return;
        this.markTaken(event.call_id);
        return;
      }
      if (event.type.startsWith("group.") && event.type !== "group.seat") {
        // A group call's frame from someone this device does not hold as a party yet (
        // a person another party added, whose seat its roster does not name yet): to that call,
        // only from an active contact this account does not block.
        const mesh = this.mesh;
        if (
          mesh?.callId !== event.call_id ||
          (await this.blockedHere(sender)) ||
          (await readContact(this.freshRecords(), sender))?.state !== "active"
        ) {
          this.dropFrame(event.type, "a group call's frame from no party of the call here");
          return;
        }
        adopted = true;
        for (const inbound of await mesh.receiveStranger(
          sender,
          opened.senderDeviceId,
          opened.data,
          store,
        )) {
          this.dispatchMesh(inbound);
        }
        return;
      }
      if (event.type !== "call.ring" && event.type !== "group.seat") {
        this.dropFrame(event.type, "a handshake that is no ring");
        return;
      }
      if (this.counter.take(event.call_id, opened.senderDeviceId, event.n) !== "fresh") {
        logger.info("call.frame_replayed", { type: event.type, code: "CALL_FRAME_REPLAYED" });
        return;
      }
      const callId = event.call_id;
      if (await this.blockedHere(sender)) {
        // The door's ring flag stops these at the server; this holds when it does not.
        this.dropFrame(event.type, "caller is blocked on this device");
        return;
      }
      const contact = await readContact(this.freshRecords(), sender);
      if (contact?.state !== "active") {
        // Only a contact rings: a co-member, a request or a stranger never does.
        this.dropFrame(event.type, "caller is not an active contact");
        return;
      }
      // Calls off is the mailbox's `rings_off` at the server; a call handshake deposited without
      // `ring` passes no ring gate, so the account's own record is read here too.
      // MUTATION: not read — any contact rings a phone whose owner turned calls off.
      if (await this.callsOffHere()) {
        this.dropFrame(event.type, "calls are off on this account");
        return;
      }
      if (!this.takeRing(sender)) {
        this.dropFrame(event.type, "caller rang this device too often");
        return;
      }
      if (event.type === "group.seat") {
        // A ring into a group call: its seat, its secret, its people.
        // The seat handed to an origin peer rides the 1:1 call, never a handshake.
        if (event.body.r_hash === null || event.body.call_id !== callId) {
          this.dropFrame(event.type, "a group seat by handshake that is no ring");
          return;
        }
        if (this.mesh?.callId === callId) {
          this.dropFrame(event.type, "a group call already rung here");
          return;
        }
        if (this.meshRings.has(callId)) {
          // A newer ring of a call this device is not in (a group call keeps its id
          // across re-invitations; the earlier ring's end never reached here): the earlier
          // ring's session goes, and this ring is taken — `MeshRing.seat` renews the seated
          // ring to it. MUTATION: dropped as "already rung" — "a newer ring of a group call
          // this device is not in replaces the earlier one" fails, and the answer waits for a
          // seat that never opens.
          logger.info("call.mesh.ring_renewed_here", {});
          this.forgetMeshRing(callId);
        }
        this.pruneMeshRings();
        this.meshRings.set(callId, {
          store,
          from: sender,
          fromDeviceId: opened.senderDeviceId,
          at: Date.now(),
        });
        adopted = true;
        const ring: GroupCallRing = {
          callId,
          from: sender,
          fromDeviceId: opened.senderDeviceId,
          conversationId: contact.conversation_id,
          body: event.body,
          via: ringViaOf(frame.via),
        };
        this.emit("mesh_ring", ring);
        return;
      }
      if (this.isGroupCall && this.activeCallId === callId) {
        this.dropFrame("call.ring", "call id belongs to a group call here");
        return;
      }
      const existing = this.calls.get(callId);
      if (existing?.peerUserId && existing.peerUserId !== sender) {
        this.dropFrame("call.ring", "call id belongs to a call with someone else");
        return;
      }
      if (existing && existing.store.devicesOf(sender).length > 0) {
        this.dropFrame("call.ring", "call already has a session with that caller");
        return;
      }
      const ctx = existing ?? this.context(callId);
      ctx.store.adopt(store);
      adopted = true;
      ctx.peerUserId = sender;
      ctx.role = "callee";
      ctx.conversationId = contact.conversation_id;
      ctx.rHash = event.body.r_hash;
      // The callee's side of the binding: this call is with the caller's device that rang.
      ctx.boundDeviceId = opened.senderDeviceId;
      ctx.ringFields = {
        callerUserId: sender,
        callerDeviceId: opened.senderDeviceId,
        callId,
        media: event.body.media,
        startedAtMs: event.body.started_at_ms,
        callKind: "p2p",
        ringId: "",
        partyUserIds: [],
      };
      await this.flushWaiting(callId);
      if (ctx.ended) {
        this.dropContext(callId);
        return;
      }
      const invite: CallInvitePayload & { rHash: string; ringVia: RingVia } = {
        callId,
        conversationId: contact.conversation_id,
        callerId: sender,
        callType: event.body.media === "VIDEO" ? CallType.VIDEO : CallType.AUDIO,
        isGroupCall: false,
        sdpOffer: event.body.sdp_offer,
        timestamp: event.body.started_at_ms,
        rHash: event.body.r_hash,
        ringVia: ringViaOf(frame.via),
      };
      this.emit("invite", invite);
    } finally {
      if (!adopted) store.clear();
    }
  }

  /** Group rings opened here longer ago than a ring can ring go, with their sessions. */
  private pruneMeshRings(): void {
    const cutoff = Date.now() - IDLE_CONTEXT_MS;
    for (const [callId, ring] of this.meshRings) {
      if (ring.at < cutoff) this.forgetMeshRing(callId);
    }
  }

  /** Another device of this account took `callId`: it stops ringing here (answered elsewhere). */
  private markTaken(callId: string): void {
    this.emit("cancel", { callId, answeredElsewhere: true });
  }

  /** An opened frame of a 1:1 call held here, judged and handed to the handlers. */
  private async dispatchCallEvent(
    callId: string,
    ctx: CallContext,
    data: Record<string, unknown>,
    senderDeviceId: string,
  ): Promise<void> {
    const event = this.readEvent(data);
    if (!event) return;
    if (event.call_id !== callId) {
      this.dropFrame(event.type, "callId does not match the call its session is");
      return;
    }
    if (this.counter.take(callId, senderDeviceId, event.n) !== "fresh") {
      logger.info("call.frame_replayed", { type: event.type, code: "CALL_FRAME_REPLAYED" });
      return;
    }
    const peer = ctx.peerUserId!;
    if (ctx.boundDeviceId && senderDeviceId !== ctx.boundDeviceId) {
      // The call was answered on another device of theirs: this one's frames — a late decline,
      // an answer a moment too late — are not the call's.
      logger.info("call.signaling.frame_from_unbound_device", { type: event.type });
      return;
    }
    if (GROUP_CONTROL_TYPES.has(event.type)) {
      // The veto round and the origin peer's seat ride the 1:1 call — an ANSWERED
      // one: a caller whose ring nobody took has no group call to add to, and
      // a veto answered on a ringing call is an oracle on whom this account calls contacts or
      // blocks. MUTATION: not required — any contact who rings asks it.
      if (!ctx.answered) {
        this.dropFrame(event.type, "a group call's control frame on an unanswered call");
        return;
      }
      const group: GroupCallEvent = {
        callId,
        from: peer,
        type: event.type as GroupCallEvent["type"],
        body: event.body as unknown as Record<string, unknown>,
      };
      this.emit("group_event", group);
      return;
    }
    if (event.type.startsWith("group.")) {
      // The group call's own frames, sent by the origin peer before this device took
      // the call over (it joined first): kept for the hand-over (`groupEarly`).
      if (ctx.groupEarly.length >= MAX_GROUP_EARLY) {
        this.dropFrame(event.type, "too many group frames before the hand-over");
        return;
      }
      ctx.groupEarly.push({ deviceId: senderDeviceId, data });
      return;
    }
    const conversationId = ctx.conversationId ?? "";
    const base = { callId, conversationId, timestamp: Date.now() };
    switch (event.type) {
      case "call.answer":
        if (ctx.role === "caller" && !ctx.answered) {
          ctx.answered = true;
          ctx.boundDeviceId = senderDeviceId;
          const accept: CallAcceptPayload = {
            ...base,
            accepterId: peer,
            sdpAnswer: event.body.sdp,
          };
          this.emit("accept", accept);
          const others = ctx.rung.filter(d => d !== senderDeviceId);
          if (others.length > 0) {
            void this.sendRingEnd(ctx, callId, "call.taken", { by_device: senderDeviceId }, others);
          }
        } else {
          this.emit("answer", { callId, conversationId, senderId: peer, sdp: event.body.sdp });
        }
        return;
      case "call.reject":
        if (event.body.reason === "busy") {
          this.emit("busy", { callId, conversationId, userId: peer });
          return;
        }
        this.emit("reject", {
          ...base,
          rejecterId: peer,
          reason: CallEndReason.DECLINED,
        } as CallRejectPayload);
        return;
      case "call.cancel":
        this.emit("cancel", { callId, conversationId, cancellerId: peer });
        return;
      case "call.taken":
        if (event.body.by_device === (await this.callCrypto().selfDeviceId())) return;
        this.markTaken(callId);
        return;
      case "call.end":
        this.emit("end", {
          ...base,
          enderId: peer,
          reason: CallEndReason.REMOTE_HANGUP,
        } as CallEndPayload);
        return;
      case "call.ice":
        for (const c of event.body.candidates) {
          this.emit("ice_candidate", {
            ...base,
            senderId: peer,
            candidate: JSON.stringify(c),
            ...(c.sdpMid !== null ? { sdpMid: c.sdpMid } : {}),
            ...(c.sdpMLineIndex !== null ? { sdpMLineIndex: c.sdpMLineIndex } : {}),
          } as ICECandidatePayload);
        }
        return;
      case "call.renegotiate":
        this.emit("offer", { callId, conversationId, senderId: peer, sdp: event.body.sdp });
        return;
      case "call.offer-request":
        this.emit("renegotiate", {
          callId,
          conversationId,
          senderId: peer,
          kinds: event.body.kinds,
        });
        return;
      case "call.media":
        this.emit("mute", {
          ...base,
          userId: peer,
          isAudioMuted: !event.body.audio,
        } as MediaStatePayload);
        this.emit("video_toggle", {
          ...base,
          userId: peer,
          isVideoEnabled: event.body.video,
        } as MediaStatePayload);
        return;
      case "call.reaction":
        this.emit("reaction", {
          ...base,
          userId: peer,
          emoji: event.body.emoji,
        } as ReactionPayload);
        return;
      case "call.ring":
        this.dropFrame(event.type, "a ring on a session the call already holds");
        return;
    }
  }

  /**
   * What the sealed frame says must agree with what carried it: the same type,
   * and every field naming its writer naming the account that sent it. The
   * outer type is written by the relay's client and dispatch must not follow
   * it; the fields are the writer's own claims.
   */
  private sealedMatches(
    env: InboundEnvelope,
    inner: Record<string, unknown>,
    sender: string,
  ): boolean {
    if (inner.type !== env.type) {
      this.dropFrame(env.type, "sealed type differs from the type it arrived under");
      return false;
    }
    for (const field of SENDER_FIELDS) {
      const claimed = inner[field];
      if (claimed !== undefined && claimed !== sender) {
        this.dropFrame(env.type, `${field} names someone other than the sender`);
        return false;
      }
    }
    return true;
  }

  /** Has this account blocked `userId`, from everything or from calling? */
  /** The account's own `calls-off` record says calls are off. */
  private async callsOffHere(): Promise<boolean> {
    const body = (await readRecordBody(this.freshRecords(), "calls-off", "self")) as {
      off?: unknown;
    } | null;
    return body?.off === true;
  }

  /** One more ring from `caller` fits this device's hour; recorded when it does. */
  private takeRing(caller: string): boolean {
    const now = Date.now();
    const recent = (this.ringsHeard.get(caller) ?? []).filter(t => now - t < RING_LIMIT_WINDOW_MS);
    if (recent.length >= DEVICE_RINGS_PER_CALLER_PER_HOUR) {
      this.ringsHeard.set(caller, recent);
      return false;
    }
    recent.push(now);
    this.ringsHeard.set(caller, recent);
    return true;
  }

  /**
   * The account's records on the WRITE connection (`getFresh`). A ring is judged on a
   * relation and a setting the user may have changed a moment ago (an unfriend, calls off), as
   * the blocks are (`isUserBlocked` reads fresh): the read connection may still answer the
   * record from before that commit. Never called inside a transaction (a frame's handler).
   */
  private freshRecords(): RecordReader {
    const db = this.infra().db;
    return { get: (sql, args) => db.getFresh(sql, args) };
  }

  private async blockedHere(userId: string): Promise<boolean> {
    const infra = this.infra();
    const [general, calls] = await Promise.all([
      infra.blockRepo.isUserBlocked(this.userId, userId),
      infra.blockRepo.isCallBlocked(this.userId, userId),
    ]);
    return general || calls;
  }

  private dropFrame(type: string, reason: string): void {
    logger.warn("call.signaling.frame_dropped", { type, reason });
  }

  /**
   * A frame that did not open. Addressed to another device is ordinary — the
   * other side of a call reads the same topic — and is not reported at all.
   * Everything else is logged and NOTHING ELSE: a frame that fails to open ends
   * no call. Anyone who can reach a topic can post one, and the call's own
   * timers are what end a call that is really not getting through.
   */
  private logUnopened(
    type: string,
    result: { reason: string; detail?: string },
    callId: string | null,
  ): void {
    if (result.reason === "not-for-this-device") return;
    logger.warn("call.signaling.frame_not_opened", {
      type,
      callId,
      reason: result.reason,
      detail: result.detail ?? null,
    });
  }

  /** An error thrown while receiving — surfaced, never an unhandled rejection. */
  private receiveFailed(where: "user_topic" | "call_signal" | "doors", err: unknown): void {
    logger.error("call.signaling.receive_failed", {
      where,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  /**
   * A frame of this device's group call (3A.4). Heard only from a member
   * of the group, about this group, and — for the frames that steer the call —
   * only from its host.
   */
  private async openGroupFrame(env: InboundEnvelope): Promise<Record<string, unknown> | null> {
    const sender = env.userId;
    const conversationId = this.groupConversationId;
    if (!sender || !conversationId) return null;
    if (!(await this.groupRecipients(conversationId)).includes(sender)) {
      this.dropFrame(env.type, "sender is not a member of this group here");
      return null;
    }
    const opened = await this.callCrypto().openFromMember(env.data, sender);
    if (!opened.ok) {
      this.logUnopened(env.type, opened, this.activeCallId);
      return null;
    }
    const inner = opened.data;
    if (!this.sealedMatches(env, inner, sender)) return null;
    if (inner.conversationId !== conversationId) {
      this.dropFrame(env.type, "frame is about another conversation");
      return null;
    }
    if (GROUP_HOST_FRAMES.has(env.type)) {
      if (sender !== this.groupHostId) {
        this.dropFrame(env.type, "only the host sends this");
        return null;
      }
    } else if (!GROUP_MEMBER_FRAMES.has(env.type)) {
      this.dropFrame(env.type, "not a group call frame");
      return null;
    }
    return inner;
  }

  /**
   * A frame on this account's call-signal inbox. Filed under the
   * call the relay delivered it for (`callId`, the relay's, written over the
   * sender's), never under one the sealed frame or the sender names.
   */
  private async handleCallSignalingEvent(event: SignalingFrame): Promise<void> {
    const env = this.extractEnvelope(event);
    if (!env) return;
    if (env.userId === this.userId) return;
    if (this.isDuplicate(env)) return;

    // E2EE invariant: every frame of a call is peer signaling
    // and MUST arrive sealed. WHICH reader opens it is decided by the call this
    // device holds, never by the frame: a 1:1 call is read only on its own
    // sessions, a group call only on the message sessions. A frame that named
    // its own reader could route itself to the one with fewer checks.
    const callId = typeof env.callId === "string" && env.callId !== "" ? env.callId : null;
    if (!callId) {
      this.dropFrame(env.type, "names no call the relay delivered it for");
      return;
    }
    const channel = callFrameChannel(env.data);
    let inner: Record<string, unknown> | null = null;
    if (this.isGroupCall && this.activeCallId === callId) {
      if (channel !== "message") {
        this.dropFrame(env.type, "not a group call frame on a group call");
        return;
      }
      inner = await this.openGroupFrame(env);
    } else {
      return; // no call by that id here
    }
    if (!inner) return;
    if (inner.callId !== callId) {
      // The relay names the call; a frame claiming another was sealed for
      // another call and does not belong in this one's state.
      this.dropFrame(env.type, "callId does not match the call it was delivered for");
      return;
    }

    // Dispatched on the SEALED type (checked equal to the outer one above).
    switch (inner.type) {
      case "call.ring":
        this.emit("ring", inner);
        break;
      case "call.accept":
        this.emit("accept", inner as unknown as CallAcceptPayload);
        break;
      case "call.reject":
        this.emit("reject", inner as unknown as CallRejectPayload);
        break;
      case "call.busy":
        this.emit("busy", inner);
        break;
      case "call.cancel":
        this.emit("cancel", inner);
        break;
      case "call.timeout":
        this.emit("timeout", inner);
        break;
      case "call.end":
        this.emit("end", inner as unknown as CallEndPayload);
        break;
      case "call.ice_candidate":
        this.emit("ice_candidate", inner as unknown as ICECandidatePayload);
        break;
      case "call.offer":
        this.emit("offer", inner);
        break;
      case "call.answer":
        this.emit("answer", inner);
        break;
      case "call.renegotiate":
        this.emit("renegotiate", inner);
        break;
      case "call.mute":
        this.emit("mute", inner as unknown as MediaStatePayload);
        break;
      case "call.video_toggle":
        this.emit("video_toggle", inner as unknown as MediaStatePayload);
        break;
      case "call.reaction":
        this.emit("reaction", inner as unknown as ReactionPayload);
        break;
      case "call.participant_join":
        if (this.isGroupCallNow(callId) && typeof inner.userId === "string") {
          const joined = inner.userId;
          void this.welcomeSeat(callId, joined).catch(err =>
            logger.warn("call.group_frame.state_to_new_seat_failed", {
              spaceId: callId,
              userId: joined,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
        this.emit("participant_join", inner as unknown as ParticipantChangePayload);
        break;
      case "call.participant_leave":
        if (typeof inner.userId === "string") this.heardSeats.delete(inner.userId);
        this.emit("participant_leave", inner as unknown as ParticipantChangePayload);
        break;
      case "call.video_consent_request":
        this.emit("video_consent_request", inner as unknown as VideoConsentRequestPayload);
        break;
      case "call.video_consent_response":
        this.emit("video_consent_response", inner as unknown as VideoConsentResponsePayload);
        break;
      default:
        this.dropFrame(String(inner.type), "unknown event type");
    }
  }

  /**
   * A group call's opened frame. The pair frames go to the mesh handler alone
   * (`mesh_frame`), never to the 1:1 handlers; a media state is the same fact as
   * a 1:1 call's and is handed on as one; the control frames (the veto round, the
   * roster) go to the call manager's `MeshCalls` (`group_event`), and a party's
   * leave to it as `mesh_party_leaving`.
   */
  dispatchMesh(opened: MeshInbound): void {
    const type = String(opened.data.type);
    const callId = String(opened.data.callId);
    if (MESH_PAIR_FRAMES.has(type)) {
      this.emit("mesh_frame", opened);
      return;
    }
    if (type === "group.media") {
      const base = { callId, conversationId: "", userId: opened.from, timestamp: Date.now() };
      this.emit("mute", { ...base, isAudioMuted: opened.data.audio !== true } as MediaStatePayload);
      this.emit("video_toggle", {
        ...base,
        isVideoEnabled: opened.data.video === true,
      } as MediaStatePayload);
      return;
    }
    if (type === "group.changed") {
      // The call's state changed (the host removed someone): the call manager reads the
      // call now. The frame changes nothing by itself (`MeshCalls.onCallChanged`).
      this.emit("mesh_changed", { callId, userId: opened.from });
      return;
    }
    if (type === "group.leave") {
      // A party hung up: it is out here while its seat shows that join, and the call
      // manager reads the call now (`MeshCalls.onPartyLeaving`).
      this.emit("mesh_party_leaving", {
        callId,
        userId: opened.from,
        joinSeq: opened.data.joinSeq,
      });
      return;
    }
    if (GROUP_CONTROL_TYPES.has(type) && type !== "group.seat") {
      const group: GroupCallEvent = {
        callId,
        from: opened.from,
        type: type as GroupCallEvent["type"],
        body: opened.data.body as Record<string, unknown>,
      };
      this.emit("group_event", group);
      return;
    }
    this.dropFrame(type, "not a group call frame");
  }

  private isDuplicate(env: InboundEnvelope): boolean {
    const key = env.eventId || `${env.type}:${env.timestamp ?? ""}`;
    if (this.processedMessages.has(key)) return true;
    this.processedMessages.add(key);
    return false;
  }

  private cleanupDedupCache(): void {
    if (this.processedMessages.size > 1000) {
      const entries = Array.from(this.processedMessages);
      entries.slice(0, 500).forEach(key => this.processedMessages.delete(key));
    }
  }

  cleanup(): void {
    this.closed = true;
    if (this.incomingRetry !== null) {
      clearTimeout(this.incomingRetry);
      this.incomingRetry = null;
    }
    clearInterval(this.dedupSweep);
    this.unsubscribeAll();
    this.processedMessages.clear();
    this.removeAllListeners();
    for (const callId of [...this.calls.keys()]) this.dropContext(callId);
    for (const callId of [...this.meshRings.keys()]) this.forgetMeshRing(callId);
    this.mesh?.clear();
    this.mesh = null;
    this.activeCallId = null;
    this.isGroupCall = false;
    this.groupConversationId = null;
    this.groupHostId = null;
  }
}

// CallSignaling has NO module-level singleton. It is constructed and owned
// by CallManager as an instance field — one CallSignaling per CallManager,
// lifecycle bound to it. Construct via `new CallSignaling(userId)` from
// within CallManager.initialize().
//
// Industry pattern: sub-services of a lifecycle-root manager are instance
// fields, not module-level singletons.
