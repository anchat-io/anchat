/**
 * The seams of the delivery plane's transport.
 *
 * This directory — moves deposits: it plans the jobs of an outbox row,
 * draws their jitter, seals each copy when its slot comes, sends it through a
 * door, and on the other side pulls the mailbox, opens what arrived and hands
 * each event to whoever applies it. WHAT a DM event means, how a copy is sealed
 * for one device, which doors a contact holds: those belong to the packages
 * that own DM content, relations and doors and account records.
 * They plug in here.
 *
 * Two kinds of seam:
 *
 * - The pinned ones: `DmRowPlanner` / `registerDmOp`, `DepositApplier`
 *   / `registerDmEvent`, `DoorSource`, `planeOf` (`planeOf.ts`).
 * - The ones the transport needs and the spec does not pin precisely
 *   (`HeldDoor`, `DepositSealer`, `DeliveryTargets`, `PeerVanished`,
 *   `DepositOpener`, `SenderRosters`, the fields the delivery plane itself reads on
 *   an opened event). They are defined here, as narrow as the transport can make them.
 *
 * Every seam is wired by the composition root. Until its owner registers it,
 * it throws `NotWiredError`: a DM that reaches a transport with nothing behind
 * it fails loudly, never as a silent no-op.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRow } from "@/infrastructure/sync/types";
import type { DoorKind, OpenedDeposit } from "@/data/crypto/v2/deposit";
import type { PrekeyBundle } from "@/data/crypto/v2/prekeyBundle";
import type { SignedRoster } from "@/data/crypto/v2/roster";
import type { RosterProofWire } from "@/data/crypto/v2/rosterProof";
import { DM_EVENT_SUITE, readDmEvent, type DmEventRead } from "@/data/crypto/v2/dmEvent";
import type {
  GroupContentRead,
  GroupContentEventType,
  GroupEventType,
} from "@/data/crypto/v2/groupEvent";
import type { IntroToken } from "@/data/crypto/v2/introToken";
import type { HeldWrapKey } from "@/data/crypto/v2/secretStore";
import type { DepositStanding } from "@/data/repositories/depositStanding";
import type { HeldTurn } from "@/shared/turns";
import { DEPOSIT_TELL, type DepositTell } from "@/data/crypto/v2/deposit";

/** A seam of the delivery plane nobody has registered yet. */
export class NotWiredError extends Error {
  readonly seam: string;
  constructor(seam: string) {
    super(`delivery plane: ${seam} is not wired`);
    this.name = "NotWiredError";
    this.seam = seam;
  }
}

/**
 * A delivery row (`dm.*`, `grp.*`) that can never settle: its payload is not one this build
 * reads, it names a control nobody plans, or its settle cannot hold what its plan drew. Every
 * run of it fails the same way, so it was retried, parked, revived at the next boot and
 * retried again, for ever. The scheduler marks it failed for good
 * (`markFailed`, terminal = 1: a refusal, not "out of attempts") and says
 * why (`delivery.row_unsettleable`). Each such fault is a subclass, so its own name stays.
 */
export class DmRowUnsettleableError extends Error {
  constructor(
    readonly op: string,
    readonly why: string,
  ) {
    super(`${op}: ${why}`);
    this.name = "DmRowUnsettleableError";
  }
}

/**
 * A row its planner refuses by name before anything is drawn or sealed: the act must not be
 * sent at all (an edit whose original's position this device cannot prove). The scheduler
 * refuses the row with `reason`, and the planner's settle hears it as any refusal ("refused").
 */
export class DmRowRefusedError extends Error {
  constructor(
    readonly op: string,
    readonly reason: string,
  ) {
    super(`${op} refused at its plan: ${reason}`);
    this.name = "DmRowRefusedError";
  }
}

// ── What moves ──────────────────────────────────────────────────────────────

/** The DM event catalogue: the meaning a deposit's plaintext carries. */
export type DmEventType =
  | "message.new"
  | "message.edited"
  | "message.deleted"
  | "reaction.set"
  | "pin.set"
  | "receipt"
  | "dm.request"
  | "dm.accept"
  | "dm.close"
  /** A requester's close of its own unanswered request, through the door it asked by. */
  | "dm.cancel"
  | "door.handover"
  | "privacy.exempt"
  | "profile.grant"
  | "profile.want"
  | "profile.changed"
  | "profile.keys"
  | "session.confirm"
  | "retry.request"
  | "retry.resend"
  | "retry.decline"
  | "tier.changed"
  | "account.vanishing"
  | "wallets.want"
  /**
   * An own device took a new device's ask up: its hand-over is on its way. Sealed to that device
   * ahead of the hand-over's root mail.
   */
  | "handover.taken"
  /** An own device's hand-over: how many groups it carried (decision N4). */
  | "handover.groups"
  /** An own device's hand-over: a part of the account's history keys (`archiveKeyPackage.ts`). */
  | "archive.keys"
  | "wallets"
  | "attachment.caps-want"
  | "attachment.caps"
  /** The ids of the missed calls an own device just saw (`missedCallsSeen.ts`). */
  | "calls.seen"
  /** A ring an own device answered or declined (`ownRingWord.ts`). */
  | "call.ring-word";

/**
 * One event to deliver. `body` is the bound plaintext; the scheduler
 * has it sealed for each device when that device's slot comes. Whether a copy
 * is `urgent` is not the event's to say: it follows from what the copy tells
 * (`urgentOf`), decided again for each copy when it is sent.
 */
export interface DeliveryEvent {
  type: DeliveryEventType;
  /** `message_id:version_id` for content, 16 random bytes hex for a control. */
  eventId: string;
  conversationId?: string;
  /**
   * The bytes a copy carries. A DM or control event: the plaintext sealed per
   * device. A GROUP content event: the ONE group payload the author's chain
   * produced at the plan, which each deposit only wraps.
   */
  body: Uint8Array;
  /**
   * What a group copy may tell, known at the plan because the plan holds the
   * plaintext the body no longer shows: the accounts the message
   * mentions, and whether a pin event pins.
   */
  groupTell?: { mentioned?: readonly string[]; pinned?: boolean };
}

/** Everything a deposit can mean: a DM-plane event or a group's. */
export type DeliveryEventType = DmEventType | GroupEventType;

/**
 * The outbox payload field that marks a `door.handover` row as the relation's FIRST hand-over
 * (written by `DoorKeeper.queueHandover` for an accept and for the requester's activation): the peer judged us by the request's own reads on the session the request opened, so the
 * seal never forces a new session for a proof. On the row, never in the event body.
 */
export const FIRST_OF_RELATION_FIELD = "first_of_relation";

/**
 * The job refusal of a hand-over whose door was revoked between its enqueue and its seal: no longer a door of the current generation on the contact record (a
 * rotation, a removal, the cap's eviction, a refusal). Nothing is sealed — a proof would name a
 * closed door, and a plain copy would hand the peer a dead one — and nothing is taken back or
 * backed off: whatever revoked it handed the peer's next door (`DoorKeeper.handoverRefused`).
 */
export const HANDOVER_DOOR_REVOKED = "handover-door-revoked";

/** How a hand-over's copy was sealed: with its own roster proof or a first contact (`proofed`), or plain. */
export type HandoverSeal = "plain" | "proofed";

/** The outbox ops of the delivery plane: never sent as an RPC. */
export const DM_OPS = [
  "dm.send",
  "dm.edit",
  "dm.delete",
  "dm.react",
  "dm.pin",
  "dm.receipt",
  "dm.request",
  "dm.accept",
  "dm.close",
  "dm.control",
] as const;
export type DmOp = (typeof DM_OPS)[number];

const DM_OP_SET: ReadonlySet<string> = new Set(DM_OPS);
export function isDmOp(op: string): op is DmOp {
  return DM_OP_SET.has(op);
}

/** The group ops: same road, the same scheduler and pipeline. */
export const GRP_OPS = [
  "grp.send",
  "grp.edit",
  "grp.delete",
  "grp.react",
  "grp.pin",
  "grp.receipt",
  // A private group's membership travels in its log (`grp.log-append`), never as a
  // deposit: `grp.state`, `grp.invite` and `grp.accept` are gone with the old chain.
  "grp.control",
] as const;
export type GrpOp = (typeof GRP_OPS)[number];

/** Every op the delivery plane carries: one scheduler, one pipeline, one pool. */
export const DELIVERY_OPS = [...DM_OPS, ...GRP_OPS] as const;
export type DeliveryOp = (typeof DELIVERY_OPS)[number];

const GRP_OP_SET: ReadonlySet<string> = new Set(GRP_OPS);
const DELIVERY_OP_SET: ReadonlySet<string> = new Set(DELIVERY_OPS);
export function isGrpOp(op: string): op is GrpOp {
  return GRP_OP_SET.has(op);
}
export function isDeliveryOp(op: string): op is DeliveryOp {
  return DELIVERY_OP_SET.has(op);
}

// ── planning a row ──────────────────────────────────────────────

/** What a row becomes, decided once, in the plan transaction. */
export interface DmPlan {
  event: DeliveryEvent;
  /** The accounts it is for (a DM: the one peer). */
  peers: string[];
  /** Whether this account's other devices get a copy. */
  ownCopy: boolean;
  /** The author position assigned (content events); written by the planner. */
  position?: number;
  /**
   * ONE device the event is for: profile mail, a session
   * confirmation, a retry and device mail are bound to one device, and go to it
   * alone. Absent: every device of `peers` (and, with `ownCopy`, this account's
   * others).
   */
  toDevice?: { userId: string; deviceId: string };
}

/** How the PEER jobs of a row ended. Own copies never decide it. */
export type PeerJobsOutcome = "sent" | "refused" | "parked";

/** Registered by C2/C3 per `dm.*` op. */
export interface DmRowPlanner {
  plan(row: OutboxRow, tx: Tx): Promise<DmPlan>;
  /**
   * `refusal`: with "refused", the deciding jobs' refusal (`deposit_jobs.refusal`, e.g.
   * `mailbox-full`), so a planner can name it to the person. `copies`: with a GROUP row's
   * "sent" (its first peer copy landed), how many peer copies wait for a door at that moment,
   * so the planner says by name a send that reached some members and waits for others.
   */
  onPeerJobsSettled(
    row: OutboxRow,
    outcome: PeerJobsOutcome,
    tx: Tx,
    refusal?: string,
    copies?: { awaitingDoor: number },
  ): Promise<void>;
  /**
   * A copy of a row already settled ("sent" on the promise of a copy waiting for a door) waited past `AWAITING_DOOR_PARK_MS` and is refused (`DepositScheduler.sweepAwaiting`),
   * in the sweep's transaction. Only a planner that recorded something as PAID on the promise of
   * that copy answers it (the sender-key carrier: the hand-over is owed again); the row's heard
   * "sent" is never undone, so a planner without it does nothing.
   */
  onWaitingCopyExpired?(row: OutboxRow, job: { recipientUserId: string }, tx: Tx): Promise<void>;
}

// ── applying an opened event ─────────────────────────────────

/**
 * An event opened and proved (type, body, sender, deposited minute,
 * mailbox seq). C1 reads three more of its fields itself, because the rules it
 * enforces are about them: `eventId` (replays), `conversationId` (an
 * erased conversation stores nothing) and `position` (`POSITION_AHEAD`); and `depositKind`, which the placement rule judges.
 *
 * `body` is the event DECODED once, by `decodeDmEvent` (the authority): an
 * applier reads the decoded event, never the bytes.
 */
export interface OpenedDmEvent {
  type: DeliveryEventType;
  eventId: string;
  conversationId?: string;
  /** The author position a content event carries, inside the seal. */
  position?: number;
  body: DmEventRead;
  /** Proved by the sender certificate, never the outer hint alone. */
  sender: { userId: string; deviceId: string };
  /**
   * The sender device's credential keys the certificate was verified under: the keys of
   * the served answer this device verified against the sender's held roster. What a control
   * that names its device's credential by hash (`account.vanishing`, `retry.request`) is judged
   * with — the keys never travel in the control. Absent when the
   * opener proved no device (a group event, a kept plaintext judged before this field): a
   * reader that needs it refuses by name (`credential-unknown`), never reads it as none.
   */
  senderCredential?: SenderCredentialKeys;
  depositedMin: number;
  mailboxSeq: number;
  depositKind: number;
  /**
   * The kind of door the deposit came through, as `mailbox.pull` stated it (the server's word,
   * never the sender's): a first contact through a friend QR door (`qr`) is consent
   * given in person, and the contact rule does not judge it. Set by the pipeline, not the opener.
   * ABSENT when it is not known (an event kept by a build before this field): never read as
   * any kind, so such a request is judged like one through an intro door.
   */
  doorKind?: DoorKind;
  /**
   * A first contact's: its reply door served a roster this device judged current when it was read
   * before the open (`SenderRosters.readReplyDoor`). Set by the pipeline, and kept with a plaintext
   * kept for later (the same answer after a restart). ABSENT when not current, or not known (a
   * plaintext kept by an earlier build): never read as current, so nothing is vouched for on it.
   */
  replyRosterCurrent?: boolean;
}

/** A device's credential keys, as its roster entry pins them by hash (`deviceKeysHash`). */
export interface SenderCredentialKeys {
  deviceId: string;
  suite: number;
  ed25519Pub: Uint8Array;
  x25519Pub: Uint8Array;
  mlkemPub: Uint8Array;
}

/**
 * A control event as the relations' appliers read it: the decoded control's
 * JSON fields (null when it carried none — a byte-framed control under a JSON
 * control's type, which its applier names malformed).
 */
export type OpenedControlFields = Omit<OpenedDmEvent, "body"> & {
  body: Record<string, unknown> | null;
};

/**
 * A group content event opened from a 0x20 deposit: the certificate proved the
 * sender, the group payload opened under its accepted chain and verified, and
 * the sender is the payload's (`GROUP_SENDER_MISMATCH` otherwise). Membership
 * is the transport's; the event's own authority is its applier's.
 */
export interface OpenedGroupEvent {
  type: GroupContentEventType;
  eventId: string;
  conversationId: string;
  position: number;
  body: GroupContentRead;
  sender: { userId: string; deviceId: string };
  /** The sealer's own clock reading, which the certificate was judged against. */
  sealedAtMs: number;
  depositedMin: number;
  mailboxSeq: number;
  depositKind: number;
}

/** Registered by C2/C3/C4 per event type. Runs inside the open's transaction. */
export interface DepositApplier {
  /**
   * `standing`: the facts the deposit's transaction already read (`DepositStanding`, bound to
   * `tx`), asked through it instead of read again; absent outside a deposit's transaction.
   */
  apply(e: OpenedDmEvent, tx: Tx, standing?: DepositStanding): Promise<void | DepositParked>;
}

/**
 * An applier's answer that the event cannot be applied YET: it names a group state this
 * device's chain has not reached (a sender key sealed under the head that admits its
 * recipient, ahead of the link that admits it). The pipeline keeps the opened event under
 * `group-state-ahead` and applies it again when a link moves the head; nothing is dropped.
 */
export interface DepositParked {
  /**
   * `history-locked`: the answer needs this device's history and the device
   * is locked; kept and applied again at the unlock.
   * `contact-pending`: a contact-only event from the party this account
   * asked, ahead of its accept; kept and applied again when the accept is applied.
   * `dm-pending`: an event of a direct conversation this device does not hold yet, from a
   * party it may still be laid with; kept and applied again when the conversation is laid.
   */
  park: "group-state-ahead" | "history-locked" | "contact-pending" | "dm-pending";
  /**
   * A sender key parked because no state of its group was read here yet:
   * the slot it fills, kept on the row in the clear so that a later key of the same device
   * replaces it and the sender's parks are counted (`DepositWaitingRepository`'s no-state parks).
   */
  noStateKey?: { conversationId: string; senderDeviceId: string; epoch: number };
  /**
   * A `contact-pending` event's slot (`ContactSlot`, `DepositWaitingRepository`): one kept per
   * sender and event type, the newest (highest `version` when the event carries one, else the
   * later deposit) replacing the older.
   */
  contactSlot?: { type: string; version: number | null };
  /** A `dm-pending` event's conversation: in the clear on the row, so its laying finds it. */
  dmConversation?: string;
  /**
   * A `dm-pending` event due at once: an edit or a delete behind a kept event of its chat,
   * applied after it in mailbox order (the chat is laid already).
   */
  dueNow?: boolean;
}

/**
 * A group content applier's answer that the event cannot be applied YET: an edit that overtook
 * the message it edits (the mailbox keeps no second copy, and the chain already stepped, so the
 * opened event is the only one there is). The pipeline keeps it under `group-message-pending`
 * and applies it again when that message lands; nothing is dropped.
 */
export interface GroupParked {
  park: "group-message-pending";
}

/** The applier of a group content event. Runs inside the open's transaction. */
export interface GroupContentApplier {
  apply(e: OpenedGroupEvent, tx: Tx): Promise<void | GroupParked>;
}

// ── The registry ────────────────────────────────────────────────────

/**
 * The planners and appliers registered for the stack that runs now. The
 * composition root registers them as it builds the account's stack and clears
 * them as it tears it down (`resetDeliveryRegistry`), so an account switch
 * never leaves the last account's closures in place.
 */
const planners = new Map<string, DmRowPlanner>();
const appliers = new Map<string, DepositApplier>();
const groupAppliers = new Map<string, GroupContentApplier>();

/** Pinned: widens `registerDmOp` to every op of the plane. */
export function registerDeliveryOp(op: DeliveryOp, planner: DmRowPlanner): void {
  if (!isDeliveryOp(op)) throw new Error(`registerDeliveryOp: ${op} is not a delivery-plane op`);
  planners.set(op, planner);
}

export function registerDmOp(op: `dm.${string}`, planner: DmRowPlanner): void {
  if (!isDmOp(op)) throw new Error(`registerDmOp: ${op} is not a delivery-plane op`);
  planners.set(op, planner);
}

/** A member of the group a row is about, as the verified head lists it. */
export interface GroupRecipient {
  userId: string;
  role: "OWNER" | "ADMIN" | "MEMBER";
  /** The chain seq at which this member's `accept` was written: its join floor. */
  joinedAtSeq: number;
}

/**
 * Pinned: the planner of a `grp.*` row. `recipients` answers who the
 * row's act goes to — the ACCEPTED members of the verified head, minus this
 * account — so the key distribution and the planner see one list.
 */
export type GroupRowPlanner = DmRowPlanner & {
  recipients(row: OutboxRow, tx: Tx): Promise<GroupRecipient[]>;
};

export function registerGroupEvent(
  type: GroupContentEventType,
  applier: GroupContentApplier,
): void {
  groupAppliers.set(type, applier);
}

export function groupApplierOf(type: GroupContentEventType): GroupContentApplier {
  const applier = groupAppliers.get(type);
  if (!applier) throw new NotWiredError(`the applier of ${type}`);
  return applier;
}

/** `registerDmEvent` for every pairwise event, group controls included. */
export function registerDeliveryEvent(type: DeliveryEventType, applier: DepositApplier): void {
  appliers.set(type, applier);
}

export function registerDmEvent(type: DmEventType, applier: DepositApplier): void {
  appliers.set(type, applier);
}

/** The planner of `op`; `NotWiredError` until one is registered. */
export function plannerOf(op: string): DmRowPlanner {
  const planner = planners.get(op);
  if (!planner) throw new NotWiredError(`the planner of ${op}`);
  return planner;
}

/** The applier of `type`; `NotWiredError` until one is registered. */
export function applierOf(type: DeliveryEventType): DepositApplier {
  const applier = appliers.get(type);
  if (!applier) throw new NotWiredError(`the applier of ${type}`);
  return applier;
}

/** The two registrations, handed to a package that registers through them. */
export interface DmRegistrar {
  registerDmOp(op: `dm.${string}`, planner: DmRowPlanner): void;
  registerDmEvent(type: DmEventType, applier: DepositApplier): void;
}

/** The registry itself, as a `DmRegistrar`. */
export const deliveryRegistrar: DmRegistrar = { registerDmOp, registerDmEvent };

/**
 * A control as the one decode hands it to its applier (`DmEventRead`'s control
 * branch): `fields` the JSON payload of an `anchat-dm-*` label, `inner` the
 * bytes of a byte-framed control, `plaintext` the event as it came.
 */
export type ControlRead = Extract<DmEventRead, { plaintext: Uint8Array }>;

export function resetDeliveryRegistry(): void {
  planners.clear();
  appliers.clear();
  groupAppliers.clear();
}

// ── doors ──────────────────────────────────────────────────────────

/**
 * A door this device holds into another account's mailboxes (or its own).
 *
 * `handshake` is set when what goes through this door must be an intro
 * handshake (kind 0x05): a door of a stranger — their intro door, or the
 * QR door they showed — with the first contact the seal carries (the reply
 * door this device minted for them) and whether the deposit pays with an
 * intro token in `mailbox.deposit` (an intro door; a QR door takes none). The
 * token is drawn from the wallet when the copy is deposited, never when the
 * door is looked up: a lookup that deposits nothing spends none.
 */
export interface HeldDoor {
  doorId: string;
  token: string;
  expiresMin: number;
  handshake: null | (FirstContact & { paysIntroToken: boolean });
}

/**
 * A first contact's deposit (kind 0x05): the reply door the sender
 * minted for the recipient goes INSIDE the seal, beside the handshake. The
 * door's id and expiry are the token's readable claims. The intro token is
 * not part of it: it is paid with `mailbox.deposit`, outside the seal (the
 * transport's, `HeldDoor.handshake.paysIntroToken`).
 */
export interface FirstContact {
  replyDoorToken: string;
  replyDoorId: string;
  replyDoorExpiresAtMin: number;
}

/**
 * C5's token wallet, intro purpose, as the transport pays a first contact with
 * it. One token per intro door until a deposit through it lands: `door.keys`
 * on that door shows the same token the deposit pays with (the server binds a
 * token to its door), so the read and the deposit spend one, not two.
 */
export interface IntroTokenPurse {
  take(doorId: string): Promise<IntroToken>;
  /** A deposit through the door landed: its token is spent. */
  landed(doorId: string): void;
  /** The server refused the token: said by name to the wallet, and not shown again. */
  refused(doorId: string, token: IntroToken, code: string): void;
}

/**
 * The whole of what a door socket answers: everything else is refused. `mailbox.relay`:
 * a call's frame, checked like a deposit and published to the mailbox's owner,
 * never stored.
 */
export type DoorOp =
  "mailbox.deposit" | "mailbox.relay" | "door.keys" | "door.profile" | "door.presence";

/**
 * What a request on a door socket is for, which decides only WHICH waiting upgrade the pool
 * opens next, never when an upgrade happens (`DoorSocketPool`): it never leaves the phone.
 * - `interactive`: the person is waiting on it now (a message, a call, a friend code, a search);
 * - `arrival`: what lets received messages show (a sender's roster read to judge a deposit);
 * - `background`: what can wait (presence, profiles, hand-overs, receipts, passes).
 */
export type DoorClass = "interactive" | "arrival" | "background";

/** How one request reaches the pool: its class, its lane, and the turn its caller holds. */
export interface DoorAsk {
  cls: DoorClass;
  /**
   * `"group"` opens the socket in the group fan-out lane: a bounded parallel pool, sized in
   * `config/deliveryTiming.ts`, apart from the budget everything else keeps.
   */
  lane?: "group";
  /**
   * The bounded turn the caller holds (`Turns`), given back while the request waits for its
   * upgrade and taken again before the request is sent.
   */
  turn?: HeldTurn;
}

/**
 * What a token names, for a door known by its token alone. It decides how the upgrade is
 * counted at the gateway (`DoorSocketPool`): a capability one holder alone presents (`contact`:
 * a door handed to this account; `qr`: a friend code's door) names the namespace and is counted
 * on its own. Counted against the phone's address, as before: an `intro` door, presented by
 * every stranger who found the account; a call or relay capability (`cap`); and a token a
 * received deposit `carried`, whose door this device cannot tell before it reads it.
 */
export type TokenDoorKind = "contact" | "qr" | "intro" | "cap" | "carried";

/** How one request by token reaches the pool. */
export interface TokenAsk {
  cls: DoorClass;
  door: TokenDoorKind;
}

/**
 * C1's door-socket calls (`DoorSocketPool`) as the mixed consumers reach them: every request says
 * its class. A server answer rejects as `RpcError` with its code; the socket's own failure as
 * `DoorSocketError` (retryable, never an answer).
 */
export interface DoorPool {
  call(
    door: HeldDoor,
    op: DoorOp,
    payload: Record<string, unknown>,
    ask: DoorAsk,
  ): Promise<unknown>;
  callWithToken(
    token: string,
    op: DoorOp,
    payload: Record<string, unknown>,
    ask: TokenAsk,
  ): Promise<unknown>;
  /**
   * Hold `door` as the person's until the returned release is called: an upgrade of it waiting
   * now, or asked meanwhile, is opened as `interactive` (a background seal ahead of the person's
   * message in a device's queue).
   */
  raise?(door: HeldDoor): () => void;
  /** The server asked the lane to wait (429 `Retry-After`): no upgrade starts before `untilMs`. */
  pauseLane?(lane: "group", untilMs: number): void;
}

/**
 * The pool with the class fixed (`doorCallerFor`), for the packages that read a contact on its
 * door (`door.keys`, `door.profile`, `door.presence`) and serve one class alone.
 */
export interface DoorCaller {
  call(
    door: HeldDoor,
    op: DoorOp,
    payload: Record<string, unknown>,
    opts?: { lane?: "group" },
  ): Promise<unknown>;
}

/**
 * The same, for a door known by its token alone: a reply door read before it
 * is anyone's held door, a QR door scanned.
 */
export interface TokenDoorCaller {
  callWithToken(token: string, op: DoorOp, payload: Record<string, unknown>): Promise<unknown>;
}

/**
 * Pinned. `openDoorFor` null: no open door, the job waits (`AWAITING_DOOR`).
 * `firstContact`: the event may go as a handshake (`isIntroHandshakeEvent`) — while
 * our request is unanswered it goes through the door we asked through, never a
 * co-member's pair door (C3's `DoorKeeper.openDoorFor`). `cancelsOwnRequest`: the requester's
 * cancel (`dm.cancel`), read when the record is already closed: a contact door, else the
 * door the request went through (the scanned QR, else their intro door).
 */
export interface DoorSource {
  openDoorFor(
    peerUserId: string,
    opts?: { firstContact?: boolean; cancelsOwnRequest?: boolean },
  ): Promise<HeldDoor | null>;
  /**
   * Every open CONTACT door of the peer, newest first (`handshake: null` on each): what a roster
   * read goes through. Never an intro door (it would spend an intro token on a check) nor a friend
   * QR's. Empty: the named fact "no contact door" — nothing is asked of any socket.
   */
  contactDoorsFor(peerUserId: string): Promise<HeldDoor[]>;
  /**
   * The peer devices that issued a contact door of the peer this device holds recorded CLOSED
   * (a DOOR_CLOSED answer or a 4403 close: the server ended that device's capabilities — a
   * revoke, a Forget). What a carried proof may not stand in for (`issuedClosedDoor`).
   */
  closedDoorIssuers(peerUserId: string): Promise<ReadonlySet<string>>;
  /**
   * Whether `token` names a contact door of the peer this device holds recorded CLOSED (its issuer
   * died, `closeDoorsOfUnlistedIssuers`, or it answered DOOR_CLOSED): a door-form roster proof
   * naming it is refused before any socket.
   */
  closedDoorToken(peerUserId: string, token: string): Promise<boolean>;
  /**
   * Close, with no socket, every open contact door of the peer whose issuer the peer's verified
   * roster held no longer lists — under the hand-over's `listed_in` guard (a door listed in a
   * roster newer than the one held is still tried). How many it closed. A roster read asks it
   * first, so a removed device's door costs no upgrade.
   */
  closeDoorsOfUnlistedIssuers(peerUserId: string): Promise<number>;
  ownDoor(): Promise<HeldDoor | null>;
  /**
   * The devices this account's CURRENT verified own roster lists (null: none held): what decides
   * whether an own copy is owed at all (none when it lists this device alone) — never the
   * devices a door read last served.
   */
  ownRosterDevices(): Promise<ReadonlySet<string> | null>;
  /**
   * An own door answered DOOR_CLOSED and was marked closed: the primary mints a new one
   * (`DoorKeeper.ensureOwnDoors`); any other device waits for the record.
   */
  replenishOwnDoors(): Promise<void>;
  markClosed(peerUserId: string, doorId: string, tx: Tx): Promise<void>;
  /**
   * Whether a hand-over from `peerUserId` can still bring a door: the durable contact record
   * says the account is one a `door.handover` is merged from (`active`, `co_member`, or a request
   * of ours waiting for its accept: `DoorKeeper.mergeHandover`'s states) and it is not blocked.
   * What decides that a pairwise copy with no door open WAITS (`AWAITING_DOOR`) rather than is
   * refused `no-door` — never the process's held door reads, which a reload empties.
   */
  awaitsHandover(peerUserId: string): Promise<boolean>;
  /**
   * Whether our request to the peer, asked through a friend code we scanned, can no longer reach
   * them: still waiting, and that code's door closed or run out. Such a request waits for no door
   * (none can come): it is refused `no-door` while none of its copies reached a mailbox.
   */
  requestDoorGone(peerUserId: string): Promise<boolean>;
  /**
   * The doors of ours the peer named as held and that are still open (C3's `statedDoors`, read
   * through the write connection): what a hand-over's seal judges its proof by.
   */
  statedDoorsFor(
    peerUserId: string,
  ): Promise<ReadonlyArray<{ doorId: string; expiresMin: number }>>;
  /**
   * Whether `doorId` is still a door of the current generation handed to `peerUserId` on the
   * contact record, read through the write connection (C3's `handedDoorStands`): a
   * hand-over whose door was revoked meanwhile is settled `HANDOVER_DOOR_REVOKED`, never sealed.
   */
  handedDoorStands(peerUserId: string, doorId: string): Promise<boolean>;
  /**
   * The hand-over of `doorId` to `peerUserId` was sealed — `proofed` (its own roster proof, or a
   * first contact through a stranger's door) or `plain` — inside the seal's transaction
   * (`markHandedSealed`).
   */
  markHandedSealed(peerUserId: string, doorId: string, how: HandoverSeal, tx: Tx): Promise<void>;
}

/**
 * Who the jobs of an account go to: its devices as this device verified them,
 * read through `door.keys` on `door` when the held roster is older than the
 * account's last hand-over or than an hour, with each device's
 * mailbox. A device with no mailbox is named, not left out silently.
 */
export type DeliveryDevice =
  { deviceId: string; mailboxId: string } | { deviceId: string; notPublished: string };

export interface DeliveryTargets {
  /**
   * At the plan. `door` null: no open door is held — the roster this device
   * holds is the answer, however old (the copies then wait for a door anyway).
   */
  devicesOf(
    userId: string,
    door: HeldDoor | null,
    /**
     * `fresh`: read through the door whatever is held (a deposit the door refused as not
     * behind it: the held list is what is in question).
     */
    opts: { lane?: "group"; fresh?: boolean; cls: DoorClass; turn?: HeldTurn },
  ): Promise<DeliveryDevice[]>;
  /**
   * Just before one copy is sealed: the device's target — or why it cannot be sealed for any
   * more. A copy that claims a prekey reads `door.keys` on `door` (the roster checked by C3's
   * `ServedRosterVerifier`); one that claims none is answered from the keys held for the
   * account while they may stand for a read now, else reads.
   */
  targetOf(
    userId: string,
    deviceId: string,
    door: HeldDoor,
    /** A group copy opens no pairwise session, so it claims no one-time prekey (`claim: false`). */
    opts: { claim?: boolean; lane?: "group"; cls: DoorClass; turn?: HeldTurn },
  ): Promise<DepositTarget | { deviceId: string; notPublished: string }>;
}

/**
 * A door answered `ACCOUNT_VANISHED` with its proof: the account's DM is erased by its owner.
 * Answers the verdict: `"vanished"` only when the proof verified (and the erase ran); an
 * `"unverifiable"` claim is the server's unauthenticated word and ends nothing.
 */
export type PeerVanishVerdict = "vanished" | "unverifiable";
export interface PeerVanished {
  vanished(input: { userId: string; proof: unknown }): Promise<PeerVanishVerdict>;
}

// ── one copy, sealed ────────────────────────────────────────────

/**
 * One device to seal for, built by the scheduler from the `door.keys` answer
 * just before the copy is sent: the device's credential suite, its delivery
 * keys and their commitment, its mailbox, and the prekey bundle the answer
 * carried — verified by C3's `ServedRosterVerifier` behind `DeliveryTargets`.
 */
export interface DepositTarget {
  userId: string;
  deviceId: string;
  credentialSuite: number;
  deliveryX25519Pub: Uint8Array;
  deliveryMlkemPub: Uint8Array;
  deliveryKeysHash: Uint8Array;
  mailboxId: string;
  prekeyBundle: PrekeyBundle;
}

/** What this device signs and stamps a copy with (the sender certificate, `sealed_at`). */
export interface SelfSealContext {
  deviceSigningKey: Uint8Array;
  ownRosterVersion: number;
  serverNowMs: number;
}

/**
 * How one copy is sealed: what its recipient's device may tell (`tellOf`, never
 * optional — a copy sealed with no decision made would ring or stay silent by
 * accident), and the reply door of a first contact.
 */
export interface SealHow {
  tell: DepositTell;
  firstContact?: FirstContact;
  /**
   * This account's roster proof for the recipient, prepared outside the seal's
   * transaction (`DepositSealer.rosterProofFor`): carried when the seal turns out a HANDSHAKE
   * to a contact door (kind `0x06`), never on a ratchet or a first contact.
   */
  rosterProof?: PreparedRosterProof;
  /**
   * The seal MUST carry `rosterProof` as `0x06` (a hand-over whose peer has named no other door
   * of ours that outlives the epoch): the peer reads our roster through a contact door
   * of ours, and this hand-over's door is the one it will provably hold. Anything else is an
   * error by name, never a bare handshake or a ratchet: a ratchet carries no proof and waited
   * `sender-unknown` for good. Sealed on a session this device started and
   * the peer has not answered (its handshake carried again, no prekey spent), or on a new one
   * (`newSession`). Never with `firstContact`.
   */
  proofRequired?: true;
  /**
   * Start a new session with the device whatever is held, so the seal is a handshake the proof
   * rides beside (`0x06`): asked with `proofRequired` when no unanswered session of ours with the
   * device is held (`DepositSealer.holdsUnansweredSession`). Never with `firstContact`, which
   * starts one already.
   */
  newSession?: true;
}

/**
 * What a handshake to a contact carries so the contact can judge a device of ours it may not
 * know: the segment of this account's verified roster chain after the version the
 * contact last said it holds (`floor`, its hand-over's `holds_roster`; 0 when it never said),
 * up to the head this device's own review verified — and, for a segment past the deposit's
 * classes, a door of ours the contact holds to read the chain through.
 */
export interface PreparedRosterProof {
  links: readonly SignedRoster[];
  /** The token of the newest live door this account handed the contact, or null. */
  doorToken: string | null;
  floor: number;
  head: number;
}

/**
 * What the recipient's device may tell its person for each event, the ONE
 * table: a new event type does not compile
 * until it has a line here.
 *
 * Told: a message, a request and a PIN, as on `main` (a pin notified the
 * other person there; an unpin never did). Everything else is the
 * protocol's own business and a person is told nothing of it — an edit (the
 * opened message changes in place) and an ACCEPT included: `main` sends no push
 * when a request is accepted, and the first table here did (the requester's iPhone showed "New message" for the accept). The wire keeps
 * the value `DEPOSIT_TELL.ACCEPT` defined; nothing seals it.
 *
 * A call's frames (`CallOverDoors`) are no delivery event and have no line here: every
 * one is sealed telling NOTHING. What rings a phone is the ring's own push (`mailbox.deposit`'s
 * `ring`), never a tell.
 */
const TELL_OF_EVENT: Record<DeliveryEventType, DepositTell> = {
  // A group's: a message tells MESSAGE (or MENTION, refined by the
  // recipient), a pin PIN, an invitation INVITATION; edits, deletes,
  // reactions, receipts and every protocol event tell nothing.
  "group.message.new": DEPOSIT_TELL.MESSAGE,
  "group.message.edited": DEPOSIT_TELL.NOTHING,
  "group.message.deleted": DEPOSIT_TELL.NOTHING,
  "group.reaction.set": DEPOSIT_TELL.NOTHING,
  "group.pin.set": DEPOSIT_TELL.NOTHING,
  "group.receipt": DEPOSIT_TELL.NOTHING,
  "group.sender-key": DEPOSIT_TELL.NOTHING,
  "group.exempt": DEPOSIT_TELL.NOTHING,
  "group.key-want": DEPOSIT_TELL.NOTHING,
  "group.message-keys": DEPOSIT_TELL.NOTHING,
  // The group log's controls: an invitation tells INVITATION; the rest are
  // protocol events, and a person is told nothing of them.
  "glog.invite": DEPOSIT_TELL.INVITATION,
  "glog.notice": DEPOSIT_TELL.NOTHING,
  "glog.slot": DEPOSIT_TELL.NOTHING,
  "group.secret": DEPOSIT_TELL.NOTHING,
  "group.secret-want": DEPOSIT_TELL.NOTHING,
  "group.rejoin-request": DEPOSIT_TELL.NOTHING,
  "group.rejoin-ask": DEPOSIT_TELL.NOTHING,
  "group.leave-request": DEPOSIT_TELL.NOTHING,
  "message.new": DEPOSIT_TELL.MESSAGE,
  "message.edited": DEPOSIT_TELL.NOTHING,
  "message.deleted": DEPOSIT_TELL.NOTHING,
  "reaction.set": DEPOSIT_TELL.NOTHING,
  "pin.set": DEPOSIT_TELL.NOTHING,
  receipt: DEPOSIT_TELL.NOTHING,
  "dm.request": DEPOSIT_TELL.REQUEST,
  "dm.accept": DEPOSIT_TELL.NOTHING,
  "dm.close": DEPOSIT_TELL.NOTHING,
  "dm.cancel": DEPOSIT_TELL.NOTHING,
  "door.handover": DEPOSIT_TELL.NOTHING,
  "privacy.exempt": DEPOSIT_TELL.NOTHING,
  "profile.grant": DEPOSIT_TELL.NOTHING,
  "profile.want": DEPOSIT_TELL.NOTHING,
  "profile.changed": DEPOSIT_TELL.NOTHING,
  "profile.keys": DEPOSIT_TELL.NOTHING,
  "session.confirm": DEPOSIT_TELL.NOTHING,
  "retry.request": DEPOSIT_TELL.NOTHING,
  "retry.resend": DEPOSIT_TELL.NOTHING,
  "retry.decline": DEPOSIT_TELL.NOTHING,
  "tier.changed": DEPOSIT_TELL.NOTHING,
  "account.vanishing": DEPOSIT_TELL.NOTHING,
  "wallets.want": DEPOSIT_TELL.NOTHING,
  // An own device took this one's ask up: device plumbing, nothing to show.
  "handover.taken": DEPOSIT_TELL.NOTHING,
  "handover.groups": DEPOSIT_TELL.NOTHING,
  // An own device's history keys for this one: device plumbing, nothing to show.
  "archive.keys": DEPOSIT_TELL.NOTHING,
  wallets: DEPOSIT_TELL.NOTHING,
  // A file's fetch caps asked for and answered — device plumbing, nothing to show.
  "attachment.caps-want": DEPOSIT_TELL.NOTHING,
  "attachment.caps": DEPOSIT_TELL.NOTHING,
  // An own device's "missed calls seen": its person saw them there, nothing to show here.
  "calls.seen": DEPOSIT_TELL.NOTHING,
  // An own device answered or declined a ring: its person did it there, nothing to show here.
  "call.ring-word": DEPOSIT_TELL.NOTHING,
};

/**
 * What a copy of `event` tells the device it is sealed to. A copy to one of this
 * account's OWN devices tells nothing: its person wrote it.
 *
 * The table is by type; the body refines it where one type carries two acts: a
 * `pin.set` that pins tells PIN, one that unpins tells nothing (`main` pushed
 * for the first and never for the second).
 */
export function tellOf(
  event: Pick<DeliveryEvent, "type" | "body" | "groupTell">,
  toOwnDevice: boolean,
  /** The account the copy is for: a group message that mentions it tells MENTION. */
  recipientUserId?: string,
): DepositTell {
  if (toOwnDevice) return DEPOSIT_TELL.NOTHING;
  if (event.type === "group.message.new") {
    // MUTATION: a mention not told — a muted group stays silent for the one person it named.
    return recipientUserId !== undefined && event.groupTell?.mentioned?.includes(recipientUserId)
      ? DEPOSIT_TELL.MENTION
      : DEPOSIT_TELL.MESSAGE;
  }
  if (event.type === "group.pin.set") {
    // The group body is a ciphertext here: the plan states whether it pins.
    return event.groupTell?.pinned ? DEPOSIT_TELL.PIN : DEPOSIT_TELL.NOTHING;
  }
  if (event.type === "pin.set") {
    // The body is the one this account's planner encoded: a body that does not
    // read is a defect to surface, never a pin told by guess.
    // The plan form this account encoded (`DM_EVENT_SUITE`), before any seal.
    const read = readDmEvent(event.body, DM_EVENT_SUITE);
    if (read.type !== "pin.set") {
      throw new Error(`tellOf: a pin.set whose body reads as ${read.type}`);
    }
    return read.event.pinned ? DEPOSIT_TELL.PIN : DEPOSIT_TELL.NOTHING;
  }
  return TELL_OF_EVENT[event.type];
}

/**
 * Whether the server pushes the recipient's account for a copy (`urgent` in
 * `mailbox.deposit`): exactly when the copy has something to tell
 * its person. An interim measure:
 * until the iOS extension may drop a notification itself, a push for a
 * receipt, a hand-over or a declined request would show an iPhone "New
 * message". The server learns this one bit per deposit.
 *
 * Derived from the tell and from nothing else, so the bit the server reads and
 * the hint sealed inside can never disagree. A decoy tells nothing (the sealer
 * refuses one that does), so a decoy is never urgent.
 */
export function urgentOf(tell: DepositTell): boolean {
  return tell !== DEPOSIT_TELL.NOTHING;
}

/**
 * Whether a copy asks the server for a QUIET wake (`wake: "quiet"` in
 * `mailbox.deposit`, beside `urgent: false`): a READ RECEIPT to one of this
 * account's OWN devices. It tells its person nothing, so it is never urgent;
 * but the person read that chat on this device, and a sibling device behind
 * (not connected, so deaf to the mailbox topic) would keep the chat's
 * notification on screen until it was next opened. The quiet wake reaches it:
 * an iPhone gets a background push, an Android phone the deposit wake marked
 * `background`; it pulls, applies the cursor and takes the chat's
 * notifications down (`ownReadLanded.ts`), and shows nothing for the wake.
 *
 * And the same for the missed calls (`calls.seen`): the person
 * opened the Calls tab on this device, and a sibling behind would keep its
 * missed-call notice (and, on Android, the launcher badge it makes) until it was
 * next opened. The quiet wake lets it mark the calls seen and take the notices
 * down (`missedCallsSeen.ts`).
 *
 * And a ring an own device answered or declined (`call.ring-word`): the sibling it
 * also rang must hear it within moments, asleep or not, or it keeps the ring as missed and posts
 * a missed-call notice for a call its person took or turned down (`ownRingWord.ts`).
 *
 * Only these: every other own-device copy (a sent message's copy, a
 * reaction, a pin) is seen by the person on the device that made it and can
 * wait for the sibling's next pull. The server holds quiet wakes under half its
 * push budget (oramahost/mailboxpush.go), so reads never spend a message's push.
 */
export function quietWakeOf(event: Pick<DeliveryEvent, "type">, toOwnDevice: boolean): boolean {
  return (
    toOwnDevice &&
    // MUTATION: the ring's word left to the next pull — a sleeping sibling keeps a missed call.
    (event.type === "receipt" ||
      event.type === "group.receipt" ||
      event.type === "calls.seen" ||
      event.type === "call.ring-word")
  );
}

/**
 * C2's `sealDepositFor` (pinned): seal `body` for ONE device — the session
 * step, the sealed layer with the certificate and `sealed_at = serverNowMs`,
 * the deposit seal — writing the session in `tx`. Answers the wire, the
 * deposit kind it chose, and the anchor raise the step owes, which the caller
 * runs once `tx` has committed and never before. With `how.firstContact`
 * the deposit is an intro handshake (0x05): the reply door's token rides
 * inside the seal. `how.tell` is sealed in the deposit's outer layer.
 */
export type SealDepositFor = (
  tx: Tx,
  body: Uint8Array,
  target: DepositTarget,
  self: SelfSealContext,
  how: SealHow,
  /**
   * The wrap key the seal's turn read before `tx` began (`DeliveryWriteBatch`): the session is
   * loaded and saved with it. Absent: the sealer reads it itself.
   */
  held?: HeldWrapKey,
) => Promise<{
  blob: Uint8Array;
  kind: number;
  /** The pairwise session the copy was sealed on: what a retry later answers on. */
  sessionId: string;
  raiseAnchor: () => Promise<void>;
}>;

export interface DepositSealer {
  sealDepositFor: SealDepositFor;
  /**
   * Whether the seal to this device will start a session, and so wants a
   * one-time prekey claimed with its bundle: a first contact, or no active
   * session with the device. A seal on a session spends none — claiming one
   * for every copy burned the door's claim budget (20 an hour) and stopped a
   * chat's deposits after twenty acts. `newSession`: the seal starts one
   * whatever is held (a first contact, a hand-over forced to a new session for its proof), so it
   * always wants one.
   */
  needsOneTimePrekey(userId: string, deviceId: string, newSession: boolean): Promise<boolean>;
  /**
   * Whether the session this device holds active with the device is one it STARTED and the peer
   * has not answered (its handshake is carried again by every seal on it). A hand-over
   * that must carry a proof is sealed on it rather than on a new one: no second session and no
   * second one-time prekey while the first forced one waits for its answer.
   */
  holdsUnansweredSession(userId: string, deviceId: string): Promise<boolean>;
  /**
   * Whether a failure of `sealDepositFor` is a final answer for that device (a
   * roster that does not verify, no device keys published), and its name; null
   * when retrying can change it. Not pinned: the transport needs the answer,
   * and only the sealer knows it.
   */
  refusalOf(err: unknown): string | null;
  /**
   * The roster proof a handshake to `peerUserId` carries, or null when the contact
   * already holds this account's head (its last `holds_roster`) or is no contact. Read outside
   * any transaction: it may read this account's own chain over the network.
   */
  rosterProofFor(peerUserId: string): Promise<PreparedRosterProof | null>;
}

// ── opening ─────────────────────────────────────────────────────

/** What an opened deposit became. */
export type OpenOutcome =
  /** Opened, the certificate checked, the event decoded: apply it. */
  | { kind: "event"; event: OpenedDmEvent }
  /** A group content event from a 0x20 deposit, opened and proved. */
  | { kind: "groupEvent"; event: OpenedGroupEvent }
  /**
   * A group deposit nothing was stepped for that cannot open YET: its
   * sender's chain key has not arrived. It waits unopened — position and
   * conversation are inside the ciphertext, so there is no row to place — and
   * the key's arrival makes it due (`makeKeyWaitsDueForChain`: the waits of that chain alone).
   */
  | {
      kind: "wait";
      /**
       * `member-pending`: the sender is an invitee at this device's head, its accept not
       * applied here yet (two accepts at once: the loser's is re-authored on the winner).
       * Judged before any chain moved; the head's move makes it due.
       * `sender-unverified` / `sender-unlisted`: a pairwise deposit from a device the sender's
       * roster held here does not list (or no roster held): nothing was derived, so it waits
       * unopened and the roster's review makes it due (`SENDER_TRUST_REVIEWED`). Filed under
       * `sender-unknown`, its own name in `why`. Never a refusal: that is a revoked device.
       * `awaiting-session`: a pairwise ratchet envelope no session here recognises — written
       * after a handshake this device has not taken in yet; the session landing makes it due.
       * Filed under `sender-unknown` too, its own name in `why`.
       * `sender-credential-pending`: a group deposit whose certificate names a device the
       * sender's roster held lists, with no credential of it here to verify the certificate by
       * (nothing stepped: the chain opens after the certificate). Filed under `sender-unknown`,
       * its own name in `why`; a door read serving the credential or its handshake landing
       * makes it due.
       */
      reason:
        | "awaiting-key"
        | "member-pending"
        | "roster-ahead"
        | "update-required"
        | "sender-unverified"
        | "sender-unlisted"
        | "awaiting-session"
        | "sender-credential-pending";
      senderUserId: string;
      /**
       * `sender-unverified` / `sender-unlisted`: the sender's roster version the verdict was
       * judged by (0: none held). Only a review that holds a newer one makes it due.
       */
      rosterVersion?: number;
      /** The opener's own words for why the sender cannot be judged yet. */
      detail?: string;
      /**
       * `awaiting-key` / `member-pending`: the private group the deposit's payload names (its
       * context is outside the chain's ciphertext). Kept on the held wait so leaving or deleting
       * the group releases it.
       */
      groupId?: string;
      /**
       * `awaiting-key`: the chain the message waits for and its place on it, from the payload's
       * context (outside the ciphertext). Kept on the held wait: what a `group.key-want` names
       * and its lowest number.
       */
      keyChain?: {
        senderDeviceId: string;
        epoch: number;
        messageNumber: number;
        /** Behind a held chain: asked for at its filing, not after `KEY_WANT_AFTER_MS`. */
        behind?: true;
      };
    }
  /**
   * Opened (the session stepped, so the bytes must be kept) but not judged yet:
   * the certificate was minted at a roster this device does not hold
   * (`roster-ahead`), its device is listed by the roster held with no credential of
   * it here (`sender-credential-pending`, local 0295), or the layer carries an
   * extension this build cannot read (`update-required`). `sealedPlaintext` is the
   * opened layer sealed under this device's own key, to be judged again by `reverify`.
   */
  | {
      kind: "keep";
      reason: "roster-ahead" | "update-required" | "sender-credential-pending";
      senderUserId: string;
      /**
       * The sender device the deposit's hint named: what the sender step judges the held keys by
       * before the kept bytes are judged again (`DepositPipeline.retryOpened`).
       */
      senderDeviceId: string;
      sealedPlaintext: string;
    }
  /**
   * Refused by name (an envelope that does not open, any other certificate refusal).
   * `detail`: the opener's own words for an envelope that did not open — which fact
   * behind the name (a revoked device, no roster held, a roster that lacks it).
   */
  | {
      kind: "refused";
      reason: string;
      detail?: string;
      /**
       * A session's refusal only (`open:ratchet-refused`): did the
       * message's body open before it was refused — was it written by the peer? Absent when the opener does not say (another refusal, or an opener that does
       * not carry it yet): absent is not `false`, and is logged as unknown.
       */
      authenticated?: boolean;
    };

export interface DepositOpener {
  /**
   * Open one deposit in `tx`: the session step is written in it, whatever the outcome.
   * `held`: the wrap key the page read before `tx` (`withWrapKeyHeld`), for a pairwise
   * session's open and save; absent, the opener reads it itself.
   */
  open(
    input: {
      deposit: OpenedDeposit;
      mailboxSeq: number;
      depositedMin: number;
      held?: HeldWrapKey;
      /** The facts the deposit's transaction reads once (`DepositStanding`, bound to `tx`). */
      standing?: DepositStanding;
    },
    tx: Tx,
  ): Promise<OpenOutcome>;
  /** Judge again a deposit kept opened; no session steps. */
  reverify(
    input: {
      sealedPlaintext: string;
      senderUserId: string;
      mailboxSeq: number;
      depositedMin: number;
      /** The kind the deposit came as: what the placement rule judges. */
      depositKind: number;
    },
    tx: Tx,
  ): Promise<OpenOutcome>;
}

/**
 * The sender's roster, before anything is opened: a certificate
 * is judged against it, and a handshake cannot be judged without it.
 */
export interface SenderRosters {
  /**
   * Held, and fresh enough to judge a certificate (an hour) — and, given the deposit's hinted
   * sender device and when this device received its page, a read that could judge it: a device the roster held lists but the read shows not published is read
   * again once per page (a sibling just admitted publishes after its approval); a device the read
   * does not list is read again only while the read is older than the roster this device holds
   * verified. The hint is untrusted: it never causes more than that.
   */
  isFresh(userId: string, sender?: { deviceId: string; pulledAtMs: number }): Promise<boolean>;
  /**
   * Read it again through a CONTACT door of `userId`'s (this account: its own door): each door
   * that answers DOOR_CLOSED is marked closed (`markClosedNow`) and the next asked; an intro or
   * QR door is never read (it would spend an intro token on a check, or meet a door minted for
   * handshakes). False: the named fact "no contact door" — no socket was asked. Throws the first
   * unanswered failure (a socket, `RATE_LIMITED`) when no door answered: that sender's fact.
   */
  refreshViaHeldDoor(userId: string): Promise<boolean>;
  /**
   * Whether `deviceId` issued a door of `userId`'s this device holds recorded closed: its
   * capabilities were ended by the server, so a proof it carries (genuine links ending where it
   * was listed) is never the verdict on it (a stolen phone after the owner's recovery).
   */
  issuedClosedDoor(userId: string, deviceId: string): Promise<boolean>;
  /**
   * Read the roster behind a reply door (`door.keys`), verify it (TOFU on first
   * contact), keep it, and answer whose door it is, and whether the roster it served was judged
   * current (`rosterCurrent`: accepted or unchanged; a refused, rolled-back or equivocating chain
   * is not, and vouches for no one). `how`: what the read is for, and whether
   * the token came in a received request or from a friend code this device scanned.
   */
  readReplyDoor(
    replyDoorToken: string,
    how: { cls: DoorClass; door: "carried" | "qr" },
  ): Promise<{ userId: string; rosterCurrent: boolean }>;
  /**
   * The roster proof a `0x06` deposit carried, judged by the door read's judge and
   * stored: `listed` when the roster this device now holds lists the hinted device (the deposit
   * is judged as a sender whose roster is held), `not-listed` when it does not, `refused` by
   * name (a forged or rolled-back segment, an unpinned account, a door that is another
   * account's). Throws only what a door read throws for want of the network. Unbuilt, a 0x06
   * deposit is a fault (`NotWiredError`), never a silent drop.
   */
  acceptCarried?(
    userId: string,
    deviceId: string,
    proof: RosterProofWire,
    /**
     * Where the deposit is judged. `page`: a page never reads a door — a
     * door-form proof whose answer is not remembered throws `DoorFormReadOwedError` and the
     * pipeline holds the deposit while it reads the door off the page. `page-read`: that read,
     * budgeted as a page's (refused door-form reads per hinted account, `DOOR_FORM_PAGE_BUDGET`).
     * `retry`: the retry pass (never budgeted: bounded by its own held reads a pass). Absent:
     * `page-read`.
     */
    opts?: { where: "page" | "page-read" | "retry" },
  ): Promise<CarriedRosterVerdict>;
  /**
   * Whether `refreshViaHeldDoor(userId)` has a door to read through (a contact door of the
   * account; this account: its own door), read locally with no socket. A page never makes that
   * read: a sender it would read is filed for the retry pass, and one with no door
   * is judged as before (nothing to read). Absent: every not-fresh sender is left to the retry pass.
   */
  holdsReadDoor?(userId: string): Promise<boolean>;
}

/** What a carried roster proof proved (`SenderRosters.acceptCarried`). */
export type CarriedRosterVerdict =
  | { kind: "listed" | "not-listed"; rosterVersion: number; advanced: boolean }
  /**
   * `advancedTo`: the links before the refused one were genuine and stored, and moved the held
   * roster to this version — a review is owed for that part, though the proof is refused.
   */
  | { kind: "refused"; reason: string; advancedTo?: number };

/**
 * A hinted account's door-form reads came back refused `DOOR_FORM_PAGE_BUDGET.refusedReads` times
 * inside pages within its window: the proof is not read in this page. Never a refusal of the
 * deposit — it waits by name (`roster-rate-limited`) and the retry pass reads it, unbudgeted.
 */
export class DoorFormReadsSpentError extends Error {
  constructor() {
    super("DOOR_FORM_READS_SPENT: this account's refused door-form reads are spent for the period");
    this.name = "DoorFormReadsSpentError";
  }
}

/**
 * A door-form roster proof met in a PAGE whose door's answer is not remembered (7 of 11 such reads answered DOOR_CLOSED while the whole page waited 17-24 s). The page
 * reads no door: the deposit is held by name (`proof-door-unread`) and the door is read off the
 * page, once per token; its landing wakes what it held, and the retry pass takes the remembered
 * answer with no socket.
 */
export class DoorFormReadOwedError extends Error {
  constructor() {
    super("DOOR_FORM_READ_OWED: a page reads no door; the proof's door is read off the page");
    this.name = "DoorFormReadOwedError";
  }
}

/** Seals bytes under this device's own key, for what the device must keep at rest. */
export interface OwnSeal {
  seal(bytes: Uint8Array): Promise<string>;
  open(sealed: string): Promise<Uint8Array>;
}

// ── the group seams ─────────────────────────────────────────────────────────

/**
 * C3's sender-key adapter, the author's half: step the chain
 * ONCE for `plaintext` (minting an epoch first when the head moved or rotation
 * is due) and answer the group payload every member's deposit will carry. The
 * chain state commits in `tx`, the payload is kept on the row and never
 * re-stepped. Until C3 registers it, it throws `NotWiredError`.
 */
export interface GroupBodySealer {
  seal(
    tx: Tx,
    input: {
      conversationId: string;
      plaintext: Uint8Array;
      /** A message or an edit: the author keeps its chain key for a retry. */
      message?: { messageId: string; versionId: string };
      /** The log head the plaintext names as its position, kept with the key. */
      logAt?: { rev: number; entryHash: string };
    },
  ): Promise<{ payload: Uint8Array; epoch: number; messageNumber: number }>;
}

/**
 * C3's sender-key adapter, the reader's half: open one group payload
 * under the sender's accepted chain, committing the chain step in `tx`. "wait":
 * no key yet (nothing stepped); "refused": it can never open, by name.
 */
export type GroupPayloadOpening =
  | { kind: "opened"; plaintext: Uint8Array }
  | {
      kind: "wait";
      reason: "awaiting-key";
      /** The chain it waits for and its number on it (the payload's context). */
      senderDeviceId: string;
      epoch: number;
      messageNumber: number;
      /**
       * The chain is held and verified and stands PAST this message: nothing but its author's
       * one-shot key will open it, so its want is asked at the filing.
       */
      behind?: true;
    }
  | { kind: "refused"; reason: string };

export interface GroupPayloadOpener {
  open(
    input: {
      payload: Uint8Array;
      /** The sender the certificate proved, and the payload must name. */
      sender: { userId: string; deviceId: string };
    },
    tx: Tx,
  ): Promise<GroupPayloadOpening>;
}

/**
 * A private group's log as the transport reads it (`groupChainRead.ts`): the head
 * state's members, and when a removed member left. Passed in by the composition
 * root, so this directory depends on a signature and not on C1's file.
 */
export interface GroupMembershipSource {
  /** ACCEPTED members at the head with their join floors; null: no group held under this id. */
  head(
    conversationId: string,
    tx: Tx,
  ): Promise<{
    members: ReadonlyArray<{
      userId: string;
      role: GroupRecipient["role"];
      accepted: boolean;
      joinedAtSeq: number;
    }>;
  } | null>;
  /**
   * The `createdAt` (ms) of the link at which `userId` stopped being an ACCEPTED
   * member, or null when it still is or never was.
   */
  removedAtMs(conversationId: string, userId: string, tx: Tx): Promise<number | null>;
  /**
   * Whether this device's copy of the group's log is provably behind: it holds a
   * receipt for an entry it has not applied, or no readable base yet. A sender the head does
   * not list may then be one the unread entries admit (such a sender waits instead of being dropped).
   */
  knownBehind(conversationId: string, tx: Tx): Promise<boolean>;
  /**
   * This device's head may miss a departure, and no sender the head lists is judged on it: a
   * live log whose held receipts reach above its tail, or one waiting to be wrapped again whose
   * unread entries show a departure in their clear half. Narrower than `knownBehind` on purpose:
   * a member left out of a rekey keeps reading its group while nothing says anyone left.
   */
  behindOnDepartures(conversationId: string, tx: Tx): Promise<boolean>;
  /**
   * The log head this device applied for the group (or its room's group): what a message sealed
   * now names as its position; null while no head is held.
   */
  position(conversationId: string, tx: Tx): Promise<{ rev: number; entryHash: Uint8Array } | null>;
  /**
   * The members ACCEPTED now who may be sent something about a message sealed at log rev
   * `messageRev` (`followUpReach`, `glogBindings.ts`): an edit goes to them and no one else.
   * `unknown`: this device holds no membership at that rev, and nothing is sent.
   */
  followUpReach(
    conversationId: string,
    messageRev: number,
    tx: Tx,
  ): Promise<{ kind: "reach"; users: Set<string> } | { kind: "unknown" }>;
}

/** What the group half of the transport needs; unbuilt, each call throws `NotWiredError`. */
export interface GroupPorts {
  sealer: GroupBodySealer;
  opener: GroupPayloadOpener;
  membership: GroupMembershipSource;
}
