/**
 * The DepositScheduler: what becomes of a `dm.*` outbox row.
 *
 * A user act is ONE outbox row, as always. The flusher never sends a
 * `dm.*` row as an RPC: it claims it and hands it here (`run`), and this turns
 * it into deposits — one copy per recipient device, each sealed when its own
 * slot comes and left in that device's mailbox through a door.
 *
 * PLAN, ONCE PER ROW. The row's planner (C2/C3, `registerDmOp`) decides,
 * in one transaction, what event the row is, for which accounts, and assigns
 * the author position; the event is kept on the row, sealed under this device's
 * own key, so a restart seals the same event and never plans twice. Then, after
 * the network reads (each account's devices and mailboxes), one transaction
 * writes the jobs. Each account gets ONE jitter draw from the OS CSPRNG
 * (`JITTER_MS`, configuration): its devices' copies go together, on one door
 * socket, and the draws of two accounts are independent.
 *
 * SEAL JUST IN TIME. A copy is sealed when its slot comes, never at
 * the plan: the server takes a deposit only within `ACCEPT_WINDOW_MS` of its
 * `sealed_at`, so sealing early and sending late is the case that fails. A
 * sealed copy that still has not landed close to its window is sealed again
 * under a NEW job id (the old id may have landed; the receiver dedups by the
 * event's id), the old job deleted in the seal's own transaction.
 *
 * TOLD AND URGENT. What a copy tells its device (`tellOf`) is sealed
 * inside it; whether the server pushes for it (`urgent`, outside the seal) is
 * derived from that tell (`urgentOf`) at every send, never stored: the row's
 * event and the job's recipient are the whole of the decision and both outlive
 * the copy.
 *
 * WHAT THE JOBS MEAN FOR THE ROW. The PEER jobs decide the act: all
 * answered with one landed → "sent", and the row is SYNCED in that transaction; all refused →
 * the row is refused; one out of attempts → parked. A job with no open door is AWAITING_DOOR: a
 * named wait, not an attempt, and a blocked sender sees exactly what a sender
 * whose peer went quiet for a week sees. When nothing but such waits is left the
 * row goes back to PENDING, where `AWAITS_DOOR` keeps the selector off it until
 * a door arrives (`doorsChanged`).
 *
 * OWN COPIES RUN APART. This account's own copies of a pairwise act that has a recipient
 * (`OWN_COPY_APART`) are the account's own matter: the row's run never steps them and never waits
 * for them, so the tick depends on the recipient's copies alone. They are durable jobs that
 * outlive the settled row (its planned event kept until the last ends), stepped beside it by the
 * own-copy runner (`kickOwnCopies`): one at a time per own device, in the order the acts were
 * made, and a later act's copy never passes an earlier one it depends on (`ownCopiesDue`); behind
 * the person's steps for a turn (`Turns`, `behind`). A group row's own copies, and a row with no
 * recipient's copy (an own-devices control, a copy for ONE own device), are their row's, as before.
 *
 * The planner hears the outcome in the transaction that settles the row
 * (`onPeerJobsSettled`); "sent" can be heard again after a restart and must be
 * idempotent.
 */

import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { HISTORY_LOCKED_REASON, HISTORY_LOCKED_RECHECK_MS } from "@/infrastructure/sync/outboxWait";
import { REOPEN_JOBS, armReopenJob } from "@/infrastructure/db/historyReopenWork";
import {
  AWAITING_DOOR_PARK_MS,
  GROUP_FANOUT,
  SEAL_BATCH,
  PAIRWISE_STEPS_IN_FLIGHT,
  JITTER_MS,
  RESEAL_MARGIN_MS,
  STATED_DOOR_MARGIN_MS,
  type MsRange,
} from "@/config/deliveryTiming";
import { ACCEPT_WINDOW_MS } from "@/data/crypto/v2/senderCert";
import { DEPOSIT_KIND, isIntroHandshakeEvent, type DepositTell } from "@/data/crypto/v2/deposit";
import { isGroupContentEventType, isGroupEventType } from "@/data/crypto/v2/groupEvent";
import { encodeIntroToken } from "@/data/crypto/v2/introToken";
import { toBase64, toHex } from "@/data/crypto/utils/encoding";
import { randomBytes } from "@/data/crypto/core";
import {
  isMemberOnlyEventType,
  isOpenJob,
  isTerminalJob,
  type DepositJobRepository,
  type DepositJobRow,
  type NewDepositJob,
} from "@/data/repositories/DepositJobRepository";
import type { Tx } from "@/infrastructure/db";
import { LocalDbStalledError } from "@/infrastructure/db/stall";
import { isStackEnd } from "@/infrastructure/infraLifetime";
import { logger } from "@/infrastructure/logger";
import { copyDecidesRow, JOB_REFUSAL_MAILBOX_FULL, refusalOfCopies } from "@/shared/sendFailure";
import { isTransportDown } from "@/shared/transportDown";
import { RpcError, type OutboxRow } from "@/infrastructure/sync/types";
import { TokensExhaustedError } from "@/infrastructure/tokens/TokenWallet";
import { DoorSocketError } from "./DoorSocketPool";
import {
  isMessageSendOp,
  releaseUnsentFilesOf,
  type UnsentFilesOutbox,
} from "@/core/use-cases/attachments/attachmentClaim";
import { DeliveryWriteBatch, WriteTurnFailedError, type WrapKeyHold } from "./deliveryWriteBatch";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import { inSessionSendLane, KeyedLanes } from "@/data/crypto/v2/sessionSendLane";
import type { GroupDepositSealer } from "./groupDeposit";
import type { HeldCopyKeys } from "./groupKeyWant";
import { Turns, type HeldTurn } from "@/shared/turns";
import { handedDoorProof, handedDoorProofFits, ROSTER_PROOF_UNFIT } from "./rosterProofSource";
import {
  DmRowRefusedError,
  DmRowUnsettleableError,
  NotWiredError,
  FIRST_OF_RELATION_FIELD,
  HANDOVER_DOOR_REVOKED,
  quietWakeOf,
  tellOf,
  urgentOf,
  plannerOf,
  type DeliveryDevice,
  type DeliveryEvent,
  type DeliveryTargets,
  type DepositSealer,
  type DepositTarget,
  type DeliveryEventType,
  type DoorAsk,
  type DoorClass,
  type DoorPool,
  type DoorSource,
  type HeldDoor,
  type IntroTokenPurse,
  type OwnSeal,
  type PeerJobsOutcome,
  type PeerVanished,
  type SelfSealContext,
} from "./interfaces";

/** The topic a contact's doors changed on: defined once, by the door keeper. */
export { DOORS_CHANGED } from "./doorKeeper";

/** How long a wait is kept in this process rather than handed back to the outbox. */
const IN_PROCESS_WAIT_MS = 10_000;

/** A row's planned event, as it is kept on the row (sealed under this device's own key). */
interface PlannedOnRow {
  type: DeliveryEventType;
  event_id: string;
  conversation_id: string | null;
  body_sealed: string;
  peers: string[];
  own_copy: boolean;
  to_device: { user_id: string; device_id: string } | null;
  /** What a group copy may tell (mentions, a pin): known at the plan, not readable from the ciphertext. */
  group_tell?: { mentioned?: string[]; pinned?: boolean };
}

/**
 * A group event moves in the group lane: parallel sockets under the
 * fan-out bound, never the 15-a-minute pace.
 */
const isGroupFanout = (type: DeliveryEventType): boolean => isGroupEventType(type);
/** A group CONTENT event is wrapped from the chain's one payload; a group control is a pairwise seal. */
const isWrapped = (type: DeliveryEventType): boolean => isGroupContentEventType(type);

/** A placeholder job: a member this device holds no device list or door for yet. */
const UNREACHED_DEVICE = "";

/**
 * Whether `job`, of a pairwise row whose jobs are `jobs`, is an own copy apart from its row: the
 * scheduler's half of `OWN_COPY_APART` (the repository's statement of the same rule, which the
 * selector reads). Asked of a pairwise row only.
 */
function ownCopyApart(job: DepositJobRow, jobs: readonly DepositJobRow[]): boolean {
  return job.own_copy === 1 && jobs.some(j => j.own_copy === 0);
}

/**
 * Whose copy a delivery line is about, in a development build only: a copy for this account's
 * own devices or for the recipient's. A send's lines could not be told apart by device, so
 * whether a recipient's copy went first, or waited behind an own one, was not readable.
 */
const whoseCopy = (job: Pick<DepositJobRow, "own_copy">): { own?: boolean } =>
  __DEV__ ? { own: job.own_copy === 1 } : {};

/** A line of the own-copy runner's course, in a development build only (no new release lines). */
function sayDev(msg: string, fields: Record<string, unknown> = {}): void {
  if (__DEV__) logger.info(msg, fields);
}

/**
 * A plan that would leave a row with no job and no placeholder for an account it was not
 * refused for and no named fact explains (`planJobs`): never settled "sent".
 */
export class NothingPlannedError extends Error {
  constructor(
    readonly eventType: string,
    readonly unexplained: number,
  ) {
    super(`delivery: ${eventType} planned no copy for ${unexplained} account(s)`);
    this.name = "NothingPlannedError";
  }
}

export interface DepositSchedulerDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  /**
   * This account's wrap key, read once before a turn of seals and wiped after it
   * (`withWrapKeyHeld`): the seals of the turn open and save their sessions with it, never
   * reading the Keychain while the turn holds the write connection. Absent: each seal reads it.
   */
  holdWrapKey?: WrapKeyHold;
  /**
   * The outbox; the `UnsentFilesOutbox` part releases what a message's upload job claimed when its
   * send ends refused (`releaseUnsentFilesOf`).
   */
  outbox: UnsentFilesOutbox & {
    markSynced(outboxId: string, tx?: Tx): Promise<void>;
    markFailed(outboxId: string, reason: string, tx?: Tx): Promise<number>;
    markParked(outboxId: string, reason: string, tx?: Tx): Promise<number>;
    deferRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void>;
    /** Back to PENDING at `nextAttemptAt` with one attempt spent. */
    scheduleRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void>;
    resetToPending(outboxId: string, reason: string): Promise<void>;
    /** SYNCED rows whose jobs went on waiting for a door: back to PENDING. */
    reviveSynced(outboxIds: readonly string[]): Promise<number>;
    /** `findById` in the caller's transaction. */
    findByIdIn(outboxId: string, tx: Tx): Promise<OutboxRow | null>;
    /** The row as committed, read through the write connection. */
    findById(outboxId: string): Promise<OutboxRow | null>;
    /** A SYNCED row's last job ended: its body and what its send kept in memory go. */
    forgetSettledBody(outboxId: string, tx: Tx): Promise<void>;
    updatePayload(outboxId: string, payload: Record<string, unknown>, tx?: Tx): Promise<number>;
  };
  jobs: DepositJobRepository;
  /** The doors a copy goes through; a roster read's contact-door listing is not the scheduler's. */
  doors: Pick<
    DoorSource,
    | "openDoorFor"
    | "ownDoor"
    | "markClosed"
    | "awaitsHandover"
    | "requestDoorGone"
    | "ownRosterDevices"
    | "replenishOwnDoors"
    | "statedDoorsFor"
    | "handedDoorStands"
    | "markHandedSealed"
  >;
  targets: DeliveryTargets;
  sealer: DepositSealer;
  /** Wraps a group content payload for one device; unbuilt, a group send is a `NotWiredError`. */
  groupSealer?: GroupDepositSealer;
  /**
   * A group content copy is openable when it is delivered: called in the transaction that
   * inserts its jobs (the plan, the expand of a held copy), it owes the key of the copy's number to
   * each device that holds no hand-over of the epoch from at or below it (`makeHeldCopyKeys`).
   * Wired with the group half (`wireDelivery`); absent only where no group copy is planned.
   */
  heldCopyKeys?: HeldCopyKeys;
  /** This device's signing key, own roster version and the server's now, read per seal. */
  selfSealContext: () => Promise<SelfSealContext>;
  vanished: PeerVanished;
  pool: Pick<DoorPool, "call" | "raise" | "pauseLane">;
  /**
   * The devices a message version was sealed to, and on which session
   * (`message_addressed_devices`): what a retry of it is answered from.
   * Written in the seal's transaction, so it exists exactly when the copy does.
   */
  addressed: {
    record(
      messageId: string,
      versionId: string,
      devices: readonly { deviceId: string; sessionId: string | null }[],
      tx: Tx,
    ): Promise<void>;
  };
  /** The intro tokens a first contact through an intro door pays with. */
  introTokens: IntroTokenPurse;
  ownSeal: OwnSeal;
  selfUserId: string;
  /** This device's roster id: it gets no copy of its own act. */
  selfDeviceId: () => Promise<string>;
  /** The outbox's attempt bound and backoff curve: one rule for every write. */
  maxAttempts: number;
  backoffMs: readonly number[];
  /** A row went back to PENDING or settled: the flusher looks again. */
  kick: () => void;
  /**
   * A copy to `userId` went to wait for a door (`AWAITING_DOOR`), whatever its kind — a group
   * act, a hand-over, a DM-class control: the group log reaches that account through every live
   * group listing it (`GroupLogRuntime.reachForAwaitingCopy`; nothing for an account no group
   * lists), whose adopted door makes the copy due again (`doorsChanged`). Told once per account
   * and row run when a copy goes to wait, and for every account still waited on at a reconnect
   * or a return to the foreground (`askForWaitingPeers`). Absent: a build without the group log.
   */
  peerCopyAwaitsDoor?: (userId: string) => void;
  /**
   * Whether the account's connection is up: the own-copy runner steps nothing while it is down
   * and goes on at `connectionBack`. Absent: taken as up.
   */
  connected?: () => boolean;
  now?: () => number;
  /** A uniform draw in [0, 1) from the OS CSPRNG; injected only by the specs. */
  uniform?: () => number;
}

/** A uniform draw in [0, 1) from 53 random bits of the OS CSPRNG. */
export function csprngUniform(): number {
  const b = randomBytes(7);
  // 53 bits: the 7 bytes' top 53, as an integer below 2^53.
  const hi = (b[0] << 13) | (b[1] << 5) | (b[2] >>> 3); // 21 bits
  const lo = ((b[3] << 24) >>> 0) + (b[4] << 16) + (b[5] << 8) + b[6]; // 32 bits
  return (hi * 2 ** 32 + lo) / 2 ** 53;
}

/** What a seal answers when the door it read the keys through was closed. */
const DOOR_CLOSED = Symbol("door-closed");

/** What the plan's device read answers when the account's door said ACCOUNT_VANISHED. */
const VANISHED_AT_PLAN = Symbol("account-vanished");
/**
 * A pairwise peer with no door open whose durable contact record says a hand-over can still
 * bring one (`DoorSource.awaitsHandover`): the copy waits for it (one placeholder job), never a
 * refusal and never the devices a door read once named (a full recovery replaced them all).
 */
const AWAITS_HANDOVER = Symbol("awaits-handover");

/**
 * A door answered ACCOUNT_VANISHED with a proof that did not verify: the server's unauthenticated
 * word, which ends nothing (only a verified proof refuses an act). The row is retried by this
 * name and spends an attempt; out of them it is parked, never failed for good.
 */
export class VanishUnverifiedError extends Error {
  constructor(public readonly userId: string) {
    super("delivery: ACCOUNT_VANISHED with a proof that did not verify");
    this.name = "VanishUnverifiedError";
  }
}

/**
 * A `dm.close` goes through a contact door and nothing else. A door with
 * a handshake is a stranger's (their intro door, a QR door): a close through it
 * would seal as 0x05, which carries first contacts only. The requester's cancel of
 * its own unanswered request is not a `dm.close` on the wire: it is planned as
 * `dm.cancel`, a first contact's event, and goes through the door its
 * request went through.
 */
function closeNeedsContactDoor(type: string, door: HeldDoor | null): boolean {
  return type === "dm.close" && (door === null || door.handshake !== null);
}

/**
 * The peer's door a pairwise copy of `type` may go through, or null: the scheduler's one rule,
 * which plans and seals by it, and which a sender asks BEFORE it queues a copy the plan could
 * not place (the unasked profile pass, `ProfileDistribution`: on a phone, a grant
 * queued to a contact with no such door was refused `no-device` at the plan,
 * its record forgotten, and queued again by the next pass, on every boot). One function, so
 * "can this be placed" and "where it is placed" cannot answer differently.
 *
 * An intro door (one that asks a first contact, `handshake`) carries a first contact's events
 * only (`isIntroHandshakeEvent`): for anything else it is no door, and the copy waits for a
 * contact door (AWAITING_DOOR), which an unblock or the next hand-over brings. On a
 * phone, a block closed the contact doors, the next open door was the peer's intro door, three
 * messages went through it as handshakes, and the peer dropped them DEPOSIT_KIND_MISPLACED —
 * lost, while the sender showed them sent. A group's events are no exception (below).
 *
 * `introDoorRefused` says that the null is that rule's: the scheduler logs it when it turns a
 * copy away; a sender that only ASKS does not (a question is no copy refused).
 */
export async function pairwiseDoorFor(
  doors: Pick<DoorSource, "openDoorFor">,
  userId: string,
  type: string,
): Promise<{ door: HeldDoor | null; introDoorRefused: boolean }> {
  // A first contact's event asks for the door we asked through while our request is
  // unanswered: a co-member's pair door would carry it as a 0x05 the receiver drops
  // unopened (a friend QR between former co-members).
  // MUTATION: `firstContact` not passed — the request goes through a pair door and is lost.
  // A requester's cancel is planned after the record closed: it asks for the door its
  // request went through, as of the request.
  // MUTATION: `cancelsOwnRequest` not passed — a scanned request's cancel goes to their intro door.
  const door = await doors.openDoorFor(userId, {
    firstContact: isIntroHandshakeEvent(type),
    ...(type === "dm.cancel" ? { cancelsOwnRequest: true } : {}),
  });
  // Through an intro door a pairwise seal becomes a 0x05 handshake, and the receiver accepts
  // only a first contact's events there (`requireDepositPlacement`: anything else is dropped
  // DEPOSIT_KIND_MISPLACED). That holds for a group's events too, with no exception:
  //  - CONTENT is wrapped from the chain's one payload (kind 0x20), never a first contact, and
  //    can only fail its seal, again on every pass (a member's messages to
  //    a co-member not yet introduced);
  //  - a CONTROL, a sender key above all, would seal and be sent, then be dropped by the
  //    receiver while the job reads as sent and the author counts the member as holding the key
  //    for good (B's epoch never reached C).
  // Both wait for the contact door the introduction brings (DOORS_CHANGED).
  // MUTATION: group events excluded from this rule (`!isGroupEventType(type) &&`) — a sender key
  // goes as a 0x05 the receiver drops, and its recipient never holds the author's epoch.
  if (door?.handshake && !isIntroHandshakeEvent(type))
    return { door: null, introDoorRefused: true };
  return { door, introDoorRefused: false };
}

/**
 * Whether the delivery plane could place a pairwise copy of `type` to a peer NOW, asked by a
 * sender before it queues one. Three facts, each by name:
 * - `open`: the door `pairwiseDoorFor` gives, on the door source the scheduler itself plans
 *   through (`doors()`: CompositionRoot hands it `accountRelations.ports.doors`, the same object
 *   `lateBoundPorts` gives the scheduler);
 * - `none`: no such door;
 * - `relations-not-wired`: this account's relations (its doors) are not built yet — they are
 *   built when the device is admitted (`mailbox.serving`), and the question has no answer
 *   before then. Never read as `none`: a contact is not door-less because the doors are not
 *   loaded yet.
 */
export type DepositDoorState = "open" | "none" | "relations-not-wired";

/** A pairwise row refused at its plan with no door open and no device list held. */
export const ROW_REFUSAL_NO_DOOR = "no-door";

/**
 * Whether a row's refusal is the plane's verdict that it could not PLACE a copy on the device
 * named — through an open door the account served no such device, or served it unpublished
 * (`no-device` at the plan; `device-left` at the seal or after `MAILBOX_NOT_BEHIND_DOOR`). Not a
 * closed parent, a vanished account, a full mailbox or a door that was not there (`no-door`):
 * those say nothing of the device (`ProfileDistribution.mailRefused`).
 */
export function isPlacementRefusal(refusal: string | undefined): boolean {
  return refusal === "no-device" || refusal === "device-left";
}

export function depositDoorState(
  doors: () => Pick<DoorSource, "openDoorFor"> | null,
): (userId: string, type: string) => Promise<DepositDoorState> {
  return async (userId, type) => {
    const source = doors();
    // MUTATION: an unbuilt source read as `none` — every contact is settled door-less at
    // admission and granted only when something else moves.
    if (!source) return "relations-not-wired";
    return (await pairwiseDoorFor(source, userId, type)).door ? "open" : "none";
  };
}

/** One draw in `[min, max]`, whole milliseconds. */
export function drawJitterMs(range: MsRange, uniform: () => number): number {
  const [min, max] = range;
  return min + Math.floor(uniform() * (max - min + 1));
}

/** A fresh job id: also the `deposit_id`, 32 lowercase hex characters. */
function newJobId(): string {
  return toHex(randomBytes(16));
}

/**
 * The message version a content event carries, by its event id
 * (`message_id:version_id`): a new message or an edit. Any other event
 * addresses no version.
 */
function addressedVersionOf(event: DeliveryEvent): { messageId: string; versionId: string } | null {
  if (
    event.type !== "message.new" &&
    event.type !== "message.edited" &&
    event.type !== "group.message.new" &&
    event.type !== "group.message.edited"
  ) {
    return null;
  }
  const at = event.eventId.indexOf(":");
  if (at <= 0 || at === event.eventId.length - 1) {
    throw new Error(`delivery: ${event.type} event id ${event.eventId} names no version`);
  }
  return { messageId: event.eventId.slice(0, at), versionId: event.eventId.slice(at + 1) };
}

/**
 * What a row's door requests are for (`DoorClass`), by its planned event type, known before any
 * network call: what the person just did, or waits on to see done, is `interactive`; the rest
 * can wait. A `Record`, so a new event type does not build until it is placed here. A group's
 * events ride the group lane, whose budget is its own; there the class only orders its waiters.
 */
export const DOOR_CLASS_OF_EVENT: Record<DeliveryEventType, DoorClass> = {
  "message.new": "interactive",
  "message.edited": "interactive",
  "message.deleted": "interactive",
  "reaction.set": "interactive",
  "pin.set": "interactive",
  "dm.request": "interactive",
  "dm.accept": "interactive",
  "dm.close": "interactive",
  "dm.cancel": "interactive",
  // The own devices stop ringing: the person answered on this one.
  "call.ring-word": "interactive",
  // A device being linked, the person watching it.
  "handover.taken": "interactive",
  "handover.groups": "interactive",
  "archive.keys": "interactive",
  // The Vanish screen waits for these.
  "account.vanishing": "interactive",
  "group.message.new": "interactive",
  "group.message.edited": "interactive",
  "group.message.deleted": "interactive",
  "group.reaction.set": "interactive",
  "group.pin.set": "interactive",
  receipt: "background",
  "door.handover": "background",
  "privacy.exempt": "background",
  "session.confirm": "background",
  "profile.grant": "background",
  "profile.want": "background",
  "profile.changed": "background",
  "profile.keys": "background",
  "tier.changed": "background",
  "retry.request": "background",
  "retry.resend": "background",
  "retry.decline": "background",
  "wallets.want": "background",
  wallets: "background",
  "calls.seen": "background",
  "attachment.caps-want": "background",
  "attachment.caps": "background",
  "group.receipt": "background",
  "group.sender-key": "background",
  "group.exempt": "background",
  "group.key-want": "background",
  "group.message-keys": "background",
  "glog.invite": "background",
  "glog.notice": "background",
  "glog.slot": "background",
  "group.secret": "background",
  "group.secret-want": "background",
  "group.rejoin-request": "background",
  "group.rejoin-ask": "background",
  "group.leave-request": "background",
};

/** A row's class, from its event type as planned (`DOOR_CLASS_OF_EVENT`). */
function doorClassOf(type: string): DoorClass {
  // MUTATION: every row background — the person's message waits behind presence and hand-overs.
  return DOOR_CLASS_OF_EVENT[type as DeliveryEventType] ?? "background";
}

/**
 * How a row's step asks the pool: its class, its lane, and the turn it holds, if any. An own
 * copy apart from its row (`behind`) is nobody's to wait on: `background`, whatever the act.
 * MUTATION: the act's class — an own copy's door request queues beside the person's message.
 */
function askOf(type: string, turn: HeldTurn | undefined, behind = false): DoorAsk {
  return {
    cls: behind ? "background" : doorClassOf(type),
    ...(isGroupFanout(type as DeliveryEventType) ? { lane: "group" as const } : {}),
    ...(turn ? { turn } : {}),
  };
}

export class DepositScheduler {
  private readonly running = new Map<string, Promise<void>>();
  /** The waits in progress, ended by `stop`. */
  private readonly sleepers: Array<() => void> = [];
  /** The rows whose "sent" the planner has heard in the run going on now. */
  private readonly sentHeard = new Set<string>();
  /** `<outbox>\u0000<account>` whose waiting group copy the group log was told of, this run. */
  private readonly awaitTold = new Set<string>();
  private stopped = false;
  /** The pairwise steps running now, across every row (`PAIRWISE_STEPS_IN_FLIGHT`). */
  private readonly pairwiseTurns: Turns;
  /** The steps' writes, sharing turns on the write connection. */
  private readonly writes: DeliveryWriteBatch;
  /**
   * This scheduler's own seals, one at a time per recipient device, queued BEFORE a turn slot
   * (see `run`): a burst's waiters hold no slot, and no other path's send to the device
   * waits behind the slot queue (the shared session lane is taken inside the slot).
   */
  private readonly deviceSeals = new KeyedLanes();
  private readonly now: () => number;
  private readonly uniform: () => number;
  /** The own-copy runner started in this stack (`startOwnCopies`): a wake before it waits. */
  private ownStarted = false;
  /** The runner's pass running now, and whether a wake came while it ran. */
  private ownPass: Promise<void> | null = null;
  private ownRerun = false;
  /** The own devices (by id; "" for a placeholder's read of the own list) with a copy in flight. */
  private readonly ownInFlight = new Set<string>();
  private readonly ownWorkers = new Set<Promise<void>>();
  /** The runner's wake at its next own copy's due time. */
  private ownTimer: ReturnType<typeof setTimeout> | null = null;
  /** Own copies deferred to the unlock (`HistoryLockedError`): made due by `historyUnlocked`. */
  private readonly ownLocked = new Set<string>();
  /** Own copies said out of attempts in this stack (`delivery.own_copy_parked`, once each). */
  private readonly ownParkedSaid = new Set<string>();
  /** Waiting failures in a row per own lane: the backoff a copy's next try waits grows with it. */
  private readonly ownWaits = new Map<string, number>();

  constructor(private readonly deps: DepositSchedulerDeps) {
    this.now = deps.now ?? Date.now;
    this.uniform = deps.uniform ?? csprngUniform;
    this.pairwiseTurns = new Turns(PAIRWISE_STEPS_IN_FLIGHT);
    this.writes = new DeliveryWriteBatch(deps.db, undefined, undefined, deps.holdWrapKey);
  }

  /** Whether `outboxId` is being worked on now. */
  isRunning(outboxId: string): boolean {
    return this.running.has(outboxId);
  }

  /**
   * Work a claimed (INFLIGHT) `dm.*` row until it settles, waits for a door, or
   * waits longer than a moment (then it goes back to the outbox with the time
   * it is next due). Never rejects: what fails is said and handed back.
   */
  run(row: OutboxRow): Promise<void> {
    const held = this.running.get(row.outbox_id);
    if (held) return held;
    const done = this.work(row)
      .catch(async err => {
        if (err instanceof Error && err.name === "DmRowMootError") {
          // The message the row is about is gone from this device or was deleted
          // before it was sent: there is nothing to deposit, and a retry would
          // find the same. Settled, not deferred for ever.
          logger.info("delivery.row_moot", { outbox_id: row.outbox_id, op: row.op });
          await this.deps.db.runInTransaction(async tx => {
            // The jobs first: a row settled with a job open keeps its body (`BODY_ERASABLE`).
            await this.deps.jobs.deleteOfOutbox(tx, row.outbox_id);
            await this.deps.outbox.markSynced(row.outbox_id, tx);
          });
          return;
        }
        if (isStackEnd(err)) {
          // The stack's own end refused the row's step (a seam of the closed stack, the door pool
          // stopped under it): nothing the row did. Said as that, no attempt spent, the row left
          // PENDING for the next stack (whose connect clears the floor).
          // MUTATION: judged as a fault — `delivery.row_failed` ERROR and an attempt spent.
          logger.info("delivery.row_ended_by_shutdown", {
            outbox_id: row.outbox_id,
            op: row.op,
            error: String(err),
          });
          if (this.stopped) return;
          await this.deps.outbox.deferRetry(
            row.outbox_id,
            new Date(this.now() + this.backoffFor(row.attempts + 1)).toISOString(),
            `delivery: ${String(err)}`,
          );
          return;
        }
        if (err instanceof DmRowRefusedError) {
          // The planner refused the act by name before anything was drawn (its transaction
          // rolled back): refused through its planner, which restores what the tap showed.
          // MUTATION: left to the generic failure below — the row is retried and parked, and the
          //   edit shows as pending for ever.
          await this.refuseRow(row, err.reason);
          return;
        }
        if (err instanceof NothingPlannedError) {
          // Named and refused through its planner, which can read the row: what it recorded as
          // paid (a sender key's hand-over) is owed again (`onPeerJobsSettled` "refused").
          logger.error("delivery.row_planned_nothing", err, {
            outbox_id: row.outbox_id,
            op: row.op,
            type: err.eventType,
          });
          await this.refuseRow(row, "nothing-planned");
          return;
        }
        if (err instanceof DmRowUnsettleableError) {
          // A row no run of this build can settle (an unreadable payload, a control nobody
          // plans, a settle that cannot hold its plan): every attempt fails the same way, so it
          // is FAILED for good (terminal = 1), never parked and revived at each boot. Its
          // planner is not asked to settle it: the planner is what cannot read it.
          logger.error("delivery.row_unsettleable", err, {
            outbox_id: row.outbox_id,
            op: row.op,
            error_name: err.name,
            why: err.why,
          });
          await this.deps.db.runInTransaction(async tx => {
            await this.releaseFilesOfRefusedSend(row, tx);
            // The jobs first: a row settled with a job open keeps its body (`BODY_ERASABLE`).
            await this.deps.jobs.deleteOfOutbox(tx, row.outbox_id);
            await this.deps.outbox.markFailed(row.outbox_id, `unsettleable: ${err.why}`, tx);
          });
          return;
        }
        if (err instanceof NotWiredError) {
          // A transport with nothing behind it: loud, and the row waits as it is.
          logger.error("delivery.not_wired", err);
        } else if (isWaitingFailure(err)) {
          // The connection, a door socket, the database's turn: nothing the row did, and it is
          // sent again (below). Said by name, not as a fault (a door socket
          // cut by the app going to the background drew a red error for a row that then landed).
          logger.warn("delivery.row_waits", {
            outbox_id: row.outbox_id,
            op: row.op,
            error_name: err instanceof Error ? err.name : typeof err,
            error: String(err),
          });
        } else if (err instanceof TokensExhaustedError) {
          // A first contact's copy needs an intro token and the wallet has none until it may
          // issue again: a wait with its own name, released then — not a fault, and no attempt
          // spent (red `row_failed` on every pass, the row parked for a
          // budget that refills on its own).
          logger.info("delivery.row_waits_intro_tokens", {
            outbox_id: row.outbox_id,
            op: row.op,
            purpose: err.purpose,
            next_issue_at_ms: err.nextIssueAtMs,
          });
        } else if (err instanceof HistoryLockedError) {
          logger.info("delivery.row_waits_unlock", { outbox_id: row.outbox_id, op: row.op });
        } else if (err instanceof VanishUnverifiedError) {
          // The server's unproved word: retried by name, an attempt spent (below), never red.
          logger.warn("delivery.vanish_unverifiable", { outbox_id: row.outbox_id, op: row.op });
        } else {
          logger.error("delivery.row_failed", err instanceof Error ? err : new Error(String(err)));
        }
        if (this.stopped) return;
        // The planned event is history: while the device is locked it
        // cannot be opened. A wait, named, no attempt spent; the unlock releases it
        // (`HISTORY_LOCKED_REASON`), the floor only bounds a release this process missed.
        if (err instanceof HistoryLockedError) {
          armReopenJob(REOPEN_JOBS.historyWaits);
          await this.deps.outbox.deferRetry(
            row.outbox_id,
            new Date(this.now() + HISTORY_LOCKED_RECHECK_MS).toISOString(),
            HISTORY_LOCKED_REASON,
          );
          return;
        }
        const reason = `delivery: ${String(err)}`;
        if (err instanceof TokensExhaustedError) {
          // Due when the wallet may issue again. Not known (a token another pass took between
          // the wallet's count and its take): asked again on the backoff curve, still no
          // attempt spent — the next take refills.
          // Never before the backoff: a recorded issue time already past (the wallet may issue,
          // its refill failed) would be due at once, re-selected and refused again in a spin.
          // MUTATION: an attempt spent — a day without tokens parks a first contact's send.
          // MUTATION: `nextIssueAtMs ?? …` — a past issue time re-selects the row at once.
          const at = Math.max(
            err.nextIssueAtMs ?? 0,
            this.now() + this.backoffFor(row.attempts + 1),
          );
          await this.deps.outbox.deferRetry(row.outbox_id, new Date(at).toISOString(), reason);
          return;
        }
        const due = new Date(this.now() + this.backoffFor(row.attempts + 1)).toISOString();
        if (err instanceof NotWiredError || isWaitingFailure(err)) {
          // Nothing the row did: the connection, a door socket, the database's
          // turn. Waited out without spending an attempt.
          await this.deps.outbox.deferRetry(row.outbox_id, due, reason);
          return;
        }
        // Anything else fails the same way every time (a planner or settle that
        // throws, a row it cannot read): it spends an attempt, and out of them
        // the row is PARKED, sent again at the next boot — never retried for
        // ever on a fixed backoff (a settle that threw ran
        // every few seconds for the life of the app).
        if (row.attempts + 1 >= this.deps.maxAttempts) {
          await this.parkRow(row, null, reason);
          return;
        }
        await this.deps.outbox.scheduleRetry(row.outbox_id, due, reason);
      })
      .finally(() => {
        this.running.delete(row.outbox_id);
        this.sentHeard.delete(row.outbox_id);
        for (const k of this.awaitTold)
          if (k.startsWith(`${row.outbox_id}\u0000`)) this.awaitTold.delete(k);
        this.deps.kick();
      });
    this.running.set(row.outbox_id, done);
    return done;
  }

  // ── This account's own copies, apart from their rows ─────────────────────

  /**
   * The stack starts the own-copy runner, where the outbox starts (never behind the arrivals: a
   * second phone's copies are something a person sees). What an earlier stack left out of
   * attempts tries afresh, as a parked row's copies do when the boot sends it again. Started
   * whatever that restart met: a failure there is said by the caller, and the runner still runs.
   * MUTATION: started only after the restart succeeded — one failed statement drops every wake.
   */
  async startOwnCopies(): Promise<void> {
    if (this.stopped) return;
    try {
      const restarted = await this.deps.jobs.restartExhaustedOwn(this.deps.maxAttempts);
      if (restarted > 0) sayDev("delivery.own_copies_restarted", { jobs: restarted });
    } finally {
      this.ownStarted = true;
      this.kickOwnCopies();
    }
  }

  /**
   * Wake the own-copy runner: a plan that wrote an own placeholder committed, a settle left own
   * copies open, an own door arrived (`doorsChanged`), a copy ended, copies another act waited
   * behind ended (a delete's erase, an expiry), its own next due time came, the connection came
   * back, the vault opened, or the stack started. Single flight: a wake while a pass runs runs it
   * again after. Before the stack's start it waits for it (`startOwnCopies` wakes it then).
   */
  kickOwnCopies(): void {
    if (this.stopped || !this.ownStarted) return;
    if (this.ownPass) {
      this.ownRerun = true;
      return;
    }
    this.ownRerun = false;
    const pass = this.ownCopiesPass()
      .catch(err => {
        logger.error(
          "delivery.own_copies_pass_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        // A pass that failed (the database's turn, a statement) leaves a wake behind it, or
        // nothing would look again until some unrelated event.
        // MUTATION: no wake — one failed read strands every own copy until the next door.
        this.armOwnWakeAt(this.now() + this.backoffFor(1));
      })
      .finally(() => {
        this.ownPass = null;
        if (this.ownRerun) this.kickOwnCopies();
      });
    this.ownPass = pass;
  }

  /**
   * The connection is back (the account's socket says `connected`): the own copies held while it
   * was down go on now, never at a polling interval.
   */
  connectionBack(): void {
    this.kickOwnCopies();
  }

  /**
   * The vault opened: the own copies that met it closed are due now (their row's planned event
   * can be opened again).
   */
  historyUnlocked(): void {
    if (this.ownLocked.size === 0) return;
    const jobIds = [...this.ownLocked];
    this.ownLocked.clear();
    void Promise.all(jobIds.map(id => this.deps.jobs.deferTo(id, this.now())))
      .then(() => this.kickOwnCopies())
      .catch(err =>
        logger.error(
          "delivery.own_copies_unlock_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      );
  }

  /**
   * Whether the own copies are still going: a pass or a copy in flight, or a copy due now (then
   * the runner is woken). The outbox's drain before the app is suspended counts it as work: the
   * row is SYNCED at its recipient's copies, and leaving the app right after a send gave the
   * background time back before the own copies went (the same drain covered them while they held
   * their row). A copy waiting for a door, in its backoff, out of attempts or for the connection
   * is not going: nothing would land in the window.
   */
  async ownCopiesGoing(): Promise<boolean> {
    if (this.stopped || !this.ownStarted) return false;
    if (this.ownPass || this.ownWorkers.size > 0) return true;
    if (this.deps.connected?.() === false) return false;
    const due = await this.deps.jobs.ownCopiesDue(
      this.deps.selfUserId,
      this.now(),
      this.deps.maxAttempts,
    );
    if (due.length === 0) return false;
    this.kickOwnCopies();
    return true;
  }

  /**
   * One pass: every own device with a copy due and none in flight gets its earliest one stepped,
   * devices side by side; a device's next copy waits for the one before it to end, from its seal
   * to its deposit. Every due placeholder is expanded by ONE read of the own list. The pace is
   * the work itself, never a clock: a door that wakes twenty copies for one device sends them
   * one after another, and revives no row. While the connection is down nothing is stepped and
   * no wake is armed: `connectionBack` wakes it.
   * MUTATION: every due copy stepped at once — a burst at an own door's arrival, out of order.
   * MUTATION: stepped while the connection is down — a copy fails and backs off every 2 s.
   */
  private async ownCopiesPass(): Promise<void> {
    if (this.deps.connected?.() === false) return;
    // One instant for the due read and the next-due read: a copy coming due between two
    // instants would be in neither.
    const readAt = this.now();
    const due = await this.deps.jobs.ownCopiesDue(
      this.deps.selfUserId,
      readAt,
      this.deps.maxAttempts,
    );
    const placeholders = due.filter(j => j.recipient_device === UNREACHED_DEVICE);
    if (placeholders.length > 0)
      this.startOwnWork(UNREACHED_DEVICE, () => this.expandOwnPlaceholders(placeholders));
    for (const job of due) {
      if (this.stopped) return;
      if (job.recipient_device === UNREACHED_DEVICE) continue;
      this.startOwnWork(job.recipient_device, () => this.stepOwnCopy(job));
    }
    // The next due time after this read, also while copies are in flight (another device's may
    // come due first). A copy due now on a busy device is woken by that device's work ending.
    // MUTATION: armed only when nothing is in flight — a copy for another device waits for them.
    await this.armOwnWake(readAt);
  }

  /** One own device's work (or the placeholders'), unless that device has some in flight. */
  private startOwnWork(lane: string, work: () => Promise<void>): void {
    if (this.stopped || this.ownInFlight.has(lane)) return;
    this.ownInFlight.add(lane);
    const done: Promise<void> = work()
      // A step catches what its copy met; what fails after it (a read, the end of a row) is said
      // here and the copy is judged again by the next pass.
      // MUTATION: not caught — an unhandled rejection, and the device's lane is never freed.
      .catch(err =>
        logger.error(
          "delivery.own_copies_pass_failed",
          err instanceof Error ? err : new Error(String(err)),
        ),
      )
      .finally(() => {
        this.ownInFlight.delete(lane);
        this.ownWorkers.delete(done);
        this.kickOwnCopies();
      });
    this.ownWorkers.add(done);
  }

  /** The runner's wake at the next own copy's due time, when one is known. */
  private async armOwnWake(afterMs: number): Promise<void> {
    const next = await this.deps.jobs.ownCopiesNextDueMs(
      this.deps.selfUserId,
      this.deps.maxAttempts,
      afterMs,
    );
    if (next === null) {
      if (this.ownTimer) clearTimeout(this.ownTimer);
      this.ownTimer = null;
      return;
    }
    this.armOwnWakeAt(next);
  }

  private armOwnWakeAt(atMs: number): void {
    if (this.ownTimer) clearTimeout(this.ownTimer);
    this.ownTimer = null;
    if (this.stopped) return;
    this.ownTimer = setTimeout(
      () => {
        this.ownTimer = null;
        this.kickOwnCopies();
      },
      Math.max(0, atMs - this.now()),
    );
  }

  /**
   * Every due own placeholder, by ONE read of the own list through an own door, in the
   * background: each becomes its row's own devices' jobs in one transaction. With no own door,
   * each waits for one by name; an own list that could not be read waits its backoff, spending no
   * attempt. A burst of sends reads the own list once, never once per send.
   * MUTATION: one read per placeholder — a burst of twenty sends reads the own list twenty times.
   */
  private async expandOwnPlaceholders(placeholders: readonly DepositJobRow[]): Promise<void> {
    const viaDoor = new Map<string, boolean>();
    const askedAt = this.now();
    let startedAt = askedAt;
    let devices: Awaited<ReturnType<DepositScheduler["devicesToPlan"]>>;
    try {
      devices = await this.pairwiseTurns.run(
        turn => {
          startedAt = this.now();
          return this.devicesToPlan(
            this.deps.selfUserId,
            true,
            "message.new",
            viaDoor,
            undefined,
            turn,
            undefined,
            true,
          );
        },
        { behind: true },
      );
    } catch (err) {
      if (isStackEnd(err) || this.stopped) return;
      if (!isWaitingFailure(err)) {
        // A fault of the read (a refusal, a build's bug): one attempt of each placeholder on the
        // backoff, as a copy's fault spends, said once. Rethrown, the lane was freed and the
        // placeholders, still due, were read again at once, for ever.
        // MUTATION: rethrown — the own list is read again and again with no delay.
        logger.error(
          "delivery.own_list_failed",
          err instanceof Error ? err : new Error(String(err)),
        );
        for (const job of placeholders) {
          await this.deps.jobs.recordAttempt(
            job.job_id,
            this.now() + this.backoffFor(job.attempts + 1),
          );
        }
        return;
      }
      sayDev("delivery.own_list_unread", {
        error: err instanceof Error ? err.name : typeof err,
        ...(err instanceof DoorSocketError ? { failure: err.failure } : {}),
      });
      const later = this.now() + this.backoffFor(this.ownWaited(UNREACHED_DEVICE));
      for (const job of placeholders) await this.deps.jobs.deferTo(job.job_id, later);
      return;
    }
    this.ownWaits.delete(UNREACHED_DEVICE);
    // What a send's plan used to say of the own list: how long its read took (device steps).
    sayDev("delivery.devices_read", {
      own: true,
      devices: Array.isArray(devices) ? devices.length : "awaits-handover",
      placeholders: placeholders.length,
      read_ms: this.now() - startedAt,
      turn_wait_ms: startedAt - askedAt,
    });
    if (!Array.isArray(devices)) {
      // No own door stands (or every one closed under the read): each waits for one.
      for (const job of placeholders) {
        await this.deps.jobs.markAwaitingDoor(job.job_id, this.now());
      }
      if (await this.deps.doors.ownDoor()) {
        for (const job of placeholders) await this.deps.jobs.wakeJob(job.job_id);
        return;
      }
      logger.info("delivery.own_copy_awaits_door", { copies: placeholders.length });
      return;
    }
    const selfDevice = await this.deps.selfDeviceId();
    const real = devices.filter(
      (d): d is Extract<DeliveryDevice, { mailboxId: string }> =>
        !("notPublished" in d) && d.deviceId !== selfDevice,
    );
    await this.deps.db.runInTransaction(async tx => {
      for (const job of placeholders) {
        // Only a placeholder still there: a row ended meanwhile took its jobs with it.
        const res = await tx.execute(
          `DELETE FROM deposit_jobs WHERE job_id = ? AND recipient_device = ''`,
          [job.job_id],
        );
        if (res.rowsAffected === 0) continue;
        await this.deps.jobs.insertPlanned(
          tx,
          real.map(d => ({
            jobId: newJobId(),
            outboxId: job.outbox_id,
            recipientUserId: job.recipient_user_id,
            recipientDevice: d.deviceId,
            mailboxId: d.mailboxId,
            ownCopy: true,
            notBeforeMs: job.not_before_ms,
          })),
        );
      }
    });
    // A row whose only open job was its placeholder, and nobody else on the own list: ended.
    for (const outboxId of new Set(placeholders.map(j => j.outbox_id))) {
      await this.endIfSettled(outboxId);
    }
  }

  /** One more waiting failure of an own lane: the count its next backoff is drawn on. */
  private ownWaited(lane: string): number {
    const n = (this.ownWaits.get(lane) ?? 0) + 1;
    this.ownWaits.set(lane, n);
    return n;
  }

  /**
   * One own copy apart from its row, by today's `step` (a closed door, a full mailbox, a refusal,
   * a socket failure handled as for any copy), behind the person's steps. What fails: a waiting
   * failure (the connection, a door socket, the database's turn) defers the copy, spending no
   * attempt, on a backoff that grows with each one in a row; a fault spends one; out of attempts
   * the copy is left as it is for the next stack (`startOwnCopies`). It never parks, refuses or
   * holds its row.
   */
  private async stepOwnCopy(job: DepositJobRow): Promise<void> {
    try {
      const row = await this.deps.outbox.findById(job.outbox_id);
      if (!row) {
        // The act is gone from this device: nothing to deliver, its jobs with it.
        sayDev("delivery.own_copy_moot", { why: "row-gone" });
        await this.deps.db.runInTransaction(tx => this.deps.jobs.deleteOfOutbox(tx, job.outbox_id));
        return;
      }
      if (isBodyErased(row)) {
        // Settled with its body erased (its message deleted for everyone): the copy ends with the
        // row's own copies, never a recipient's job — a settled row has none open.
        // MUTATION: the row's jobs deleted whatever its state — a live row loses its recipient's.
        if (!isSettledRow(row)) {
          throw new Error(`delivery: row ${row.outbox_id} lost its body before it settled`);
        }
        sayDev("delivery.own_copy_moot", { why: "body-erased" });
        await this.deps.db.runInTransaction(tx =>
          tx.execute(`DELETE FROM deposit_jobs WHERE outbox_id = ? AND own_copy = 1`, [
            job.outbox_id,
          ]),
        );
        await this.endIfSettled(job.outbox_id);
        return;
      }
      const planned = plannedOf(row);
      if (!planned) throw new Error(`delivery: row ${row.outbox_id} has jobs and no planned event`);
      await this.step(row, job, await this.eventOf(planned), true);
      this.ownWaits.delete(job.recipient_device);
    } catch (err) {
      await this.ownCopyFailed(job, err);
    }
    if (this.stopped) return;
    const now = await this.deps.jobs.byId(job.job_id, "fresh");
    if (now === null || isTerminalJob(now)) {
      await this.endIfSettled(job.outbox_id);
      return;
    }
    if (
      now.state !== "AWAITING_DOOR" &&
      now.attempts >= this.deps.maxAttempts &&
      !this.ownParkedSaid.has(now.job_id)
    ) {
      this.ownParkedSaid.add(now.job_id);
      sayDev("delivery.own_copy_parked", { attempts: now.attempts });
    }
  }

  /** What an own copy's step threw, judged as a copy's failure: never the row's. */
  private async ownCopyFailed(job: DepositJobRow, err: unknown): Promise<void> {
    // The stack's own end: nothing the copy did; it stays for the next stack.
    if (isStackEnd(err) || this.stopped) return;
    if (err instanceof HistoryLockedError) {
      // Its planned event is history: the copy waits for the unlock (`historyUnlocked`), the
      // recheck only bounds an unlock this process missed. No attempt spent.
      sayDev("delivery.own_copy_waits_unlock");
      this.ownLocked.add(job.job_id);
      armReopenJob(REOPEN_JOBS.historyWaits);
      await this.deps.jobs.deferTo(job.job_id, this.now() + HISTORY_LOCKED_RECHECK_MS);
      return;
    }
    if (
      err instanceof NotWiredError ||
      isWaitingFailure(err) ||
      err instanceof TokensExhaustedError
    ) {
      // MUTATION: an attempt spent — an hour offline parks every own copy until the next start.
      // MUTATION: a fixed backoff — an own device away is asked every few seconds for ever.
      if (err instanceof NotWiredError) logger.error("delivery.not_wired", err);
      else
        sayDev("delivery.own_copy_waits", {
          error_name: err instanceof Error ? err.name : typeof err,
        });
      const later = this.now() + this.backoffFor(this.ownWaited(job.recipient_device));
      await this.deps.jobs.deferTo(job.job_id, later);
      return;
    }
    logger.error("delivery.own_copy_failed", err instanceof Error ? err : new Error(String(err)));
    await this.deps.jobs.recordAttempt(job.job_id, this.now() + this.backoffFor(job.attempts + 1));
  }

  /**
   * A SYNCED row whose last open job just ended (an own copy that outlived its settle): its jobs
   * go, and its planned event with them (`forgetSettledBody`). One transaction, which re-reads
   * both: a row the settle has not marked yet keeps everything, and that settle deletes them.
   */
  private async endIfSettled(outboxId: string): Promise<void> {
    await this.deps.db.runInTransaction(async tx => {
      const row = await this.deps.outbox.findByIdIn(outboxId, tx);
      if (row && row.status !== "SYNCED") return;
      const jobs = await this.deps.jobs.ofOutbox(outboxId, tx);
      if (jobs.some(isOpenJob)) return;
      await this.deps.jobs.deleteOfOutbox(tx, outboxId);
      if (row) await this.deps.outbox.forgetSettledBody(outboxId, tx);
    });
  }

  /**
   * A door from `peerUserId` arrived (a hand-over, a re-hand-over): every job
   * waiting for one goes on, and the rows they belong to are selected again.
   */
  async doorsChanged(peerUserId: string): Promise<void> {
    const rows = await this.deps.jobs.wakeAwaiting(peerUserId);
    // A group row whose only open jobs waited for a door was SYNCED and let go of
    // the chat's outbox; its jobs outlived it. It is selected again now.
    if (rows.length > 0) await this.deps.outbox.reviveSynced(rows);
    if (rows.length > 0) {
      logger.info("delivery.doors_arrived", { rows: rows.length });
      this.deps.kick();
    }
    // An own door: the own copies apart from their rows go on, one at a time per own device and
    // in order, and no row is revived (`wakeAwaiting` leaves theirs out).
    // MUTATION: not kicked — the own copies a door woke wait for the next start.
    if (peerUserId === this.deps.selfUserId) this.kickOwnCopies();
  }

  /**
   * The jobs of a SYNCED group row that waited for a door past the month the
   * peer has been away (`AWAITING_DOOR_PARK_MS`) are refused, and the jobs of
   * rows with nothing left to do go (they outlive the row, not for ever).
   */
  async sweepAwaiting(): Promise<number> {
    // One transaction: the expiry and each planner told of it. A row a peer copy reached keeps its
    // heard "sent" (a message a month old does not flip to FAILED, its files are not released);
    // a planner that recorded something as paid on the promise of the expired copy owes it again.
    // A row no peer copy reached is refused (below). Before, the jobs went with the SYNCED row and
    // the hand-over stayed paid.
    // MUTATION: the planner not told — a key hand-over expires with the device recorded as holding it.
    const expired = await this.deps.db.runInTransaction(async tx => {
      const jobs = await this.deps.jobs.expireStaleAwaiting(this.now(), AWAITING_DOOR_PARK_MS, tx);
      const refused = new Set<string>();
      // A group act no peer copy ever reached was never "sent" (`settleGroup`): once its last
      // waiting copy expired, every peer copy is refused, and the row is refused as one whose
      // copies were all refused at once would be (the planner hears "refused": a key hand-over
      // owed again, a message FAILED, its files released). One a peer copy reached was heard
      // "sent" and stays so; its planner is told of each expired copy alone.
      // MUTATION: not refused — the message stays PENDING for ever after its copies expired.
      for (const outboxId of new Set(jobs.map(j => j.outbox_id))) {
        const row = await this.deps.outbox.findByIdIn(outboxId, tx);
        if (!row) continue;
        // A copy refused `not-a-member` decides nothing: the member left the group.
        // Counted, its own waiting copy expiring would refuse a row whose only peer left.
        const peer = (await this.deps.jobs.ofOutbox(outboxId, tx)).filter(
          j => j.own_copy === 0 && copyDecidesRow(j),
        );
        if (peer.length === 0 || !peer.every(j => j.state === "REFUSED")) continue;
        await this.refuseRowIn(row, refusalOfCopies(peer.map(j => j.refusal)), tx);
        refused.add(outboxId);
      }
      for (const job of jobs) {
        if (refused.has(job.outbox_id)) continue;
        const row = await this.deps.outbox.findByIdIn(job.outbox_id, tx);
        if (!row) continue;
        await plannerOf(row.op).onWaitingCopyExpired?.(
          row,
          { recipientUserId: job.recipient_user_id },
          tx,
        );
      }
      return jobs;
    });
    if (expired.length > 0) logger.info("delivery.awaiting_expired", { jobs: expired.length });
    // A SYNCED row whose last open job was one of these: its jobs and its kept event go.
    // MUTATION: not ended — a pairwise row keeps its planned event for the week after its last
    //   own copy expired.
    for (const outboxId of new Set(expired.map(j => j.outbox_id))) {
      await this.endIfSettled(outboxId);
    }
    // A later act's own copy may have waited behind an expired one: looked at again.
    if (expired.some(j => j.own_copy === 1)) this.kickOwnCopies();
    await this.deps.jobs.deleteSettledOfSynced();
    return new Set(expired.map(j => j.outbox_id)).size;
  }

  /**
   * Stop taking work and wait for what runs. The stop is said at once — a wait
   * for a slot ends now, and each row ends at its next step — and only then
   * waited for.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.ownTimer) clearTimeout(this.ownTimer);
    this.ownTimer = null;
    for (const wake of this.sleepers.splice(0)) wake();
    await Promise.all([...this.running.values()]);
    await this.ownPass;
    await Promise.all([...this.ownWorkers]);
  }

  /** A wait the stop ends early. */
  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(done, ms);
      const sleepers = this.sleepers;
      function done() {
        clearTimeout(timer);
        const at = sleepers.indexOf(done);
        if (at >= 0) sleepers.splice(at, 1);
        resolve();
      }
      sleepers.push(done);
    });
  }

  // ── The row ───────────────────────────────────────────────────────────────

  private async work(row: OutboxRow): Promise<void> {
    // When the row was picked up, against when it was written: a delivery's time is
    // read end to end from these and the receiver's `mailbox.page_read` (a friend QR took 15 s and nothing said where).
    const startedAt = this.now();
    const enqueuedAt = Date.parse(row.enqueued_at);
    const said = (jobs: number) =>
      logger.info("delivery.row_settled", {
        op: row.op,
        queued_ms: Number.isFinite(enqueuedAt) ? startedAt - enqueuedAt : null,
        run_ms: this.now() - startedAt,
        jobs,
        attempts: row.attempts,
      });
    let jobs = await this.deps.jobs.ofOutbox(row.outbox_id, "fresh");
    let planned = plannedOf(row);
    if (jobs.length === 0) {
      planned ??= await this.planRow(row);
      const made = await this.planJobs(row, planned);
      if (made === "refused") return;
      // No copy to make at all (an own-devices control on a one-device account):
      // settled at once, as answered.
      if (made.length === 0 && (await this.settle(row, made))) {
        said(0);
        return;
      }
    } else {
      // Sent again by the boot after it was parked: its jobs try afresh.
      await this.deps.jobs.restartExhausted(row.outbox_id, this.deps.maxAttempts);
    }
    if (!planned) {
      throw new Error(`delivery: row ${row.outbox_id} has jobs and no planned event`);
    }
    const event = await this.eventOf(planned);
    const fanout = isGroupFanout(event.type);
    // The own copies apart from the row (a pairwise act's, beside a recipient's copy) are the
    // runner's: woken now, and never stepped or waited for here.
    if (!fanout && jobs.some(j => ownCopyApart(j, jobs))) this.kickOwnCopies();

    for (;;) {
      if (this.stopped) return;
      jobs = await this.deps.jobs.ofOutbox(row.outbox_id, "fresh");
      if (await (fanout ? this.settleGroup(row, jobs) : this.settle(row, jobs))) {
        said(jobs.length);
        return;
      }
      const now = this.now();
      // MUTATION: every job stepped — the recipient's copy waits behind an own copy's seal and
      //   deposit, and an own device away holds the tick.
      const mine = fanout ? jobs : jobs.filter(j => !ownCopyApart(j, jobs));
      const due = mine.filter(j => this.isDue(j, now, fanout));
      if (due.length > 0) {
        if (fanout) {
          await this.stepAccounts(row, due, event);
          continue;
        }
        // One account's copies together: they share a slot and a door.
        for (const job of due) {
          if (this.stopped) return;
          await this.step(row, job, event);
        }
        continue;
      }
      const next = this.nextDueMs(mine, fanout);
      if (next === null) {
        // Nothing left to do now but wait for a door: back to the outbox,
        // where AWAITS_DOOR holds it until one arrives.
        await this.deps.outbox.resetToPending(row.outbox_id, "AWAITING_DOOR");
        return;
      }
      const waitMs = Math.max(0, next - now);
      if (waitMs > IN_PROCESS_WAIT_MS) {
        await this.deps.outbox.deferRetry(
          row.outbox_id,
          new Date(next).toISOString(),
          "delivery: next attempt",
        );
        return;
      }
      await this.sleep(waitMs);
    }
  }

  /**
   * The plan transaction: the planner decides the event, its accounts and its
   * position; the event is kept on the row, sealed under this device's key.
   */
  private async planRow(row: OutboxRow): Promise<PlannedOnRow> {
    const planner = plannerOf(row.op);
    return this.deps.db.runInTransaction(async tx => {
      const plan = await planner.plan(row, tx);
      const planned: PlannedOnRow = {
        type: plan.event.type,
        event_id: plan.event.eventId,
        conversation_id: plan.event.conversationId ?? null,
        body_sealed: await this.deps.ownSeal.seal(plan.event.body),
        peers: [...new Set(plan.peers)].filter(p => p !== this.deps.selfUserId),
        own_copy: plan.ownCopy,
        to_device: plan.toDevice
          ? { user_id: plan.toDevice.userId, device_id: plan.toDevice.deviceId }
          : null,
        ...(plan.event.groupTell
          ? {
              group_tell: {
                ...(plan.event.groupTell.mentioned
                  ? { mentioned: [...plan.event.groupTell.mentioned] }
                  : {}),
                ...(plan.event.groupTell.pinned !== undefined
                  ? { pinned: plan.event.groupTell.pinned }
                  : {}),
              },
            }
          : {}),
      };
      // The payload as the plan left it, read in this transaction: a planner
      // keeps what it drew on the row (a position, a `set_at`, positionOfRow)
      // and its settle reads it back. Spreading the row read before the plan
      // wrote over that, and every edit, delete, reaction and pin then failed
      // its settle after delivering.
      const current = await tx.get<{ payload: string }>(
        `SELECT payload FROM outbox WHERE outbox_id = ?`,
        [row.outbox_id],
      );
      if (!current) throw new Error(`delivery: row ${row.outbox_id} is gone under its plan`);
      const payload = { ...parsePayload({ ...row, payload: current.payload }), planned };
      await this.deps.outbox.updatePayload(row.outbox_id, payload, tx);
      row.payload = JSON.stringify(payload);
      return planned;
    });
  }

  /**
   * The devices of an account as the door serves them, for the plan. A door
   * answered DOOR_CLOSED is marked closed and the next open one asked, exactly
   * as a deposit's DOOR_CLOSED is: the contact has no door of ours left
   * (our device was removed, they closed, or revoked), and with none open the
   * copies wait for a hand-over (AWAITING_DOOR). Null: a `dm.close` with no
   * contact door to the peer, which plans nothing for them (`closeNeedsContactDoor`).
   * `viaDoor` records, per account, whether the list was read through a door (true) or is the
   * last door read's, held in the cache, with no door open now (false).
   */
  private async devicesToPlan(
    userId: string,
    own: boolean,
    type: string,
    viaDoor: Map<string, boolean>,
    lane?: "group",
    turn?: HeldTurn,
    /** The row whose copy re-reads its devices (a placeholder's expansion), when there is one. */
    outboxId?: string,
    /** An own copy apart from its row: its read is `background`, whatever the act. */
    behind = false,
  ): Promise<DeliveryDevice[] | null | typeof VANISHED_AT_PLAN | typeof AWAITS_HANDOVER> {
    let door = own ? await this.deps.doors.ownDoor() : await this.peerDoorFor(userId, type);
    const triedDoors = new Set<string>();
    for (;;) {
      if (own && !door) {
        // No own door of a listed device (none yet, or a full recovery's restored doors, dead
        // with the old device): the own copy waits on its own door — never planned from the
        // devices a read last served, which may be the removed ones.
        // MUTATION: the held read asked — the own copies go to the old devices' mailboxes.
        viaDoor.set(userId, false);
        return AWAITS_HANDOVER;
      }
      if (!own && closeNeedsContactDoor(type, door)) {
        // A close the peer cannot be told of: their doors are gone (they closed
        // first, or revoked ours). Nothing is planned for them and no key is
        // asked of an intro door; our own devices' copies go on.
        logger.info("delivery.close_undeliverable", {
          reason: door ? "intro-door-only" : "no-door",
        });
        return null;
      }
      if (!own && !door && !lane) {
        // No door open to a pairwise peer: two facts, told apart by the durable contact record,
        // never by the door reads this process happens to hold (a reload empties them). A contact
        // a hand-over can still come from waits for it; anyone else is refused `no-door`.
        // MUTATION: the held reads asked — after a reload a contact whose doors all closed is
        //   refused for good, and with them held the copies wait on devices that may be gone.
        viaDoor.set(userId, false);
        // A request through a code we scanned whose door is gone waits for nothing: refused
        // `no-door` — at the plan (nothing of it was sent yet), or at a copy's re-read while
        // nothing of the request landed (one that landed waits for its accept).
        // MUTATION: the landed copies not asked at the re-read — a delivered request is refused.
        if (
          type === "dm.request" &&
          (await this.deps.doors.requestDoorGone(userId)) &&
          !(outboxId !== undefined && (await this.peerCopyLanded(outboxId)))
        ) {
          return [];
        }
        return (await this.deps.doors.awaitsHandover(userId)) ? AWAITS_HANDOVER : [];
      }
      try {
        viaDoor.set(userId, door !== null);
        return await this.deps.targets.devicesOf(userId, door, {
          cls: behind ? "background" : doorClassOf(type),
          ...(lane ? { lane } : {}),
          ...(turn ? { turn } : {}),
        });
      } catch (err) {
        if (!own && door && err instanceof RpcError && err.code === "ACCOUNT_VANISHED") {
          // The account erased itself: the device acts on the proof as a
          // deposit's refusal does, and the act is refused by that name — never
          // thrown on every pass.
          // MUTATION: rethrown — the row fails `delivery.row_failed` on every pass.
          const verdict = await this.deps.vanished.vanished({ userId, proof: err.details?.proof });
          // MUTATION: refused whatever the verdict — one unproved code fails a live contact's send.
          if (verdict !== "vanished") throw new VanishUnverifiedError(userId);
          return VANISHED_AT_PLAN;
        }
        if (!door || !(err instanceof RpcError) || err.code !== "DOOR_CLOSED") throw err;
        triedDoors.add(door.doorId);
        const closed = door;
        // An own door that closed (4403) leaves the own doors as a contact's does, and the
        // primary mints another; the copy moves to the next own door or waits for one.
        // MUTATION: rethrown for an own door — the row fails on every pass.
        await this.deps.db.runInTransaction(tx =>
          this.deps.doors.markClosed(userId, closed.doorId, tx),
        );
        if (own) await this.deps.doors.replenishOwnDoors();
        door = own ? await this.deps.doors.ownDoor() : await this.peerDoorFor(userId, type);
        if (door && triedDoors.has(door.doorId)) {
          throw new Error(`delivery: door ${door.doorId} was closed and handed out again`);
        }
      }
    }
  }

  /** The network reads, then the jobs in one transaction. */
  private async planJobs(
    row: OutboxRow,
    planned: PlannedOnRow,
  ): Promise<DepositJobRow[] | "refused"> {
    const planAt = this.now();
    const selfDevice = await this.deps.selfDeviceId();
    const jobs: NewDepositJob[] = [];
    const only = planned.to_device;
    const fanout = isGroupFanout(planned.type);
    const lane = fanout ? ("group" as const) : undefined;
    const accounts: Array<{ userId: string; own: boolean }> = only
      ? [{ userId: only.user_id, own: only.user_id === this.deps.selfUserId }]
      : planned.peers.map(userId => ({ userId, own: false }));
    // No own copy when the verified own roster lists this device alone: there is nobody to copy
    // to, and no own door is read for it (a recovered single phone waited on
    // its own copies for good). Decided from the roster, never from what a read last served.
    // MUTATION: decided from the held device list — the removed devices are planned own copies.
    const ownCopy = !only && planned.own_copy && !(await this.aloneOnTheRoster(selfDevice));
    // A group's own devices are read with its members. A pairwise act's are not read here at
    // all: the plan writes one own placeholder (below), which becomes the own devices' jobs when
    // it is stepped (`expandUnreached`), so the recipient's copies are planned on the recipient's
    // list alone — the own list, read beside it, was the slower of the two in most sends logged
    // and held every recipient copy until it answered.
    if (ownCopy && fanout) accounts.push({ userId: this.deps.selfUserId, own: true });
    let peersReached = 0;
    let peersAsked = 0;
    // Accounts that may end with no job by a named fact: a close nobody can be told of, a group
    // member who vanished, this account's own devices (an own copy is the account's own matter).
    let explained = 0;
    const viaDoor = new Map<string, boolean>();
    // Each account's device list is a read through its door, before anything is sealed.
    // A pairwise act's recipients are read at once. A group's members are read one by one, as
    // before: a fan-out to hundreds is no burst on the door sockets.
    const readDevices = async (account: { userId: string; own: boolean }) => {
      const readAt = this.now();
      let startedAt = readAt;
      const read = (turn?: HeldTurn) => {
        startedAt = this.now();
        return this.devicesToPlan(account.userId, account.own, planned.type, viaDoor, lane, turn);
      };
      // A pairwise read takes a turn; a group's members are bounded by its own fan-out.
      // MUTATION: no turn — a burst of rows reads every list at once.
      let devices: Awaited<ReturnType<typeof read>>;
      try {
        devices = fanout ? await read() : await this.pairwiseTurns.run(turn => read(turn));
      } catch (err) {
        if (!account.own) throw err;
        // The own list failing never holds the peers' copies: the own copy waits on its own
        // door (a placeholder) and the peers' are planned.
        // MUTATION: rethrown — one unreadable own door holds every message to every contact.
        logger.warn("delivery.own_list_unread", {
          type: planned.type,
          error: err instanceof Error ? err.name : typeof err,
          ...(err instanceof DoorSocketError ? { failure: err.failure } : {}),
          ...(err instanceof RpcError ? { code: err.code } : {}),
        });
        return AWAITS_HANDOVER;
      }
      logger.info("delivery.devices_read", {
        type: planned.type,
        own: account.own,
        devices:
          devices === VANISHED_AT_PLAN
            ? "account-vanished"
            : devices === AWAITS_HANDOVER
              ? "awaits-handover"
              : (devices?.length ?? null),
        read_ms: this.now() - startedAt,
        turn_wait_ms: startedAt - readAt,
      });
      return devices;
    };
    const readAhead = fanout ? null : await Promise.all(accounts.map(readDevices));
    for (const [index, account] of accounts.entries()) {
      const devices = readAhead ? readAhead[index] : await readDevices(account);
      // An own copy is the account's own matter — but not one for ONE device (a sender key
      // re-handed to an own sibling): that copy is owed like a peer's, never explained away.
      // MUTATION: `account.own` alone — a re-hand to an unlisted sibling plans nothing, "sent".
      if (account.own && !only) explained += 1;
      if (devices === null) {
        explained += 1;
        continue;
      }
      if (devices === VANISHED_AT_PLAN) {
        explained += 1;
        // A pairwise act to a vanished account is refused by that name; a group's
        // member is that member's loss alone (counted asked, not reached).
        peersAsked += 1;
        if (!fanout) {
          await this.refuseRow(row, "account-vanished");
          return "refused";
        }
        continue;
      }
      // ONE draw per account: a group member's range is `groupMember`, a DM peer's `dmPeer`.
      const slot =
        planAt +
        drawJitterMs(
          account.own ? JITTER_MS.ownDevices : fanout ? JITTER_MS.groupMember : JITTER_MS.dmPeer,
          this.uniform,
        );
      if (devices === AWAITS_HANDOVER) {
        // A contact whose doors all closed (our device removed, a full recovery of theirs): one
        // placeholder waits for the hand-over and becomes the devices its door serves
        // (`expandUnreached`), in this slot. AWAITING_DOOR, parked after 30 days.
        // This account's own copy with no own door, or an own list that failed, waits the same
        // way on its own door; it never gates "sent".
        logger.info(account.own ? "delivery.own_copy_awaits_door" : "delivery.awaits_handover", {
          type: planned.type,
        });
        if (!account.own) {
          peersAsked += 1;
          peersReached += 1;
        }
        jobs.push({
          jobId: newJobId(),
          outboxId: row.outbox_id,
          recipientUserId: account.userId,
          recipientDevice: UNREACHED_DEVICE,
          mailboxId: "",
          ownCopy: account.own,
          notBeforeMs: slot,
        });
        continue;
      }
      let listed = 0;
      for (const device of devices) {
        if (account.own && device.deviceId === selfDevice) continue;
        if (only && device.deviceId !== only.device_id) continue;
        if ("notPublished" in device) {
          logger.info("delivery.device_skipped", {
            own: account.own,
            reason: device.notPublished,
          });
          continue;
        }
        listed += 1;
        jobs.push({
          jobId: newJobId(),
          outboxId: row.outbox_id,
          recipientUserId: account.userId,
          recipientDevice: device.deviceId,
          mailboxId: device.mailboxId,
          ownCopy: account.own,
          notBeforeMs: slot,
        });
      }
      if (!account.own) peersAsked += 1;
      if (!account.own && listed > 0) peersReached += 1;
      if (listed === 0 && fanout && (only !== null || (!account.own && devices.length === 0))) {
        // A member this device holds no device list for and no door to read one
        // through: one placeholder waits for its door and becomes its
        // devices' jobs when that arrives (`expandUnreached`). A row for ONE device (a sender
        // key re-handed to a member's new device, `to_device`) whose device the list held does
        // not name yet waits the same way, expanded to that device alone — it settled with no
        // job before, and the hand-over recorded as paid was lost for good (B and C re-handing to A's recovered phone).
        // MUTATION: `!only` kept — a re-hand to a device the held list does not name plans
        //   nothing and settles "sent" with no copy.
        peersReached += 1;
        jobs.push({
          jobId: newJobId(),
          outboxId: row.outbox_id,
          recipientUserId: account.userId,
          recipientDevice: UNREACHED_DEVICE,
          mailboxId: "",
          ownCopy: account.own,
          notBeforeMs: slot,
        });
        continue;
      }
      if (!fanout && (!account.own || only) && listed === 0) {
        // No device of the peer can be reached: the act is refused, by name
        // (`NoDeviceSealedError`'s fact), and nothing is planned. Two facts, two names: through an open door the account serves no device this row may go to
        // (`no-device`: none, not the one named, or unpublished); with no door open and nothing
        // read before, nothing was asked at all (`no-door`) — a placement verdict about a device
        // is only the first.
        // MUTATION: one name for both — a door that closed between a sender's question and the
        //   plan settles the device as unplaceable.
        await this.refuseRow(row, viaDoor.get(account.userId) ? "no-device" : ROW_REFUSAL_NO_DOOR);
        return "refused";
      }
    }
    // A group is refused only when NO member can be reached at all: one member
    // with no published device is that member's loss, not the group's.
    if (fanout && !only && peersAsked > 0 && peersReached === 0) {
      await this.refuseRow(row, "no-device");
      return "refused";
    }
    // A pairwise act's own copy: one placeholder, in the own devices' slot, with no own door
    // read. Its devices are read through an own door when it is stepped, and it waits for one
    // by name when none stands (`delivery.own_copy_awaits_door`).
    // MUTATION: the own list read here (`accounts.push` for a pairwise act) — every recipient
    //   copy is planned only once this account's own list answered.
    if (ownCopy && !fanout) {
      jobs.push({
        jobId: newJobId(),
        outboxId: row.outbox_id,
        recipientUserId: this.deps.selfUserId,
        recipientDevice: UNREACHED_DEVICE,
        mailboxId: "",
        ownCopy: true,
        notBeforeMs: planAt + drawJitterMs(JITTER_MS.ownDevices, this.uniform),
      });
    }
    // A row that plans no job, no placeholder and was not refused is a plan that lost its copy
    // without a word; it is never settled "sent" (an empty set of jobs is all terminal).
    // MUTATION: not checked — any future hole in the plan settles a row with nothing sent.
    if (jobs.length === 0 && explained < accounts.length) {
      throw new NothingPlannedError(planned.type, accounts.length - explained);
    }
    // A group content copy is openable when it is delivered: what a device's chain cannot open
    // is owed its key in the jobs' own transaction.
    const payload = await this.copyPayloadOf(planned.type, () => this.eventOf(planned));
    await this.deps.db.runInTransaction(async tx => {
      await this.deps.jobs.insertPlanned(tx, jobs);
      if (payload) await this.oweCopyKeys(tx, payload, jobs);
    });
    // The own placeholder committed: the own list is asked now, beside the recipient's copies.
    // MUTATION: not kicked — the own copies wait for a door or the next start.
    if (ownCopy && !fanout) this.kickOwnCopies();
    return this.deps.jobs.ofOutbox(row.outbox_id, "fresh");
  }

  /** The group payload of a content copy (null for any other kind, or with no port wired). */
  private async copyPayloadOf(
    type: DeliveryEventType,
    event: () => Promise<DeliveryEvent>,
  ): Promise<Uint8Array | null> {
    if (!isWrapped(type) || !this.deps.heldCopyKeys) return null;
    return (await event()).body;
  }

  /**
   * THE INVARIANT: when a job delivers group message (e, n) to a device, the device can
   * open n. Called in the transaction that inserts the jobs, with the real devices they address
   * (never a placeholder, never the refused "none"): `HeldCopyKeys` owes the key of n to each
   * device that holds no hand-over of e from at or below n.
   * MUTATION: not called at the plan — a member device with no hand-over waits for a want.
   * MUTATION: not called at the expand — the held copies a door brought wait an hour.
   */
  private async oweCopyKeys(
    tx: Tx,
    payload: Uint8Array,
    jobs: readonly NewDepositJob[],
  ): Promise<void> {
    const devices = jobs
      .filter(j => j.recipientDevice !== UNREACHED_DEVICE && j.recipientDevice !== "none")
      .map(j => ({ userId: j.recipientUserId, deviceId: j.recipientDevice }));
    await this.deps.heldCopyKeys?.oweCopies(tx, payload, devices);
  }

  /** The verified own roster lists this device and no other (null roster: not alone, asked). */
  private async aloneOnTheRoster(selfDevice: string): Promise<boolean> {
    const devices = await this.deps.doors.ownRosterDevices();
    return devices !== null && devices.size === 1 && devices.has(selfDevice);
  }

  private async eventOf(planned: PlannedOnRow): Promise<DeliveryEvent> {
    return {
      type: planned.type,
      eventId: planned.event_id,
      ...(planned.conversation_id !== null ? { conversationId: planned.conversation_id } : {}),
      body: await this.deps.ownSeal.open(planned.body_sealed),
      ...(planned.group_tell ? { groupTell: planned.group_tell } : {}),
    };
  }

  /**
   * What the jobs say of the row, acted on. True: the row is settled
   * (or handed back) and this run ends.
   *
   * Two facts, two representations. The ACT is answered when its deciding copies are: the
   * recipient's, or the own copies when the row has no recipient's copy at all (an own-devices
   * control). The tick, the row's SYNCED, its children and its order key hang on that alone. The
   * own copies of an act that has a recipient are the account's own matter: they never park the
   * row and never hold it, and they outlive it as open jobs (`ownCopiesApart`), the row keeping
   * its planned event until the last of them ends (`endIfSettled`).
   */
  private async settle(row: OutboxRow, jobs: readonly DepositJobRow[]): Promise<boolean> {
    // A copy refused `not-a-member` decides nothing (`copyDecidesRow`).
    const counted = jobs.filter(copyDecidesRow);
    const peer = counted.filter(j => j.own_copy === 0);
    // A row with no peer (an own-devices-only control) is decided by its own copies.
    const deciding = peer.length > 0 ? peer : counted;

    // MUTATION: judged over every job — an own copy out of attempts, or a month without an own
    //   door, parks a message its recipient holds.
    const exhausted = deciding.find(
      j => !isTerminalJob(j) && j.state !== "AWAITING_DOOR" && j.attempts >= this.deps.maxAttempts,
    );
    const decidedAll = deciding.every(isTerminalJob);
    if (exhausted) {
      await this.parkRow(
        row,
        decidedAll ? null : "parked",
        `job ${exhausted.job_id} out of attempts`,
      );
      return true;
    }
    const overdue = deciding.find(
      j =>
        j.state === "AWAITING_DOOR" &&
        this.now() - (j.awaiting_since_ms ?? 0) >= AWAITING_DOOR_PARK_MS,
    );
    if (overdue) {
      await this.parkRow(row, decidedAll ? null : "parked", "AWAITING_DOOR for 30 days");
      return true;
    }
    if (deciding.length > 0 && deciding.every(j => j.state === "REFUSED")) {
      await this.refuseRow(row, refusalOfCopies(deciding.map(j => j.refusal)));
      return true;
    }
    if (!decidedAll) return false;
    const heard = this.sentHeard.has(row.outbox_id);
    const ownOpen = await this.deps.db.runInTransaction(async tx => {
      // "sent" is said once per run, the planner idempotent on it: a restart
      // between this and SYNCED says it again, never not at all.
      if (!heard) await plannerOf(row.op).onPeerJobsSettled(row, "sent", tx);
      // The own copies still open, read in this transaction: the runner may have ended the last
      // one since the read above. Those left stay, the row's planned event with them.
      // MUTATION: SYNCED only once the own copies are answered — the tick, and every reaction,
      //   edit and read behind it, wait for an own device that is away.
      const open = (await this.deps.jobs.ofOutbox(row.outbox_id, tx)).some(isOpenJob);
      // The jobs first when none is open: a row settled with a job open keeps its body.
      if (!open) await this.deps.jobs.deleteOfOutbox(tx, row.outbox_id);
      await this.deps.outbox.markSynced(row.outbox_id, tx);
      return open;
    });
    this.sentHeard.add(row.outbox_id);
    if (ownOpen) {
      sayDev("delivery.row_settled_own_copies_open", { op: row.op });
      this.kickOwnCopies();
    }
    return true;
  }

  /**
   * What the jobs of a GROUP row say of it. Unlike a DM's one peer, a
   * group has many, and one lapsed or flaky member must hold neither the message
   * PENDING nor the chat's outbox:
   *   - the message is SENT at the FIRST peer deposit (own copies never gate it);
   *     the planner is told how many peer copies still wait for a door then;
   *   - a message no peer copy reached is NOT sent, whatever waits: while every
   *     peer copy that is not refused waits for a door it stays PENDING, the fact
   *     a DM shows for its copy waiting for a door (the only
   *     member's copy waited three minutes for a door and the sender showed it
   *     sent). Two facts, two representations;
   *   - every peer job REFUSED refuses the row;
   *   - nothing to seal or send any more: the row is SYNCED, and the jobs that
   *     wait for a door OUTLIVE it (30 days, then refused, `sweepAwaiting`),
   *     revived by `doorsChanged`; the first of them to land says "sent";
   *   - out of attempts parks the row only when no other job can still go.
   */
  private async settleGroup(row: OutboxRow, jobs: readonly DepositJobRow[]): Promise<boolean> {
    // A copy refused `not-a-member` decides nothing: a row whose only peers left
    // the group is "a group of one", sent — never failed, its files never released.
    // MUTATION: counted — a two-member group whose other member left fails the message.
    const counted = jobs.filter(copyDecidesRow);
    const peer = counted.filter(j => j.own_copy === 0);
    const deciding = peer.length > 0 ? peer : counted;
    const max = this.deps.maxAttempts;
    const open = jobs.filter(j => j.state === "PLANNED" || j.state === "SEALED");
    const live = open.filter(j => j.attempts < max);
    const anyPeerLanded = peer.some(j => j.state === "DEPOSITED");
    const peersAwaiting = peer.filter(j => j.state === "AWAITING_DOOR").length;
    const heard = this.sentHeard.has(row.outbox_id) || anyPeerLanded;

    if (deciding.length > 0 && deciding.every(j => j.state === "REFUSED")) {
      await this.refuseRow(row, refusalOfCopies(deciding.map(j => j.refusal)));
      return true;
    }
    // MUTATION: "sent" when the peers only wait for a door — a message nobody holds shows sent.
    if (anyPeerLanded && !this.sentHeard.has(row.outbox_id)) {
      await this.deps.db.runInTransaction(tx =>
        plannerOf(row.op).onPeerJobsSettled(row, "sent", tx, undefined, {
          awaitingDoor: peersAwaiting,
        }),
      );
      this.sentHeard.add(row.outbox_id);
    }
    if (live.length > 0) return false;
    if (open.length > 0) {
      // Everything left is out of attempts: parked, to be sent again by the boot.
      await this.parkRow(row, heard ? null : "parked", `job ${open[0].job_id} out of attempts`);
      return true;
    }
    const settled = await this.deps.db.runInTransaction(async tx => {
      // The jobs again, in the transaction that lets the row go: a door that arrived since the
      // read above (`doorsChanged`) set a waiting job PLANNED while this row was INFLIGHT, where
      // `reviveSynced` does nothing. SYNCED over it, the job would never be selected again and the
      // message would stay PENDING for good. The run goes on with it instead.
      // MUTATION: decided from the read before the transaction — the woken job is stranded.
      const now = await this.deps.jobs.ofOutbox(row.outbox_id, tx);
      if (now.some(j => j.state === "PLANNED" || j.state === "SEALED")) return false;
      const nowPeer = now.filter(j => j.own_copy === 0 && copyDecidesRow(j));
      const nowLanded = nowPeer.some(j => j.state === "DEPOSITED");
      const nowAwaiting = nowPeer.filter(j => j.state === "AWAITING_DOOR").length;
      // A copy that landed since the read is said "sent" by the next turn of the run, not here.
      if (nowLanded && !this.sentHeard.has(row.outbox_id)) return false;
      const unheard = !heard && !this.sentHeard.has(row.outbox_id);
      if (unheard && nowAwaiting > 0) {
        // No peer copy landed and the rest wait for a door: the row lets go of the chat's outbox,
        // the message stays PENDING until one lands (revived by `doorsChanged`) or they expire.
        logger.info("delivery.group_row_awaits_door", {
          op: row.op,
          awaiting: nowAwaiting,
          peers: nowPeer.length,
        });
      }
      // Here unheard with nothing waiting only with no peer copy at all (a group of one): sent.
      if (unheard && nowAwaiting === 0) {
        await plannerOf(row.op).onPeerJobsSettled(row, "sent", tx);
      }
      await this.deps.outbox.markSynced(row.outbox_id, tx);
      // A job waiting for a door outlives the row: it is all that is left of the act.
      if (!now.some(j => j.state === "AWAITING_DOOR"))
        await this.deps.jobs.deleteOfOutbox(tx, row.outbox_id);
      return true;
    });
    if (!settled) logger.info("delivery.group_row_woken_while_settling", { op: row.op });
    return settled;
  }

  /**
   * One round of a group row's due jobs: each ACCOUNT's jobs together on its one
   * door socket, the accounts in parallel up to `GROUP_FANOUT.jobsInFlight`. A failed account is its jobs' own attempt, never the round's.
   */
  private async stepAccounts(
    row: OutboxRow,
    due: readonly DepositJobRow[],
    event: DeliveryEvent,
  ): Promise<void> {
    const byAccount = new Map<string, DepositJobRow[]>();
    for (const j of due) {
      const key = `${j.own_copy}:${j.recipient_user_id}`;
      const list = byAccount.get(key);
      if (list) list.push(j);
      else byAccount.set(key, [j]);
    }
    const queue = [...byAccount.values()];
    let failure: unknown = null;
    const worker = async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        for (const job of next) {
          if (this.stopped || failure !== null) return;
          try {
            await this.step(row, job, event);
          } catch (err) {
            // A fault of this build or the database ends the round, said once.
            failure ??= err;
            return;
          }
        }
      }
    };
    const workers = Math.min(GROUP_FANOUT.jobsInFlight, queue.length);
    await Promise.all(Array.from({ length: workers }, worker));
    if (failure !== null) throw failure;
  }

  /**
   * A member with no device list and no door when the row was planned,
   * or a contact with no door open whose hand-over is awaited (`AWAITS_HANDOVER`),
   * has one placeholder job. With its door now open the devices are read and the
   * placeholder becomes their jobs, in the placeholder's own slot.
   */
  private async expandUnreached(
    job: DepositJobRow,
    event: DeliveryEvent,
    only: PlannedOnRow["to_device"],
    behind = false,
  ): Promise<void> {
    // A group member's placeholder reads on the group lane; a contact's (a pairwise copy that
    // waited for its hand-over) on the DM's, and only the device a single-device row names. The
    // read is the plan's own (`devicesToPlan`): a door answered DOOR_CLOSED is marked closed and
    // the next asked, ACCOUNT_VANISHED is judged by its proof, and a pairwise read takes a turn.
    // MUTATION: `devicesOf` read directly — a DOOR_CLOSED or ACCOUNT_VANISHED fails the row on
    //   every pass, and a burst of placeholders reads every list at once.
    const fanout = isGroupFanout(event.type);
    const own = job.own_copy === 1;
    const viaDoor = new Map<string, boolean>();
    const read = (turn?: HeldTurn) =>
      this.devicesToPlan(
        job.recipient_user_id,
        own,
        event.type,
        viaDoor,
        fanout ? "group" : undefined,
        turn,
        job.outbox_id,
        behind,
      );
    let devices: Awaited<ReturnType<typeof read>>;
    try {
      devices = fanout
        ? await read()
        : await this.pairwiseTurns.run(turn => read(turn), { behind });
    } catch (err) {
      if (!own || !isWaitingFailure(err)) throw err;
      // The own list still unreadable: this own copy waits its backoff, the peers' run on. An own
      // copy apart from its row spends no attempt on it (the connection's, not the copy's).
      // MUTATION: rethrown — the run ends at the own copy and the peers' copies wait with it.
      logger.warn("delivery.own_list_unread", {
        type: event.type,
        error: err instanceof Error ? err.name : typeof err,
        ...(err instanceof DoorSocketError ? { failure: err.failure } : {}),
      });
      const later = this.now() + this.backoffFor(job.attempts + 1);
      if (behind) await this.deps.jobs.deferTo(job.job_id, later);
      else await this.deps.jobs.recordAttempt(job.job_id, later);
      return;
    }
    if (devices === VANISHED_AT_PLAN) {
      await this.deps.jobs.markRefused(job.job_id, "account-vanished");
      return;
    }
    if (devices === null) {
      // A close with no contact door left to the peer (`closeNeedsContactDoor`).
      await this.deps.jobs.markRefused(job.job_id, "no-contact-door");
      return;
    }
    if (devices === AWAITS_HANDOVER || viaDoor.get(job.recipient_user_id) === false) {
      if (devices !== AWAITS_HANDOVER && !fanout && !own) {
        // A pairwise peer with no door and no hand-over to come: refused as the plan would.
        await this.deps.jobs.markRefused(job.job_id, ROW_REFUSAL_NO_DOOR);
        return;
      }
      // Every door that was open closed under the read: it waits for the next one again.
      await this.awaitDoor(job, event);
      return;
    }
    const selfDevice = own ? await this.deps.selfDeviceId() : null;
    const real = devices.filter(
      (d): d is Extract<DeliveryDevice, { mailboxId: string }> =>
        !("notPublished" in d) &&
        d.deviceId !== selfDevice &&
        (only === null || d.deviceId === only.device_id),
    );
    const payload = await this.copyPayloadOf(event.type, async () => event);
    await this.deps.db.runInTransaction(async tx => {
      await tx.execute(`DELETE FROM deposit_jobs WHERE job_id = ?`, [job.job_id]);
      const expanded: NewDepositJob[] = real.map(d => ({
        jobId: newJobId(),
        outboxId: job.outbox_id,
        recipientUserId: job.recipient_user_id,
        recipientDevice: d.deviceId,
        mailboxId: d.mailboxId,
        ownCopy: own,
        notBeforeMs: job.not_before_ms,
      }));
      await this.deps.jobs.insertPlanned(tx, expanded);
      // The held copy's devices that its sender chain cannot reach below its number (a door that
      // came after the send, the key re-handed at the chain's current position): owed its key in
      // this transaction, so the copy opens with no want.
      if (payload) await this.oweCopyKeys(tx, payload, expanded);
      // This account's own copy of an act with nobody else on the own list (a sibling removed
      // since the plan): nothing is owed, as a plan that read that list would have planned
      // nothing for it. One for ONE own device is owed like a peer's (below).
      // MUTATION: a refused job kept — every send of a phone alone on its list leaves one.
      if (real.length === 0 && own && only === null) return;
      if (real.length === 0) {
        // Nothing of this member can be reached: one refused job keeps the fact.
        await this.deps.jobs.insertPlanned(tx, [
          {
            jobId: newJobId(),
            outboxId: job.outbox_id,
            recipientUserId: job.recipient_user_id,
            recipientDevice: "none",
            mailboxId: "",
            ownCopy: own,
            notBeforeMs: job.not_before_ms,
          },
        ]);
      }
    });
    if (real.length === 0) {
      const left = (await this.deps.jobs.ofOutbox(job.outbox_id, "fresh")).find(
        j => j.recipient_user_id === job.recipient_user_id && j.recipient_device === "none",
      );
      if (left) await this.deps.jobs.markRefused(left.job_id, "no-device");
    }
  }

  /**
   * Refused for good: the row FAILED terminal, the planner told, and what the message's upload
   * job claimed released, in one transaction.
   */
  private async refuseRow(row: OutboxRow, reason: string): Promise<void> {
    await this.deps.db.runInTransaction(tx => this.refuseRowIn(row, reason, tx));
  }

  private async refuseRowIn(row: OutboxRow, reason: string, tx: Tx): Promise<void> {
    logger.warn("delivery.row_refused", { outbox_id: row.outbox_id, op: row.op, reason });
    await plannerOf(row.op).onPeerJobsSettled(row, "refused", tx, reason);
    await this.releaseFilesOfRefusedSend(row, tx);
    // The jobs first: a row settled with a job open (an own copy) keeps its body.
    // MUTATION: after `markFailed` — a refused message keeps its text on the row for its week.
    await this.deps.jobs.deleteOfOutbox(tx, row.outbox_id);
    await this.deps.outbox.markFailed(row.outbox_id, reason, tx);
  }

  /**
   * A message's send that ends for good without having reached anyone it was for: the files its
   * upload job stored and claimed would stay held for the tier's retention with nothing naming
   * them (they used to be claimed only after the send). Released by the one rule for a
   * file message that ends unsent; a send that is not its job's child releases nothing.
   * MUTATION: not called — a photo refused by every peer keeps its files claimed for months.
   */
  private async releaseFilesOfRefusedSend(row: OutboxRow, tx: Tx): Promise<void> {
    if (!isMessageSendOp(row.op)) return;
    await releaseUnsentFilesOf({ send: row }, tx, this.deps.outbox);
  }

  /**
   * Out of attempts (or a month without a door): PARKED, sent again by the next
   * boot with its jobs. The planner hears "parked" only while the peer jobs are
   * still open — an act already heard as sent is not taken back.
   */
  private async parkRow(
    row: OutboxRow,
    outcome: PeerJobsOutcome | null,
    why: string,
  ): Promise<void> {
    logger.warn("delivery.row_parked", { outbox_id: row.outbox_id, op: row.op, why });
    await this.deps.db.runInTransaction(async tx => {
      if (outcome) await plannerOf(row.op).onPeerJobsSettled(row, outcome, tx);
      await this.deps.outbox.markParked(row.outbox_id, why, tx);
    });
  }

  // ── One job ───────────────────────────────────────────────────────────────

  private isDue(job: DepositJobRow, now: number, fanout = false): boolean {
    if (job.state !== "PLANNED" && job.state !== "SEALED") return false;
    // A group row goes on past one member's exhausted job (the others are due):
    // that job waits for the park decision, never for another attempt now.
    if (fanout && job.attempts >= this.deps.maxAttempts) return false;
    return now >= Math.max(job.not_before_ms, job.next_attempt_ms ?? 0);
  }

  /** The earliest time a job can do something, or null when all wait for a door or are answered. */
  private nextDueMs(jobs: readonly DepositJobRow[], fanout = false): number | null {
    let next: number | null = null;
    for (const j of jobs) {
      if (j.state !== "PLANNED" && j.state !== "SEALED") continue;
      if (fanout && j.attempts >= this.deps.maxAttempts) continue;
      const at = Math.max(j.not_before_ms, j.next_attempt_ms ?? 0);
      if (next === null || at < next) next = at;
    }
    return next;
  }

  /**
   * One copy's step. `behind`: an own copy apart from its row, stepped by the own-copy runner —
   * its turns and door requests come after the person's (`Turns`, `background`).
   */
  private async step(
    row: OutboxRow,
    job: DepositJobRow,
    event: DeliveryEvent,
    behind = false,
  ): Promise<void> {
    // A member-only copy (content, sender keys) to someone no longer a member of the
    // group is refused before anything is sealed or sent for it. The jobs were planned once.
    // MUTATION: not asked — a copy to a member who left is sealed and sent.
    if (await this.refusedNotMember(job, event.type)) return;
    let door = await this.doorFor(job, event.type);
    if (job.recipient_device === UNREACHED_DEVICE) {
      if (!door) {
        await this.awaitDoor(job, event);
        return;
      }
      await this.expandUnreached(job, event, plannedOf(row)?.to_device ?? null, behind);
      return;
    }
    if (await this.refuseUndeliverableClose(job, event, door)) return;
    if (!door) {
      await this.awaitDoor(job, event);
      return;
    }
    let current = job;
    // The door a hand-over hands, read from the row once: its seal judges its proof by it.
    const handover = job.own_copy === 0 ? handoverOf(row) : null;
    // A closed door moves to the next one; a door that comes back closed again
    // is a door keeper that did not record the close, which nothing here can heal.
    // The door's keys (the seal's read) can be answered DOOR_CLOSED as well as
    // the deposit: it is the same fact.
    const triedDoors = new Set<string>();
    // A pairwise seal and deposit each take a turn (`PAIRWISE_STEPS_IN_FLIGHT`); a group's are
    // bounded by its fan-out. The turn is taken here, not around the wait for the slot.
    // MUTATION: no turn — a burst seals and deposits every row at once.
    // The turn is handed to the step's door requests, which give it back while they wait for
    // an upgrade (`HeldTurn.aside`).
    // MUTATION: `behind` not asked — four own copies take every turn and the person's waits.
    const turn = <T>(work: (held?: HeldTurn) => Promise<T>): Promise<T> =>
      isGroupFanout(event.type) ? work() : this.pairwiseTurns.run(held => work(held), { behind });
    // What a step took, apart from its wait for a turn: two facts, two numbers.
    let stepAt = 0;
    const timed = <T>(work: (held?: HeldTurn) => Promise<T>) =>
      turn(held => {
        stepAt = this.now();
        return work(held);
      });
    const interactive = !behind && doorClassOf(event.type) === "interactive";
    for (;;) {
      triedDoors.add(door.doorId);
      let closed = false;
      const at = door;
      // The person's copy is about to queue behind this device's earlier seals: their door is
      // held as the person's until it is deposited, so a background seal ahead of it that waits
      // for the same door's upgrade is opened in the person's place (and uses the socket at once).
      // MUTATION: not raised — the person's message waits the background queue behind it.
      const release = interactive ? this.deps.pool.raise?.(at) : undefined;
      try {
        if (current.state === "PLANNED" || this.isStale(current)) {
          const askedAt = this.now();
          const toSeal = current;
          // ONE SESSION STEP PER DEVICE AT A TIME, from its load to its raise (seen in device
          // logs): two seals of one device's session in one shared write turn left the row two
          // sends past an anchor that moves only after the commit — the third seal refused ("has
          // sent 7 messages but the anchor stands at 5"), and a kill before the raises a session
          // refused for good. Two lanes, in this order:
          //   - this scheduler's per-device queue, BEFORE the turn slot: a burst's copies wait for
          //     each other holding no slot, and each decides its prekey claim and its unanswered
          //     session on what the previous one committed;
          //   - the shared session lane, INSIDE the slot and around the seal alone: another path's
          //     send to the device (a confirm, a profile mail, a call frame) waits for this seal and
          //     its raise, never for the slot queue. Its holders outside this scheduler take no slot,
          //     and only one seal of this scheduler per device is past the queue, so a slot holder
          //     waiting on it waits for a step that is running.
          // A group content copy steps no session: neither lane (its seals still share turns).
          // MUTATION: no lane — a burst of first sends to one device has its third seal refused.
          // MUTATION: the device queue inside `timed` — a burst to one device holds every turn slot.
          // MUTATION: the shared lane outside `timed` — a confirm to the device waits for a slot.
          const sealNow = (held?: HeldTurn) =>
            this.sealJob(toSeal, event, at, handover, held, behind);
          const sealed = isWrapped(event.type)
            ? await timed(sealNow)
            : await this.deviceSeals.run(
                [`${toSeal.recipient_user_id}\u0000${toSeal.recipient_device}`],
                () =>
                  timed(held =>
                    inSessionSendLane(
                      this.deps.selfUserId,
                      toSeal.recipient_user_id,
                      toSeal.recipient_device,
                      () => sealNow(held),
                    ),
                  ),
              );
          // The seal reads the door's keys over its own socket (opened here when it is
          // the first use) unless the plan's read stands for them: the part of a
          // delivery before its deposit. `turn_wait_ms`: its wait for a turn.
          logger.info("delivery.sealed", {
            type: event.type,
            ...whoseCopy(toSeal),
            seal_ms: this.now() - stepAt,
            turn_wait_ms: stepAt - askedAt,
          });
          if (!sealed) return;
          if (sealed === DOOR_CLOSED) closed = true;
          else current = sealed;
        }
        if (!closed) {
          const toDeposit = current;
          closed =
            (await turn(held => this.deposit(toDeposit, at, event, held, behind))) ===
            "door-closed";
        }
        if (!closed) return;
      } finally {
        release?.();
      }
      const shut = door;
      await this.deps.db.runInTransaction(tx =>
        this.deps.doors.markClosed(current.recipient_user_id, shut.doorId, tx),
      );
      if (current.own_copy === 1) await this.deps.doors.replenishOwnDoors();
      const next = await this.doorFor(current, event.type);
      if (await this.refuseUndeliverableClose(current, event, next)) return;
      if (!next) {
        await this.awaitDoor(current, event);
        return;
      }
      if (triedDoors.has(next.doorId)) {
        throw new Error(`delivery: door ${next.doorId} was closed and handed out again`);
      }
      door = next;
    }
  }

  /**
   * No open door for the copy: it waits (AWAITING_DOOR), spending no attempt. The door
   * is read again AFTER the wait is written: a hand-over that committed between the read that
   * found none and this write woke nothing (`wakeAwaiting` found the job PLANNED), so the job
   * would wait for a door it already has. Read through the write connection (`openDoorFor`), the
   * second read sees every hand-over committed before it; one committed after it finds the job
   * AWAITING_DOOR and wakes it.
   * MUTATION: no second read — a door handed over between the read and the write leaves the
   *   copy waiting until some later hand-over.
   */
  private async awaitDoor(job: DepositJobRow, event: DeliveryEvent): Promise<void> {
    if (await this.scannedRequestGone(job, event)) return;
    await this.deps.jobs.markAwaitingDoor(job.job_id, this.now());
    if (await this.doorFor(job, event.type)) {
      logger.info("delivery.door_arrived_while_marking", { job_id: job.job_id });
      await this.deps.jobs.wakeJob(job.job_id);
      return;
    }
    // An own copy with no own door standing waits for one by name: the plan no longer reads the
    // own doors, so this is where the wait is first known.
    if (job.own_copy === 1) logger.info("delivery.own_copy_awaits_door", { type: event.type });
    this.groupCopyWaits(job, event);
  }

  /**
   * A request asked through a friend code we scanned, whose code's door closed or ran out before
   * any copy reached a mailbox, waits for no door: none can come (the showing phone never got it,
   * and a scanned request is never asked again elsewhere). Its peer copies are refused `no-door`,
   * so the row settles refused and the scanning screen says so, instead of waiting a month. A
   * request one copy of which landed keeps waiting: its accept brings the doors.
   * MUTATION: not asked — the scanner spins for a month.
   * MUTATION: asked whatever landed — a delivered request is closed under an accept on its way.
   */
  private async scannedRequestGone(job: DepositJobRow, event: DeliveryEvent): Promise<boolean> {
    if (event.type !== "dm.request" || job.own_copy === 1) return false;
    if (!(await this.deps.doors.requestDoorGone(job.recipient_user_id))) return false;
    if (await this.peerCopyLanded(job.outbox_id)) return false;
    const peer = (await this.deps.jobs.ofOutbox(job.outbox_id, "fresh")).filter(
      j => j.own_copy === 0,
    );
    logger.info("delivery.scanned_request_door_gone", {});
    // This copy, and the ones that wait for a door; a sibling still on its way is its own step's
    // to judge (it lands, and the row waits for the accept; or it meets the same rule).
    for (const j of peer) {
      if (j.job_id === job.job_id || j.state === "AWAITING_DOOR") {
        await this.deps.jobs.markRefused(j.job_id, ROW_REFUSAL_NO_DOOR);
      }
    }
    return true;
  }

  /** Whether a copy of `outboxId` to its peer reached a mailbox. */
  private async peerCopyLanded(outboxId: string): Promise<boolean> {
    const jobs = await this.deps.jobs.ofOutbox(outboxId, "fresh");
    return jobs.some(j => j.own_copy === 0 && j.state === "DEPOSITED");
  }

  /**
   * A co-member's copy of a private group's act waits for a door: the group log is asked to
   * reach that co-member (its box for this account holds the door), once per account and row
   * run, never per device copy and never again until the copy goes to wait again (a new linked iPhone's copies waited for a door nothing went to fetch, and the box was
   * read only at the phone's next boot).
   * MUTATION: not told — the copy waits for the next boot or daily read of the group.
   */
  private groupCopyWaits(job: DepositJobRow, event: DeliveryEvent): void {
    // Any kind: a hand-over over a door the peer's revoked device issued answers
    // DOOR_CLOSED and waits like a group copy, and only the group's box can bring the next door.
    // MUTATION: group acts alone — a co-member's hand-over waits on a dead door for good.
    if (job.own_copy === 1) return;
    const key = `${job.outbox_id}\u0000${job.recipient_user_id}`;
    if (this.awaitTold.has(key)) return;
    this.awaitTold.add(key);
    // What this does is hand the account to the group log, which re-reads the boxes this device
    // already holds for it: nobody is asked over the network (the old `asked: true` said so).
    // MUTATION: `asked` again — a log that reads as a request sent when only local boxes were read.
    logger.info("delivery.peer_copy_awaits_door", {
      type: event.type,
      held_boxes_reread: this.deps.peerCopyAwaitsDoor !== undefined,
    });
    this.deps.peerCopyAwaitsDoor?.(job.recipient_user_id);
  }

  /** The `askForWaitingPeers` run in progress: one at a time, a second call joins it. */
  private askingPeers: Promise<number> | null = null;

  /**
   * At a reconnect or a return to the foreground: every account a copy still waits a door for is
   * asked of the group log once more (`peerCopyAwaitsDoor`). A fact, not a timer: a copy that
   * went to wait before a restart, or after its follow-ups were spent, is asked again only here.
   * Single-flight. Returns the accounts asked for.
   * MUTATION: not asked — a copy waiting since before a restart is never reached again.
   */
  askForWaitingPeers(reason: string): Promise<number> {
    if (this.askingPeers) return this.askingPeers;
    const run = async (): Promise<number> => {
      try {
        const ask = this.deps.peerCopyAwaitsDoor;
        if (!ask) return 0;
        const peers = await this.deps.jobs.awaitingPeers();
        for (const p of peers) ask(p);
        logger.info("delivery.awaiting_peers_asked", { reason, peers: peers.length });
        return peers.length;
      } finally {
        this.askingPeers = null;
      }
    };
    this.askingPeers = run();
    return this.askingPeers;
  }

  /**
   * What a copy tells its device. Read at the seal (inside it) and again at
   * every send of it (the `urgent` bit beside it), from the row's event and the
   * job's recipient: both are on the rows for the copy's whole life, so a copy
   * sealed before a restart is sent with the bit it was sealed with.
   */
  private tellFor(job: DepositJobRow, event: DeliveryEvent): DepositTell {
    return tellOf(event, job.recipient_user_id === this.deps.selfUserId, job.recipient_user_id);
  }

  /**
   * A `dm.close` to the peer with no contact door left: it ends as
   * refused by name, the row finishing like any refused act. It never waits for
   * a door (the peer already closed, or revoked ours, so none comes) and never
   * goes through their intro door, where it would be a 0x05 handshake the
   * receiver refuses as misplaced (`requireDepositPlacement`). The local erase
   * was done with the tap. True: the job is refused and the step ends. A cancel of
   * our own unanswered request never meets this: it travels as `dm.cancel` through
   * the door the request used.
   */
  private async refuseUndeliverableClose(
    job: DepositJobRow,
    event: DeliveryEvent,
    door: HeldDoor | null,
  ): Promise<boolean> {
    if (job.own_copy === 1 || !closeNeedsContactDoor(event.type, door)) return false;
    logger.info("delivery.close_undeliverable", { job_id: job.job_id });
    await this.deps.jobs.markRefused(job.job_id, "no-contact-door");
    return true;
  }

  private doorFor(job: DepositJobRow, type: DeliveryEventType): Promise<HeldDoor | null> {
    return job.own_copy === 1
      ? this.deps.doors.ownDoor()
      : this.peerDoorFor(job.recipient_user_id, type);
  }

  /** The peer's door a pairwise copy of `type` may go through: `pairwiseDoorFor`, the one rule. */
  private async peerDoorFor(userId: string, type: string): Promise<HeldDoor | null> {
    const { door, introDoorRefused } = await pairwiseDoorFor(this.deps.doors, userId, type);
    if (introDoorRefused) logger.info("delivery.intro_door_not_for_event", { type });
    return door;
  }

  private isStale(job: DepositJobRow): boolean {
    return (
      job.state === "SEALED" &&
      job.sealed_at_ms !== null &&
      this.now() > job.sealed_at_ms + ACCEPT_WINDOW_MS - RESEAL_MARGIN_MS
    );
  }

  /**
   * Seal the copy now (or again, under a new id, when its window has passed).
   * Answers the job as it stands sealed, or null when the seal was refused or
   * must wait.
   */
  private async sealJob(
    job: DepositJobRow,
    event: DeliveryEvent,
    door: HeldDoor,
    handover: HandoverOnRow | null,
    turn?: HeldTurn,
    behind = false,
  ): Promise<DepositJobRow | typeof DOOR_CLOSED | null> {
    // A pairwise seal is on its way to the write batch from here (its target is read first): the
    // turns that begin meanwhile hold the wrap key, so it joins whichever is running and opens its
    // session with that key. A group copy steps no session.
    // MUTATION: not said — a seal queued during a key-less turn reads the Keychain inside it.
    const coming = isWrapped(event.type) ? null : this.writes.sealComing();
    try {
      return await this.sealSteps(job, event, door, handover, turn, behind);
    } finally {
      coming?.();
    }
  }

  private async sealSteps(
    job: DepositJobRow,
    event: DeliveryEvent,
    door: HeldDoor,
    handover: HandoverOnRow | null,
    turn?: HeldTurn,
    behind = false,
  ): Promise<DepositJobRow | typeof DOOR_CLOSED | null> {
    const reseal = job.state === "SEALED";
    const jobId = reseal ? newJobId() : job.job_id;
    let after: DepositJobRow | null = null;
    try {
      const wrapped = isWrapped(event.type);
      // THE STATED DOOR, AT THE SEAL: decided here, from the record as
      // it stands, never at the enqueue — a renewal queued while a door covered is sealed after
      // it ran out, and a door on record the peer never named is no road. Judged BEFORE the door's
      // kind: a hand-over through an intro door whose own door ran out is refused as
      // through a contact door. Through a stranger's door the rest is a first contact already
      // (0x05, its reply door the road): no proof is asked there.
      let proofRequired = false;
      if (handover !== null) {
        const handed = handover.kind === "door" ? handover : null;
        // ITS DOOR STILL STANDS: a door revoked since the enqueue (a rotation, a
        // removal, the cap's eviction) is on the record no more, or of an older generation.
        // Settled by name, nothing sealed: a proof would name a closed door, a plain copy would
        // hand the peer a dead one, and whatever revoked it handed the next. No back-off, and no
        // "landed" (`handoverRefused` / `handoverLanded` read the name).
        // MUTATION: sealed — a forced proof naming a closed door, refused by the peer, and the
        //   refusal's back-off reset by a "landed" that never was.
        if (
          handed !== null &&
          !(await this.deps.doors.handedDoorStands(job.recipient_user_id, handed.doorId))
        ) {
          logger.info("delivery.handover_door_revoked", { job_id: job.job_id, reseal });
          await this.deps.jobs.markRefused(job.job_id, HANDOVER_DOOR_REVOKED);
          return null;
        }
        const need = handoverProofNeed({
          handed,
          stated: await this.deps.doors.statedDoorsFor(job.recipient_user_id),
          nowMin: Math.floor(this.now() / 60_000),
          marginMin: STATED_DOOR_MARGIN_MS / 60_000,
        });
        // The door it hands has run out: the peer could not read our roster through it, nor
        // deposit by it. Refused for good (its door taken back, `handoverRefused`); the door pass
        // hands a live one.
        // MUTATION: sealed — a proof naming a dead door, refused by the peer for good.
        if (need === "door-expired") {
          logger.info("delivery.handover_door_expired", { job_id: job.job_id });
          await this.deps.jobs.markRefused(job.job_id, HANDOVER_DOOR_EXPIRED);
          return null;
        }
        // The peer named the very door this hands: it holds it (a reseal after a lost answer).
        // The copy is settled as landed — the hand-over's effect is in the peer's hands — and said
        // by name, never dropped in silence; nothing is sealed or sent, no session moves.
        // MUTATION: sealed again — a second session and a one-time prekey for a door already held.
        if (need === "already-held") {
          logger.info("delivery.handover_already_held", { job_id: job.job_id, reseal });
          await this.deps.jobs.markDeposited(job.job_id);
          return null;
        }
        if (door.handshake === null) {
          // MUTATION: a statement forced like a door — it proves by no door, and a session is
          //   started for a word the next hand-over carries anyway.
          if (need === "statement-uncovered") {
            logger.info("delivery.seal_refused", {
              job_id: job.job_id,
              reason: STATEMENT_UNCOVERED,
            });
            await this.deps.jobs.markRefused(job.job_id, STATEMENT_UNCOVERED);
            return null;
          }
          proofRequired = need === "proof-required";
        }
      }
      // A required proof rides a handshake: the session this device started and the peer has not
      // answered (its handshake carried again, no prekey), else a new one. A reseal of a forced
      // hand-over finds the first seal's session unanswered and starts none.
      // THE PREKEY BOUND, BY FACTS: a hand-over spends at most one of the device's one-time
      // prekeys per session the peer has ANSWERED — while a forced session is unanswered every
      // reseal and retry rides it (a retry deposits the bytes already sealed) — and only a FORCED
      // hand-over starts one: one whose stated door no longer covers `STATED_DOOR_MARGIN_MS`. In
      // the steady state an on-time renewal finds ≥ 23 h on the stated door and seals plain
      // (`handoverPass` renews once per door epoch per contact); a forced one comes once per
      // lapsed coverage after a plain seal (the peer away past its door), never while the
      // contact's last hand-over awaits its seal, never twice within the rotation interval
      // (`ROTATION_MIN_INTERVAL_MS`, a refusal included), once per peer roster head
      // (`rehandAfterRevocation`), once per own-device removal, and for co-members at most
      // `FORCED_CO_MEMBER_HANDOVERS` an hour (`handoverPass`, 6f). A statement never
      // forces one (`statement-uncovered`).
      // The handshake's own replacement of an unanswered session (30 days, or a new signed prekey
      // served) claims none here, and an exhausted one-time pool still seals (spec only).
      // MUTATION: `newSession = proofRequired` — every reseal replaces the forced session and
      //   spends another one-time prekey while the first waits for its answer.
      const resumes =
        proofRequired &&
        (await this.deps.sealer.holdsUnansweredSession(
          job.recipient_user_id,
          job.recipient_device,
        ));
      const newSession = proofRequired && !resumes;
      if (proofRequired) {
        logger.info("delivery.handover_proof", { job_id: job.job_id, new_session: newSession });
      }
      // EVERY LOCAL PRECONDITION BEFORE THE PREKEY CLAIM: the seal context, the proof
      // and whether it fits are read first, so a seal that cannot go spends none of the peer's
      // one-time prekeys (`targetOf` with `claim` takes one).
      // MUTATION: read after `targetOf` — a proof that does not fit costs a prekey per attempt.
      const self = await this.deps.selfSealContext();
      if (
        proofRequired &&
        !handedDoorProofFits(
          this.deps.selfUserId,
          await this.deps.selfDeviceId(),
          (handover as { token: string }).token,
        )
      ) {
        // An invariant breach, not a refusal of the peer's: the deposit's classes are
        // sized for the longest door token beside the largest envelope (`dm-control-bounds`), so
        // this cannot happen while the sizes hold. Said at error with the sizes; the hand-over is
        // refused and the next waits an epoch (`refusalWaitMs`).
        // MUTATION: a warning — the size arithmetic broken, and a contact handed nothing for good,
        //   in silence.
        logger.error(
          "delivery.roster_proof_unfit",
          new Error("a handed door's proof does not fit the deposit's classes"),
          {
            job_id: job.job_id,
            token_chars: (handover as { token: string }).token.length,
            sender_user_chars: this.deps.selfUserId.length,
            sender_device_chars: (await this.deps.selfDeviceId()).length,
          },
        );
        await this.deps.jobs.markRefused(job.job_id, ROSTER_PROOF_UNFIT);
        return null;
      }
      // A group copy opens no pairwise session: it claims no one-time prekey,
      // and its reads go through the group lane's sockets. A pairwise copy
      // claims one only when its seal starts a session.
      const claim = isGroupFanout(event.type)
        ? !wrapped &&
          (await this.deps.sealer.needsOneTimePrekey(
            job.recipient_user_id,
            job.recipient_device,
            false,
          ))
        : await this.deps.sealer.needsOneTimePrekey(
            job.recipient_user_id,
            job.recipient_device,
            door.handshake !== null || newSession,
          );
      // A seal that starts a session with a peer through a contact door carries this account's
      // roster proof: read here, outside the transaction (it may read our own chain).
      // MUTATION: never asked — a full recovery's hand-over names a device its contacts cannot
      //   judge, and they can never be reached again.
      // A required proof is the hand-over's own door, whatever floor the peer last said.
      // MUTATION: the floor's proof alone — null once the peer holds our head, and the forced
      //   handshake goes as a bare 0x04 the peer cannot judge.
      const rosterProof = proofRequired
        ? handedDoorProof(
            await this.deps.sealer.rosterProofFor(job.recipient_user_id),
            (handover as { token: string }).token,
            self.ownRosterVersion,
          )
        : claim && door.handshake === null && job.own_copy === 0
          ? await this.deps.sealer.rosterProofFor(job.recipient_user_id)
          : null;
      // The device as `door.keys` serves it now (its keys, its mailbox, a
      // prekey), read just before the seal: the network outside the transaction.
      const target = await this.deps.targets.targetOf(
        job.recipient_user_id,
        job.recipient_device,
        door,
        { claim, ...askOf(event.type, turn, behind) },
      );
      if ("notPublished" in target) {
        logger.info("delivery.device_unpublished", {
          job_id: job.job_id,
          reason: target.notPublished,
        });
        await this.deps.jobs.markRefused(job.job_id, "device-left");
        return null;
      }
      // The seal's writes in a shared turn: its own SAVEPOINT, answered after the
      // COMMIT, with the job as it stands sealed read back in it — one row by its id, never the
      // row's every job (the quadratic re-read of a group send).
      // MUTATION: a transaction of its own — a rotation's seals queue one turn each again.
      // A turn that failed for a reason of its own (`WriteTurnFailedError`: a COMMIT refused, the
      // lane's bound, another write's SAVEPOINT the database dropped) kept nothing of this seal and
      // judged nothing of it: the seal runs again on the target already read — no second prekey
      // claim, no attempt spent — and past `SEAL_BATCH.turnRetries` the row waits it out
      // (`isWaitingFailure`), still spending no attempt.
      // MUTATION: charged to the copy — one refused COMMIT spends an attempt of every seal in it.
      const sealIn = async (tx: Tx, held?: HeldWrapKey) => {
        // A group content copy is the chain's ONE payload wrapped for this device: no session steps, nothing to raise, never a second chain step.
        const sealed = wrapped
          ? await this.wrapGroup(tx, event, target, self, job)
          : await this.deps.sealer.sealDepositFor(
              tx,
              event.body,
              target,
              self,
              {
                // MUTATION: a fixed tell — every control rings an iPhone, or no message does.
                tell: this.tellFor(job, event),
                ...(rosterProof ? { rosterProof } : {}),
                ...(proofRequired ? { proofRequired: true as const } : {}),
                ...(newSession ? { newSession: true as const } : {}),
                ...(door.handshake
                  ? {
                      firstContact: {
                        replyDoorToken: door.handshake.replyDoorToken,
                        replyDoorId: door.handshake.replyDoorId,
                        replyDoorExpiresAtMin: door.handshake.replyDoorExpiresAtMin,
                      },
                    }
                  : {}),
              },
              held,
            );
        // A message version records the device it was sealed to and the session: a retry is answered only to a device it was addressed to.
        const version = addressedVersionOf(event);
        if (version) {
          await this.deps.addressed.record(
            version.messageId,
            version.versionId,
            [{ deviceId: target.deviceId, sessionId: sealed.sessionId || null }],
            tx,
          );
        }
        // A stranger's door takes a first contact (0x05) and nothing else; a
        // contact's door never one. The sealer chose; this holds it.
        if ((sealed.kind === DEPOSIT_KIND.INTRO_HANDSHAKE) !== (door.handshake !== null)) {
          throw new Error(
            `delivery: sealed kind 0x${sealed.kind.toString(16)} for a ${door.handshake ? "stranger's" : "contact's"} door`,
          );
        }
        // A hand-over's seal says how on the record, in the seal's transaction:
        // `proofed` with its own proof, or through a stranger's door (a first contact, its reply
        // door the road: the peer opens it holding no door of ours); else `plain`. Until then the
        // entry awaits its seal and the pass hands the contact nothing more; a lapsed coverage
        // renews only after a PLAIN seal.
        // MUTATION: not recorded — the pass cannot tell a hand-over on its way from one sealed, and
        //   hands a door every hour to a peer that cannot be reached.
        if (handover !== null && handover.kind === "door") {
          await this.deps.doors.markHandedSealed(
            job.recipient_user_id,
            handover.doorId,
            proofRequired || door.handshake !== null ? "proofed" : "plain",
            tx,
          );
        }
        const blob = toBase64(sealed.blob);
        if (reseal) {
          await this.deps.jobs.replaceSealed(
            tx,
            job.job_id,
            {
              jobId,
              outboxId: job.outbox_id,
              recipientUserId: job.recipient_user_id,
              recipientDevice: job.recipient_device,
              mailboxId: target.mailboxId,
              ownCopy: job.own_copy === 1,
              notBeforeMs: job.not_before_ms,
            },
            blob,
            self.serverNowMs,
          );
        } else {
          const written = await this.deps.jobs.markSealed(
            tx,
            jobId,
            blob,
            self.serverNowMs,
            target.mailboxId,
          );
          if (written !== 1) {
            // Thrown inside the seal's savepoint: the session step rolls back with it.
            throw new Error(`delivery: job ${jobId} was not PLANNED when its seal committed`);
          }
        }
        return {
          raiseAnchor: sealed.raiseAnchor,
          sealedRow: await this.deps.jobs.byId(jobId, tx),
        };
      };
      let turnFailures = 0;
      let outcome: Awaited<ReturnType<typeof sealIn>>;
      for (;;) {
        try {
          // A pairwise seal steps a session: its turn holds the wrap key. A group copy steps none.
          outcome = await this.writes.run(sealIn, { wrapKey: !wrapped });
          break;
        } catch (err) {
          if (!(err instanceof WriteTurnFailedError) || ++turnFailures > SEAL_BATCH.turnRetries) {
            throw err;
          }
          logger.warn("delivery.seal_turn_failed", { job_id: job.job_id, retry: turnFailures });
        }
      }
      const { raiseAnchor, sealedRow } = outcome;
      // The anchor raise the session step owes runs AFTER the commit: a
      // raise for a step that rolled back would claim a session never kept.
      // The caller holds this device's send lane (`run`): no other step of its session starts
      // before this raise has landed.
      await raiseAnchor();
      after = sealedRow;
    } catch (err) {
      // Neither is the copy's attempt: a transport with nothing behind it, and a first contact's
      // intro token the wallet has none of until it may issue again (read by `door.keys` inside
      // the target's read). The row's run waits each out by name, spending nothing.
      // MUTATION: TokensExhaustedError not rethrown — `seal_failed` and an attempt per pass, and a
      //   day without tokens parks a first contact's send.
      if (err instanceof NotWiredError || err instanceof TokensExhaustedError) throw err;
      // The stack's own end: not the copy's attempt either; the row's run ends by
      // shutdown (`delivery.row_ended_by_shutdown`) and the copy stays as it is for the next stack.
      // MUTATION: judged here — `delivery.seal_failed` and an attempt on the copy at a teardown.
      if (isStackEnd(err)) throw err;
      // The database's turn, not the copy's: the row waits it out.
      if (err instanceof WriteTurnFailedError) throw err;
      if (err instanceof DoorSocketError || err instanceof RpcError) {
        // `door.keys` failed: the network's, retried like a deposit's.
        logger.info("delivery.target_unread", {
          job_id: job.job_id,
          ...whoseCopy(job),
          error: err instanceof RpcError ? err.code : err.failure,
        });
        // The contact's door shut before the keys were read: the caller moves on
        // to their next door, or waits for one.
        // An own door that shut is the same fact (4403): the loop marks it closed, the primary
        // mints another, and the own copy waits for it.
        // MUTATION: `job.own_copy === 0` — the own copy is refused DOOR_CLOSED, the door never
        //   marked, and every later own copy refused the same way.
        if (err instanceof RpcError && err.code === "DOOR_CLOSED") {
          return DOOR_CLOSED;
        }
        // The keys' read meets the account's vanish as a deposit does: the device
        // acts on the proof, and the copy is refused by that name.
        if (err instanceof RpcError && err.code === "ACCOUNT_VANISHED" && job.own_copy === 0) {
          await this.vanishedOrRetry(job, err);
          return null;
        }
        if (err instanceof RpcError && !err.retryable) {
          await this.deps.jobs.markRefused(job.job_id, err.code);
          return null;
        }
        if (err instanceof DoorSocketError && err.failure === "stopped") return null;
        await this.deps.jobs.recordAttempt(
          job.job_id,
          this.now() + this.backoffFor(job.attempts + 1),
        );
        return null;
      }
      // The copy was refused while it was being sealed (the account's vanish, erased in a
      // transaction between this seal's read and its commit: `refuseJobsToVanished`): the seal
      // found it no longer PLANNED (or SEALED, for a reseal) and rolled back. Nothing failed —
      // the copy is answered, and its row settles on its refusal.
      // MUTATION: not re-read — `delivery.seal_failed` for a copy that is simply over.
      // MUTATION: the row's every job read — a failed seal in a group send reads them all.
      const now = await this.deps.jobs.byId(job.job_id, "fresh");
      // Gone: its row was settled or erased under the seal (a refusal, a message deleted while its
      // own copy was being sealed). Over, by name, as a refused one is.
      // MUTATION: `now?.state` alone — `seal_failed` for a copy whose message was deleted.
      if (now === null || now.state === "REFUSED") {
        logger.info("delivery.seal_moot", { job_id: job.job_id, refusal: now?.refusal ?? null });
        return null;
      }
      const refusal = this.deps.sealer.refusalOf(err);
      if (refusal !== null) {
        logger.warn("delivery.seal_refused", { job_id: job.job_id, reason: refusal });
        await this.deps.jobs.markRefused(job.job_id, refusal);
        return null;
      }
      logger.warn("delivery.seal_failed", {
        job_id: job.job_id,
        error: err instanceof Error ? err.message : String(err),
      });
      await this.deps.jobs.recordAttempt(
        job.job_id,
        this.now() + this.backoffFor(job.attempts + 1),
      );
      return null;
    }
    if (!after || after.state !== "SEALED") {
      throw new Error(`delivery: job ${jobId} is not SEALED after its seal`);
    }
    if (reseal) logger.info("delivery.resealed", { old_job_id: job.job_id, job_id: jobId });
    return after;
  }

  private async wrapGroup(
    tx: Tx,
    event: DeliveryEvent,
    target: DepositTarget,
    self: SelfSealContext,
    job: DepositJobRow,
  ): Promise<{
    blob: Uint8Array;
    kind: number;
    sessionId: string;
    raiseAnchor: () => Promise<void>;
  }> {
    if (!this.deps.groupSealer) throw new NotWiredError("the group deposit sealer");
    const wrapped = await this.deps.groupSealer.wrap(
      tx,
      event.body,
      target,
      self,
      this.tellFor(job, event),
    );
    return { ...wrapped, sessionId: "", raiseAnchor: async () => undefined };
  }

  /**
   * One deposit on the door's socket, and what its answer makes of the job. "door-closed": the caller tries the next door.
   */
  private async deposit(
    job: DepositJobRow,
    door: HeldDoor,
    event: DeliveryEvent,
    turn?: HeldTurn,
    behind = false,
  ): Promise<"done" | "door-closed"> {
    const blob = job.blob;
    if (blob === null) throw new Error(`delivery: job ${job.job_id} is SEALED with no blob`);
    // Drawn now, for this deposit alone: a token is spent by the deposit it pays.
    const paid = door.handshake?.paysIntroToken
      ? await this.deps.introTokens.take(door.doorId)
      : null;
    const introToken = paid ? encodeIntroToken(paid) : null;
    const sentAt = this.now();
    try {
      await this.deps.pool.call(
        door,
        "mailbox.deposit",
        {
          mailbox_id: job.mailbox_id,
          deposit_id: job.job_id,
          blob,
          // MUTATION: a fixed `urgent: true` — every receipt and hand-over pushes
          // an iPhone "New message"; a fixed false — no message pushes at all.
          urgent: urgentOf(this.tellFor(job, event)),
          // MUTATION: never asked — a sibling phone behind keeps the notification of
          // a chat this device read until it is opened.
          ...(quietWakeOf(event, job.recipient_user_id === this.deps.selfUserId)
            ? { wake: "quiet" }
            : {}),
          ...(introToken ? { intro_token: introToken } : {}),
        },
        askOf(event.type, turn, behind),
      );
    } catch (err) {
      if (paid && err instanceof RpcError && err.code.startsWith("INTRO_TOKEN")) {
        this.deps.introTokens.refused(door.doorId, paid, err.code);
      }
      return this.onDepositError(job, door, err, askOf(event.type, turn, behind));
    }
    if (paid) this.deps.introTokens.landed(door.doorId);
    // The door socket's round trip, its upgrade included when this deposit opened it.
    logger.info("delivery.deposited", {
      type: event.type,
      ...whoseCopy(job),
      first_contact: door.handshake !== null,
      deposit_ms: this.now() - sentAt,
    });
    // In a shared turn. MUTATION: a bare write — a turn of its own per copy.
    await this.writes.run(tx => this.deps.jobs.markDeposited(job.job_id, tx));
    return "done";
  }

  /**
   * ACCOUNT_VANISHED for one copy: refused by that name only when the proof verified (the erase
   * ran); an unverifiable claim is retried with backoff, said as its own fact.
   */
  private async vanishedOrRetry(job: DepositJobRow, err: RpcError): Promise<void> {
    // A former member's vanish is unverifiable from here (its pins went with the
    // group); its copy is not retried — it was never owed one. Judged on the row's own event.
    // MUTATION: not asked — the copy is retried for ever as `vanish_unverifiable`.
    if (await this.refusedNotMember(job, null)) return;
    const verdict = await this.deps.vanished.vanished({
      userId: job.recipient_user_id,
      proof: err.details?.proof,
    });
    if (verdict === "vanished") {
      await this.deps.jobs.markRefused(job.job_id, "account-vanished");
      return;
    }
    logger.warn("delivery.vanish_unverifiable", { job_id: job.job_id });
    await this.deps.jobs.recordAttempt(job.job_id, this.now() + this.backoffFor(job.attempts + 1));
  }

  /**
   * The membership floor: true when `job` was a member-only copy to someone not a
   * current member of its group and is now refused `not-a-member`. `type` lets a caller that
   * knows the event skip the read for any other; null: judged from the row (the statement
   * itself holds the type).
   */
  private async refusedNotMember(job: DepositJobRow, type: string | null): Promise<boolean> {
    if (job.own_copy === 1) return false;
    if (type !== null && !isMemberOnlyEventType(type)) return false;
    // In a shared turn. MUTATION: a bare write — a turn of its own per copy.
    if (!(await this.writes.run(tx => this.deps.jobs.refuseIfNotMember(job.job_id, tx)))) {
      return false;
    }
    logger.info("delivery.copy_refused_not_member", { count: 1 });
    return true;
  }

  private async onDepositError(
    job: DepositJobRow,
    door: HeldDoor,
    err: unknown,
    ask: DoorAsk,
  ): Promise<"done" | "door-closed"> {
    const group = ask.lane === "group";
    if (err instanceof DoorSocketError) {
      // The pool stopped under the request (teardown): no attempt was made.
      if (err.failure === "stopped") return "done";
      // The socket's own failure: nothing was answered, the copy is kept sealed.
      logger.info("delivery.socket_failed", {
        job_id: job.job_id,
        failure: err.failure,
        ...whoseCopy(job),
      });
      await this.deps.jobs.recordAttempt(
        job.job_id,
        this.now() + this.backoffFor(job.attempts + 1),
      );
      return "done";
    }
    if (!(err instanceof RpcError)) throw err;
    // Matched as text: the server's codes for the delivery plane are named in
    // `RpcErrorCode` by the server package; a code is read here by its name.
    const code: string = err.code;
    switch (code) {
      case "DOOR_CLOSED":
        return "door-closed";
      case "ACCOUNT_VANISHED":
        await this.vanishedOrRetry(job, err);
        return "done";
      case "RATE_LIMITED": {
        const after = Number(err.details?.retry_after);
        const waitMs = Number.isFinite(after) && after > 0 ? after * 1000 : this.backoffFor(1);
        // The server's word binds the whole lane, not only this job: the next
        // upgrade of a group fan-out waits out the same `Retry-After`.
        if (group) this.deps.pool.pauseLane?.("group", this.now() + waitMs);
        await this.deps.jobs.deferTo(job.job_id, this.now() + waitMs);
        return "done";
      }
      case "INTRO_TOKEN_SPENT":
      case "INTRO_TOKEN_INVALID":
        // The token, not the copy: it was handed back to the purse above, and
        // the next attempt shows a fresh one. A retry through an intro door
        // meets the token's judgement before the mailbox's, so a copy that landed and whose answer was lost is refused
        // here once its token's ten minutes pass; final, it would be dropped
        // although the mailbox holds it. Bounded by the job's attempts.
        // MUTATION: refused for good — the first contact's copy is lost.
        await this.deps.jobs.recordAttempt(
          job.job_id,
          this.now() + this.backoffFor(job.attempts + 1),
        );
        return "done";
      case "MAILBOX_NOT_BEHIND_DOOR":
        await this.deviceMoved(job, door, ask);
        return "done";
      case "MAILBOX_FULL": {
        // The device's mailbox holds all it may: the mailbox's bound (`oh.MailboxStoredMax`) or
        // this door's (`oh.DoorStoredMax`), one name for both. What drains it is the
        // device coming back and reading, so the copy is tried again on the normal backoff (a
        // refused deposit lands nothing and stamps no budget) while it has attempts, and refused
        // BY NAME at its last: the row then fails `mailbox-full` when this was its only device
        // (the message says so, `messageFailureNote`), and stays SENT when another device of the
        // account took its copy — the full device's loss said here, never silent.
        // MUTATION: refused at once — a device whose mailbox drains a minute later never gets the
        //   message, and a multi-device recipient's full device loses it without a word.
        // MUTATION: retried as any failure, never refused by name — the last attempt parks the row
        //   and the person is never told why it did not go.
        const attempt = job.attempts + 1;
        if (attempt < this.deps.maxAttempts) {
          logger.warn("delivery.mailbox_full", { job_id: job.job_id, attempt });
          await this.deps.jobs.recordAttempt(job.job_id, this.now() + this.backoffFor(attempt));
          return "done";
        }
        logger.warn("delivery.mailbox_full_refused", {
          job_id: job.job_id,
          own_copy: job.own_copy === 1,
          attempts: attempt,
        });
        await this.deps.jobs.markRefused(job.job_id, JOB_REFUSAL_MAILBOX_FULL);
        return "done";
      }
      case "DEPOSIT_ID_TAKEN":
      case "DEPOSIT_MALFORMED":
      case "VALIDATION_FAILED":
      case "CAP_SOCKET_OP_REFUSED":
      case "DEPOSIT_NEEDS_CAP_SOCKET":
        // Never a peer's doing: a bug of this build, said as one.
        logger.error("delivery.deposit_refused_as_bug", new Error(`${code}: ${err.message}`));
        await this.deps.jobs.markRefused(job.job_id, code.toLowerCase().replace(/_/g, "-"));
        return "done";
      default:
        if (err.retryable) {
          await this.deps.jobs.recordAttempt(
            job.job_id,
            this.now() + this.backoffFor(job.attempts + 1),
          );
          return "done";
        }
        // The intro token's refusals and anything else final, by the server's name.
        logger.warn("delivery.deposit_refused", { job_id: job.job_id, code });
        await this.deps.jobs.markRefused(job.job_id, code);
        return "done";
    }
  }

  /**
   * `MAILBOX_NOT_BEHIND_DOOR`: the device is not behind this door any more. Its
   * account is read again: a device gone from it is refused for this copy only
   * (`device-left`); one listed with another mailbox gets the copy sealed again
   * for it.
   */
  private async deviceMoved(job: DepositJobRow, door: HeldDoor, ask: DoorAsk): Promise<void> {
    // Read through the door, never the held list: the held list is what the door just refuted.
    // MUTATION: `fresh` dropped — the held list names the mailbox again and the copy is refused.
    const devices = await this.deps.targets.devicesOf(job.recipient_user_id, door, {
      fresh: true,
      ...ask,
    });
    const device = devices.find(d => d.deviceId === job.recipient_device);
    if (!device || "notPublished" in device) {
      await this.deps.jobs.markRefused(job.job_id, "device-left");
      return;
    }
    if (device.mailboxId === job.mailbox_id) {
      // Listed with the very mailbox the door refused: the account and its door
      // disagree, which no retry here changes.
      logger.error(
        "delivery.mailbox_not_behind_own_door",
        new Error(`job ${job.job_id}: the account lists the mailbox its door refuses`),
      );
      await this.deps.jobs.markRefused(job.job_id, "mailbox-not-behind-door");
      return;
    }
    await this.deps.jobs.replan(job.job_id, device.mailboxId);
  }

  private backoffFor(attempts: number): number {
    const curve = this.deps.backoffMs;
    return curve[Math.min(Math.max(attempts, 1), curve.length) - 1];
  }
}

/**
 * A failure that says nothing about the row: no answer came (the connection,
 * a door socket), the server asked to be tried again, or the database's turn
 * was not given. Waited out; never counted against the row.
 */
function isWaitingFailure(err: unknown): boolean {
  if (isTransportDown(err)) return true;
  if (err instanceof DoorSocketError) return true;
  if (err instanceof LocalDbStalledError) return true;
  // A shared write turn that did not commit: the database's, never the copy's.
  if (err instanceof WriteTurnFailedError) return true;
  return err instanceof RpcError && err.retryable;
}

function parsePayload(row: OutboxRow): Record<string, unknown> {
  const parsed: unknown = JSON.parse(row.payload);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`delivery: row ${row.outbox_id} has a payload that is not an object`);
  }
  return parsed as Record<string, unknown>;
}

/** The job refusal of a hand-over whose door ran out before its seal. */
export const HANDOVER_DOOR_EXPIRED = "handover-door-expired";
/**
 * The job refusal of a statement (a hand-over of no door) that nothing covers at its seal: the
 * door the peer named runs out within `STATED_DOOR_MARGIN_MS`. A statement never
 * forces a session; the door pass hands a door instead (`handoverDue`).
 */
export const STATEMENT_UNCOVERED = "statement-uncovered";

/**
 * What a `door.handover` row hands, as `DoorKeeper.queueHandover` / `queueStatement` wrote it:
 * its one door (`door`), or none with the door of the peer's it names (`statement`).
 */
type HandoverOnRow =
  { kind: "door"; doorId: string; token: string; expiresMin: number } | { kind: "statement" };

/**
 * What a hand-over's seal owes, in this order:
 *   1. `door-expired` — the door it hands has run out (`nowMin` at or past its expiry);
 *   2. `already-held` — the peer has named the very door it hands (`stated`): it holds it, the
 *      hand-over (a reseal after a lost answer) is settled sending nothing;
 *   3. `none` — the door the peer named (`stated`, `statedDoors`: at most one) still runs
 *      `marginMin`: a plain seal — no session replaced, no prekey;
 *   4. `proof-required` — else a door-bearing hand-over proves our roster with its own door, on a
 *      handshake (the session this device started and the peer has not answered, else a new one);
 *   5. `statement-uncovered` — a statement with nothing covering it is refused: it carries no door
 *      to prove by, and the door pass hands one instead.
 * The door it hands never covers itself (step 2 has it). Pure; `handover-seal-proof.test.ts`.
 * MUTATION: step 2 after step 3 — a resealed hand-over the peer already holds goes again.
 */
export function handoverProofNeed(input: {
  handed: { doorId: string; expiresMin: number } | null;
  stated: ReadonlyArray<{ doorId: string; expiresMin: number }>;
  nowMin: number;
  marginMin: number;
}): "door-expired" | "already-held" | "none" | "proof-required" | "statement-uncovered" {
  const { handed, stated, nowMin, marginMin } = input;
  if (handed !== null && handed.expiresMin <= nowMin) return "door-expired";
  if (handed !== null && stated.some(d => d.doorId === handed.doorId)) return "already-held";
  const covered = stated.some(
    d => d.doorId !== handed?.doorId && d.expiresMin - nowMin >= marginMin,
  );
  if (covered) return "none";
  return handed !== null ? "proof-required" : "statement-uncovered";
}

/**
 * What a hand-over row hands, or null for any other row, for an intro-only hand-over (sealed as
 * any control), and for the relation's FIRST hand-over (`first_of_relation`: judged by
 * the request's reads, never proof-forced). The body's one door, as `DoorKeeper.queueHandover`
 * wrote it: the very door the peer will hold; or a statement (`queueStatement`).
 */
function handoverOf(row: OutboxRow): HandoverOnRow | null {
  const p = parsePayload(row);
  if (p.type !== "door.handover") return null;
  const first = p[FIRST_OF_RELATION_FIELD];
  if (first !== undefined && first !== true) {
    throw new Error(`delivery: row ${row.outbox_id} has a malformed ${FIRST_OF_RELATION_FIELD}`);
  }
  if (first === true) return null;
  const body = p.body as { doors?: unknown; intro?: unknown; holds_door?: unknown } | undefined;
  const doors = body?.doors;
  if (!Array.isArray(doors)) {
    throw new Error(`delivery: hand-over ${row.outbox_id} carries no door list`);
  }
  if (doors.length === 0) {
    if (body?.intro !== undefined) return null;
    if (typeof body?.holds_door !== "string") {
      throw new Error(`delivery: hand-over ${row.outbox_id} hands no door and states none`);
    }
    return { kind: "statement" };
  }
  const d = doors[0] as { door_id?: unknown; token?: unknown; expires_min?: unknown } | null;
  if (
    doors.length !== 1 ||
    typeof d?.door_id !== "string" ||
    typeof d.token !== "string" ||
    d.token === "" ||
    typeof d.expires_min !== "number"
  ) {
    throw new Error(`delivery: hand-over ${row.outbox_id} hands no one door`);
  }
  return { kind: "door", doorId: d.door_id, token: d.token, expiresMin: d.expires_min };
}

/** A row that is settled: SYNCED, or refused for good. */
function isSettledRow(row: OutboxRow): boolean {
  return row.status === "SYNCED" || (row.status === "FAILED" && row.terminal === 1);
}

/** A settled row whose body was erased (`markSynced`, a deleted message's erase): no event left. */
function isBodyErased(row: OutboxRow): boolean {
  return parsePayload(row).body_erased === true;
}

/** The planned event a row carries, or null before its plan. */
function plannedOf(row: OutboxRow): PlannedOnRow | null {
  const planned = parsePayload(row).planned;
  if (planned === undefined) return null;
  const p = planned as Partial<PlannedOnRow>;
  if (
    typeof p.type !== "string" ||
    typeof p.event_id !== "string" ||
    typeof p.body_sealed !== "string" ||
    !Array.isArray(p.peers) ||
    typeof p.own_copy !== "boolean" ||
    (p.to_device !== null &&
      (typeof p.to_device?.user_id !== "string" || typeof p.to_device?.device_id !== "string")) ||
    (p.conversation_id !== null && typeof p.conversation_id !== "string")
  ) {
    throw new Error(`delivery: row ${row.outbox_id} carries a malformed planned event`);
  }
  return p as PlannedOnRow;
}
