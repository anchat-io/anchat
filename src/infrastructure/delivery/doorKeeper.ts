/**
 * THE DOORS THIS ACCOUNT HOLDS AND HANDS.
 *
 * A door is a capability into one account's mailboxes. The account that owns
 * the mailboxes mints doors and HANDS them to a contact; the contact deposits
 * through them, and reads the owner's keys, profile and presence through them. The door is the whole relation: nothing on the server says who
 * holds which door, so a block that closes the doors closes everything in one
 * act, and the blocked side sees exactly what it sees of a phone that has been
 * away for a week.
 *
 * What this module keeps, all of it in account records, never in a
 * table of its own:
 *
 *   door-pool:<device>  the doors THIS device minted and that are still alive,
 *                       handed or not (`door.mint`, 32 at a time). A door is
 *                       "unhanded" while no contact record names it in
 *                       `doors_to_peer`. Each device keeps its own pool, so any
 *                       device can hand a door at once (an accept, a QR).
 *   contact:<peer>      the relation: its conversation and generation, its
 *                       state, the doors the peer handed us (`doors_from_peer`,
 *                       the newest two kept), the doors we handed the peer
 *                       (`doors_to_peer`, ids only), the ring key the peer
 *                       handed us, its intro door, our privacy
 *                       exceptions for them.
 *   own-doors:self      doors into our own mailboxes, for own copies.
 *   intro:self          the intro door, rotated every epoch by the primary.
 *
 * WHY RECORDS ARE READ FROM THE LOCAL CACHE TABLE. `AccountRecords.read` takes
 * no transaction, and every change here is read-modify-write of a
 * record inside the transaction that queues what follows from it (the
 * hand-over, the revoke). A read outside that transaction could be overtaken
 * by another writer before the put; a read on a fresh connection from inside
 * the callback would wait for the transaction that waits for it. So the
 * opened copy is read from `account_records_local` (migration 0207)
 * through the caller's own `tx`, and written back with
 * `AccountRecords.put` in the same `tx`.
 *
 * Nothing here talks to a door socket: deposits are C1's DepositScheduler, which
 * asks THIS module for a door (`DoorSource`). The one network call made here is
 * `door.mint`, on the credential socket — a door is minted by the account that
 * owns the mailbox, from a session bound to its device.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import {
  closeUnsentRelationRows,
  releaseDeadlineWait,
  rotationRevokesTo,
  unsentRelationRow,
} from "@/data/repositories/OutboxRepository";
import { MAX_SERVER_OFFSET_MS } from "@/data/crypto/v2/rosterPolicy";
import { logger } from "@/infrastructure/logger";
import { randomBytes } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import { handedRingKey } from "@/data/crypto/v2/ringKey";
import type { RecordsRootSource } from "@/infrastructure/records/recordsRoot";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import {
  coMemberConversationId,
  isCoMemberConversationId,
  withoutLegacyStamp,
  type RecordKind,
} from "@/data/crypto/v2/accountRecord";
import {
  FORCED_CO_MEMBER_HANDOVERS,
  HANDED_DOORS_KEPT_PER_PEER,
  HANDOVER_POOL_RESERVE,
  HANDOVER_SEAL_WAIT_MS,
  NON_PRIMARY_STATEMENT_DELAY_MS,
  NON_PRIMARY_DUTY_DELAY_MS,
  STAND_IN_DOOR_MARGIN_MS,
  STATED_DOOR_MARGIN_MS,
  DOOR_READY_WAIT_MS,
  POOL_FILL_RETRY_MS,
} from "@/config/deliveryTiming";
import { DomainError } from "@/core/use-cases/messages/sendMessage";
import { FIRST_OF_RELATION_FIELD, HANDOVER_DOOR_REVOKED, type HandoverSeal } from "./interfaces";
// A value read at call time only (`handoverRefused`): the module cycle with rosterProofSource
// (which reads contacts through this module) resolves before either is called.
import { ROSTER_PROOF_UNFIT } from "./rosterProofSource";

/**
 * How the relations are listed: C4's records repository (`listByKind`, its
 * cached records read through the caller's `tx`, the write connection (`fresh`) or the read
 * connection), narrowed to what is read here. The `contacts` table is C4's projection for
 * the screens and `relationOf`, never a list walked here.
 */
export interface AccountRecordList {
  listByKind(
    kind: RecordKind,
    via?: Tx | "fresh",
  ): Promise<Array<{ key: string; epoch: number; body: unknown; deleted: boolean }>>;
}

/**
 * What a door pass reads ONCE at its start and hands to each of its steps: whether this device is
 * the primary, the devices the verified own roster lists, and whether its account records are
 * current. Standing facts of the account, read fresh for this pass only and never kept past it:
 * a step that acts re-reads what it acts on through its transaction, and a change to any of
 * them (the own roster's recording, the records becoming current) runs the pass again whole.
 */
export interface DoorPassFacts {
  primary: boolean;
  /** Null: no verified own roster held (`DoorKeeperDeps.ownDeviceIds`). */
  ownDeviceIds: ReadonlySet<string> | null;
  recordsCurrent: boolean;
}

// --------------------------------------------------------------------------
// Record bodies

export interface HandedDoor {
  door_id: string;
  token: string;
  expires_min: number;
}

export interface DoorFromPeer extends HandedDoor {
  /** The peer device that handed it (its caps die with that device). */
  issuer_device: string;
  /** When a deposit through it was answered DOOR_CLOSED (ms); absent while open. */
  closed_at?: number;
  /**
   * ms: when this account first received it: the newest received is asked first and
   * named as held (`openDoors`). Absent: received before the field, ranked after every stamped one.
   */
  received_at?: number;
  /**
   * A version of the peer's verified roster that lists `issuer_device`: the one the
   * merging device held when the hand-over that carried it opened (a deposit from a device its
   * roster does not list waits, unopened). A held roster at least this new that no longer lists
   * the issuer proves the device removed; an older one proves nothing. The merge keeps the lower.
   * Absent: never judged by a roster (`mergeHandover` closes it on no roster's word).
   */
  listed_in?: number;
}

/**
 * The peer's intro door as a contact record holds it. `closed_at`: a read or a
 * deposit through it was answered DOOR_CLOSED (ms), and it is never asked again
 * (the peer's intro door died with their device or account, a Forget among them).
 * A closed intro door and no intro door are two facts: the closed one is kept,
 * so the record merged from a sibling that still holds it open cannot reopen it.
 */
export interface PeerIntroDoor extends HandedDoor {
  closed_at?: number;
}

/**
 * A door we handed the peer, with its token: once handed, the contact record is
 * the door's only record (the pool holds unhanded doors alone), and a request
 * or a QR handshake names it as the reply door.
 */
export interface DoorToPeer {
  door_id: string;
  token: string;
  expires_min: number;
  issued_by_device: string;
  /** ms */
  handed_at: number;
  /**
   * The contact's `to_gen` it was handed under: a door of an older generation was
   * revoked with every other (`revokeAllHandedTo`), and the merge drops it. Absent: 0.
   */
  gen?: number;
  /**
   * Its hand-over was sealed with its own roster proof, or through a stranger's door as a first
   * contact (6e U1, `markHandedSealed`): the peer opens it holding no door of ours.
   */
  proofed?: boolean;
  /** Its hand-over was sealed plain (`markHandedSealed`): judged by a door the peer named. */
  plain?: boolean;
  /**
   * Handed by a hand-over row (`queueHandover`): with neither `proofed` nor `plain`,
   * that row is not sealed yet, and while it may still land the pass hands the contact nothing
   * more (`awaitsSeal`). Every flag only ever turns on, so the merge keeps each if either copy has it.
   */
  queued?: boolean;
  /**
   * Its hand-over row was parked, out of attempts (`handoverParked`): sent again only
   * by a boot, so it no longer holds the contact's next hand-over (`awaitsSeal`).
   */
  parked?: boolean;
  /** Handed in a group's door box (`PairDoors.handDoorFor`), not by a hand-over. */
  box?: boolean;
}

/**
 * `co_member`: no DM, a private group's co-member reached through
 * pair doors. Everything below that holds for a contact holds for it.
 */
export type ContactState = "requested_out" | "requested_in" | "active" | "co_member" | "closed";

/** Every state a relation can be in: a listing of every contact record held. */
const ALL_CONTACT_STATES: readonly ContactState[] = [
  "requested_out",
  "requested_in",
  "active",
  "co_member",
  "closed",
];

/** The `conversation_id` a co-member's record carries (defined beside the merge that reads it). */
export { coMemberConversationId, isCoMemberConversationId };

export interface ContactBody {
  conversation_id: string;
  /** This account's generation of the relation; never lowered for a new one (`receivedGeneration`). */
  generation: number;
  /** The generation the relation's events carry, when it differs (`wireGeneration`). */
  wire_gen?: number;
  /**
   * On a record that names no conversation: the DM whose close left it (`closedRecord`). The
   * merge holds it as that DM's end; a sibling that lays it erases that DM alone.
   */
  ended_conv?: string;
  state: ContactState;
  /** ms */
  state_at: number;
  doors_from_peer: DoorFromPeer[];
  doors_to_peer: DoorToPeer[];
  /** `K_ring(peer→us)` as the peer handed it; the higher generation wins. */
  peer_ring_key?: { key: string; generation: number };
  peer_intro?: PeerIntroDoor;
  /** `voice_mask` never leaves this account's devices (see accountRecord.ts). */
  exempt: { ghost_trail: boolean; wallet_cloak: boolean; voice_mask: boolean; set_at: number };
  /**
   * The friend QR of ours whose scan made THIS generation (its door id):
   * how the screen that shows a code tells it was used, and by whom. Written by
   * the automatic accept only; a later generation (`newContact`) never carries it.
   */
  via_qr?: string;
  /**
   * The friend QR (its door id) THIS phone scanned to make a request,
   * written with the request and carried to this account's other devices by the
   * record. A request born of a scan is not a request a person sent or waits on:
   * the phone that showed the code accepts it at once, so no list of requests
   * shows it (`scannedRequests`). A later generation (`newContact`) never
   * carries it.
   */
  scanned_qr?: string;
  /**
   * A received request (`requested_in`) whose requester's tier is not judged yet (`judgeRequestTiers`): no list shows it, and no conversation is laid for it, until a verified
   * tier certificate allows it. Cleared when allowed; a refusal closes the record.
   */
  tier_check?: "pending";
  /** The private groups this account is the peer's co-member through. */
  via_groups?: string[];
  /** Introduction doors named for the peer and not yet proved (co-members are handed doors through the log's slots and invitations, so none is written now). */
  intro_pending?: IntroPending[];
  /** ms: when a third member was last asked to re-introduce the peer. */
  intro_asked_at?: number;
  /** ms: when a re-introduction relay last handed the peer a door. */
  intro_relayed_at?: number;
  /**
   * The version of OUR roster the peer last said it holds (its newest `door.handover`'s
   * `holds_roster`): where a roster proof to it starts. Absent: it never said, and a
   * proof starts at our genesis.
   */
  peer_holds_roster?: number;
  /**
   * The version of the PEER's roster this account last re-handed its doors for after a
   * revocation (`PairDoors.rehandAfterRevocation`): one re-hand per roster head, for
   * every group the pair shares (the second group's page of the same revocation would revoke the
   * door the first group's box had just handed over). Absent: never re-handed.
   */
  rehanded_for_roster?: number;
  /**
   * ms: when this account last looked the peer up by name for want of any door to it
   * (`reachDoorlessContacts`): at most once per `DOORLESS_LOOKUP_EVERY_MS`, so a contact
   * whose name finds nothing does not spend a lookup token every pass.
   */
  doorless_lookup_at?: number;
  /** The peer's username as verified here (`recordContactIdentities`). */
  verified_handle?: string;
  /** The peer's account key as pinned here, base64 (`recordContactIdentities`). */
  pinned_account_key?: string;
  /**
   * This account accepted the relation and the requester has not been heard from under it since: `door_ids` the doors the hand-overs our accept rides behind
   * carried (the accept's, a re-answer's, a doorless reach's; at most `ACCEPT_DOORS_KEPT`, the
   * newest), `at` when the first accept was queued and `cleared_at` when it was confirmed (the
   * SERVER's clock as the writer read it; never compared with another device's clock). Confirmed
   * only by a fact the requester's activation alone produces (`mergeHandover`,
   * `applyIncomingAccept`): a word of the peer's naming one of those doors as held (`holds_door`,
   * which only a device that merged such a hand-over can say: the activation's hand-over names
   * the door it received last), or the peer's own accept of the relation (crossed requests: it
   * holds the relation active itself).
   * Unconfirmed while present and not cleared (`acceptUnconfirmed`): the accept may have gone to a
   * reply door that died before it was read, so a door of the peer's arriving re-queues it, the
   * doorless reach queues it behind its hand-over, a re-ask is answered with it again
   * (`applyIncomingRequest`), and the chat says it waits for the contact's device. Absent: never
   * said (an older relation, a requester's own record). Two facts, two shapes: a cleared one is
   * kept, so a sibling's copy from before the clear cannot bring the wait back.
   */
  accept_unconfirmed?: { at: number; door_ids: string[]; cleared_at?: number };
  /**
   * When the request of this relation was asked, on the SERVER's clock (ms):
   * the requester's `wordNow` at the request, sent as its `created_at`; the receiver's copy is
   * that `created_at`. What the thirty days count from on both sides (`requestExpired`), and what
   * a re-ask sends again. Absent on a record written before it: `state_at` stands for it.
   */
  asked_at?: number;
  /**
   * The reply door THIS request handed (a `requested_out` record's): the door
   * the peer's answer goes to, with when it was handed (server clock, `wordNow`: the later wins
   * the merge). A request is due a re-ask only when this door is dead — no other door handed the
   * peer (a co-member's pair doors) carries an answer to it. Stripped when the relation turns
   * active; a `closed` record that still holds it is a request of ours that closed unanswered.
   * Absent on a request written before it: the door handed at the request's own moment
   * (`handed_at` = `state_at`, `requestWithin`) is that door.
   */
  reply_door?: { door_id: string; at: number };
  /**
   * The door of OURS the peer last said it holds: a hand-over's
   * `holds_door`, or `null` for a door-bearing hand-over that named none and for a door adopted
   * from its box (it reaches us by no door of ours, so it says none) — with when this account
   * received the word. Last writer wins on `at`. Only the door it names counts as the peer's
   * road to us (`statedDoors`); the word admits nobody, it only spares a proof or a box.
   */
  peer_names?: { door_id: string | null; at: number };
  /**
   * The door of the PEER's this account last told it it holds (the `holds_door` of the newest
   * hand-over or statement queued), and when — on the SERVER's clock (`wordNow`: the
   * one clock the siblings that merge it share); `door_id: null` once the hand-over that told it was
   * refused (a superseding word: a delete would come back from a sibling's copy). A
   * statement is owed while `heldDoorToState` differs from it (`handoverDue`).
   */
  named?: { door_id: string | null; at: number };
  /** The generation of the doors handed to the peer, raised by `revokeAllHandedTo`. Absent: 0. */
  to_gen?: number;
  /**
   * The device whose `revokeAllHandedTo` raised `to_gen` to its value. Two copies of
   * one generation raised by two devices are two revocations from one base, neither of which saw
   * the doors the other handed after its own: the merge raises the generation once more, dropping
   * both (`mergeContact`). Absent: raised by a new relation or an older build, never judged.
   */
  to_gen_by?: string;
  /**
   * Handed doors revoked one by one, each with its expiry (`revokeHandedDoors`): the
   * merge drops a handed door named here, as `to_gen` drops all of them.
   */
  revoked_to?: Array<{ door_id: string; expires_min: number }>;
  /**
   * A rotation's revoke waits behind its hand-over (`handOverThenRevokeAll`):
   * the rotation that raised `to_gen` to `gen` defers its `door.revoke` behind the hand-over of
   * `door_id` until `until` (ms on the SERVER's clock as the writer read it, `wordNow`: the one
   * clock siblings share); `until: 0` once the revoke was released (`releaseDeferredRevoke`, the
   * one transition). While it stands, `revokeUnlistedIssuedDoors` revokes nothing for the peer
   * (`revokeDeferred`). The merge keeps the higher `gen`, and for one the lower `until`.
   */
  revoke_deferred?: { gen: number; door_id: string; until: number };
  /**
   * The last word on a hand-over refused for good (`handoverRefused`): when, and how
   * long the pass waits before it hands another; `wait_ms` 0 once a hand-over landed
   * (`handoverLanded`). `at` on the SERVER's clock (`wordNow`). Last writer wins on `at`.
   */
  handover_refused?: { at: number; wait_ms: number };
}

/**
 * How often an `active` contact with no door open to it at all is looked up again by name: a
 * day. The lookup costs one lookup token (25 a day per device); a contact that renamed or left the
 * directory is asked once a day, not every door pass, and the day matches the token budget.
 */
export const DOORLESS_LOOKUP_EVERY_MS = 24 * 60 * 60 * 1000;

/**
 * At most this many doorless contacts are looked up by name in one door pass, chosen at random
 * among those due: a recovered account with fifty contacts reaches them over a day of passes
 * instead of fifty per-name lookups from one address in a minute, which would link the set.
 */
export const DOORLESS_LOOKUPS_PER_PASS = 2;

/**
 * A doorless lookup runs only while the wallet holds MORE than this many lookup and intro tokens:
 * the person's own searches and requests are never refused for a background reach.
 */
export const DOORLESS_TOKEN_RESERVE = 5;

/**
 * How long a request of ours stands unanswered: thirty days from the
 * moment it was asked (its `created_at`, the `requested_out` record's `state_at`). Until then a
 * request whose reply door died is asked again (`reaskUnansweredRequests`); past it the request
 * is closed by name as expired, never left pending for good.
 */
export const REQUEST_UNANSWERED_CLOSE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * When the request `contact` holds was asked, on the server's clock (`asked_at`). A record written
 * before the field stands on its `state_at` — the requester's device clock at the request (which
 * it sent as `created_at`), the receiver's at its arrival — so such a record is judged within the
 * skew its device's clock had then (`MAX_SERVER_OFFSET_MS` is what a device trusts).
 */
export function askedAtOf(contact: Pick<ContactBody, "asked_at" | "state_at">): number {
  return contact.asked_at ?? contact.state_at;
}

/**
 * Whether the request `contact` holds — ours (`requested_out`) or theirs (`requested_in`) — was
 * asked `REQUEST_UNANSWERED_CLOSE_MS` ago or more, against `serverNowMs` (the server's clock as
 * this device reads it: a device whose own clock runs a month ahead closes nothing).
 */
export function requestExpired(
  contact: Pick<ContactBody, "state" | "state_at" | "asked_at">,
  serverNowMs: number,
): boolean {
  return (
    (contact.state === "requested_out" || contact.state === "requested_in") &&
    serverNowMs - askedAtOf(contact) >= REQUEST_UNANSWERED_CLOSE_MS
  );
}

/**
 * The reply door THIS request handed (`reply_door`), or for a request written before the field
 * the door handed at the request's own moment; null when neither is on the record.
 */
export function requestReplyDoorId(contact: ContactBody): string | null {
  if (contact.reply_door) return contact.reply_door.door_id;
  return contact.doors_to_peer.find(d => d.handed_at === contact.state_at)?.door_id ?? null;
}

/** The doors of our accept's hand-overs a contact record keeps (`accept_unconfirmed.door_ids`). */
export const ACCEPT_DOORS_KEPT = 8;

/**
 * `contact` with `doorId` — a door a hand-over our accept rides behind carried — among the doors
 * whose naming confirms the accept: a wait begun at `atServer` when none
 * stands; a confirmed one is left as it is (a confirmed accept is never sent again).
 */
export function withAcceptDoor(
  contact: ContactBody,
  doorId: string,
  atServer: number,
): ContactBody {
  const held = contact.accept_unconfirmed;
  if (held?.cleared_at !== undefined) return contact;
  const doors = [...(held?.door_ids ?? []).filter(d => d !== doorId), doorId].slice(
    -ACCEPT_DOORS_KEPT,
  );
  return { ...contact, accept_unconfirmed: { at: held?.at ?? atServer, door_ids: doors } };
}

/** Whether this account's accept of the relation still waits for the requester's word. */
export function acceptUnconfirmed(
  contact: Pick<ContactBody, "state" | "accept_unconfirmed">,
): boolean {
  return (
    contact.state === "active" &&
    contact.accept_unconfirmed !== undefined &&
    contact.accept_unconfirmed.cleared_at === undefined
  );
}

/**
 * What the chat of `contact` says while its friendship cannot reach the peer yet:
 * an `active` relation this account accepted, whose requester has not been heard from
 * since, and that holds no open door of the peer's — the accept went to a reply door that died,
 * and every message waits for a door. A door held, or the requester heard, and it is a contact
 * like any other. Never decided by the door alone: an active contact with no door whose accept
 * was confirmed (doors that ran out) is not this state.
 */
export function awaitsPeerDevice(contact: ContactBody, nowMin: number): boolean {
  return acceptUnconfirmed(contact) && openDoors(contact.doors_from_peer, nowMin).length === 0;
}

/**
 * The minute `awaitsPeerDevice` next changes by itself, or null: while the accept is unconfirmed
 * and doors of the peer's are open, the moment the last of them expires (a fact on the record,
 * not a poll). Any other change comes with a put of the record.
 */
export function peerDeviceWaitChangesAtMin(contact: ContactBody, nowMin: number): number | null {
  if (!acceptUnconfirmed(contact)) return null;
  const open = openDoors(contact.doors_from_peer, nowMin);
  return open.length === 0 ? null : Math.max(...open.map(d => d.expires_min));
}

/**
 * The tokens' word on a pass of doorless lookups, and the private lookup of a contact's verified
 * handle (C5's `privateLookup`) with its account key checked against `accountKey` (the one
 * the record pinned) before any of the served roster is believed: the account found and its
 * intro door, or null when the name finds nothing. A key that differs throws by name.
 */
/** What an explicit reach of a contact did (`DoorKeeper.reachNow`). */
export type ReachOutcome =
  | "handed-over"
  /** A door of ours is already on its way since the last of theirs was lost: nothing spent. */
  | "already-asked"
  | "reached"
  | "moot"
  | "no-name"
  | "no-pinned-key"
  | "not-found"
  | "other-account"
  | "lookup-failed";

export interface IntroDoorFinder {
  /** Whether more than `reserve` lookup and intro tokens are held. */
  spare(reserve: number): Promise<boolean>;
  find(
    username: string,
    accountKey: string,
  ): Promise<{ userId: string; introDoor: HandedDoor } | null>;
}

/**
 * The least time between two rotations of the doors handed one contact for its removed devices
 * (`rotateForRemovedDevices`): an hour, one door pass. A contact removing devices one after
 * another is rotated once for the lot, not once a removal.
 */
export const ROTATION_MIN_INTERVAL_MS = 60 * 60 * 1000;

/** A door an introduction named, held until `door.keys` proves whose it is. */
export interface IntroPending {
  conversation_id: string;
  door: HandedDoor;
  issuer_device: string;
  relayed_by: string;
  reply: boolean;
  at: number;
}

export interface PoolDoor extends HandedDoor {
  kind: "contact";
  /**
   * An own door's minting device (the pool it was taken from): the door is the account's only
   * while that device is listed by the current own roster (`liveOwnDoors`). A pool door's issuer
   * is the pool's device and is not written.
   */
  issued_by_device?: string;
  /** ms: an own door answered DOOR_CLOSED; kept as a tombstone the merge honours. */
  closed_at?: number;
}

/** The intro door as the record holds it, with the device that minted it (`liveIntro`). */
export interface OwnIntroDoor extends HandedDoor {
  issued_by_device?: string;
}

/**
 * The own doors whose minting device the current verified own roster lists: a door with no
 * issuer, or minted by a device the roster no longer lists (a full recovery's old device), or
 * judged with no own roster held, is absent.
 * MUTATION: issuers not judged — after a full recovery every own copy goes to the old device's
 *   dead door and waits for ever.
 */
function liveOwnDoors<T extends { issued_by_device?: string; closed_at?: number }>(
  doors: readonly T[],
  devices: ReadonlySet<string> | null,
): T[] {
  return doors.filter(
    d => d.closed_at === undefined && !!d.issued_by_device && !!devices?.has(d.issued_by_device),
  );
}

/**
 * A friend QR's door: a door of its own kind, minted one at a time, never
 * handed as a contact door. Valid `QR_LIFE_MIN` minutes or until its first use,
 * whichever comes first. The secret proves the scanner read THIS code.
 * `valid_until_min` is the server's minute the door runs out at (its `expires_min`).
 */
export interface QrDoor extends HandedDoor {
  kind: "qr";
  /** 32 lowercase hex (16 random bytes). */
  secret: string;
  valid_until_min: number;
}

/**
 * A QR door lives ten minutes on the server (`QRDoorTTLSeconds`). Mirrored here for one check
 * alone: a minted QR door that runs out later than this (and a minute of rounding) is a server and
 * a build that disagree on the life, refused by name at once rather than lived with.
 */
export const QR_LIFE_MIN = 10;

/**
 * A run-out code stays in the pool this long, unseen and never shown again: a scan the server took
 * while the code was live is still accepted when this phone reads it later (`takeQrBySecret`).
 */
export const QR_KEPT_AFTER_END_MIN = 24 * 60;

export interface DoorPoolBody {
  doors: PoolDoor[];
  /** The friend QRs this device shows (only this device writes its pool). */
  qr?: QrDoor[];
}

export interface OwnDoorsBody {
  doors: PoolDoor[];
}

/** The `door.handover` event body. */
export interface DoorHandoverBody {
  doors: HandedDoor[];
  /**
   * `K_ring(us→peer)` for the generation of our contact record: handed only to an
   * `active` contact whose calls this account has not blocked. A co-member, a request and a
   * call-blocked person get none, and so cannot ring us (`RING_NEEDS_CONTACT` / the door's flag).
   */
  ring_key?: { key: string; generation: number };
  intro?: HandedDoor;
  /**
   * The version of the RECIPIENT's roster the sender holds verified when it hands the door, or absent when it holds none. The recipient keeps it (`peer_holds_roster`) as
   * where a roster proof to the sender starts: the chain segment after it is what the sender
   * needs to judge a device of the recipient's it has not seen — a full recovery's new device,
   * whose doors are all new. The sender's own word about itself: a wrong one only makes a
   * proof longer (a lower one) or leaves the sender to read the roster through a door (a
   * higher one).
   */
  holds_roster?: number;
  /**
   * The door of the RECIPIENT's the sender holds open and will read the recipient's roster
   * through ("the stated door"): the open contact door from the recipient it received
   * last (`heldDoorToState`), never a closed or expired one, never the friend QR its request goes
   * through. Absent: it holds none. The recipient keeps the word (`peer_names`, superseding any
   * older one); only the door named counts as a road (`statedDoors`). The sender's own word about
   * itself: it admits nobody, and a false one only costs the sender a proof or a box it lacks.
   * A STATEMENT is a hand-over of no door that carries this alone (`{ doors: [], holds_door }`).
   */
  holds_door?: string;
  /**
   * When the sender queued this word (ms on the SERVER's clock, its `ServerClock` reading): what orders the recipient's `peer_names` — one clock for every device of both
   * accounts, read at the send, so a word delivered late or merged by a sibling first never
   * outranks a word said after it. The recipient clamps it to its own reading of the server's
   * now. Absent (an older build): stamped on arrival. The sender's word about itself: a wrong one
   * only misorders the sender's own words.
   */
  said_at?: number;
}

/**
 * A door C1's scheduler deposits through (`DoorSource`).
 *
 * `intro`: the peer's intro door — every deposit through it is kind `0x05`, carries an intro token, and carries `replyDoor`, a contact door of
 * ours the recipient reads our roster through and answers us by.
 */
export type HeldDoor =
  | { kind: "contact"; doorId: string; token: string; expiresMin: number }
  | { kind: "own"; doorId: string; token: string; expiresMin: number }
  | { kind: "intro"; doorId: string; token: string; expiresMin: number; replyDoor: HandedDoor }
  /**
   * A friend QR's door: a contact door of the peer's, used while our
   * request through it is unanswered — kind `0x05` with `replyDoor`, and no
   * intro token (the server minted it as a contact door).
   */
  | { kind: "qr"; doorId: string; token: string; expiresMin: number; replyDoor: HandedDoor };

/** The doors a job may go through, as the door keeper hands them. */
export interface DoorSource {
  /**
   * null: no door is open to that peer — the job waits AWAITING_DOOR.
   * `firstContact`: the event may go as a handshake (`isIntroHandshakeEvent`).
   * `cancelsOwnRequest`: the requester's cancel, see `DoorKeeper.openDoorFor`.
   */
  openDoorFor(
    peerUserId: string,
    opts?: { firstContact?: boolean; cancelsOwnRequest?: boolean },
  ): Promise<HeldDoor | null>;
  /**
   * Every open CONTACT door of the peer, newest first: never its intro door nor a friend QR's
   * (a roster read through those would spend an intro token, or meet a door minted for
   * handshakes alone). Empty: no contact door is held.
   */
  contactDoorsFor(peerUserId: string): Promise<HeldDoor[]>;
  /** The peer devices that issued a door of the peer's recorded closed. */
  closedDoorIssuers(peerUserId: string): Promise<ReadonlySet<string>>;
  /** Whether `token` names a door of the peer's this device holds recorded closed. */
  closedDoorToken(peerUserId: string, token: string): Promise<boolean>;
  /**
   * Close every open door of the peer whose issuer its verified roster held no longer lists (the
   * hand-over's rule, `diedWithIssuer`), in a transaction of its own; how many it closed.
   */
  closeDoorsOfUnlistedIssuers(peerUserId: string): Promise<number>;
  ownDoor(): Promise<HeldDoor | null>;
  /** The devices the current verified own roster lists (null: none held). */
  ownRosterDevices(): Promise<ReadonlySet<string> | null>;
  /** The primary keeps the own doors; an own door that closed is replaced. */
  ensureOwnDoors(): Promise<"current" | "added" | "not-primary">;
  markClosed(peerUserId: string, doorId: string, tx: Tx): Promise<void>;
  /** A hand-over from the peer can still bring a door (the transport's `awaitsHandover`). */
  awaitsHandover(peerUserId: string): Promise<boolean>;
  /** Our request asked through a code we scanned can no longer go (the transport's `requestDoorGone`). */
  requestDoorGone(peerUserId: string): Promise<boolean>;
  /**
   * The doors of ours the peer has NAMED as held and that still open (`statedDoors`), read
   * through the write connection: what a hand-over's seal judges whether the peer can read our
   * roster without a proof.
   */
  statedDoorsFor(peerUserId: string): Promise<readonly StatedDoor[]>;
  /** Whether `doorId` is a door of the current generation handed to the peer. */
  handedDoorStands(peerUserId: string, doorId: string): Promise<boolean>;
  /** The hand-over of `doorId` was sealed, and how, inside `tx`. */
  markHandedSealed(tx: Tx, peerUserId: string, doorId: string, how: HandoverSeal): Promise<void>;
}

/** A door of ours the peer named as held (`statedDoors`): its id and when it runs out. */
export interface StatedDoor {
  doorId: string;
  expiresMin: number;
}

/**
 * The door of ours the peer can provably use ("the stated door"): the
 * one its last word named (`peer_names`), handed to it under the current generation (`to_gen`:
 * a door revoked with every other is gone, whatever a sibling's copy says), unexpired, minted
 * by a device of ours the current verified own roster lists (a door dies with its device; no
 * own roster held, none counts), on a relation that is not closed. At most one; empty when the
 * peer named none, or a door that no longer stands. A door on record that the peer never named
 * may never have reached it — its hand-over still on its way, refused, or unopenable — and is
 * not counted.
 * MUTATION: any door on record counted — a peer that never opened its hand-over reads as
 *   reachable, no proof and no box, and the pair waits for good.
 * MUTATION: `gen` not asked — a revoked door a sibling's copy kept reads as the peer's road.
 */
export function statedDoors(
  contact: ContactBody,
  nowMin: number,
  ownStandingDevices: ReadonlySet<string> | null,
): DoorToPeer[] {
  if (contact.state === "closed" || ownStandingDevices === null) return [];
  const named = contact.peer_names?.door_id ?? null;
  if (named === null) return [];
  const gen = contact.to_gen ?? 0;
  const d = contact.doors_to_peer.find(
    x =>
      x.door_id === named &&
      (x.gen ?? 0) === gen &&
      x.expires_min > nowMin &&
      ownStandingDevices.has(x.issued_by_device),
  );
  return d ? [d] : [];
}

/**
 * The door a hand-over names as held (`holds_door`): the open contact door the peer handed us
 * that this account received LAST (`openDoors`' order: a replacement from a sibling's older pool
 * expires before the doors it replaces, and is still the one standing), never the friend QR an
 * unanswered request of ours goes through. Null: none.
 * MUTATION: the longest-lived named — after the peer's device was removed, the dead door it
 *   handed (the longer expiry) is named, and the peer counts no road from us.
 */
export function heldDoorToState(contact: ContactBody, nowMin: number): string | null {
  return heldDoorEntry(contact, nowMin)?.door_id ?? null;
}

/** The door `heldDoorToState` names, as held (with when it was received). */
function heldDoorEntry(contact: ContactBody, nowMin: number): DoorFromPeer | undefined {
  const qr = scannedQrOf(contact);
  return openDoors(contact.doors_from_peer, nowMin).find(d => d.door_id !== qr);
}

/** Whether a statement of the door held is owed: one is held and the peer was not told it. */
export function statementOwed(contact: ContactBody, nowMin: number): boolean {
  const held = heldDoorToState(contact, nowMin);
  return held !== null && held !== contact.named?.door_id;
}

/**
 * The doors handed to the peer BY A HAND-OVER under the current generation: a
 * box's door (`box`) is the group's road, never a hand-over, so it never counts as the newest
 * hand nor as a proofed one.
 */
export function handOverDoors(contact: ContactBody): DoorToPeer[] {
  const gen = contact.to_gen ?? 0;
  return contact.doors_to_peer.filter(d => !d.box && (d.gen ?? 0) === gen);
}

/**
 * The instant of the peer's last word (`peer_names.at`, the sender's `said_at` on the SERVER's
 * clock) on THIS device's clock, which `handed_at` is written on: moved by the
 * offset between the two clocks, and never later than now (a word stamped ahead cannot keep
 * every later hand-over "before" it).
 */
export function peerWordAtLocal(contact: ContactBody, nowMs: number, serverNowMs: number): number {
  const word = contact.peer_names;
  if (!word) return -1;
  return Math.min(word.at - (serverNowMs - nowMs), nowMs);
}

/**
 * Whether the peer's last word names nothing of ours or a door this account handed it (on the
 * record, or revoked one by one): only such a word is "a word since the last hand".
 * A word naming an id this account never handed is the peer's noise and triggers no door.
 */
function wordOnRecord(contact: ContactBody): boolean {
  const word = contact.peer_names;
  if (!word) return false;
  if (word.door_id === null) return true;
  return (
    contact.doors_to_peer.some(d => d.door_id === word.door_id) ||
    (contact.revoked_to ?? []).some(r => r.door_id === word.door_id)
  );
}

/**
 * Whether a handed door's hand-over row is not sealed yet and may still be: queued
 * by a hand-over (`queued`), neither `proofed` nor `plain`, not parked (sent again
 * only by a boot) and handed less than `HANDOVER_SEAL_WAIT_MS` ago (a row that never seals nor
 * settles holds the next hand-over one epoch, not the door's life). A door of an older build
 * carries no `queued` and is never read as awaiting.
 * MUTATION: no age bound — a hand-over queued by a device that is no longer the primary
 *   holds the contact's renewal until its door runs out.
 */
export function awaitsSeal(d: DoorToPeer, nowMs: number): boolean {
  return (
    d.queued === true &&
    d.proofed !== true &&
    d.plain !== true &&
    d.parked !== true &&
    nowMs - d.handed_at < HANDOVER_SEAL_WAIT_MS
  );
}

/**
 * The record's current rotation still defers its revoke: the mark of its own
 * `to_gen` (a mark under an older generation was a revocation since superseded: a collision of
 * two siblings' rotations revokes at once, as before), not released (`until: 0`), its deadline
 * ahead of `serverNowMs`. What `revokeUnlistedIssuedDoors` holds every device's unlisted doors by.
 * Bounded on read: no rotation writes an end more than `HANDOVER_SEAL_WAIT_MS` ahead of its own
 * server-clock reading, and two devices' readings differ by at most `MAX_SERVER_OFFSET_MS` (the
 * most a device trusts a measured offset; before the launch's first measurement the reading is
 * the device clock, held to the same figure), so a mark further ahead than both (a clock or a
 * record gone wrong) holds nothing: at most a day and the seal wait, below the doors' week. Read as ending at `now + HANDOVER_SEAL_WAIT_MS` instead, it would hold for as long as
 * anyone reads it: every read would push its end out again.
 * MUTATION: no bound — a mark written far ahead holds a sibling's doors open for ever.
 * MUTATION: no skew allowance — a sibling whose reading is behind the writer's revokes early.
 */
export function revokeDeferred(contact: ContactBody, serverNowMs: number): boolean {
  const mark = contact.revoke_deferred;
  return (
    mark !== undefined &&
    mark.gen === (contact.to_gen ?? 0) &&
    mark.until > serverNowMs &&
    mark.until - serverNowMs <= HANDOVER_SEAL_WAIT_MS + MAX_SERVER_OFFSET_MS
  );
}

/** The current rotation's mark, standing (`until` not 0): what the one transition ends. */
function standingMark(contact: ContactBody): ContactBody["revoke_deferred"] | null {
  const mark = contact.revoke_deferred;
  return mark && mark.until !== 0 && mark.gen === (contact.to_gen ?? 0) ? mark : null;
}

/**
 * When the door the peer named runs out (ms), or null when it named none that stands
 * (`statedDoors`): what a hand-over's seal judges its proof by, and the door pass's order of need.
 */
export function coverageEndMs(
  contact: ContactBody,
  nowMin: number,
  ownStandingDevices: ReadonlySet<string> | null,
): number | null {
  const stated = statedDoors(contact, nowMin, ownStandingDevices)[0];
  return stated === undefined ? null : stated.expires_min * 60_000;
}

/**
 * Why a door duty of the account is left to the primary on this device: it is the primary's
 * turn still (`not-primary`), or this device's account records are not current
 * (`records-not-current`, `dutyHere`).
 */
export type DutyLeftWhy = "not-primary" | "records-not-current";

/**
 * A device that is not the primary leaving a door duty says so, in a development build only:
 * the duty's name and why, nothing of a contact, a door or a device. Before, it returned in
 * silence, and a second phone that never stood in for a closed primary could not be told from
 * one with nothing due.
 */
export function sayDutyLeft(duty: string, why: DutyLeftWhy): void {
  if (__DEV__) logger.info("doors.duty_left", { duty, why });
}

/**
 * Who does a duty of the account's doors that is due: the primary at once; any other device once
 * the duty has been due `NON_PRIMARY_DUTY_DELAY_MS` and is still not done, and only while its
 * account records are current (a device back after days would otherwise see every renewal as
 * overdue before its records arrive, and hand a door to every contact).
 * Pure; `handover-due.test.ts`.
 * MUTATION: no delay — two devices of the account open at once both hand the same door.
 * MUTATION: records not asked — a device opened after a week hands every contact a door its
 *   sibling already handed.
 */
export function dutyHere(o: {
  primary: boolean;
  recordsCurrent: boolean;
  dueSinceMs: number;
  nowMs: number;
}): boolean {
  if (o.primary) return true;
  return o.recordsCurrent && o.nowMs - o.dueSinceMs >= NON_PRIMARY_DUTY_DELAY_MS;
}

/**
 * What the door pass owes a contact now: a new door
 * (`renew`), a statement of the door held (`state`: `{ doors: [], holds_door }`, plain), or nothing.
 *
 *   - nothing for a contact this account has no road to: a co-member whose door it does not
 *     hold (its box is its road), and any other with no open door of the peer's and no live intro
 *     door (`reachDoorlessContacts`' case: a hand-over would only wait for a door);
 *   - `renew` is WANTED when no live hand-over door of this generation from a standing device of
 *     ours is on record (a removed own device's, pruned by `pruneRemovedOwnDoors`), or the
 *     newest is an epoch old; when nothing covers (the door the peer named runs out within
 *     `STATED_DOOR_MARGIN_MS`, or it named none) and either the peer's word on record came after the
 *     newest hand, or the newest hand-over was sealed PLAIN (a peer back past its stated
 *     door cannot judge it; a proofed one, or a first contact's, it can); when a statement is owed
 *     and either nothing covers it or the newest hand is half an epoch old (the statement rides it);
 *   - and it GOES only on the primary with doors to spare (`canRenew`), never while a live
 *     hand-over of this generation awaits its seal (a contact that cannot be reached costs one
 *     pending hand-over, not one an hour), never within `ROTATION_MIN_INTERVAL_MS` of the newest
 *     hand, and never within the refusal's back-off (`handover_refused`);
 *   - `state` when a statement is owed, the stated door covers, no new door goes, and this account
 *     told the peer nothing within the rotation interval (`named.at`); any device may state,
 *     but one that is not the primary only `NON_PRIMARY_STATEMENT_DELAY_MS` after the door reached
 *     it, so the sibling that stated first is heard (`named`) before it states again.
 *
 * THE BOUND (per contact, per door epoch): at most one hand-over in flight; one renewal per epoch,
 * plus at most one per lapsed coverage after a plain seal, one per refusal waited out (doubling)
 * and one per own-device removal — never more than one an hour. Each takes one door
 * and one row per contact device; a FORCED seal (nothing covers) spends at most one of the peer's
 * one-time prekeys per session it answered (`DepositScheduler`'s prekey bound). `named.at`,
 * `handover_refused.at` and `peer_names.at` are the SERVER's clock (`wordNow`), read here
 * against `serverNowMs`; `handed_at` is this device's.
 *
 * Pure; `handover-due.test.ts`. The two devices of a pair answer each other's words without a
 * loop: a statement carries no door, so it changes nothing the other would state.
 * MUTATION: renewal from `handed_at` alone — a co-member pair never states, and its box is minted
 *   again every epoch.
 * MUTATION: no floor — a peer's word every five seconds hands a door and forces a seal each time.
 */
export function handoverDue(
  contact: ContactBody,
  nowMs: number,
  ownStandingDevices: ReadonlySet<string> | null,
  epochMs: number,
  opts: {
    serverNowMs: number;
    /** The pool has doors to spare for a renewal. */
    canRenew: boolean;
    primary: boolean;
    /** This device's account records are current (`AccountRecordSync.current`): see `dutyHere`. */
    recordsCurrent?: boolean;
    /** An ask through the intro door may spend a token (`DoorKeeperDeps.introTokensSpare`). */
    tokensSpare?: boolean;
  },
): "renew" | "state" | null {
  const nowMin = Math.floor(nowMs / 60_000);
  if (contact.state === "co_member") {
    if (openDoors(contact.doors_from_peer, nowMin).length === 0) return null;
  } else if (doorless(contact, nowMin)) {
    // MUTATION: renewed — a hand-over every epoch waits AWAITING_DOOR for a peer whose name
    //   alone can reach it, beside the lookup that hands it one.
    return null;
  }
  const handed = handOverDoors(contact);
  const newest = Math.max(0, ...handed.map(d => d.handed_at));
  const newestEntry = handed.find(d => d.handed_at === newest);
  const standing = (d: DoorToPeer) =>
    ownStandingDevices === null || ownStandingDevices.has(d.issued_by_device);
  const live = handed.filter(d => d.expires_min > nowMin && standing(d));
  const end = coverageEndMs(contact, nowMin, ownStandingDevices);
  const covered = end !== null && end - STATED_DOOR_MARGIN_MS > nowMs;
  const owed = statementOwed(contact, nowMin);
  // MUTATION: the word's stamp read as this device's clock — a sibling or a peer whose clock
  //   runs ahead keeps every hand "before" its word, and a door goes every pass.
  const sinceWord =
    wordOnRecord(contact) && newest <= peerWordAtLocal(contact, nowMs, opts.serverNowMs);
  // MUTATION (T3/U1): any hand-over not proofed renews — one on its way, or through a stranger's
  //   door, is handed again every hour, and an absent peer's one-time prekeys drain.
  const sealedPlain = newestEntry?.plain === true && newestEntry.proofed !== true;
  // An active contact of whom this device holds no open door, the intro door alive: it asks
  // through the intro door, once per loss — a door handed at or after the last door it held of
  // the peer closed or ran out is the ask, and stands on the record.
  // MUTATION (no `asked`): a door every hour to a peer that cannot answer.
  // MUTATION (no reason): silent until the epoch, as the pair that stopped talking for a week.
  const lostAtMs =
    contact.state === "active" && heldDoorToState(contact, nowMin) === null
      ? Math.max(0, ...contact.doors_from_peer.map(d => d.closed_at ?? d.expires_min * 60_000))
      : null;
  const asking =
    lostAtMs !== null && !live.some(d => d.handed_at >= lostAtMs) && opts.tokensSpare !== false;
  // When each reason became true, on this device's clock: a device that is not the primary
  // acts only once the earliest has stood `NON_PRIMARY_DUTY_DELAY_MS` (`dutyHere`).
  const since: number[] = [];
  if (live.length === 0) since.push(0);
  if (nowMs - newest >= epochMs) since.push(newest + epochMs);
  if (!covered && sinceWord) since.push(peerWordAtLocal(contact, nowMs, opts.serverNowMs));
  if (!covered && sealedPlain) since.push(end === null ? 0 : end - STATED_DOOR_MARGIN_MS);
  if (owed && (!covered || nowMs - newest >= epochMs / 2)) {
    const got = heldDoorEntry(contact, nowMin)?.received_at ?? 0;
    since.push(covered ? Math.max(got, newest + epochMs / 2) : got);
  }
  if (asking) since.push(lostAtMs as number);
  const wanted = since.length > 0;
  const wantedSince = wanted ? Math.min(...since) : nowMs;
  // MUTATION: not asked — every pass hands a door while the last one waits for a door,
  //   a session or a socket.
  const named = contact.peer_names?.door_id ?? null;
  const pending = live.some(d => awaitsSeal(d, nowMs) && d.door_id !== named);
  // MUTATION: no floor — junk words hand a door and force a seal every pass.
  const floored = nowMs - newest < ROTATION_MIN_INTERVAL_MS;
  // MUTATION: no back-off — a refused hand-over is handed again every pass.
  // MUTATION: read against this device's clock — a sibling whose clock runs ahead keeps the
  //   back-off standing for hours past its end.
  const refused = contact.handover_refused;
  const backingOff = refused !== undefined && opts.serverNowMs - refused.at < refused.wait_ms;
  const here = dutyHere({
    primary: opts.primary,
    recordsCurrent: opts.recordsCurrent === true,
    dueSinceMs: wantedSince,
    nowMs,
  });
  if (wanted && !pending && !floored && !backingOff && opts.canRenew && here) return "renew";
  const told = contact.named;
  const toldLately = told !== undefined && opts.serverNowMs - told.at < ROTATION_MIN_INTERVAL_MS;
  // MUTATION: no wait — every device of the account states a new door at once, before the
  //   first one's `named` reaches the others.
  const settled =
    opts.primary ||
    nowMs - (heldDoorEntry(contact, nowMin)?.received_at ?? 0) >= NON_PRIMARY_STATEMENT_DELAY_MS;
  return owed && covered && !toldLately && settled ? "state" : null;
}

/**
 * The back-off after a hand-over refused for good: the rotation interval after the
 * first refusal in a row, doubled for each one after it, at most an epoch; an epoch at once for a
 * refusal that names the hand-over itself (`roster-proof-unfit`: the next one would be refused the
 * same way unless it goes plain).
 */
export function refusalWaitMs(
  previous: ContactBody["handover_refused"],
  epochMs: number,
  namesTheRequest: boolean,
): number {
  if (namesTheRequest) return epochMs;
  const last = previous?.wait_ms ?? 0;
  return Math.min(last > 0 ? last * 2 : ROTATION_MIN_INTERVAL_MS, epochMs);
}

/**
 * The states a `door.handover` is merged from (`mergeHandover`): what a copy with no door open
 * may wait for. Anything else (a request to us, a closed relation, none) is no one a door comes
 * from.
 */
const HANDOVER_STATES: ReadonlySet<ContactState> = new Set([
  "active",
  "co_member",
  "requested_out",
]);

/** The relations whose handed doors a removed own device's death prunes (`pruneRemovedOwnDoors`). */
const PRUNED_STATES: readonly ContactState[] = ["active", "co_member", "requested_out"];

// --------------------------------------------------------------------------
// Configuration the composition root hands in (`src/config/deliveryTiming.ts`)

export interface DoorTiming {
  /** 3 days. */
  doorEpochMs: number;
}

/**
 * A pool record holds UNHANDED doors alone (a handed
 * door moves to its contact's record). A refill keeps only the doors with at
 * least POOL_MIN_LIFE_MS left, so the pool holds at most POOL_LOW_WATER - 1 +
 * POOL_MINT_COUNT doors plus QR_MAX_HELD QR doors, and that must seal under
 * MAX_RECORD_BLOB_BASE64 (32 KiB). A door is about 430 bytes of JSON; one batch
 * of 32 sealed to 18,496 characters, past the 16 KiB the limit was then.
 * `tests/specs/door-keeper.test.ts` seals the largest pool and holds it under.
 *
 * Refill below this many unhanded doors…
 */
export const POOL_LOW_WATER = 8;
/** …or when the oldest unhanded door has less than this much life (ms). */
export const POOL_MIN_LIFE_MS = 4 * 24 * 3600 * 1000;
/**
 * `door.mint` per refill: 32, the smallest batch the router mints (contact
 * doors are padded to 32, design S4; any other count is `door_batch`).
 */
export const POOL_MINT_COUNT = 32;
/**
 * The refill threshold follows the introductions this device owes
 * (`ensurePool({ pending })`), up to this many unhanded doors. The pool is one
 * record sealed under MAX_RECORD_BLOB_BASE64: the largest it may be is
 * `POOL_PENDING_CAP - 1 + POOL_MINT_COUNT` doors, and `door-keeper.test.ts`
 * seals exactly that. A group admission mints N-1 doors at once; those go
 * straight to the members they are for and never sit in this record.
 */
export const POOL_PENDING_CAP = 16;
/**
 * The most doors one pool record ever holds: a refill happens only with fewer than
 * `POOL_PENDING_CAP` USABLE doors (those with `POOL_MIN_LIFE_MS` left) and adds one batch. It
 * is the bound the record's size rests on (a refill triggered by the
 * oldest door's age kept every younger door and added a batch on top, again and again, until
 * the record sealed to 36,928 characters). `ensurePool` enforces it on every write and trims a
 * record that already holds more.
 */
export const POOL_MAX_DOORS = POOL_PENDING_CAP - 1 + POOL_MINT_COUNT;
/**
 * QR codes a device holds at once, run-out ones kept for a late read included; a new one past it
 * drops the oldest first.
 */
export const QR_MAX_HELD = 4;
/** A contact keeps the newest two open doors per peer. */
export const DOORS_KEPT_PER_PEER = 2;
/** `door.revoke` / `door.presence-flags` / `door.ring-flags`: at most 128 ids per call. */
export const DOOR_IDS_PER_CALL = 128;

/** The relations whose handed doors carry a presence flag. */
const PRESENCE_FLAGGED_STATES: readonly ContactState[] = [
  "active",
  "co_member",
  "requested_out",
  "requested_in",
];
/** The TTL every door is minted with, in minutes (the server's `DoorTTLSeconds`: 7 days). */
const INTRO_TTL_MIN = 7 * 24 * 60;
/**
 * How far past the TTL a handed door's `expires_min` may lie: the server mints it on its clock,
 * this device reads it on its own.
 */
export const HANDED_DOOR_FUTURE_SKEW_MIN = 10;

/**
 * A handed door stating a life longer than any door is minted with (`INTRO_TTL_MIN`). A peer's
 * hand-over is its word: a door "expiring" years ahead would rank first among the doors kept
 * per peer (`mergeDoorsFromPeer` keeps the longest-lived two) and push out the live ones.
 * MUTATION: not checked — a removed device hands doors dated far ahead and evicts the account's
 *   live doors from every contact that merges it.
 */
export function doorOutlivesTtl(d: { expires_min: number }, nowMin: number): boolean {
  return d.expires_min > nowMin + INTRO_TTL_MIN + HANDED_DOOR_FUTURE_SKEW_MIN;
}

/** A closed or expired door entry is dropped a day after its expiry. */
const DROP_AFTER_EXPIRY_MIN = 1440;

// --------------------------------------------------------------------------
// Errors, each by name

export class DoorPoolEmptyError extends Error {
  constructor() {
    super("door-pool-empty: no unhanded door left in this device's pool");
    this.name = "DoorPoolEmptyError";
  }
}

/**
 * A person's request, accept or unblock found this device's pool empty while its first doors
 * were on their way, and none landed (they stopped coming, or not within `DOOR_READY_WAIT_MS`):
 * the account is still getting ready. Nothing was written or sent. A `DomainError` code, as the
 * screens read refusals.
 */
export const DOORS_NOT_READY = "DOORS_NOT_READY";

/**
 * How near a fill's next try must be for a person's act to wait for it: the schedule's first
 * step. The gate waits for a mint that is out, the serving run's fill about to start, and one
 * retry; a fill tried later than that (a second failure, a long server wait) is not waited
 * for, and the person is told at once.
 */
export const DOOR_READY_SOON_MS = POOL_FILL_RETRY_MS[0];

export class ContactRecordMalformedError extends Error {
  constructor(
    public readonly kind: RecordKind,
    public readonly key: string,
    detail: string,
  ) {
    super(`record-malformed: ${kind}:${key} ${detail}`);
    this.name = "ContactRecordMalformedError";
  }
}

/** The server minted a QR door that outlives a code's life: this build and that server disagree. */
export class QrDoorLifeMismatchError extends Error {
  constructor(minutesLeft: number) {
    super(`qr-door-life-mismatch: minted with ${minutesLeft} minutes, a code lives ${QR_LIFE_MIN}`);
    this.name = "QrDoorLifeMismatchError";
  }
}

/**
 * The server's time is not measured yet this launch: a friend code, which lives minutes, is not
 * made on the device clock's word. Nothing was minted.
 */
export class QrServerTimeUnknownError extends Error {
  readonly retryable = true;
  constructor() {
    super("qr-server-time-unknown: the server's time is not measured yet");
    this.name = "QrServerTimeUnknownError";
  }
}

export class DoorMintAnswerMalformedError extends Error {
  constructor(detail: string) {
    super(`door-mint-answer-malformed: ${detail}`);
    this.name = "DoorMintAnswerMalformedError";
  }
}

// --------------------------------------------------------------------------
// Reading and writing records through the caller's transaction

/** Anything that can read: a `Tx`, or the read connection outside one. */
export interface RecordReader {
  get<T>(sql: string, args?: readonly (string | number | null)[]): Promise<T | null>;
}

export interface RecordListReader extends RecordReader {
  getAll<T>(sql: string, args?: readonly (string | number | null)[]): Promise<T[]>;
}

/**
 * The opened body of a record as this device holds it, or null. The newest
 * epoch wins while a re-key holds two ("a device reads both epochs until
 * the re-key reports done"); a tombstone is no record.
 */
export async function readRecordBody(
  via: RecordReader,
  kind: RecordKind,
  key: string,
): Promise<unknown | null> {
  const row = await via.get<{ body: string; deleted: number }>(
    `SELECT body, deleted FROM account_records_local
      WHERE kind = ? AND key = ? ORDER BY epoch DESC LIMIT 1`,
    [kind, key],
  );
  if (!row || row.deleted === 1) return null;
  try {
    return JSON.parse(row.body) as unknown;
  } catch {
    throw new ContactRecordMalformedError(kind, key, "body is not JSON");
  }
}

const isHex32 = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);
const isNat = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;

export function isHandedDoor(v: unknown): v is HandedDoor {
  const d = v as Partial<HandedDoor> | null;
  return (
    !!d &&
    isHex32(d.door_id) &&
    typeof d.token === "string" &&
    d.token !== "" &&
    isNat(d.expires_min)
  );
}

const STATES: readonly ContactState[] = [
  "requested_out",
  "requested_in",
  "active",
  "co_member",
  "closed",
];

/** A contact record's opened body as a `ContactBody`; throws `ContactRecordMalformedError`. */
export function contactOfRecordBody(key: string, raw: unknown): ContactBody {
  return parseContact(key, raw);
}

function parseContact(key: string, raw: unknown): ContactBody {
  const c = raw as Partial<ContactBody> | null;
  const bad = (d: string) => new ContactRecordMalformedError("contact", key, d);
  if (!c || typeof c.conversation_id !== "string" || c.conversation_id === "")
    throw bad("conversation_id");
  if (!isNat(c.generation)) throw bad("generation");
  if (!STATES.includes(c.state as ContactState)) throw bad("state");
  if (!isNat(c.state_at)) throw bad("state_at");
  if (
    !Array.isArray(c.doors_from_peer) ||
    !c.doors_from_peer.every(
      d =>
        isHandedDoor(d) &&
        typeof d.issuer_device === "string" &&
        (d.received_at === undefined || isNat(d.received_at)) &&
        (d.listed_in === undefined || isNat(d.listed_in)),
    )
  )
    throw bad("doors_from_peer");
  if (
    !Array.isArray(c.doors_to_peer) ||
    !c.doors_to_peer.every(
      d =>
        isHandedDoor(d) &&
        isHex32(d.door_id) &&
        typeof d.issued_by_device === "string" &&
        isNat(d.handed_at) &&
        (d.gen === undefined || isNat(d.gen)),
    )
  )
    throw bad("doors_to_peer");
  if (
    c.peer_names !== undefined &&
    !((c.peer_names.door_id === null || isHex32(c.peer_names.door_id)) && isNat(c.peer_names.at))
  )
    throw bad("peer_names");
  if (
    c.named !== undefined &&
    !((c.named.door_id === null || isHex32(c.named.door_id)) && isNat(c.named.at))
  )
    throw bad("named");
  if (c.wire_gen !== undefined && !isNat(c.wire_gen)) throw bad("wire_gen");
  if (
    c.ended_conv !== undefined &&
    !(
      typeof c.ended_conv === "string" &&
      c.ended_conv !== "" &&
      !isCoMemberConversationId(c.ended_conv) &&
      isCoMemberConversationId(c.conversation_id)
    )
  )
    throw bad("ended_conv");
  if (c.to_gen !== undefined && !isNat(c.to_gen)) throw bad("to_gen");
  if (c.to_gen_by !== undefined && typeof c.to_gen_by !== "string") throw bad("to_gen_by");
  if (
    c.revoked_to !== undefined &&
    !(
      Array.isArray(c.revoked_to) &&
      c.revoked_to.every(r => isHex32(r?.door_id) && isNat(r?.expires_min))
    )
  )
    throw bad("revoked_to");
  if (
    c.handover_refused !== undefined &&
    !(isNat(c.handover_refused.at) && isNat(c.handover_refused.wait_ms))
  )
    throw bad("handover_refused");
  if (
    c.peer_ring_key !== undefined &&
    !(
      typeof c.peer_ring_key.key === "string" &&
      /^[A-Za-z0-9+/]{43}=$/.test(c.peer_ring_key.key) &&
      isNat(c.peer_ring_key.generation)
    )
  )
    throw bad("peer_ring_key");
  if (
    c.peer_intro !== undefined &&
    !(
      isHandedDoor(c.peer_intro) &&
      (c.peer_intro.closed_at === undefined || isNat(c.peer_intro.closed_at))
    )
  )
    throw bad("peer_intro");
  if (c.via_qr !== undefined && !isHex32(c.via_qr)) throw bad("via_qr");
  if (c.scanned_qr !== undefined && !isHex32(c.scanned_qr)) throw bad("scanned_qr");
  if (c.tier_check !== undefined && c.tier_check !== "pending") throw bad("tier_check");
  if (
    c.accept_unconfirmed !== undefined &&
    !(
      isNat(c.accept_unconfirmed.at) &&
      Array.isArray(c.accept_unconfirmed.door_ids) &&
      c.accept_unconfirmed.door_ids.length > 0 &&
      c.accept_unconfirmed.door_ids.length <= ACCEPT_DOORS_KEPT &&
      c.accept_unconfirmed.door_ids.every(isHex32) &&
      (c.accept_unconfirmed.cleared_at === undefined || isNat(c.accept_unconfirmed.cleared_at))
    )
  )
    throw bad("accept_unconfirmed");
  if (c.asked_at !== undefined && !isNat(c.asked_at)) throw bad("asked_at");
  if (c.reply_door !== undefined && !(isHex32(c.reply_door.door_id) && isNat(c.reply_door.at)))
    throw bad("reply_door");
  if (
    c.via_groups !== undefined &&
    !(Array.isArray(c.via_groups) && c.via_groups.every(g => typeof g === "string" && g !== ""))
  )
    throw bad("via_groups");
  if (c.intro_pending !== undefined && !Array.isArray(c.intro_pending)) throw bad("intro_pending");
  if (c.peer_holds_roster !== undefined && !isNat(c.peer_holds_roster)) {
    throw bad("peer_holds_roster");
  }
  if (c.rehanded_for_roster !== undefined && !isNat(c.rehanded_for_roster)) {
    throw bad("rehanded_for_roster");
  }
  if (
    !c.exempt ||
    typeof c.exempt.ghost_trail !== "boolean" ||
    typeof c.exempt.wallet_cloak !== "boolean" ||
    typeof c.exempt.voice_mask !== "boolean"
  )
    throw bad("exempt");
  // The legacy stamp (`peer_held_at`) is read, never carried on: the word is `peer_names` now;
  // the legacy `handover_refused_at` likewise (`handover_refused` supersedes it).
  const { handover_refused_at: _legacyRefused, ...body } = c as ContactBody & {
    handover_refused_at?: number;
  };
  return { ...body, doors_to_peer: c.doors_to_peer.map(withoutLegacyStamp) };
}

/** Whether this account blocked `peerUserId` (its `block` record). */
export async function blockedByRecord(via: RecordReader, peerUserId: string): Promise<boolean> {
  const body = (await readRecordBody(via, "block", peerUserId)) as { blocked?: unknown } | null;
  return body?.blocked === true;
}

/**
 * Queue the ring flags of `doors` (≤ 128 ids per list per op), door ids only — what
 * `DoorKeeper.queueRingFlagsFor` sends, for a writer that holds no keeper (a record's projection). Every such op shares one outbox order key, so they land in the order queued.
 */
export async function queueRingFlags(
  tx: Tx,
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> },
  doors: ReadonlyArray<{ doorId: string; rings: boolean }>,
  opts: { parentOutboxId?: string } = {},
): Promise<string | undefined> {
  const ring = doors.filter(d => d.rings).map(d => d.doorId);
  const silence = doors.filter(d => !d.rings).map(d => d.doorId);
  let last: string | undefined;
  for (let i = 0; i < Math.max(ring.length, silence.length); i += DOOR_IDS_PER_CALL) {
    const { outbox_id } = await outbox.enqueue(tx, {
      op: DOOR_RING_FLAGS_OP,
      idempotency_key: newEventId(),
      ...(opts.parentOutboxId ? { parent_outbox_id: opts.parentOutboxId } : {}),
      payload: {
        ring: ring.slice(i, i + DOOR_IDS_PER_CALL),
        silence: silence.slice(i, i + DOOR_IDS_PER_CALL),
      },
    });
    last = outbox_id;
  }
  return last;
}

/** Whether this account blocked `peerUserId`'s calls (its `call-block` record). */
export async function callBlockedByRecord(via: RecordReader, peerUserId: string): Promise<boolean> {
  return (await readRecordBody(via, "call-block", peerUserId)) !== null;
}

/** A contact record as `listContacts` hands it: the peer and the opened body. */
export interface HeldContact {
  peerUserId: string;
  contact: ContactBody;
}

/**
 * Every relation this account holds in one of `states`, read through C4's
 * records repository (`listByKind`) — never through the `contacts` projection,
 * which is the screens' and `relationOf`'s. The newest epoch of a key wins while a
 * re-key holds two, and a tombstone is no relation.
 */
export async function listContacts(
  list: AccountRecordList,
  states: readonly ContactState[],
  via?: Tx | "fresh",
): Promise<HeldContact[]> {
  const newest = new Map<string, { epoch: number; body: unknown; deleted: boolean }>();
  for (const r of await list.listByKind("contact", via)) {
    const held = newest.get(r.key);
    if (!held || r.epoch > held.epoch) newest.set(r.key, r);
  }
  const out: HeldContact[] = [];
  for (const [peerUserId, r] of newest) {
    if (r.deleted) continue;
    const contact = parseContact(peerUserId, r.body);
    if (states.includes(contact.state)) out.push({ peerUserId, contact });
  }
  return out;
}

/**
 * The peers this account has blocked, from ONE listing of the block records (`blockedByRecord`'s
 * rule for each: the newest epoch, a tombstone is no block): what a pass that walks many
 * contacts asks once instead of once per contact.
 */
export async function blockedPeers(
  list: AccountRecordList,
  via?: Tx | "fresh",
): Promise<ReadonlySet<string>> {
  const newest = new Map<string, { epoch: number; body: unknown; deleted: boolean }>();
  for (const r of await list.listByKind("block", via)) {
    const held = newest.get(r.key);
    if (!held || r.epoch > held.epoch) newest.set(r.key, r);
  }
  const out = new Set<string>();
  for (const [peerUserId, r] of newest) {
    if (!r.deleted && (r.body as { blocked?: unknown } | null)?.blocked === true) {
      out.add(peerUserId);
    }
  }
  return out;
}

export async function readContact(
  via: RecordReader,
  peerUserId: string,
): Promise<ContactBody | null> {
  const raw = await readRecordBody(via, "contact", peerUserId);
  return raw === null ? null : parseContact(peerUserId, raw);
}

function parsePool(kind: "door-pool" | "own-doors", key: string, raw: unknown): PoolDoor[] {
  const b = raw as Partial<DoorPoolBody> | null;
  if (
    !b ||
    !Array.isArray(b.doors) ||
    !b.doors.every(d => isHandedDoor(d) && d.kind === "contact")
  ) {
    throw new ContactRecordMalformedError(kind, key, "doors");
  }
  return b.doors;
}

/** A copy of `doors`, the ones with the most life left first. */
function longestLivedFirst(doors: readonly PoolDoor[]): PoolDoor[] {
  return [...doors].sort((a, b) => b.expires_min - a.expires_min);
}

function parseQr(key: string, raw: unknown): QrDoor[] {
  const q = (raw as { qr?: unknown } | null)?.qr;
  if (q === undefined) return [];
  if (
    !Array.isArray(q) ||
    !q.every(
      d =>
        isHandedDoor(d) &&
        (d as QrDoor).kind === "qr" &&
        /^[0-9a-f]{32}$/.test((d as QrDoor).secret) &&
        isNat((d as QrDoor).valid_until_min),
    )
  ) {
    throw new ContactRecordMalformedError("door-pool", key, "qr");
  }
  return q as QrDoor[];
}

async function readPoolBody(
  via: RecordReader,
  key: string,
): Promise<{ doors: PoolDoor[]; qr: QrDoor[] }> {
  const raw = await readRecordBody(via, "door-pool", key);
  if (raw === null) return { doors: [], qr: [] };
  return { doors: parsePool("door-pool", key, raw), qr: parseQr(key, raw) };
}

/** The codes kept past their end for `QR_KEPT_AFTER_END_MIN`: what `expireQrDoors` takes out. */
function qrDoorsDead(qr: readonly QrDoor[], serverMin: number): string[] {
  return qr.filter(q => q.valid_until_min + QR_KEPT_AFTER_END_MIN <= serverMin).map(q => q.door_id);
}

async function readPool(
  via: RecordReader,
  kind: "door-pool" | "own-doors",
  key: string,
): Promise<PoolDoor[]> {
  const raw = await readRecordBody(via, kind, key);
  return raw === null ? [] : parsePool(kind, key, raw);
}

/**
 * The ring key `peerUserId` handed us, with which a call to them seals its ring, or
 * null when they handed none (not an `active` contact, or they blocked our calls before handing one):
 * a call to them is then `RING_KEY_MISSING`, refused here and nothing sent.
 */
export async function peerRingKey(
  via: RecordReader,
  peerUserId: string,
): Promise<{ key: string; generation: number } | null> {
  const contact = await readContact(via, peerUserId);
  if (contact?.state !== "active") return null;
  return contact.peer_ring_key ?? null;
}

/**
 * The generation the relation's events carry (`dm.accept`, `dm.close`): the requester's, which
 * a receiver keeps in `wire_gen` when its own differs.
 */
export function wireGeneration(contact: Pick<ContactBody, "generation" | "wire_gen">): number {
  return contact.wire_gen ?? contact.generation;
}

/**
 * The generation a RECEIVED request is laid at on this account's record: never below
 * the requester's (`asked`), and always above what this account held of the peer before it
 * (`previous`: a co-member's record, an earlier request, the record a close left). The merge
 * orders copies of DIFFERENT relations by generation first (`mergeContact`), so a relation laid
 * at the requester's number under a higher held one LOST to any sibling's older put of the held
 * record — a friendship made on one device came back `co_member` on every device. Two siblings that held different generations lay one request at two: the merge orders
 * copies of ONE conversation by its phase, never by that generation (review fix 5).
 * The requester's own side needs no rule: it asks at `previous + 1` (`requestWithin`).
 */
export function receivedGeneration(
  asked: number,
  previous: Pick<ContactBody, "generation"> | null,
): { generation: number; wire_gen?: number } {
  // MUTATION: `asked` alone — the relation is laid under the held generation and a sibling's
  //   older co_member put wins the merge.
  const generation = Math.max(asked, (previous?.generation ?? 0) + 1);
  return generation === asked ? { generation } : { generation, wire_gen: asked };
}

/** A fresh contact body for a new relation. */
export function newContact(input: {
  conversationId: string;
  generation: number;
  state: ContactState;
  at: number;
  previous: ContactBody | null;
}): ContactBody {
  return {
    conversation_id: input.conversationId,
    generation: input.generation,
    state: input.state,
    state_at: input.at,
    // A co-member becoming a contact keeps the pair doors it already holds both
    // ways: the record is their only record, and a group's messages
    // still go through them.
    doors_from_peer: input.previous?.state === "co_member" ? input.previous.doors_from_peer : [],
    doors_to_peer: input.previous?.state === "co_member" ? input.previous.doors_to_peer : [],
    // The words about those doors go with them: what the peer named of ours, and what
    // we told it we hold of its.
    ...(input.previous?.state === "co_member" && input.previous.peer_names
      ? { peer_names: input.previous.peer_names }
      : {}),
    ...(input.previous?.state === "co_member" && input.previous.named
      ? { named: input.previous.named }
      : {}),
    // The generation of the handed doors outlives every relation generation: the merge takes the
    // higher, so a record that started it again at 0 would drop every door it hands after. A new
    // relation that leaves the previous one's handed doors behind (anything but a co-member's,
    // whose doors it keeps) raises it: those doors were revoked, and a sibling's
    // copy of the old relation must not bring them back into the new one by the merge's union.
    // MUTATION: carried unraised — a contact that started over while `active` gets its revoked
    //   doors back from a sibling, and one it named counts as its road.
    ...newRelationGen(input.previous),
    // A former contact's intro door outlives the relation: it is how they are
    // reached again without a lookup.
    ...(input.previous?.peer_intro ? { peer_intro: input.previous.peer_intro } : {}),
    // The groups a peer is a co-member through outlive a DM generation.
    ...(input.previous?.via_groups?.length ? { via_groups: input.previous.via_groups } : {}),
    exempt: input.previous?.exempt ?? {
      ghost_trail: false,
      wallet_cloak: false,
      voice_mask: false,
      set_at: input.at,
    },
  };
}

/** `newContact`'s `to_gen`: the previous one's, raised when its handed doors stay behind. */
function newRelationGen(previous: ContactBody | null): { to_gen?: number; to_gen_by?: string } {
  if (!previous) return {};
  const gen = previous.to_gen ?? 0;
  const leavesDoors = previous.state !== "co_member" && previous.doors_to_peer.length > 0;
  if (leavesDoors) return { to_gen: gen + 1 };
  // The generation kept is the same revocation's: its device goes with it, so a sibling's copy of
  // that generation is not read as a second revocation (`mergeContact`).
  return gen > 0
    ? {
        to_gen: gen,
        ...(previous.to_gen_by !== undefined ? { to_gen_by: previous.to_gen_by } : {}),
      }
    : {};
}

/** The friend QR door an unanswered request of ours goes through, if any. */
export function scannedQrOf(contact: ContactBody): string | undefined {
  return contact.state === "requested_out" ? contact.scanned_qr : undefined;
}

/**
 * The intro door a hand-over names, over the one held: the same door keeps its
 * close (a hand-over cannot reopen a door the server answered DOOR_CLOSED); a
 * new door replaces it.
 */
function handedIntro(held: PeerIntroDoor | undefined, handed: HandedDoor): PeerIntroDoor {
  return held && held.door_id === handed.door_id && held.closed_at !== undefined
    ? { ...handed, closed_at: held.closed_at }
    : { door_id: handed.door_id, token: handed.token, expires_min: handed.expires_min };
}

/** A uniformly shuffled copy (CSPRNG, Fisher-Yates): which doorless contacts a pass looks up. */
function shuffled<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const r = randomBytes(4);
    const j = (((r[0] << 24) | (r[1] << 16) | (r[2] << 8) | r[3]) >>> 0) % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * The peer's verified handle (its profile's name proved against the directory,
 * `users.handle_verified_for` equal to its name) and pinned account key (`peer_account_identities`)
 * as this device holds them, read through `via`. Null for what is not held.
 */
/** A door handed `contact`'s peer before the last removal of a device of theirs was first seen. */
function handedBeforeRemoval(contact: ContactBody, seenAt: string | null): boolean {
  const seenMs = seenAt ? Date.parse(seenAt) : NaN;
  if (!Number.isFinite(seenMs)) return false;
  return contact.doors_to_peer.some(d => d.handed_at < seenMs);
}

async function contactIdentitiesOf(
  via: RecordReader,
  peerUserId: string,
): Promise<{ handle: string | null; key: string | null }> {
  const user = await via.get<{ username: string | null; handle_verified_for: string | null }>(
    `SELECT username, handle_verified_for FROM users WHERE user_id = ?`,
    [peerUserId],
  );
  const handle =
    user?.handle_verified_for && user.handle_verified_for === user.username
      ? user.handle_verified_for
      : null;
  const pin = await via.get<{ account_public_key: string }>(
    `SELECT account_public_key FROM peer_account_identities WHERE peer_user_id = ?`,
    [peerUserId],
  );
  return { handle, key: pin?.account_public_key ?? null };
}

/** The doors this device issued and handed to another account, unexpired (`revokeUnlistedIssuedDoors`). */
const ISSUED_HANDED_SQL = `SELECT door_id, handed_to_user_id FROM issued_doors
  WHERE kind = 'contact' AND issued_by_device = ? AND handed_to_user_id IS NOT NULL
    AND handed_to_user_id != ? AND expires_min > ?`;

/** How many peers one identity read names (`contactIdentitiesOfAll`). */
const IDENTITY_READ_SLICE = 200;

/** The two identities a contact record keeps are the same in both. */
function sameIdentities(a: ContactBody, b: ContactBody): boolean {
  return a.verified_handle === b.verified_handle && a.pinned_account_key === b.pinned_account_key;
}

/** Set, never cleared: a name that stops verifying keeps the last one verified. */
function withIdentities(
  contact: ContactBody,
  ids: { handle: string | null; key: string | null },
): ContactBody {
  return {
    ...contact,
    ...(ids.handle ? { verified_handle: ids.handle } : {}),
    ...(ids.key ? { pinned_account_key: ids.key } : {}),
  };
}

/**
 * A live hand-over door of ours of the current generation was handed at or after the last door of
 * the peer's closed or ran out: the ask of this loss is on its way (`handoverDue`'s rule).
 */
function askedSinceLoss(
  contact: ContactBody,
  nowMin: number,
  ownStandingDevices: ReadonlySet<string> | null,
): boolean {
  const lostAtMs = Math.max(
    0,
    ...contact.doors_from_peer.map(d => d.closed_at ?? d.expires_min * 60_000),
  );
  // A door handed by an own device since removed died with it: no ask (`handoverDue`'s rule).
  // MUTATION: the issuer not asked — a removed phone's door stands for an ask that never comes.
  return handOverDoors(contact).some(
    d =>
      d.expires_min > nowMin &&
      d.handed_at >= lostAtMs &&
      (ownStandingDevices === null || ownStandingDevices.has(d.issued_by_device)),
  );
}

/** No open door of the peer's and no live intro door: nothing reaches the peer from here. */
function doorless(contact: ContactBody, nowMin: number): boolean {
  if (openDoors(contact.doors_from_peer, nowMin).length > 0) return false;
  const intro = contact.peer_intro;
  return !intro || intro.closed_at !== undefined || intro.expires_min <= nowMin;
}

/**
 * Whether `contact` holds a door from the peer that is open at `nowMin`: a device of the peer
 * handed it within its life and it was not recorded closed. What a held answer of the peer's is
 * judged live by (`recipientStanding.ts`).
 */
export function holdsOpenDoor(
  contact: Pick<ContactBody, "doors_from_peer">,
  nowMin: number,
): boolean {
  return openDoors(contact.doors_from_peer, nowMin).length > 0;
}

/**
 * The open doors of `doors`, those past their expiry dropped: the one received last first
 * (`received_at`; a door without one ranks after every stamped door), and among doors received
 * together the longest-lived first. The sort is stable.
 */
function openDoors(doors: readonly DoorFromPeer[], nowMin: number): DoorFromPeer[] {
  return doors
    .filter(d => d.closed_at === undefined && d.expires_min > nowMin)
    .sort((a, b) => (b.received_at ?? -1) - (a.received_at ?? -1) || b.expires_min - a.expires_min);
}

/**
 * Whether `after` holds an open door from the peer that `before` did not hold open (by id): what
 * a contact record laid from another device brought this device. A door closed or expired in
 * either copy is no gain.
 */
export function gainsOpenDoor(
  before: readonly DoorFromPeer[],
  after: readonly DoorFromPeer[],
  nowMin: number,
): boolean {
  const held = new Set(openDoors(before, nowMin).map(d => d.door_id));
  return openDoors(after, nowMin).some(d => !held.has(d.door_id));
}

/**
 * Doors from the peer, merged (union by id, `closed_at` = max, `received_at` = min) and pruned:
 * an entry a day past its expiry goes, and of the open ones two are kept — every door
 * arriving now (`incoming`, stamped `received_at` by the caller) and, beside it, the open door
 * received most recently (`openDoors`' order). A peer that revokes the doors it handed us hands a
 * replacement from its pool (`rehandAfterRevocation`), and a sibling's older pool may expire
 * before the doors it replaces: ranked by expiry, the replacement was dropped on arrival while
 * the dead doors of the peer's removed device stayed.
 * `asking`: the friend QR door our unanswered request goes through (`scannedQrOf`) — kept, and
 * not counted among the two: it lives minutes against a pair door's 7 days, so a co-member's
 * pair doors adopted while the request waits would otherwise push out the one door it may go
 * through.
 * MUTATION: the incoming door ranked by expiry — a replacement that expires sooner than the doors
 *   it replaces is dropped on arrival, and no door that opens is left.
 */
export function mergeDoorsFromPeer(
  held: readonly DoorFromPeer[],
  incoming: readonly DoorFromPeer[],
  nowMin: number,
  asking?: string,
): DoorFromPeer[] {
  const byId = new Map<string, DoorFromPeer>();
  for (const d of [...incoming, ...held]) {
    const prev = byId.get(d.door_id);
    if (!prev) {
      byId.set(d.door_id, { ...d });
      continue;
    }
    const closed =
      prev.closed_at === undefined
        ? d.closed_at
        : d.closed_at === undefined
          ? prev.closed_at
          : Math.max(prev.closed_at, d.closed_at);
    const received = [prev.received_at, d.received_at].filter((v): v is number => v !== undefined);
    const listed = [prev.listed_in, d.listed_in].filter((v): v is number => v !== undefined);
    byId.set(d.door_id, {
      ...prev,
      ...(closed !== undefined ? { closed_at: closed } : {}),
      ...(received.length > 0 ? { received_at: Math.min(...received) } : {}),
      ...(listed.length > 0 ? { listed_in: Math.min(...listed) } : {}),
    });
  }
  const alive = [...byId.values()].filter(d => d.expires_min + DROP_AFTER_EXPIRY_MIN > nowMin);
  const open = openDoors(
    alive.filter(d => d.door_id !== asking),
    nowMin,
  );
  // The arriving doors rank first (a hand-over carries one; several only from a box's batch, still
  // two at most kept), then the held ones, each in `openDoors`' order.
  const arriving = new Set(incoming.map(d => d.door_id));
  const keptOpen = new Set<string>();
  for (const d of [...open.filter(x => arriving.has(x.door_id)), ...open]) {
    if (keptOpen.size >= DOORS_KEPT_PER_PEER) break;
    keptOpen.add(d.door_id);
  }
  if (asking !== undefined) keptOpen.add(asking);
  // Closed ones stay (until a day past expiry) so a later hand-over of the same
  // id cannot reopen it; open ones beyond the two kept are let go.
  return alive.filter(
    d => d.closed_at !== undefined || d.expires_min <= nowMin || keptOpen.has(d.door_id),
  );
}

// --------------------------------------------------------------------------
// The `issued_doors` projection (C1's 0207): the doors this account
// issued and are alive, and to whom each was handed. Local only; written here,
// beside the record write it projects, in the same transaction.

/** A minted door enters the projection unhanded. */
export async function projectMintedDoors(
  tx: Tx,
  doors: readonly HandedDoor[],
  kind: "contact" | "intro" | "qr",
  issuedByDevice: string,
): Promise<void> {
  for (const d of doors) {
    await tx.execute(
      `INSERT OR IGNORE INTO issued_doors (door_id, kind, token, expires_min, issued_by_device, handed_to_user_id)
       VALUES (?, ?, ?, ?, ?, NULL)`,
      [d.door_id, kind, d.token, d.expires_min, issuedByDevice],
    );
  }
}

/** A door handed to `userId` (a contact, or this account itself for an own door). */
export async function projectHandedDoor(tx: Tx, doorId: string, userId: string): Promise<void> {
  await tx.execute(`UPDATE issued_doors SET handed_to_user_id = ? WHERE door_id = ?`, [
    userId,
    doorId,
  ]);
}

/** Revoked or expired doors leave the projection. */
export async function projectClosedDoors(tx: Tx, doorIds: readonly string[]): Promise<void> {
  for (const id of doorIds) await tx.execute(`DELETE FROM issued_doors WHERE door_id = ?`, [id]);
}

// --------------------------------------------------------------------------
// The keeper

export interface DoorKeeperDeps {
  /**
   * The read connection, for reads outside a transaction; `getFresh` is the WRITE
   * connection's read, for a read that must see what was just committed there: which door is open, read right after `markClosed` committed.
   */
  db: RecordListReader & {
    getFresh<T>(sql: string, args?: readonly (string | number | null)[]): Promise<T | null>;
    getAllFresh<T>(sql: string, args?: readonly (string | number | null)[]): Promise<T[]>;
    runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  };
  records: Pick<AccountRecords, "put">;
  /** C4's records repository: how the relations are listed (`listContacts`). */
  recordList: AccountRecordList;
  /** The credential socket: `door.mint` is an online call. */
  rpc: { invoke<Res>(op: string, payload: Record<string, unknown>): Promise<Res> };
  outbox: { enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> };
  selfUserId: string;
  deviceId: string;
  /** Whether this device is the account's primary (it renews, rotates, keeps own doors first). */
  isPrimary(): Promise<boolean>;
  /**
   * This device's account records are current (`AccountRecordSync.current`): a device that is not
   * the primary does the account's door duties only then (`dutyHere`). Absent: never current, so
   * only the primary does them.
   */
  recordsCurrent?(): boolean;
  /**
   * More than `reserve` intro tokens are held (`IntroDoorFinder.spare`): an ask through a
   * contact's intro door spends one. Absent: spare.
   */
  introTokensSpare?(reserve: number): Promise<boolean>;
  /**
   * This device has something waiting on a door of `peerUserId`: a copy to it `AWAITING_DOOR`, or
   * a deposit from it held `sender-unknown`. A device that is not the primary looks up only such
   * contacts. Absent: none.
   */
  wantsDoor?(peerUserId: string): Promise<boolean>;
  /**
   * Ghost Trail, read through the caller's transaction. Every reader is inside
   * one (a request, a hand-over, the flags' sync), and a read on the write
   * connection from inside it waits for that very transaction: a request
   * on a phone stalled 30 s and failed (`db.lane_stalled`).
   */
  ghostTrailOn(tx: Tx): Promise<boolean>;
  /** C5's DirectoryPublisher.republish(), after every intro-door mint. */
  republishDirectory(): Promise<void>;
  /** The account's records root, from which every ring key is derived. */
  recordsRoot: RecordsRootSource;
  /**
   * The version of `peerUserId`'s roster this device holds verified, read through the caller's
   * transaction (null: none): what a hand-over tells the peer it holds (`holds_roster`).
   */
  heldPeerRosterVersion(peerUserId: string, tx: Tx): Promise<number | null>;
  /**
   * The devices `peerUserId`'s roster held verified lists, read through the caller's transaction
   * (null: none held): a door of theirs whose issuer it no longer lists died with that device, and
   * a hand-over's merge closes it.
   */
  peerRosterDeviceIds(peerUserId: string, tx: Tx): Promise<ReadonlySet<string> | null>;
  /**
   * The devices this account's CURRENT verified own roster lists (null: none held), through `tx`
   * when one is open, else the write connection. An own door or the intro door is this account's
   * only while the device that minted it is listed (`issued_by_device`): after a full recovery
   * the restored records hold the old device's doors, dead with it.
   */
  ownDeviceIds(tx?: Tx): Promise<ReadonlySet<string> | null>;
  /**
   * `isPrimary` and `ownDeviceIds` answered from ONE fresh read of the verified own roster: what
   * a door pass reads at its start (`readPassFacts`).
   */
  ownStanding(): Promise<{ primary: boolean; ownDeviceIds: ReadonlySet<string> | null }>;
  timing: DoorTiming;
  now?: () => number;
  /**
   * The server's clock (`ServerClock.nowMs`), which a door's `expires_min` was minted on: what a
   * handed door's life is judged against (`doorOutlivesTtl`). A device clock behind the server's
   * would otherwise refuse every genuine door.
   */
  serverNowMs: () => number;
  /**
   * Whether the server's time was measured this launch (`ServerClock.measured`). Before it was,
   * `serverNowMs` is the device clock itself: a friend code's minutes are never judged on it.
   */
  serverTimeMeasured: () => boolean;
  /**
   * When the next fill of this device's pool runs (the serving run's own fill and its retries,
   * held by the composition root in memory, `PoolFill.dueInMs`): null when none is coming, 0
   * when one is about to run, else the time until its next try. What a person's gate waits on
   * while no fill is in flight; `poolChanged()` wakes it when this changes. Absent: none.
   */
  fillDueInMs?: () => number | null;
  /**
   * The account's socket is open. No fill lands without it (a listing, a register and a mint all
   * ride it): with it down, no doors are on their way, whatever is owed. Absent: always open.
   */
  connected?: () => boolean;
  /**
   * Waits until `arm`'s callback fires or `timeoutMs` passes, and ends at once when the stack
   * closes (`InfraLifetime.wait`). Absent: a plain timer.
   */
  wait?: (arm: (done: () => void) => () => void, timeoutMs: number) => Promise<void>;
  /** The stack is closing (`InfraLifetime.closing`): a gate's wait ends. Absent: never. */
  closing?: () => boolean;
}

export const DM_CONTROL_OP = "dm.control" as const;
export const DOOR_REVOKE_OP = "door.revoke" as const;
export const DOOR_PRESENCE_FLAGS_OP = "door.presence-flags" as const;
export const DOOR_RING_FLAGS_OP = "door.ring-flags" as const;

/**
 * The ONE topic a contact's doors changed on, with `{ userId }` naming the
 * contact: a merged hand-over raises it, the deposit scheduler wakes that contact's
 * copies waiting for a door, the mailbox asks its waiting deposits again. A command,
 * never coalesced. Seen on a phone: the hand-over raised a per-user topic,
 * which nothing listened to, and messages waiting through a block stayed after the
 * unblock.
 */
export const DOORS_CHANGED = "doors_changed";

/** Raise `DOORS_CHANGED` for `peerUserId` after the transaction commits. */
export function emitDoorsChanged(
  tx: { emit(topic: string, payload?: { userId?: string }): void },
  peerUserId: string,
): void {
  tx.emit(DOORS_CHANGED, { userId: peerUserId });
}

export const newEventId = (): string => toHex(randomBytes(16));

/**
 * Queue one relation row (`dm.request` / `dm.accept` / `dm.close`) inside `tx`, with its own copy
 * to this account's other devices: THE one shape of such a row (`queueRelationRow` in the DM
 * relation, and this keeper's re-ask and re-accept, go through it).
 */
export async function enqueueRelationRow<B extends { conversation_id: string }>(
  outbox: DoorKeeperDeps["outbox"],
  tx: Tx,
  op: "dm.request" | "dm.accept" | "dm.close",
  peerUserId: string,
  body: B,
  opts: { parentOutboxId?: string } = {},
): Promise<string> {
  const eventId = newEventId();
  const { outbox_id } = await outbox.enqueue(tx, {
    op,
    idempotency_key: eventId,
    conversation_id: body.conversation_id,
    parent_outbox_id: opts.parentOutboxId,
    payload: {
      peer_user_id: peerUserId,
      event_id: eventId,
      own_copy: true,
      body,
    } as unknown as Record<string, unknown>,
  });
  return outbox_id;
}

interface MintedDoor {
  door_id?: unknown;
  token?: unknown;
  expires_min?: unknown;
}

/**
 * The contact record's entry for a door this device hands now to the peer of `contact`, under
 * its current generation (`to_gen`): a revocation of every handed door after it drops it.
 */
export function handedEntry(
  door: HandedDoor,
  deviceId: string,
  atMs: number,
  contact: Pick<ContactBody, "to_gen">,
): DoorToPeer {
  return {
    door_id: door.door_id,
    token: door.token,
    expires_min: door.expires_min,
    issued_by_device: deviceId,
    handed_at: atMs,
    gen: contact.to_gen ?? 0,
  };
}

/**
 * The handed doors a contact record keeps: an expired one past its grace is
 * closed on the server and leaves the record (the merge drops it the same way).
 */
export function liveDoorsToPeer(doors: readonly DoorToPeer[], nowMin: number): DoorToPeer[] {
  return doors.filter(d => d.expires_min + DROP_AFTER_EXPIRY_MIN > nowMin);
}

/**
 * Whether a door from the peer died with the device that issued it: open, its issuer not
 * listed by the peer's verified roster held, and that roster at least as new as one known to have
 * listed the issuer (`listed_in`) — a roster behind a sibling's does not list a device
 * admitted since, and a close merges into every sibling's copy. No roster held, or none known to
 * list the issuer before: nothing is judged. The hand-over's merge and a sender's roster read
 * (`closeDoorsOfUnlistedIssuers`) close by this one rule.
 */
function diedWithIssuer(
  d: DoorFromPeer,
  standing: ReadonlySet<string> | null,
  rosterVersion: number | null,
): boolean {
  return (
    standing !== null &&
    rosterVersion !== null &&
    d.closed_at === undefined &&
    d.listed_in !== undefined &&
    rosterVersion >= d.listed_in &&
    !standing.has(d.issuer_device)
  );
}

export class DoorKeeper implements DoorSource {
  constructor(private readonly deps: DoorKeeperDeps) {}

  /** The device whose pool this keeper hands from. */
  get deviceId(): string {
    return this.deps.deviceId;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private nowMin(): number {
    return Math.floor(this.now() / 60_000);
  }

  /**
   * The server's minute as this device reads it: what a friend code's ten minutes are judged by.
   * A phone clock a few minutes off would otherwise show a dead code or refuse a live one.
   */
  private serverMin(): number {
    return Math.floor(this.deps.serverNowMs() / 60_000);
  }

  /**
   * The instant a word about doors is stamped with (`said_at`, a box's adoption): the server's
   * clock as this device reads it, the one clock both accounts' devices share.
   */
  wordNow(): number {
    return this.deps.serverNowMs();
  }

  /** The devices the current verified own roster lists, through `tx` (one read per reach). */
  ownStandingDevices(tx: Tx): Promise<ReadonlySet<string> | null> {
    return this.deps.ownDeviceIds(tx);
  }

  // ---------------- DoorSource

  /**
   * `firstContact`: the deposit is a first contact's event (`isIntroHandshakeEvent`).
   * While our request is unanswered (`requested_out`) such an event goes through
   * the door we ASKED through — the friend QR we scanned, else their intro door —
   * as a handshake, and never through a contact door: a co-member's pair doors are contact doors, a `0x05` through one is refused by the receiver
   * before it opens (`requireDoorPlacement`), and a request sent there was lost
   * (a friend QR between former co-members, the request and
   * its profile grant dropped `DEPOSIT_KIND_MISPLACED`, the scanner waiting for
   * good). Anything else goes through a contact door, the scanned QR's excepted
   * (the server minted it as a QR door, which carries handshakes only).
   *
   * `cancelsOwnRequest`: the requester's cancel of its own unanswered request,
   * planned after the tap already closed the record. A contact door when one is held (a
   * co-member's pair doors, the door an acceptor's hand-over brought when the accept crossed the
   * cancel: the session is answered then, and a handshake through a stranger's door would be
   * refused `first-contact-has-session`), else the door the REQUEST went through — the scanned
   * QR whatever the record now says, else their intro door — with the request's reply door.
   */
  async openDoorFor(
    peerUserId: string,
    opts: { firstContact?: boolean; cancelsOwnRequest?: boolean } = {},
  ): Promise<HeldDoor | null> {
    // Through the WRITE connection: the scheduler asks this right after its
    // `markClosed` committed there, and the read connection may still answer the
    // record from before the close — the same door, handed out again (`delivery.row_failed … was closed and handed out again`).
    // MUTATION: read through `this.deps.db` (the read connection) — a stale view
    // hands the door just closed out again.
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return null;
    const nowMin = this.nowMin();
    // MUTATION: the asking door not preferred — a co-member's request goes through
    // a pair door as a 0x05 and the receiver drops it unopened.
    if (contact.state === "requested_out" && opts.firstContact) {
      return this.askingDoor(contact, nowMin);
    }
    // A cancel reads it as of the request: the closed record's scanned QR is still a
    // door minted for handshakes alone, never a contact door.
    const scannedQr = opts.cancelsOwnRequest ? contact.scanned_qr : scannedQrOf(contact);
    // MUTATION: the scanned QR door counted as a contact door — a ratchet through
    // a QR door, which the receiver refuses as misplaced.
    const open = openDoors(contact.doors_from_peer, nowMin).filter(d => d.door_id !== scannedQr);
    if (open.length > 0) {
      const d = open[0];
      return { kind: "contact", doorId: d.door_id, token: d.token, expiresMin: d.expires_min };
    }
    // No contact door: the door we asked through while we wait for the answer,
    // else the peer's intro door (an unblock's hand-over). Anything else
    // waits (no re-route). A cancel asks it as of the request: the record says
    // `closed` by now, and the scanned QR is still the door the request went through.
    // MUTATION: `asOfRequest` not passed — a scanned request's cancel goes to their intro door,
    //   which the scanner may not hold, and the showing phone keeps the request.
    return this.askingDoor(contact, nowMin, opts.cancelsOwnRequest === true);
  }

  async contactDoorsFor(peerUserId: string): Promise<HeldDoor[]> {
    // Through the WRITE connection, as `openDoorFor`: a close just committed is never handed out.
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return [];
    const scannedQr = scannedQrOf(contact);
    // MUTATION: the scanned QR door listed — a roster read goes through a door minted for
    //   handshakes alone.
    return openDoors(contact.doors_from_peer, this.nowMin())
      .filter(d => d.door_id !== scannedQr)
      .map(d => ({
        kind: "contact",
        doorId: d.door_id,
        token: d.token,
        expiresMin: d.expires_min,
      }));
  }

  async closeDoorsOfUnlistedIssuers(peerUserId: string): Promise<number> {
    // An own door's issuer is judged by the own roster (`ownDeviceIds`), never here.
    if (peerUserId === this.deps.selfUserId) return 0;
    return this.deps.db.runInTransaction(async tx => {
      const contact = await readContact(tx, peerUserId);
      if (!contact) return 0;
      const rosterVersion = await this.deps.heldPeerRosterVersion(peerUserId, tx);
      const standing = await this.deps.peerRosterDeviceIds(peerUserId, tx);
      const at = this.now();
      let closed = 0;
      const doors = contact.doors_from_peer.map(d => {
        // MUTATION: the `listed_in` guard dropped — a roster behind a sibling's closes the door of
        //   the peer's newly admitted device for the whole account.
        if (!diedWithIssuer(d, standing, rosterVersion)) return d;
        closed += 1;
        return { ...d, closed_at: at };
      });
      if (closed === 0) return 0;
      await this.deps.records.put(
        "contact",
        peerUserId,
        { ...contact, doors_from_peer: doors },
        tx,
      );
      return closed;
    });
  }

  async closedDoorToken(peerUserId: string, token: string): Promise<boolean> {
    // Through the WRITE connection: a close the walk just committed is part of the answer.
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return false;
    return contact.doors_from_peer.some(d => d.token === token && d.closed_at !== undefined);
  }

  async closedDoorIssuers(peerUserId: string): Promise<ReadonlySet<string>> {
    // Through the WRITE connection: a close the walk just committed is part of the answer.
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return new Set();
    return new Set(
      contact.doors_from_peer.filter(d => d.closed_at !== undefined).map(d => d.issuer_device),
    );
  }

  /**
   * The door a first contact goes through: the friend QR we scanned while that
   * request is unanswered (null once it closed or expired: a QR request is never
   * re-routed through their intro door), else the peer's intro door when one is
   * held and alive — each with the newest door we handed them as the reply door
   * (a request; an unblock's hand-over).
   */
  private askingDoor(contact: ContactBody, nowMin: number, asOfRequest = false): HeldDoor | null {
    if ((contact.state === "requested_out" || asOfRequest) && contact.scanned_qr !== undefined) {
      // A scanned code's door lives minutes: judged on the server's clock, and not at all
      // before it is measured — the server answers the deposit itself (DOOR_CLOSED when dead).
      // MUTATION: the device clock — a phone ahead sends nothing through a live code.
      const at = this.deps.serverTimeMeasured() ? this.serverMin() : 0;
      const qr = openDoors(contact.doors_from_peer, at).find(d => d.door_id === contact.scanned_qr);
      if (!qr) return null;
      const reply = this.newestHandedDoorToken(contact);
      if (!reply) return null;
      return {
        kind: "qr",
        doorId: qr.door_id,
        token: qr.token,
        expiresMin: qr.expires_min,
        replyDoor: reply,
      };
    }
    const intro = contact.peer_intro;
    // A closed intro door is no way in (`markClosed`): the copy waits for a door.
    if (!intro || intro.closed_at !== undefined || intro.expires_min <= nowMin) return null;
    const reply = this.newestHandedDoorToken(contact);
    if (!reply) return null;
    return {
      kind: "intro",
      doorId: intro.door_id,
      token: intro.token,
      expiresMin: intro.expires_min,
      replyDoor: reply,
    };
  }

  /** The devices the current verified own roster lists (null: none held). */
  ownRosterDevices(): Promise<ReadonlySet<string> | null> {
    return this.deps.ownDeviceIds();
  }

  async ownDoor(): Promise<HeldDoor | null> {
    // Fresh: a copy's door, read right after `ensureOwnDoors` may have written them.
    const doors = liveOwnDoors(
      await readPool(this.freshReader, "own-doors", "self"),
      await this.deps.ownDeviceIds(),
    );
    const nowMin = this.nowMin();
    const d = doors
      .filter(x => x.expires_min > nowMin)
      .sort((a, b) => b.expires_min - a.expires_min)[0];
    return d ? { kind: "own", doorId: d.door_id, token: d.token, expiresMin: d.expires_min } : null;
  }

  /**
   * Every door `openDoorFor` can hand out is marked here: a contact door or a
   * friend QR's (both in `doors_from_peer`), and the peer's intro door
   * (`peer_intro`). The intro door was missed: a peer whose contact doors were all
   * closed was asked through its intro door, that answered DOOR_CLOSED too (a
   * Forget closes them all), nothing recorded it, and the same door was handed out
   * again on every pass.
   */
  async markClosed(peerUserId: string, doorId: string, tx: Tx): Promise<void> {
    if (peerUserId === this.deps.selfUserId) {
      // An own door answered DOOR_CLOSED (4403): it leaves the own doors; the primary mints a
      // new one (`ensureOwnDoors`, asked by the scheduler after this commits).
      // MUTATION: an own door not removed — it is handed out again and the row fails.
      // Kept with `closed_at`, never deleted: the record's merge would bring a deleted door back
      // from any device that still held it.
      // MUTATION: deleted — the next sync reopens it and the primary never mints.
      const held = await readPool(tx, "own-doors", "self");
      if (!held.some(d => d.door_id === doorId && d.closed_at === undefined)) return;
      const at = this.now();
      await this.deps.records.put(
        "own-doors",
        "self",
        { doors: held.map(d => (d.door_id === doorId ? { ...d, closed_at: at } : d)) },
        tx,
      );
      return;
    }
    const contact = await readContact(tx, peerUserId);
    if (!contact) return;
    const at = this.now();
    const fromClosed = contact.doors_from_peer.some(
      d => d.door_id === doorId && d.closed_at === undefined,
    );
    const doors = contact.doors_from_peer.map(d =>
      d.door_id === doorId && d.closed_at === undefined ? { ...d, closed_at: at } : d,
    );
    const intro = contact.peer_intro;
    // MUTATION: the intro door not marked — it is handed out again after its DOOR_CLOSED.
    const introClosed =
      intro && intro.door_id === doorId && intro.closed_at === undefined
        ? { peer_intro: { ...intro, closed_at: at } }
        : {};
    if (!fromClosed && !("peer_intro" in introClosed)) return;
    await this.deps.records.put(
      "contact",
      peerUserId,
      { ...contact, doors_from_peer: doors, ...introClosed },
      tx,
    );
    // The peer's doors changed: the door held moves on, so the pass may owe a
    // statement of the next one, and what waited on that door is asked again.
    // MUTATION: not raised — the peer keeps reading our word naming a dead door until a pass.
    emitDoorsChanged(tx, peerUserId);
  }

  /** `markClosed` in a transaction of its own: a contact read's DOOR_CLOSED (`askContactDoor`). */
  async markClosedNow(peerUserId: string, doorId: string): Promise<void> {
    await this.deps.db.runInTransaction(tx => this.markClosed(peerUserId, doorId, tx));
  }

  /** A record reader on the write connection (`getFresh`), outside any transaction. */
  private readonly freshReader: RecordReader = {
    get: <T>(sql: string, args?: readonly (string | number | null)[]) =>
      this.deps.db.getFresh<T>(sql, args),
  };

  /** The newest door we handed `contact` that is still alive, read from the contact record. */
  private newestHandedDoorToken(contact: ContactBody): HandedDoor | null {
    const nowMin = this.nowMin();
    const d = [...contact.doors_to_peer]
      .filter(h => h.expires_min > nowMin)
      .sort((a, b) => b.handed_at - a.handed_at)[0];
    return d ? { door_id: d.door_id, token: d.token, expires_min: d.expires_min } : null;
  }

  // ---------------- the pool

  /**
   * The relations held in `states` (`listContacts`), through `tx` when one is open, or the write
   * connection (`fresh`) for a pass that decides from the listing's own bodies.
   */
  listContacts(states: readonly ContactState[], via?: Tx | "fresh"): Promise<HeldContact[]> {
    return listContacts(this.deps.recordList, states, via);
  }

  /**
   * The door pass's standing facts (`DoorPassFacts`), read once at its start: the own roster
   * fresh, once; whether the records are current, from memory.
   */
  async readPassFacts(): Promise<DoorPassFacts> {
    const standing = await this.deps.ownStanding();
    return {
      primary: standing.primary,
      ownDeviceIds: standing.ownDeviceIds,
      recordsCurrent: this.deps.recordsCurrent?.() ?? false,
    };
  }

  /**
   * Refill this device's pool when fewer than 8 doors are unhanded or the
   * oldest unhanded one has less than 4 days of life. One `door.mint`
   * (32 doors) per call at most. The refill keeps only the doors with 4 days
   * of life or more: a shorter one is never handed (it would not outlive the
   * epoch it covers), and keeping it would grow the pool past its record. It is
   * left to expire on the server, where nobody holds it. Throws what the mint
   * threw: the caller is a pass that runs again.
   */
  async ensurePool(opts: { pending?: number } = {}): Promise<"full" | "minted"> {
    const pending = opts.pending ?? 0;
    const flight = this.poolFlight;
    if (flight) {
      // One fill at a time: two passes reading the same short pool would each mint a batch
      // (the account start, the door pass and a person's hand-over all ask). A joiner shares
      // the flight's answer, and one that needs more than the flight was asked for runs once
      // more after it: the flight's own low-water mark may have left its count short.
      const answer = await flight.promise;
      return pending > flight.pending ? this.ensurePool(opts) : answer;
    }
    const promise = this.fillPool(opts).finally(() => {
      this.poolFlight = null;
      this.poolChanged();
    });
    this.poolFlight = { promise, pending };
    return promise;
  }

  /** Whoever waits for the pool to change (`doorReady`). */
  private readonly poolWaiters = new Set<() => void>();

  /**
   * The pool, or when its next fill runs, may have changed: every gate waiting reads again.
   * A flight settling calls it; the composition root calls it when the fill's schedule moves.
   */
  poolChanged(): void {
    for (const wake of [...this.poolWaiters]) wake();
  }

  /** Until the pool changes, or `ms` passes, or the stack closes. */
  private nextPoolChange(ms: number): Promise<void> {
    const arm = (done: () => void) => {
      this.poolWaiters.add(done);
      return () => this.poolWaiters.delete(done);
    };
    if (this.deps.wait) return this.deps.wait(arm, ms);
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        disarm();
        resolve();
      };
      const timer = setTimeout(finish, ms);
      const disarm = arm(finish);
    });
  }

  /** Whether this device's pool holds a door that may be taken now: one fresh read, nothing kept. */
  private async poolHolds(): Promise<boolean> {
    const pool = await readPool(this.freshReader, "door-pool", this.deps.deviceId);
    const nowMin = this.nowMin();
    return pool.some(d => d.expires_min > nowMin);
  }

  /**
   * When the first doors land: none with the socket down, 0 while a fill is in flight, else the
   * schedule's answer.
   */
  private fillDue(): number | null {
    // MUTATION: the socket not asked — offline, a fill owed by the serving run (its listing and
    //   register hang on the socket) holds the person's act its whole fifteen seconds.
    if (this.deps.connected && !this.deps.connected()) return null;
    if (this.poolFlight !== null) return 0;
    return this.deps.fillDueInMs?.() ?? null;
  }

  /**
   * This device's first doors are on their way: a fill is in flight, or one is due, however far
   * off its next try. In memory, no read: what a page that stopped at an empty pool asks
   * (`DepositPipelineDeps.doorsComing`), so the doors' landing pulls again. Nobody waits on it:
   * the person's own wait keeps its `DOOR_READY_SOON_MS` rule (`doorReady`).
   * MUTATION: only a fill at most `DOOR_READY_SOON_MS` away — with a slow mint's retry further
   *   off, the page that stopped is not read again when the doors land.
   */
  doorsComing(): boolean {
    return this.fillDue() !== null;
  }

  /**
   * Waits, at most `DOOR_READY_WAIT_MS`, for this device's pool to hold a door, while its first
   * doors are really on their way: a fill in flight, one about to run, or a retry at most
   * `DOOR_READY_SOON_MS` away. With none coming it returns at once and reads nothing (the take
   * says what the pool holds, as before); when the doors stop coming (no connection, a refusal,
   * a retry further off) or the limit passes, `DOORS_NOT_READY`.
   *
   * It never fills the pool and never asks the server: a mint caused by the person's tap would
   * tell the server when they acted. It only waits for the fill the account's start (or a retry
   * of it) runs on its own. `untilMs` (the keeper's clock): a caller's own deadline that the
   * wait shares (a scan's, which waited for the relations first).
   */
  async doorReady(untilMs?: number): Promise<void> {
    // MUTATION: a read in front of every act — the person's request pays a database turn always.
    if (this.fillDue() === null) return;
    // MUTATION: no bound — a fill that never settles holds the person for ever.
    const deadline = Math.min(this.now() + DOOR_READY_WAIT_MS, untilMs ?? Infinity);
    for (;;) {
      if (await this.poolHolds()) return;
      const left = deadline - this.now();
      const due = this.fillDue();
      // MUTATION: every owed fill waited for — a phone with no connection shows a 15 s spinner.
      if (due === null || due > DOOR_READY_SOON_MS || due > left || left <= 0) {
        throw new DomainError(DOORS_NOT_READY);
      }
      if (this.deps.closing?.()) throw new DomainError(DOORS_NOT_READY);
      await this.nextPoolChange(left);
      if (this.deps.closing?.()) throw new DomainError(DOORS_NOT_READY);
    }
  }

  /**
   * A person's act that may hand a door from this device's pool (a request, an accept, an
   * unblock), run first as it always ran. Only when its own take found the pool empty
   * (`DoorPoolEmptyError`, its transaction rolled back: nothing was written) while the first
   * doors are on their way, the wait (`doorReady`) and one more run: what the person's own second
   * tap would be. A second empty pool, or none coming, is `DOORS_NOT_READY`. An act that takes no
   * door, or finds one, never waits and never reads anything more.
   * MUTATION: the gate in front of the act — an unblock that hands no door waits for the mint.
   */
  async withFirstDoors<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof DoorPoolEmptyError)) throw err;
      // No doors on their way (a running account that used its pool up): the take's own error,
      // as before; "still getting ready" is only for a wait that was entered.
      // MUTATION: `DOORS_NOT_READY` here — hours after launch the person reads "still getting
      //   ready" for a pool the door pass refills.
      if (this.fillDue() === null) throw err;
      await this.doorReady();
      try {
        return await run();
      } catch (again) {
        if (again instanceof DoorPoolEmptyError) throw new DomainError(DOORS_NOT_READY);
        throw again;
      }
    }
  }

  /** The pool fill in flight now, and the introductions it was asked for. */
  private poolFlight: { promise: Promise<"full" | "minted">; pending: number } | null = null;

  /** `ensurePool`'s body: one fill. */
  private async fillPool(opts: { pending?: number }): Promise<"full" | "minted"> {
    // Fresh: a take just committed must be seen, or a lagging read mints a batch the
    // pool does not need (and the record grows toward its bound).
    const { doors: pool, qr } = await readPoolBody(this.freshReader, this.deps.deviceId);
    // A code kept past its end leaves the pool in a transaction of its own, opened only when
    // one is (it changes the codes alone, so the doors read above stand).
    // MUTATION: opened every fill — a transaction that finds nothing, at every pass's every fill.
    if (qrDoorsDead(qr, this.serverMin()).length > 0) await this.expireQrDoors();
    // Max(8, the introductions owed), never past what the record holds.
    const lowWater = Math.max(POOL_LOW_WATER, Math.min(opts.pending ?? 0, POOL_PENDING_CAP));
    const nowMin = this.nowMin();
    const minLifeMin = POOL_MIN_LIFE_MS / 60_000;
    // Every door in the pool is unhanded: a handed one left it when it was taken. Only a door
    // with enough life left can be handed (it must outlive the epoch it covers), so only those
    // count: a pool of doors all about to age out is empty for every purpose, and counting
    // them kept the older doors AND added a batch (the growth above).
    const usable = pool.filter(d => d.expires_min - nowMin >= minLifeMin);
    if (usable.length >= lowWater) {
      // Nothing to mint. A record that already holds more than the bound allows (written by a
      // build that kept every young door) is brought under it now, the longest-lived staying.
      if (pool.length > POOL_MAX_DOORS) await this.trimPool();
      return "full";
    }
    const minted = await this.mint(POOL_MINT_COUNT);
    await this.deps.db.runInTransaction(async tx => {
      // Re-read in the transaction: another pass of this device may have added
      // or handed doors since the read above.
      const { doors: held, qr } = await readPoolBody(tx, this.deps.deviceId);
      const nowMin = this.nowMin();
      // Only a door that may still be handed stays (doc above), the longest-lived first and
      // never more than leaves room for the batch: the record's size holds by construction.
      const keep = longestLivedFirst(held.filter(d => d.expires_min - nowMin >= minLifeMin)).slice(
        0,
        POOL_MAX_DOORS - POOL_MINT_COUNT,
      );
      await this.deps.records.put(
        "door-pool",
        this.deps.deviceId,
        { doors: [...keep, ...minted], qr },
        tx,
      );
      // An expired one is closed; a short-lived one stays open until it expires.
      await projectClosedDoors(
        tx,
        held.filter(d => d.expires_min <= nowMin).map(d => d.door_id),
      );
      await projectMintedDoors(tx, minted, "contact", this.deps.deviceId);
    });
    logger.info("doors.pool_minted", { count: minted.length, usable_before: usable.length });
    return "minted";
  }

  /**
   * The pool record brought under `POOL_MAX_DOORS`: the longest-lived doors stay, the rest are
   * left to expire on the server, where nobody holds them (as a refill leaves its short-lived
   * ones). Read again in the transaction that writes it.
   */
  private async trimPool(): Promise<void> {
    await this.deps.db.runInTransaction(async tx => {
      const { doors, qr } = await readPoolBody(tx, this.deps.deviceId);
      if (doors.length <= POOL_MAX_DOORS) return;
      const nowMin = this.nowMin();
      const kept = longestLivedFirst(doors.filter(d => d.expires_min > nowMin)).slice(
        0,
        POOL_MAX_DOORS,
      );
      await this.deps.records.put("door-pool", this.deps.deviceId, { doors: kept, qr }, tx);
      logger.warn("doors.pool_trimmed", { before: doors.length, after: kept.length });
    });
  }

  /** Whether the peer's record holds a door from them that is open now. */
  holdsOpenDoorFrom(contact: ContactBody): boolean {
    return holdsOpenDoor(contact, this.nowMin());
  }

  private async mint(count: number): Promise<PoolDoor[]> {
    const res = await this.deps.rpc.invoke<{ doors?: unknown }>("door.mint", {
      kind: "contact",
      count,
    });
    return this.readMinted(res, count).map(d => ({ ...d, kind: "contact" as const }));
  }

  private readMinted(res: { doors?: unknown } | null, count: number): HandedDoor[] {
    const doors = res?.doors;
    if (!Array.isArray(doors) || doors.length !== count) {
      throw new DoorMintAnswerMalformedError(`expected ${count} doors`);
    }
    return doors.map((d: MintedDoor) => {
      const door = { door_id: d.door_id, token: d.token, expires_min: d.expires_min };
      if (!isHandedDoor(door))
        throw new DoorMintAnswerMalformedError("a door without id, token or expiry");
      return door;
    });
  }

  /**
   * Take `count` unhanded doors of this device's pool for `peer`, inside `tx`:
   * the longest-lived first (a handed door must outlive the epoch it covers).
   * The caller writes the contact record that names them as handed.
   */
  /**
   * Take `count` unhanded doors, newest first, inside `tx`: they leave the pool
   * record in the same transaction, so the pool never grows with what it hands
   * out. The caller writes each where it goes (a contact's `doors_to_peer`, the
   * own doors).
   */
  async takeFromPool(tx: Tx, count: number, opts: { reserve?: number } = {}): Promise<PoolDoor[]> {
    const pool = await readPoolBody(tx, this.deps.deviceId);
    const nowMin = this.nowMin();
    const free = pool.doors
      .filter(d => d.expires_min > nowMin)
      .sort((a, b) => b.expires_min - a.expires_min);
    // `reserve`: the door pass's hand-overs leave that many for an accept, an
    // unblock or a box; a take that would go under it is the pool's emptiness for that caller.
    if (free.length < count + (opts.reserve ?? 0)) throw new DoorPoolEmptyError();
    const taken = free.slice(0, count);
    const takenIds = new Set(taken.map(d => d.door_id));
    await this.deps.records.put(
      "door-pool",
      this.deps.deviceId,
      { doors: pool.doors.filter(d => !takenIds.has(d.door_id)), qr: pool.qr },
      tx,
    );
    return taken;
  }

  // ---------------- hand-over

  /**
   * Whether a hand-over from `peerUserId` can still bring a door: the contact
   * record names a relation a `door.handover` is merged from and the peer is not blocked. A copy
   * to such a contact with no door open waits for the hand-over (`AWAITING_DOOR`); to anyone
   * else it is refused `no-door` — for good, so it is read from the durable record through the
   * WRITE connection: the read connection may still answer from before a commit that just made
   * the relation one a hand-over comes from (an accept, an unblock), and refuse the copy on it.
   * MUTATION: read through `this.deps.db` — a copy queued right after an accept is refused
   *   `no-door` on a stale view.
   */
  async awaitsHandover(peerUserId: string): Promise<boolean> {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact || !HANDOVER_STATES.has(contact.state)) return false;
    return !(await blockedByRecord(this.freshReader, peerUserId));
  }

  /**
   * Whether our request to `peerUserId`, asked through a friend code we scanned, can no longer
   * reach them: still waiting (`requested_out`) and that code's door closed or run out on the
   * server's clock. Nothing can bring another door: the showing phone never got the request, and a
   * scanned request is never asked again elsewhere. Read through the write connection, as
   * `awaitsHandover`.
   */
  async requestDoorGone(peerUserId: string): Promise<boolean> {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact || contact.state !== "requested_out" || contact.scanned_qr === undefined) {
      return false;
    }
    // Unmeasured, the code's minutes cannot be told: only its expiry is set aside, never the
    // server's own word that the door is closed.
    // MUTATION: judged unmeasured — a phone clock ahead refuses a live scan as gone.
    // MUTATION: "not gone" whatever closed it — a dead scanned request waits a month.
    const at = this.deps.serverTimeMeasured() ? this.serverMin() : 0;
    const scanned = contact.scanned_qr;
    return !openDoors(contact.doors_from_peer, at).some(d => d.door_id === scanned);
  }

  /** `DoorSource.statedDoorsFor`: the stated doors, read through the write connection. */
  async statedDoorsFor(peerUserId: string): Promise<StatedDoor[]> {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return [];
    return statedDoors(contact, this.nowMin(), await this.deps.ownDeviceIds()).map(d => ({
      doorId: d.door_id,
      expiresMin: d.expires_min,
    }));
  }

  /** The stated doors of `contact`, its own roster read through `tx` (the reach's one read). */
  async statedDoorsIn(tx: Tx, contact: ContactBody): Promise<DoorToPeer[]> {
    return statedDoors(contact, this.nowMin(), await this.deps.ownDeviceIds(tx));
  }

  /**
   * Queue a `door.handover` to `peerUserId` inside `tx`: one fresh door from
   * this device's pool, our ring key for them (an `active` contact whose calls
   * we did not block), our intro door. The contact
   * record names the door as handed in the same transaction (its token reaches
   * only the peer, in the deposit). Returns the outbox id of the hand-over, so
   * a caller can chain behind it (an accept).
   *
   * `contact` is the body the caller is about to put, already in its new state:
   * the hand-over's door is added to it here and the record put once.
   *
   * `firstOfRelation`: the relation's FIRST hand-over (the acceptor's, with its accept; the
   * requester's, at the activation): the peer judged us by the request's own reads, on the
   * session the request opened, so its seal never starts another for a proof. Said
   * on the row (`first_of_relation`), never in the body. Every other hand-over is judged at its
   * seal (`handoverProofNeed`): plain while the door the peer named still runs
   * `STATED_DOOR_MARGIN_MS`, else with its own door as the proof on a handshake.
   *
   * The door of theirs it names as held (`holds_door`) is recorded as told (`named`), so the door
   * pass owes no statement of it.
   */
  async queueHandover(
    tx: Tx,
    peerUserId: string,
    contact: ContactBody,
    opts: {
      parentOutboxId?: string;
      firstOfRelation?: boolean;
      reserve?: number;
      /** A rotation's (`handOverThenRevokeAll`): the mark's end, on the server's clock. */
      revokeDeferredUntil?: number;
    } = {},
  ): Promise<{ outboxId: string; contact: ContactBody }> {
    const [door] = await this.takeFromPool(tx, 1, { reserve: opts.reserve });
    const intro = await this.introDoor(tx);
    // Only a contact may ring: a co-member, a request and a person whose calls we
    // blocked get no ring key, and their door stays silent.
    const rings = contact.state === "active" && !(await callBlockedByRecord(tx, peerUserId));
    const ringKey = rings
      ? await this.deps.recordsRoot.withRoot(root =>
          handedRingKey(root, peerUserId, contact.generation),
        )
      : null;
    // ONE CONTROL PER DOOR: this device's new door (with the ring key) and
    // our intro door travel as two hand-overs, each merged on its own and idempotently. Two
    // door tokens in one control do not fit suite 2's control size (`dm-control-bounds`).
    // MUTATION: both doors in one body — refused at the plan (`control-too-large`).
    // What we hold of their roster: where a roster proof of theirs to us starts.
    // MUTATION: not told — a contact whose devices are all replaced proves its chain from
    //   genesis, past the deposit's classes for any account older than a few months.
    const holds = await this.deps.heldPeerRosterVersion(peerUserId, tx);
    // The door of theirs we hold and read their roster through ("the stated door"): the
    // peer stamps it, and only a door it has seen named counts as our road to it.
    // MUTATION: not told — the peer never counts a door of its own as reaching us, owes a box
    //   and forces a proof at every hand-over for good.
    const heldDoor = heldDoorToState(contact, this.nowMin());
    const body: DoorHandoverBody = {
      doors: [{ door_id: door.door_id, token: door.token, expires_min: door.expires_min }],
      ...(ringKey ? { ring_key: ringKey } : {}),
      ...(holds !== null ? { holds_roster: holds } : {}),
      ...(heldDoor !== null ? { holds_door: heldDoor } : {}),
      said_at: this.wordNow(),
    };
    // The relation's first hand-over is judged by the request's own reads: the peer
    // opens it holding no door of ours, as it would a proofed one. Any other awaits
    // its seal (`queued`), which says how it went (`markHandedSealed`).
    // `named` on the server's clock: a sibling's word and this one are ordered by
    // when each was said, whichever device's clock runs ahead.
    const entry = handedEntry(door, this.deps.deviceId, this.now(), contact);
    const withNew: ContactBody = {
      ...contact,
      doors_to_peer: [
        ...liveDoorsToPeer(contact.doors_to_peer, this.nowMin()),
        opts.firstOfRelation ? { ...entry, proofed: true } : { ...entry, queued: true },
      ],
      ...(heldDoor !== null ? { named: { door_id: heldDoor, at: this.wordNow() } } : {}),
      ...(opts.revokeDeferredUntil !== undefined
        ? {
            revoke_deferred: {
              gen: contact.to_gen ?? 0,
              door_id: door.door_id,
              until: opts.revokeDeferredUntil,
            },
          }
        : {}),
    };
    // At most `HANDED_DOORS_KEPT_PER_PEER` live hand-over doors: the oldest the peer
    // has not named are revoked, so no word of the peer's grows the record or the open doors.
    // MUTATION: no cap — every renewal a peer's words cause leaves one more door open for a week.
    const next = await this.revokeHandedDoors(tx, withNew, this.evictedPastCap(withNew, entry));
    await this.deps.records.put("contact", peerUserId, next, tx);
    await projectHandedDoor(tx, door.door_id, peerUserId);
    // A door is minted silent (`rings = 0`): the hand-over that
    // carries a ring key raises it, as its PARENT row, so the door rings before the key that
    // rings through it can reach anyone. A door that carries no key is never raised.
    // EVERY open door this person holds of ours is raised with it: the caller
    // may ring through any of them (the request's reply door, a co-member's pair doors), and a
    // silent one it picked answered CALL_DECLINED_BY_RECIPIENT to a contact.
    // MUTATION: the new door alone — the acceptor of a request cannot call the requester.
    const parent = ringKey
      ? await this.queueRingFlagsFor(
          tx,
          next.doors_to_peer.map(d => ({ doorId: d.door_id, rings: true })),
          { parentOutboxId: opts.parentOutboxId },
        )
      : opts.parentOutboxId;
    const eventId = newEventId();
    const { outbox_id } = await this.deps.outbox.enqueue(tx, {
      op: DM_CONTROL_OP,
      idempotency_key: eventId,
      parent_outbox_id: parent,
      payload: {
        type: "door.handover",
        peer_user_id: peerUserId,
        event_id: eventId,
        own_copy: false,
        body,
        ...(opts.firstOfRelation ? { [FIRST_OF_RELATION_FIELD]: true } : {}),
      },
    });
    if (intro) {
      const introEventId = newEventId();
      await this.deps.outbox.enqueue(tx, {
        op: DM_CONTROL_OP,
        idempotency_key: introEventId,
        parent_outbox_id: parent,
        payload: {
          type: "door.handover",
          peer_user_id: peerUserId,
          event_id: introEventId,
          own_copy: false,
          body: { doors: [], intro } satisfies DoorHandoverBody,
        },
      });
    }
    // A fresh door is shown by default (`shows_presence = 1`); under Ghost Trail
    // no contact may see us through it, an exempted one included. Only a hide changes anything: a
    // `show` would spend the account's door-flag budget (shared with the ring flags, 120 an hour)
    // on a no-op, and every hand-over to a contact would wait on it.
    // MUTATION: `show` queued too — a pass that renews many contacts spends the hour's budget
    //   on no-ops, and the hand-overs behind it wait.
    if (!(await this.showsPresenceTo(tx, next))) {
      await this.queuePresenceFlagsFor(tx, [{ doorId: door.door_id, show: false }]);
    }
    return { outboxId: outbox_id, contact: next };
  }

  /**
   * Queue a STATEMENT to `peerUserId` inside `tx`: a `door.handover` of no
   * door that names the door of theirs this account holds now (`{ doors: [], holds_door }`), so
   * the peer counts that door as our road to it and stops owing a box. Plain at its seal while a
   * door the peer named covers it (`handoverProofNeed`: refused `statement-uncovered` otherwise —
   * a statement never forces a session). The door named is recorded as told (`named`). Null when
   * nothing is held to name.
   */
  async queueStatement(tx: Tx, peerUserId: string, contact: ContactBody): Promise<string | null> {
    const heldDoor = heldDoorToState(contact, this.nowMin());
    if (heldDoor === null) return null;
    await this.deps.records.put(
      "contact",
      peerUserId,
      { ...contact, named: { door_id: heldDoor, at: this.wordNow() } },
      tx,
    );
    const eventId = newEventId();
    const { outbox_id } = await this.deps.outbox.enqueue(tx, {
      op: DM_CONTROL_OP,
      idempotency_key: eventId,
      payload: {
        type: "door.handover",
        peer_user_id: peerUserId,
        event_id: eventId,
        own_copy: false,
        body: {
          doors: [],
          holds_door: heldDoor,
          said_at: this.wordNow(),
        } satisfies DoorHandoverBody,
      },
    });
    return outbox_id;
  }

  private async introDoor(tx: Tx): Promise<HandedDoor | null> {
    const raw = await this.introDoorRaw(tx);
    if (raw === null || raw.expires_min <= this.nowMin()) return null;
    // A dead device's intro door is handed to nobody (`liveOwnDoors`).
    if (liveOwnDoors([raw], await this.deps.ownDeviceIds(tx)).length === 0) return null;
    return { door_id: raw.door_id, token: raw.token, expires_min: raw.expires_min };
  }

  /**
   * A `door.handover` from `sender`, merged into its contact record inside the
   * applying transaction. Accepted from a contact we asked (`requested_out`: the
   * accept's hand-over may arrive first), one that is `active` or `co_member`, or a
   * relation we closed (its doors only, for the answer to a crossing accept);
   * anything else is DM_EVENT_NOT_PERMITTED. Every job of that peer waiting for a door wakes.
   */
  async mergeHandover(
    tx: Tx,
    sender: { userId: string; deviceId: string },
    body: DoorHandoverBody,
  ): Promise<"merged" | "not-permitted"> {
    if (await blockedByRecord(tx, sender.userId)) {
      // A blocked account's deposits are dropped after opening.
      logger.info("dm_event.dropped_blocked", { type: "door.handover" });
      return "not-permitted";
    }
    const contact = await readContact(tx, sender.userId);
    // A CLOSED record takes the doors too: an accept that crossed our cancel comes
    // behind its hand-over, and our answer to it (the cancel said again, `applyIncomingAccept`)
    // has no other door — the accept's open answered the session, so their intro door's
    // handshake is no longer ours to send. A door FROM them gives them nothing of ours; the door
    // pass hands nothing to a closed record (`active` and `co_member` alone), nothing waits on it
    // (`HANDOVER_STATES`), and no ring key is taken for a relation that is over.
    // MUTATION: `closed` refused — the answer to a crossing accept has no door, and the acceptor
    //   holds the friendship active for good.
    if (
      !contact ||
      (contact.state !== "active" &&
        contact.state !== "co_member" &&
        contact.state !== "requested_out" &&
        contact.state !== "closed")
    ) {
      logger.warn("dm_event.not_permitted", {
        type: "door.handover",
        state: contact?.state ?? "none",
      });
      return "not-permitted";
    }
    const nowMin = this.nowMin();
    // A door stating a life past the TTL (on the server's clock, which minted it) is dropped by
    // name; the rest of the hand-over (its other doors, ring key, `holds_roster`) stands.
    // MUTATION: the whole hand-over refused — a phone whose clock lags refuses every hand-over.
    const serverMin = Math.floor(this.deps.serverNowMs() / 60_000);
    const doors = body.doors.filter(d => !doorOutlivesTtl(d, serverMin));
    const intro = body.intro && !doorOutlivesTtl(body.intro, serverMin) ? body.intro : undefined;
    const dropped = body.doors.length - doors.length + (body.intro && !intro ? 1 : 0);
    if (dropped > 0) {
      logger.warn("door_handover.door_dropped", { reason: "door-outlives-ttl", dropped });
    }
    const at = this.now();
    // The sender's roster this device holds lists the sender (its deposit opened: one from a device
    // the held roster does not list waits), so its version is one that lists the incoming door's
    // issuer (`listed_in`).
    const rosterVersion = await this.deps.heldPeerRosterVersion(sender.userId, tx);
    const incoming = doors.map(d => ({
      ...d,
      issuer_device: sender.deviceId,
      received_at: at,
      ...(rosterVersion !== null ? { listed_in: rosterVersion } : {}),
    }));
    // A held door whose issuer the sender's verified roster no longer lists died with that device: closed here, so it neither holds a slot beside the incoming door nor is named as
    // held — but only when the roster held is at least as new as one that listed the
    // issuer: a roster behind a sibling's does not list a device admitted since, and
    // the close merges into every sibling's copy. No roster held, or none known to list the issuer
    // before: nothing is judged, nothing closed.
    // MUTATION: kept open — a removed device's dead doors are named as held, and the peer counts
    //   no road from us.
    // MUTATION: judged by the roster held whatever its age — a sibling an hour behind closes
    //   the door of the peer's newly admitted device for the whole account.
    const standing = await this.deps.peerRosterDeviceIds(sender.userId, tx);
    const held = contact.doors_from_peer.map(d =>
      diedWithIssuer(d, standing, rosterVersion) ? { ...d, closed_at: at } : d,
    );
    // The ring key of a generation at least the one held. A hand-over without one
    // keeps the key held: the peer blocking our calls silences its doors, it takes no key back.
    const ringKey =
      body.ring_key &&
      contact.state !== "closed" &&
      (!contact.peer_ring_key || body.ring_key.generation >= contact.peer_ring_key.generation)
        ? body.ring_key
        : contact.peer_ring_key;
    const next: ContactBody = {
      ...contact,
      doors_from_peer: mergeDoorsFromPeer(held, incoming, nowMin, scannedQrOf(contact)),
      ...(ringKey ? { peer_ring_key: ringKey } : {}),
      ...(intro ? { peer_intro: handedIntro(contact.peer_intro, intro) } : {}),
      // The peer's newest word on what it holds of our roster. An intro-only
      // hand-over says nothing of it and keeps what was said.
      ...(isNat(body.holds_roster) ? { peer_holds_roster: body.holds_roster } : {}),
    };
    // The peer's word on the door of ours it holds, kept with when it was
    // received: its newest word supersedes every older one. A door-bearing hand-over that
    // names none says it holds none; an intro-only one says nothing of it. An id not on our record
    // counts no door (`statedDoors`): the word admits nobody.
    // MUTATION: a door-bearing hand-over without `holds_door` leaves the older word — a door the
    //   peer lost reads as its road for good.
    // Ordered by the SENDER: its `said_at`, written on its server clock when it
    // queued the word, so two words of the peer's devices — and a word a sibling of ours merged
    // first — are ordered by when they were said, not by when each reached which device. Clamped
    // to this device's reading of the server's now: a word stamped ahead wins no later word. A
    // word without one (an older build) is stamped on arrival.
    // MUTATION: stamped on arrival — a fast sibling's stale "none" received last outranks the
    //   peer's newer statement for hours.
    const serverNow = this.deps.serverNowMs();
    const wordAt = isNat(body.said_at) ? Math.min(body.said_at, serverNow) : serverNow;
    // A word said before the one held is stale and changes nothing; one said at the same instant
    // arrived after it and stands.
    const word =
      typeof body.holds_door === "string"
        ? { door_id: body.holds_door, at: wordAt }
        : body.doors.length > 0
          ? { door_id: null, at: wordAt }
          : null;
    if (word !== null && !(contact.peer_names && contact.peer_names.at > word.at)) {
      next.peer_names = word;
    }
    // A hand-over WITH doors and no `holds_roster` says the peer holds none of our roster (a
    // full recovery of theirs lost it): the floor is 0, the next proof starts at genesis. Said
    // as 0, not dropped: absent is "never said", which the records' merge leaves to a sibling's
    // older floor; 0 wins its merge to the lower.
    // MUTATION: kept — after the peer's full recovery the floor stays at our head and no proof
    //   is ever carried to it again.
    if (body.doors.length > 0 && !isNat(body.holds_roster)) next.peer_holds_roster = 0;
    // Our accept is confirmed only by a fact the requester's activation produces: a word naming, as the door of ours it holds, the very door the accept's
    // hand-over carried — a door only a device that merged that hand-over can name, and the
    // hand-over the requester's activation queues names it (the door it received last). Never by
    // a clock: another device's `said_at` against ours proves nothing, and a co-member's renewal
    // said after the accept is no answer to it.
    // MUTATION: confirmed by any door-bearing hand-over said after the accept — a co-member's
    //   renewal confirms an accept the requester never read, and nothing asks it again.
    const unconfirmed = next.accept_unconfirmed;
    let requeueAccept = false;
    if (acceptUnconfirmed(next) && unconfirmed !== undefined) {
      if (typeof body.holds_door === "string" && unconfirmed.door_ids.includes(body.holds_door)) {
        next.accept_unconfirmed = { ...unconfirmed, cleared_at: serverNow };
        logger.info("dm_accept.confirmed", {});
      } else if (doors.length > 0) {
        // A door of theirs arrived and does not say our accept was read: it goes again,
        // through that door.
        // MUTATION: not re-queued — a co-member requester whose reply door died holds pair
        //   doors of ours, never re-asks, and never gets the accept.
        requeueAccept = true;
      }
    }
    await this.deps.records.put("contact", sender.userId, next, tx);
    if (requeueAccept) await this.resendAcceptOnDoor(tx, sender.userId, next);
    // A request of ours that closed unanswered (an expiry, a cancel: the record keeps the request's
    // reply door) is ANSWERED with the cancel when the peer hands a door for it: the
    // peer holds the relation `active` and would hand doors and
    // write to a chat erased here. Through the door just merged; once while one is queued.
    // MUTATION: merged in silence — an acceptor of an expired request waits for good.
    if (contact.state === "closed" && contact.reply_door !== undefined && doors.length > 0) {
      await this.answerClosedRequest(tx, sender.userId, contact);
    }
    await this.deps.records.put("contact", sender.userId, next, tx);
    emitDoorsChanged(tx, sender.userId);
    return "merged";
  }

  /**
   * The hand-over pass (6d and 6e), a step of the door pass on EVERY device:
   * every `active` or `co_member`, unblocked contact is handed what `handoverDue` says it is owed —
   * a new door (`renew`: the epoch renewal, a lapsed coverage after a plain seal, a statement that
   * rides a door, a refusal waited out, a removed own device's doors pruned), only from the
   * primary, whose pool hands it; or a statement of the door held (`state`), from any device.
   *
   * Each contact in its own transaction; in order of need: the contacts whose stated door
   * runs out soonest first — a renewal in time keeps them plain — then the rest. The pool keeps
   * `HANDOVER_POOL_RESERVE` doors for an accept, an unblock or a box; a contact the pool cannot
   * serve (`DoorPoolEmptyError`) is said by name and still stated to, and the pass goes on with
   * no further renewal: the next pass, after the refill, hands on. At most
   * `FORCED_CO_MEMBER_HANDOVERS.perWindow` uncovered co-members are handed a door per window (V5:
   * counted from the records, so the passes a burst of `DOORS_CHANGED` runs share it): each
   * such seal is forced. An idle contact costs one control deposit per epoch per contact
   * device; a co-member pair settles at one forced hand-over and one statement.
   * A renewal goes from the primary, or from any other device whose records are current once it
   * has been due `NON_PRIMARY_DUTY_DELAY_MS` (`dutyHere`): a primary left closed never leaves a
   * contact without a door.
   * MUTATION: the primary alone — a statement owed while the primary is away waits for it.
   * MUTATION: the empty pool rethrown — every contact after the first unserved waits, its
   *   statement included, and the same contacts starve every pass.
   */
  async handoverPass(facts?: DoorPassFacts): Promise<{ renewed: number; stated: number }> {
    const { primary, recordsCurrent, ownDeviceIds: own } = facts ?? (await this.readPassFacts());
    // MUTATION: not said — a sibling that renews nothing reads the same as one with nothing due.
    if (!primary && !recordsCurrent) sayDutyLeft("handover", "records-not-current");
    const tokensSpare = (await this.deps.introTokensSpare?.(DOORLESS_TOKEN_RESERVE)) ?? true;
    // A co-member's pair doors are renewed as a contact's are. Fresh: the pass decides from
    // these bodies which contacts are due, and a hand-over that committed just now must count.
    const held = await this.listContacts(["active", "co_member"], "fresh");
    const nowMin = this.nowMin();
    const nowMs = this.now();
    // What is due, judged on the listing's own body as the transaction would judge it, with a
    // renewal allowed wherever this device may renew (the pool and the per-window cap only ever
    // turn a renewal into a statement or nothing): a contact with nothing due opens no
    // transaction. Each one due is read again in its own transaction, which decides.
    // MUTATION: a transaction per contact whatever its body says — one per contact every pass.
    const mayRenew = primary || recordsCurrent;
    const dueByListing = held.filter(
      ({ contact }) =>
        handoverDue(contact, nowMs, own, this.deps.timing.doorEpochMs, {
          serverNowMs: this.deps.serverNowMs(),
          canRenew: mayRenew,
          primary,
          recordsCurrent,
          tokensSpare,
        }) !== null,
    );
    if (dueByListing.length === 0) {
      if (!tokensSpare) logger.info("doors.ask_deferred", { reason: "token-reserve" });
      return { renewed: 0, stated: 0 };
    }
    // Any device may renew (`dutyHere`): its pool is filled first. The pass's own `pool` step
    // runs on every device already.
    if (mayRenew) await this.ensurePool();
    // A blocked contact is handed nothing (the transaction's own test): one listing, not a
    // transaction a pass for each.
    const blocked = await blockedPeers(this.deps.recordList, "fresh");
    // The order of need, from the listing's bodies (each contact is read again in its own
    // transaction): the soonest-lapsing coverage first; uncovered ones after, in listing order.
    // MUTATION: listing order — the pool runs out on contacts that were covered for days,
    //   and one whose stated door lapses tonight is handed nothing until it is forced.
    const order = dueByListing
      .filter(({ peerUserId }) => !blocked.has(peerUserId))
      .map(({ peerUserId, contact }) => ({
        peerUserId,
        end: coverageEndMs(contact, nowMin, own) ?? Number.POSITIVE_INFINITY,
      }))
      .sort((a, b) => a.end - b.end);
    let renewed = 0;
    let stated = 0;
    let poolEmpty = false;
    // The forced co-member hand-overs this device queued within the window, from the records:
    // a co-member's door it handed by a hand-over then, not sealed plain.
    // MUTATION: counted per pass — a pass every five seconds after each door change queues
    //   sixteen forced hand-overs each time.
    const windowStart = this.now() - FORCED_CO_MEMBER_HANDOVERS.windowMs;
    let forcedCoMembers = held.filter(
      ({ contact }) =>
        contact.state === "co_member" &&
        handOverDoors(contact).some(
          d =>
            d.issued_by_device === this.deps.deviceId &&
            d.handed_at >= windowStart &&
            d.plain !== true,
        ),
    ).length;
    let deferred = 0;
    const passOne = (peerUserId: string, mayRenew: boolean) =>
      this.deps.db.runInTransaction(async tx => {
        const contact = await readContact(tx, peerUserId);
        if (!contact || (contact.state !== "active" && contact.state !== "co_member")) return null;
        // A blocked contact is handed nothing until the unblock.
        if (await blockedByRecord(tx, peerUserId)) return null;
        const now = this.now();
        const standing = await this.deps.ownDeviceIds(tx);
        // An uncovered co-member's hand-over seals forced: capped per window.
        // MUTATION: no cap — a 256-member join forces 255 sessions within the hour.
        const end = coverageEndMs(contact, this.nowMin(), standing);
        const forced =
          contact.state === "co_member" && (end === null || end - STATED_DOOR_MARGIN_MS <= now);
        const capped = forced && forcedCoMembers >= FORCED_CO_MEMBER_HANDOVERS.perWindow;
        const dueWith = (canRenew: boolean) =>
          handoverDue(contact, now, standing, this.deps.timing.doorEpochMs, {
            serverNowMs: this.deps.serverNowMs(),
            canRenew,
            primary,
            recordsCurrent,
            tokensSpare,
          });
        let due = dueWith(mayRenew);
        if (due === "renew" && capped) {
          deferred++;
          due = dueWith(false);
        }
        if (due === "renew") {
          await this.queueHandover(tx, peerUserId, contact, { reserve: HANDOVER_POOL_RESERVE });
          if (forced) forcedCoMembers++;
        } else if (due === "state") await this.queueStatement(tx, peerUserId, contact);
        return due;
      });
    for (const { peerUserId } of order) {
      let done: "renew" | "state" | null;
      try {
        done = await passOne(peerUserId, (primary || recordsCurrent) && !poolEmpty);
      } catch (err) {
        // The one expected failure: the pool, short of its reserve. The transaction rolled
        // back; the contact is passed again without a renewal (a statement may still be owed).
        if (!(err instanceof DoorPoolEmptyError)) throw err;
        logger.info("doors.handover_pool_empty", { reserve: HANDOVER_POOL_RESERVE });
        poolEmpty = true;
        done = await passOne(peerUserId, false);
      }
      if (done === "renew") renewed++;
      else if (done === "state") stated++;
    }
    if (!tokensSpare) logger.info("doors.ask_deferred", { reason: "token-reserve" });
    if (renewed + stated > 0) logger.info("doors.handovers_due", { renewed, stated });
    if (deferred > 0) logger.info("doors.handovers_deferred_forced_cap", { deferred });
    return { renewed, stated };
  }

  /**
   * A hand-over to `peerUserId` was refused for good with no copy accepted,
   * inside the transaction that settles its row: the door it handed is taken back — revoked one
   * by one (`revokeHandedDoors`: off the record and named in `revoked_to`, so no sibling's copy
   * brings it back) — the word it carried is unsaid by a superseding word (`named` →
   * `door_id: null`), and the refusal's back-off is written (`handover_refused`: doubled
   * per refusal in a row up to an epoch, an epoch at once when the refusal names the hand-over
   * itself), so the door pass hands another once it has passed (`handoverDue`) instead of leaving
   * the peer with no door until the next epoch, or retrying every hour for ever.
   * MUTATION: nothing taken back — the refused door counts as handed, the pass owes nothing for
   *   three days, and the peer holds no door of ours.
   */
  async handoverRefused(
    tx: Tx,
    peerUserId: string,
    body: DoorHandoverBody,
    refusal?: string,
  ): Promise<void> {
    // Its door was revoked before its seal: whatever revoked it handed the peer's
    // next door and said the next word. Nothing is taken back, unsaid or backed off.
    // MUTATION: handled as any refusal — the word the replacement carried is unsaid, and a back-off
    //   holds the next renewal for a refusal that was never the peer's.
    if (refusal === HANDOVER_DOOR_REVOKED) {
      logger.info("doors.handover_door_revoked_settled", { doors: body.doors.length });
      return;
    }
    const contact = await readContact(tx, peerUserId);
    if (!contact) return;
    const doorIds = new Set(body.doors.map(d => d.door_id));
    const taken = contact.doors_to_peer.filter(d => doorIds.has(d.door_id));
    const toldByIt = body.holds_door !== undefined && contact.named?.door_id === body.holds_door;
    if (taken.length === 0 && !toldByIt) return;
    // The server's clock: both stamps are merged last-writer-wins across siblings.
    const now = this.wordNow();
    let next: ContactBody = toldByIt ? { ...contact, named: { door_id: null, at: now } } : contact;
    if (taken.length > 0) {
      next = {
        ...(await this.revokeHandedDoors(tx, next, taken)),
        // A rotation's hand-over refused for good: its revoke and the mark released together.
        ...(await this.releaseIfRotationHandover(tx, peerUserId, contact, body)),
        handover_refused: {
          at: now,
          wait_ms: refusalWaitMs(
            contact.handover_refused,
            this.deps.timing.doorEpochMs,
            refusal === ROSTER_PROOF_UNFIT,
          ),
        },
      };
    }
    await this.deps.records.put("contact", peerUserId, next, tx);
    logger.info("doors.handover_refused_taken_back", {
      doors: taken.length,
      named_cleared: toldByIt,
      wait_ms: next.handover_refused?.wait_ms ?? 0,
    });
  }

  /**
   * A door-bearing hand-over to `peerUserId` landed in a mailbox of the peer's: the
   * refusals in a row end, so the next refusal waits the rotation interval again. Written only
   * when a back-off stands (`wait_ms` above 0), as a superseding word (`wait_ms: 0`).
   */
  async handoverLanded(tx: Tx, peerUserId: string, body: DoorHandoverBody): Promise<void> {
    const contact = await readContact(tx, peerUserId);
    if (!contact) return;
    const backedOff = (contact.handover_refused?.wait_ms ?? 0) > 0;
    // A rotation's hand-over landed: its revoke and the mark released together. Only THE hand-over its revoke waits on: another of the generation ends nothing.
    // MUTATION: the mark left standing — a sibling holds its unlisted doors open to the deadline.
    const ended = await this.releaseIfRotationHandover(tx, peerUserId, contact, body);
    if (!backedOff && ended.revoke_deferred === undefined) return;
    await this.deps.records.put(
      "contact",
      peerUserId,
      {
        ...contact,
        ...(backedOff ? { handover_refused: { at: this.wordNow(), wait_ms: 0 } } : {}),
        ...ended,
      },
      tx,
    );
  }

  /** `body` is the hand-over the current rotation's revoke waits on: both released (no put). */
  private async releaseIfRotationHandover(
    tx: Tx,
    peerUserId: string,
    contact: ContactBody,
    body: DoorHandoverBody,
  ): Promise<Pick<ContactBody, "revoke_deferred">> {
    const mark = standingMark(contact);
    if (!mark || !body.doors.some(d => d.door_id === mark.door_id)) return {};
    await this.releaseRevokeRows(tx, peerUserId, mark.door_id);
    return { revoke_deferred: { ...mark, until: 0 } };
  }

  /** The rotation's revoke rows to the peer still waiting: released (`releaseDeadlineWait`). */
  /**
   * The rotation's revoke rows to the peer still waiting — behind the hand-over of `doorId`, or
   * every one (a block, a vanish) — released (`releaseDeadlineWait`).
   */
  private async releaseRevokeRows(tx: Tx, peerUserId: string, doorId?: string): Promise<number> {
    const rows = (await this.rotationRevokeRows(tx, peerUserId)).filter(
      r => doorId === undefined || r.handover_door_id === doorId,
    );
    await releaseDeadlineWait(
      tx,
      rows.map(r => r.outbox_id),
    );
    return rows.length;
  }

  private rotationRevokeRows(tx: Tx, peerUserId: string) {
    return rotationRevokesTo(
      tx,
      this.deps.selfUserId,
      peerUserId,
      new Date(this.now()).toISOString(),
    );
  }

  /**
   * THE ONE TRANSITION of a rotation's deferred revoke: its
   * waiting `door.revoke` rows released (their deadline parents and deadline gone, so no door
   * arriving holds them again) and the record's mark ended (`until: 0`), in `tx`. Nothing else
   * ends the mark, and nothing releases the row without ending it but the outbox rule itself
   * (`AWAITS_DEADLINE_PARENTS`), which `settleDeferredRevokes` turns into this transition on the
   * next door pass. Called by: the landing or refusal of THE hand-over (`handoverLanded`,
   * `handoverRefused`), a block and a peer's vanish (no door of ours may stay in their hands for
   * a hand-over that is moot), and the pass. Returns the rows released.
   * MUTATION: the rows left waiting at a block — the rotated-away doors stay open behind a
   *   parked hand-over for up to three days.
   */
  async releaseDeferredRevoke(tx: Tx, peerUserId: string): Promise<number> {
    const released = await this.releaseRevokeRows(tx, peerUserId);
    const contact = await readContact(tx, peerUserId);
    const mark = contact ? standingMark(contact) : null;
    if (contact && mark) {
      await this.deps.records.put(
        "contact",
        peerUserId,
        { ...contact, revoke_deferred: { ...mark, until: 0 } },
        tx,
      );
    }
    if (released > 0 || mark) logger.info("doors.deferred_revoke_released", { rows: released });
    return released;
  }

  /**
   * A step of the door pass, on every device, for each contact whose record carries a mark (rows
   * of a rotation exist only beside one): a rotation's revoke row this device holds waits only
   * while the record's STANDING mark of its current generation names the row's hand-over.
   *  - A row behind any other hand-over is released: the mark was ended elsewhere (a sibling's
   *    block, which also raised the generation; a landing seen by another device) or superseded
   *    by a newer rotation — it waited for a hand-over the record no longer waits for.
   *  - The standing mark this device wrote (`to_gen_by`) goes through the one transition once
   *    the outbox rule holds none of its rows any more (the hand-over sent, refused, closed with
   *    its relation, failed with its parent, or only waiting for a door; or its rows gone): so
   *    every release of the row ends the mark within one pass, and the release is for good.
   * A PARKED hand-over still holds its row: nothing ends until the boot or the deadline.
   * MUTATION: not run — a hand-over closed with its relation leaves the siblings' doors held to
   *   the deadline, and a sibling's block leaves this device's revoke behind the parked hand-over.
   */
  async settleDeferredRevokes(): Promise<{ released: number }> {
    let released = 0;
    for (const { peerUserId, contact } of await this.listContacts([
      "active",
      "co_member",
      "requested_out",
      "requested_in",
      "closed",
    ])) {
      if (contact.revoke_deferred === undefined) continue;
      const done = await this.deps.db.runInTransaction(async tx => {
        const held = await readContact(tx, peerUserId);
        if (!held) return false;
        const rows = await this.rotationRevokeRows(tx, peerUserId);
        const standing = standingMark(held);
        // MUTATION: rows of an ended or superseded mark kept — a sibling's block leaves this
        //   device's revoke of the rotated-away doors behind the parked hand-over.
        const stale = rows.filter(r => !standing || r.handover_door_id !== standing.door_id);
        await releaseDeadlineWait(
          tx,
          stale.map(r => r.outbox_id),
        );
        // MUTATION: `to_gen_by` not asked — a device holding none of the rows ends another's mark.
        if (!standing || held.to_gen_by !== this.deps.deviceId) return stale.length > 0;
        const mine = rows.filter(r => r.handover_door_id === standing.door_id);
        if (mine.some(r => r.waits)) return stale.length > 0;
        await this.releaseDeferredRevoke(tx, peerUserId);
        return true;
      });
      if (done) released++;
    }
    return { released };
  }

  /**
   * A door-bearing hand-over to `peerUserId` was parked, out of attempts, inside the
   * transaction that parks its row: its door is marked `parked`, so it no longer holds the
   * contact's next hand-over (`awaitsSeal`). Nothing is taken back: a copy may have landed, and
   * the boot sends the row again (its seal then records how it went).
   * MUTATION: not marked — a parked hand-over holds the contact's renewal until its door runs out.
   */
  async handoverParked(tx: Tx, peerUserId: string, body: DoorHandoverBody): Promise<void> {
    const contact = await readContact(tx, peerUserId);
    if (!contact) return;
    const ids = new Set(body.doors.map(d => d.door_id));
    if (!contact.doors_to_peer.some(d => ids.has(d.door_id) && d.parked !== true)) return;
    await this.deps.records.put(
      "contact",
      peerUserId,
      {
        ...contact,
        doors_to_peer: contact.doors_to_peer.map(d =>
          ids.has(d.door_id) ? { ...d, parked: true } : d,
        ),
      },
      tx,
    );
    logger.info("doors.handover_parked", { doors: ids.size });
  }

  /**
   * `DoorSource.handedDoorStands`: `doorId` is on the contact record as a door of the
   * current generation handed to the peer, read through the write connection. False once a
   * rotation, a removal, the cap's eviction or a refusal revoked it — its hand-over is then
   * settled `HANDOVER_DOOR_REVOKED`, never sealed.
   */
  async handedDoorStands(peerUserId: string, doorId: string): Promise<boolean> {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact || contact.state === "closed") return false;
    const gen = contact.to_gen ?? 0;
    return contact.doors_to_peer.some(d => d.door_id === doorId && (d.gen ?? 0) === gen);
  }

  /**
   * The hand-over of `doorId` to `peerUserId` was sealed, inside the seal's
   * transaction: its entry says how — `proofed` (its own roster proof, or a first contact through a
   * stranger's door: the peer opens it holding no door of ours) or `plain`. From then the pass may
   * hand the contact again (`handoverDue`: nothing while a hand-over awaits its seal), and a lapsed
   * coverage renews only after a plain one. A seal already recorded is left as it is (a reseal of
   * a forced hand-over stays proofed).
   */
  async markHandedSealed(
    tx: Tx,
    peerUserId: string,
    doorId: string,
    how: HandoverSeal,
  ): Promise<void> {
    const contact = await readContact(tx, peerUserId);
    if (!contact) return;
    const flag = how === "proofed" ? "proofed" : "plain";
    if (!contact.doors_to_peer.some(d => d.door_id === doorId && d[flag] !== true)) return;
    await this.deps.records.put(
      "contact",
      peerUserId,
      {
        ...contact,
        doors_to_peer: contact.doors_to_peer.map(d =>
          d.door_id === doorId ? { ...d, [flag]: true } : d,
        ),
      },
      tx,
    );
  }

  /**
   * `doors` revoked one by one inside `tx`: off `contact`'s handed doors and named
   * in `revoked_to` with their expiry, so the merge drops them from every sibling's copy too.
   * `door.revoke` is queued for them unless `opts.serverKnows` (a removed device's doors, which
   * the server closed with the device). Returns the record to put.
   */
  private async revokeHandedDoors(
    tx: Tx,
    contact: ContactBody,
    doors: readonly DoorToPeer[],
    opts: { serverKnows?: boolean } = {},
  ): Promise<ContactBody> {
    if (doors.length === 0) return contact;
    const ids = new Set(doors.map(d => d.door_id));
    if (!opts.serverKnows) await this.queueRevokeDoors(tx, [...ids]);
    const nowMin = this.nowMin();
    const revoked = new Map(
      (contact.revoked_to ?? [])
        .filter(r => r.expires_min + DROP_AFTER_EXPIRY_MIN > nowMin)
        .map(r => [r.door_id, r]),
    );
    for (const d of doors)
      revoked.set(d.door_id, { door_id: d.door_id, expires_min: d.expires_min });
    return {
      ...contact,
      doors_to_peer: contact.doors_to_peer.filter(d => !ids.has(d.door_id)),
      revoked_to: [...revoked.values()],
    };
  }

  /**
   * The live hand-over doors of `contact` past `HANDED_DOORS_KEPT_PER_PEER`, oldest first, never
   * the one the peer named nor `keep` (the door being handed now): what `queueHandover` revokes.
   */
  private evictedPastCap(contact: ContactBody, keep: DoorToPeer): DoorToPeer[] {
    const nowMin = this.nowMin();
    const live = handOverDoors(contact).filter(d => d.expires_min > nowMin);
    const over = live.length - HANDED_DOORS_KEPT_PER_PEER;
    if (over <= 0) return [];
    const named = contact.peer_names?.door_id ?? null;
    return live
      .filter(d => d.door_id !== named && d.door_id !== keep.door_id)
      .sort((a, b) => a.handed_at - b.handed_at)
      .slice(0, over);
  }

  /**
   * Devices of ours were removed (`removed`: every own device the roster ever revoked): their doors
   * died with them, so each is pruned from the contact records that hold one — revoked one by
   * one into `revoked_to` (no sibling's copy brings it back, and a later pass finds
   * nothing), with no `door.revoke` (the server closed them with the device). One transaction per
   * contact: one contact's failure rolls back no other's.
   *
   * It hands nothing itself: it runs BEFORE `handoverPass` in the door pass, which hands each
   * contact left with no live hand-over door from a standing device ONE door (`handoverDue`, its
   * floor, its pool reserve and its order) — and a contact that still holds one is only pruned.
   * So a removal re-hands each contact once, and an empty pool fails nothing here.
   * MUTATION: a hand-over queued here too — two doors per contact (this and the pass's), past
   *   the floor, and one transaction for all contacts rolled back by the first empty pool.
   */
  async pruneRemovedOwnDoors(removed: ReadonlySet<string>): Promise<{ pruned: number }> {
    if (removed.size === 0) return { pruned: 0 };
    let pruned = 0;
    // A request of ours too: its reply door died with the device that asked,
    // and the re-ask (`reaskUnansweredRequests`) hands the next one; pruned, it is never named as
    // the reply door again.
    // MUTATION: `requested_out` left out — a recovered requester keeps the dead device's reply
    //   door on its record, and every sibling reads it as the live one.
    for (const { peerUserId, contact } of await this.listContacts(PRUNED_STATES)) {
      if (!contact.doors_to_peer.some(d => removed.has(d.issued_by_device))) continue;
      const did = await this.deps.db.runInTransaction(async tx => {
        const held = await readContact(tx, peerUserId);
        if (!held || !PRUNED_STATES.includes(held.state)) return false;
        const dead = held.doors_to_peer.filter(d => removed.has(d.issued_by_device));
        if (dead.length === 0) return false;
        // MUTATION: filtered out only — the merge returns them, and they are pruned every pass.
        const next = await this.revokeHandedDoors(tx, held, dead, { serverKnows: true });
        await this.deps.records.put("contact", peerUserId, next, tx);
        return true;
      });
      if (did) pruned++;
    }
    if (pruned > 0) logger.info("doors.removed_own_doors_pruned", { contacts: pruned });
    return { pruned };
  }

  /**
   * The doors this account handed a contact are rotated when it learns of a device of theirs
   * REMOVED after a door it still holds was handed: a removed device holds copies of the
   * handed doors (a stolen phone kept depositing through them, and once its closed-door records
   * here are pruned nothing named it). The debt is durable and written by the commit that judged
   * the advance: the chain rule records every revoked device with when it was first seen
   * (`roster_revoked_ids.revoked_seen_at`, every removal is a revocation — a drop without one is
   * refused). A door handed before that moment is owed a rotation; after it, none is held, so
   * the debt is paid by the rotation itself. The primary's step of the door pass: the pool first,
   * one rotation per contact per `ROTATION_MIN_INTERVAL_MS`, and only an `active`, unblocked
   * contact (a co-member's pair doors rotate with the group, `PairDoors.rehandAfterRevocation`).
   * In one transaction every handed door leaves the record (`to_gen` raised) and one new door is
   * handed; the doors' `door.revoke` is queued BEHIND that hand-over (`handOverThenRevokeAll`),
   * so the contact never holds only closed doors of ours. The hand-over goes through the
   * contact's door when one is open, and waits for its next one otherwise (which releases the
   * revoke: a wait for a door holds nothing).
   * MUTATION: not run — a removed device keeps a live door into this account for the door's week.
   */
  async rotateForRemovedDevices(facts?: DoorPassFacts): Promise<{ rotated: number }> {
    const primary = facts ? facts.primary : await this.deps.isPrimary();
    if (!primary) return { rotated: 0 };
    let rotated = 0;
    let pooled = false;
    // Fresh, and judged on the listing's own bodies and ONE read of when each account's removed
    // devices were first seen (taken only once a body could owe a rotation): a transaction,
    // which reads both again, only for a contact that does.
    // MUTATION: each contact read again fresh, one by one — two turns a contact every pass.
    let seenAt: ReadonlyMap<string, string> | null = null;
    for (const { peerUserId, contact } of await this.listContacts(["active"], "fresh")) {
      if (!this.mayOweRotation(contact)) continue;
      seenAt ??= await this.removalsSeenAt();
      if (!handedBeforeRemoval(contact, seenAt.get(peerUserId) ?? null)) continue;
      if (!pooled) {
        // MUTATION: the pool not filled first — the rotation throws DoorPoolEmptyError mid-pass.
        await this.ensurePool();
        pooled = true;
      }
      if (await this.rotateHandedTo(peerUserId)) rotated++;
    }
    if (rotated > 0) logger.info("doors.rotated_for_removed_devices", { rotated });
    return { rotated };
  }

  /** A revoked device of the peer's seen after a door we still hold was handed, and not throttled. */
  private async owesRotation(
    via: RecordReader,
    peerUserId: string,
    contact: ContactBody,
  ): Promise<boolean> {
    if (!this.mayOweRotation(contact)) return false;
    // Through `via`: inside the rotation's transaction, only `tx` reaches the database.
    const seen = await via.get<{ at: string | null }>(
      `SELECT MAX(revoked_seen_at) AS at FROM roster_revoked_ids WHERE user_id = ?`,
      [peerUserId],
    );
    return handedBeforeRemoval(contact, seen?.at ?? null);
  }

  /** Per account, when a device of it was last first seen removed (`owesRotation`'s read), fresh. */
  private async removalsSeenAt(): Promise<ReadonlyMap<string, string>> {
    const rows = await this.deps.db.getAllFresh<{ user_id: string; at: string | null }>(
      `SELECT user_id, MAX(revoked_seen_at) AS at FROM roster_revoked_ids GROUP BY user_id`,
    );
    const out = new Map<string, string>();
    for (const r of rows) if (r.at) out.set(r.user_id, r.at);
    return out;
  }

  /** `owesRotation`'s tests on the body alone: an active contact, a door held, not throttled. */
  private mayOweRotation(contact: ContactBody): boolean {
    if (contact.state !== "active" || contact.doors_to_peer.length === 0) return false;
    const newest = Math.max(...contact.doors_to_peer.map(d => d.handed_at));
    // MUTATION: no interval — every removal the peer makes rotates every door again at once.
    return this.now() - newest >= ROTATION_MIN_INTERVAL_MS;
  }

  private async rotateHandedTo(peerUserId: string): Promise<boolean> {
    return this.deps.db.runInTransaction(async tx => {
      const contact = await readContact(tx, peerUserId);
      if (!contact || !(await this.owesRotation(tx, peerUserId, contact))) return false;
      if (await blockedByRecord(tx, peerUserId)) return false;
      await this.handOverThenRevokeAll(tx, peerUserId, contact);
      return true;
    });
  }

  /**
   * Every door handed to `contact`'s peer revoked BEHIND one new door handed to it, inside `tx`: a rotation for the peer's removed devices, and a
   * co-member's re-hand after its revocation over a door still open (`PairDoors`). The record is
   * put once: no handed door but the new one, the next generation (`to_gen` + 1, as
   * `revokeAllHandedTo`), `extra` laid over it (the caller's own changes), and the mark
   * `revoke_deferred` that holds every sibling's `revokeUnlistedIssuedDoors` back. The
   * `door.revoke` is queued after the hand-over, waiting for its DOOR-BEARING row (never the
   * intro one, which may settle alone) without taking its fate (`afterOutboxId`, `dm.close`'s
   * mechanism, `AWAITS_DEADLINE_PARENTS`): it goes once that row landed, was refused for good, or
   * has nothing to do but wait for a door of the peer's — or at `handed_at` +
   * `HANDOVER_SEAL_WAIT_MS`, the moment the code declares a queued hand-over to hold nothing and
   * hands another, below the doors' 7-day expiry on the server. A PARKED hand-over (out of
   * attempts, sent again by the boot) holds it until the boot or that deadline: intended — the
   * removed device keeps the old doors no longer than the contact keeps no new one. Never a
   * short wall-clock deadline: it elapses while the app is dead, and the revoke lands alone.
   * The projection of the old doors is closed now (`queueRevokeDoors`), so this device's own
   * `revokeUnlistedIssuedDoors` has nothing to revoke at once either.
   * Throws `DoorPoolEmptyError` (from the pool, before anything is written) like `queueHandover`.
   * MUTATION: the revoke queued first, unparented (as an older build did) — it lands before the
   *   hand-over, and a kill between them leaves the contact's DMs waiting AWAITING_DOOR.
   */
  async handOverThenRevokeAll(
    tx: Tx,
    peerUserId: string,
    contact: ContactBody,
    extra: Partial<ContactBody> = {},
  ): Promise<{ outboxId: string; contact: ContactBody }> {
    const revoked = contact.doors_to_peer.map(d => d.door_id);
    const gen = (contact.to_gen ?? 0) + 1;
    // The row's deadline on this device's clock (its own selector reads it), the record's mark on
    // the server's (the siblings read it): both the hand-over's `handed_at` + the seal wait.
    const until = this.now() + HANDOVER_SEAL_WAIT_MS;
    const handed = await this.queueHandover(
      tx,
      peerUserId,
      { ...contact, ...extra, doors_to_peer: [], to_gen: gen, to_gen_by: this.deps.deviceId },
      // MUTATION: no mark — a sibling merging this record revokes the doors it issued at once.
      { revokeDeferredUntil: this.wordNow() + HANDOVER_SEAL_WAIT_MS },
    );
    // MUTATION: unparented — the revoke is selected before the hand-over and lands first.
    await this.queueRevokeDoors(tx, revoked, { afterOutboxId: handed.outboxId, deadlineMs: until });
    return handed;
  }

  /**
   * What a restored account needs to reach a contact with no door left, kept in the
   * contact record from what this device verified: the peer's verified handle (its profile's
   * name proved against the directory, `users.handle_verified_for` equal to its name) and its
   * pinned account key (`peer_account_identities`). Neither is anywhere else in the records, and
   * after a full recovery neither can be read without a door. Set, never cleared: a name that
   * stops verifying keeps the last one verified. The primary's step of the door pass.
   * MUTATION: not kept — a recovered account looks every doorless contact up as "no-name", and
   *   where a name exists, believes the account the server serves for it (trust on first use).
   */
  async recordContactIdentities(): Promise<{ recorded: number }> {
    // Any device: it sets only values equal on every device, and writes only on a change.
    // MUTATION: the primary alone — a contact first verified while the primary is closed has
    //   no name to be looked up by.
    let recorded = 0;
    // A request of ours too: its re-ask looks the peer up by them once their
    // intro door has run out (`reaskUnansweredRequests`).
    // MUTATION: `active` alone — a request older than the peer's intro door is never asked again.
    // Fresh, with the identities of every listed peer in one read each: a contact whose body
    // already holds them opens no transaction (the transaction reads it again and decides).
    // MUTATION: a transaction per contact whatever its body holds — one per contact every pass.
    const held = await this.listContacts(["active", "requested_out"], "fresh");
    if (held.length === 0) return { recorded: 0 };
    const identities = await this.contactIdentitiesOfAll(held.map(h => h.peerUserId));
    for (const { peerUserId, contact } of held) {
      const ids = identities.get(peerUserId) ?? { handle: null, key: null };
      if (!ids.handle && !ids.key) continue;
      if (sameIdentities(withIdentities(contact, ids), contact)) continue;
      const wrote = await this.deps.db.runInTransaction(async tx => {
        const held = await readContact(tx, peerUserId);
        if (!held) return false;
        const next = withIdentities(held, ids);
        if (sameIdentities(next, held)) return false;
        await this.deps.records.put("contact", peerUserId, next, tx);
        return true;
      });
      if (wrote) recorded++;
    }
    return { recorded };
  }

  /**
   * `contactIdentitiesOf` for many peers at once, fresh: one read of the verified handles and one
   * of the pinned keys (in slices, so a long contact list never meets the statement's bound).
   */
  private async contactIdentitiesOfAll(
    peerUserIds: readonly string[],
  ): Promise<ReadonlyMap<string, { handle: string | null; key: string | null }>> {
    const handles = new Map<string, string>();
    const keys = new Map<string, string>();
    for (let i = 0; i < peerUserIds.length; i += IDENTITY_READ_SLICE) {
      const slice = peerUserIds.slice(i, i + IDENTITY_READ_SLICE);
      const marks = slice.map(() => "?").join(", ");
      const users = await this.deps.db.getAllFresh<{
        user_id: string;
        username: string | null;
        handle_verified_for: string | null;
      }>(
        `SELECT user_id, username, handle_verified_for FROM users WHERE user_id IN (${marks})`,
        slice,
      );
      for (const u of users) {
        if (u.handle_verified_for && u.handle_verified_for === u.username) {
          handles.set(u.user_id, u.handle_verified_for);
        }
      }
      const pins = await this.deps.db.getAllFresh<{
        peer_user_id: string;
        account_public_key: string;
      }>(
        `SELECT peer_user_id, account_public_key FROM peer_account_identities
          WHERE peer_user_id IN (${marks})`,
        slice,
      );
      for (const p of pins) keys.set(p.peer_user_id, p.account_public_key);
    }
    return new Map(
      peerUserIds.map(id => [id, { handle: handles.get(id) ?? null, key: keys.get(id) ?? null }]),
    );
  }

  /**
   * `contact` with the peer's verified handle and pinned account key as this device holds them
   * now, read through `tx` (`recordContactIdentities`' rule): written by the request and the
   * accept in their own transactions, so a requester recovered before the
   * primary's next pass, or an acceptor whose accept went nowhere, can still look the peer up.
   * MUTATION: the record returned as it was — an acceptor whose accept died with the reply door
   *   has no name to reach the requester by until a pass that may never run before the loss.
   */
  async withContactIdentities(
    tx: Tx,
    peerUserId: string,
    contact: ContactBody,
  ): Promise<ContactBody> {
    return withIdentities(contact, await contactIdentitiesOf(tx, peerUserId));
  }

  /**
   * Every `active`, unblocked contact this account holds NO way to (no open door of theirs, no live
   * intro door) is reached again as an unblock reaches one: a private lookup of the
   * handle it verified (the record's, so a restored account has it), the account found checked
   * against the account key the record pinned BEFORE any of its roster is believed, its intro door
   * written to the record, and a `door.handover` queued — which the scheduler deposits through
   * that intro door as an intro handshake with our reply door, so the contact reads our roster
   * (a recovery's included) through a door of ours. Without it, a recovery after the contact's
   * handed doors expired (seven days) left every DM waiting `AWAITING_DOOR` on both sides for
   * good. The primary's step of the door pass, bounded: at most `DOORLESS_LOOKUPS_PER_PASS`
   * contacts a pass, chosen at random among those due (a burst of per-name lookups from one
   * address after a recovery would link the contact set), each at most once a day whatever the
   * outcome (a failed lookup included: its tokens may be spent), and never while the wallet
   * holds no more than `DOORLESS_TOKEN_RESERVE` lookup or intro tokens (the person's own
   * searches and requests come first). A contact with no handle or key recorded, or whose name
   * finds another account or nothing, is said by name (`doors.doorless_contact_unreached`): the
   * pair code is the way back.
   * MUTATION: not run — a contact reached only by doors that expired before the recovery is
   *   never reached again.
   */
  async reachDoorlessContacts(
    finder: IntroDoorFinder,
    facts?: DoorPassFacts,
  ): Promise<{ reached: number }> {
    // The primary looks up every due contact; any other device whose records are current only
    // those it has something waiting on (`wantsDoor`): a primary left closed never leaves a
    // waiting copy or a held deposit without a lookup. Those with a want go first.
    // MUTATION: the primary alone — a copy waits AWAITING_DOOR for as long as the primary is closed.
    const { primary, recordsCurrent } = facts ?? (await this.readPassFacts());
    if (!primary && !recordsCurrent) {
      sayDutyLeft("doorless-lookup", "records-not-current");
      return { reached: 0 };
    }
    const due: string[] = [];
    const wanting = new Set<string>();
    // Fresh, and judged on the listing's own bodies (each one reached is read again before its
    // lookup and in its transaction); the blocks in one listing, read only once a contact is due.
    // MUTATION: each contact read again fresh, one by one — a turn a contact every pass.
    let blocked: ReadonlySet<string> | null = null;
    for (const { peerUserId, contact } of await this.listContacts(["active"], "fresh")) {
      if (!doorless(contact, this.nowMin())) continue;
      if (this.now() - (contact.doorless_lookup_at ?? 0) < DOORLESS_LOOKUP_EVERY_MS) continue;
      blocked ??= await blockedPeers(this.deps.recordList, "fresh");
      if (blocked.has(peerUserId)) continue;
      const wants = (await this.deps.wantsDoor?.(peerUserId)) ?? false;
      if (!primary && !wants) continue;
      if (wants) wanting.add(peerUserId);
      due.push(peerUserId);
    }
    let reached = 0;
    // MUTATION: every due contact in one pass, in order — a burst of lookups links them.
    const ordered = [
      ...shuffled(due.filter(id => wanting.has(id))),
      ...shuffled(due.filter(id => !wanting.has(id))),
    ];
    for (const peerUserId of ordered.slice(0, DOORLESS_LOOKUPS_PER_PASS)) {
      // MUTATION: no reserve — a recovery's lookups leave the person's own search exhausted.
      if (!(await finder.spare(DOORLESS_TOKEN_RESERVE))) {
        logger.info("doors.doorless_lookup_deferred", { reason: "token-reserve" });
        break;
      }
      const outcome = await this.reachDoorless(peerUserId, finder);
      if (outcome === "reached") reached++;
      else if (outcome !== "moot") logger.warn("doors.doorless_contact_unreached", { outcome });
    }
    if (reached > 0) logger.info("doors.doorless_contacts_reached", { reached });
    return { reached };
  }

  private async reachDoorless(
    peerUserId: string,
    finder: IntroDoorFinder,
  ): Promise<
    | "reached"
    | "moot"
    | "no-name"
    | "no-pinned-key"
    | "not-found"
    | "other-account"
    | "lookup-failed"
  > {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return "moot";
    const handle = contact.verified_handle ?? null;
    const key = contact.pinned_account_key ?? null;
    let found: Awaited<ReturnType<IntroDoorFinder["find"]>> = null;
    let failed: string | null = null;
    if (handle && key) {
      try {
        found = await finder.find(handle, key);
      } catch (err) {
        // Its tokens may be spent: the contact is stamped like any other outcome, the pass goes on.
        // MUTATION: rethrown — the stamp is lost, the loop ends, and every hourly pass spends
        //   another lookup on the same contact.
        failed = err instanceof Error ? err.name : "unknown";
      }
    }
    return this.deps.db.runInTransaction(async tx => {
      const held = await readContact(tx, peerUserId);
      if (!held || held.state !== "active" || !doorless(held, this.nowMin())) return "moot";
      const stamped: ContactBody = { ...held, doorless_lookup_at: this.now() };
      // MUTATION: the found account not compared — a name taken over since hands our door to
      //   whoever holds it now.
      if (!found || found.userId !== peerUserId) {
        await this.deps.records.put("contact", peerUserId, stamped, tx);
        if (failed) {
          logger.warn("doors.doorless_lookup_failed", { error: failed });
          return "lookup-failed";
        }
        if (!handle) return "no-name";
        if (!key) return "no-pinned-key";
        return found ? "other-account" : "not-found";
      }
      const withIntro: ContactBody = {
        ...stamped,
        peer_intro: handedIntro(held.peer_intro, found.introDoor),
      };
      const handed = await this.queueHandover(tx, peerUserId, withIntro);
      // Our accept the requester never confirmed goes again behind the hand-over: it may have gone to a reply door that died before it was read. An accept is no
      // first contact's event, so it waits for the requester's door (its re-ask, or the
      // hand-over its activation queues), and goes then.
      // MUTATION: not queued — an acceptor whose accept died with the reply door holds the
      //   friendship active while the requester waits for an accept that never comes.
      if (acceptUnconfirmed(held)) {
        await this.resendAccept(tx, peerUserId, withIntro, handed, "doorless");
      }
      emitDoorsChanged(tx, peerUserId);
      return "reached";
    });
  }

  /**
   * The explicit reach of an `active`, unblocked contact this device holds no open door of (an
   * unblock, a search or a pair code of an existing friend, the Verify screen): not held by the
   * daily stamp or the per-pass cap. The road, in order: the record's live intro door, else a
   * lookup of the verified name under the account key the record pinned (a name taken over since
   * finds another account, refused by name). Then a hand-over through it, as the doorless reach
   * does. The relation and its conversation are kept: nothing is closed, erased or asked again.
   * MUTATION: the found account not compared — our door handed to whoever holds the name now.
   */
  async reachNow(peerUserId: string, finder: IntroDoorFinder | null): Promise<ReachOutcome> {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact || contact.state !== "active") return "moot";
    if (await blockedByRecord(this.freshReader, peerUserId)) return "moot";
    const nowMin = this.nowMin();
    if (openDoors(contact.doors_from_peer, nowMin).length > 0) return "moot";
    // Once per loss: a door of ours already on its way since the last of theirs was lost is the
    // reach; nothing more is spent (a door, a lookup, the peer's one-time prekey) however often
    // the person opens Verify or sends a request.
    // MUTATION: no check — every Verify open on a silent friend hands one more door.
    if (askedSinceLoss(contact, nowMin, await this.deps.ownDeviceIds())) return "already-asked";
    // The record's intro door, when alive, is the road: no lookup is spent.
    const introAlive =
      !!contact.peer_intro &&
      contact.peer_intro.closed_at === undefined &&
      contact.peer_intro.expires_min > nowMin;
    let intro: HandedDoor | null = null;
    let looked = false;
    if (!introAlive) {
      const handle = contact.verified_handle ?? null;
      const key = contact.pinned_account_key ?? null;
      if (!handle) return "no-name";
      if (!key) return "no-pinned-key";
      if (!finder) return "lookup-failed";
      try {
        const hit = await finder.find(handle, key);
        if (!hit) return "not-found";
        if (hit.userId !== peerUserId) return "other-account";
        intro = hit.introDoor;
        looked = true;
      } catch (err) {
        // The name found an account serving another key than the record pinned: another
        // account, never a failure to retry (`FoundAccountKeyMismatchError`).
        // MUTATION: a key mismatch reported as a failed lookup — "tried again" for good.
        if ((err as { code?: unknown } | null)?.code === "FOUND_ACCOUNT_KEY_MISMATCH") {
          logger.warn("doors.reach_other_account", {});
          return "other-account";
        }
        logger.warn("doors.reach_lookup_failed", {
          error: err instanceof Error ? err.name : "unknown",
        });
        return "lookup-failed";
      }
    }
    return this.deps.db.runInTransaction(async tx => {
      const held = await readContact(tx, peerUserId);
      if (!held || held.state !== "active") return "moot";
      if (await blockedByRecord(tx, peerUserId)) return "moot";
      if (openDoors(held.doors_from_peer, this.nowMin()).length > 0) return "moot";
      if (askedSinceLoss(held, this.nowMin(), await this.deps.ownDeviceIds(tx))) {
        return "already-asked";
      }
      const next: ContactBody = intro
        ? {
            ...held,
            peer_intro: handedIntro(held.peer_intro, intro),
            doorless_lookup_at: this.now(),
          }
        : held;
      const handed = await this.queueHandover(tx, peerUserId, next);
      if (acceptUnconfirmed(held))
        await this.resendAccept(tx, peerUserId, next, handed, "doorless");
      emitDoorsChanged(tx, peerUserId);
      logger.info("doors.reached_now", { looked });
      return looked ? ("reached" as const) : ("handed-over" as const);
    });
  }

  /** The `dm.accept` of `conversationId` to `peerUserId` this account has queued and not settled. */
  private unsentAccept(tx: Tx, peerUserId: string, conversationId: string): Promise<string | null> {
    return unsentRelationRow(tx, {
      userId: this.deps.selfUserId,
      peerUserId,
      conversationId,
      op: "dm.accept",
    });
  }

  /**
   * A door of the peer's arrived and does not confirm our accept: the accept
   * goes again through it, behind a hand-over of its own — whose door, named back by the
   * requester's activation, is what confirms it — unless one is still unsent here (that one
   * goes with this door, woken by it). The pool short of its reserve defers it, said by name:
   * the next door, or the doorless reach, asks again; the merge itself stands.
   */
  private async resendAcceptOnDoor(
    tx: Tx,
    peerUserId: string,
    contact: ContactBody,
  ): Promise<void> {
    if ((await this.unsentAccept(tx, peerUserId, contact.conversation_id)) !== null) {
      logger.info("dm_accept.requeue_already_queued", { via: "door_arrived" });
      return;
    }
    let handed: { outboxId: string; contact: ContactBody };
    try {
      handed = await this.queueHandover(tx, peerUserId, contact, {
        reserve: HANDOVER_POOL_RESERVE,
      });
    } catch (err) {
      // Thrown by the pool's read, before anything was written.
      if (!(err instanceof DoorPoolEmptyError)) throw err;
      logger.info("dm_accept.requeue_deferred", { reason: "pool-empty" });
      // Asked again when the pool lands (`retryDeferredAccepts`), not only at the peer's next
      // door: in an account's first seconds that door may be days away.
      // MUTATION: not remembered — the accept waits for the peer's next door or doorless reach.
      this.acceptsDeferred.add(peerUserId);
      return;
    }
    await this.resendAccept(tx, peerUserId, contact, handed, "door_arrived");
  }

  /** Peers whose accept's requeue met an empty pool (`resendAcceptOnDoor`). */
  private readonly acceptsDeferred = new Set<string>();

  /**
   * The pool landed: each accept whose requeue met it empty is asked again, in a transaction of
   * its own, if its relation still holds it unconfirmed. A pool short again defers it again.
   */
  async retryDeferredAccepts(): Promise<void> {
    const peers = [...this.acceptsDeferred];
    this.acceptsDeferred.clear();
    for (const peer of peers) {
      await this.deps.db.runInTransaction(async tx => {
        const held = await readContact(tx, peer);
        if (!held || held.state !== "active" || !acceptUnconfirmed(held)) return;
        await this.resendAcceptOnDoor(tx, peer, held);
      });
    }
  }

  /**
   * Our unconfirmed accept queued again inside `tx` behind `handed` (a hand-over just queued to
   * the peer from `before`), its door recorded among those whose naming confirms the accept —
   * unless an accept of the conversation is still unsent here: that one goes when the peer's next
   * door wakes it, and a second would only arrive twice (the door is recorded all the same: the
   * requester may name it).
   * MUTATION: no check — one more accept per doorless reach and per door, each of them sent.
   */
  private async resendAccept(
    tx: Tx,
    peerUserId: string,
    before: ContactBody,
    handed: { outboxId: string; contact: ContactBody },
    via: "doorless" | "door_arrived",
  ): Promise<void> {
    const held = new Set(before.doors_to_peer.map(d => d.door_id));
    const door = handed.contact.doors_to_peer.find(d => !held.has(d.door_id));
    if (!door) throw new Error("doorKeeper: the accept's hand-over named no new door");
    await this.deps.records.put(
      "contact",
      peerUserId,
      withAcceptDoor(handed.contact, door.door_id, this.wordNow()),
      tx,
    );
    if ((await this.unsentAccept(tx, peerUserId, before.conversation_id)) !== null) {
      logger.info("dm_accept.requeue_already_queued", { via });
      return;
    }
    await enqueueRelationRow(
      this.deps.outbox,
      tx,
      "dm.accept",
      peerUserId,
      {
        to_user_id: peerUserId,
        conversation_id: before.conversation_id,
        generation: wireGeneration(before),
      },
      { parentOutboxId: handed.outboxId },
    );
    logger.info("dm_accept.requeued_unconfirmed", { via });
  }

  /**
   * The cancel of a request of ours that closed unanswered, queued inside `tx` for the peer that
   * just handed a door for it (a `dm.close` with reason `cancelled`, sent as `dm.cancel`
   * through the door it brought), once while one is unsent. Never to a blocked account: the
   * merge refused its hand-over before this.
   */
  private async answerClosedRequest(
    tx: Tx,
    peerUserId: string,
    contact: ContactBody,
  ): Promise<void> {
    const queued = await unsentRelationRow(tx, {
      userId: this.deps.selfUserId,
      peerUserId,
      conversationId: contact.conversation_id,
      op: "dm.close",
    });
    if (queued !== null) return;
    await enqueueRelationRow(this.deps.outbox, tx, "dm.close", peerUserId, {
      to_user_id: peerUserId,
      conversation_id: contact.conversation_id,
      generation: wireGeneration(contact),
      reason: "cancelled",
    });
    logger.info("dm_request.closed_answered", {});
  }

  /**
   * A request of ours is kept alive by fact. A `requested_out`
   * relation whose reply door is dead — no door handed the peer is alive and issued by a device
   * our own roster lists: the device that asked was Forgotten and the account recovered by its
   * words, or the door's week ran out — can never be answered: the peer's accept goes to that
   * door and reaches nobody, and the peer then holds the friendship `active` while we wait for
   * an accept for good. Each such request is asked AGAIN: the same conversation, the same wire
   * generation and the original `created_at`, with a fresh reply door from this device's pool
   * (through which the peer reads our roster as it stands now, the recovery's included), through
   * the peer's intro door — or, once that ran out, the one a lookup of the handle and key the
   * record kept finds (as `reachDoorless`, at most once a day per contact). The peer answers it
   * by its own state (`applyIncomingRequest`): a request it still holds takes the new door, a
   * friendship it holds is accepted again, a close or a block says nothing.
   *
   * Once per door death: the re-ask hands a live door, so the request is not due again until
   * that door dies too — never on a timer. A friend QR's request is never asked again (its door
   * was the code's, one-shot). Bounded as the doorless reach: `DOORLESS_LOOKUPS_PER_PASS` a pass
   * at random, only while more than `DOORLESS_TOKEN_RESERVE` lookup and intro tokens are held,
   * and the pool's reserve kept. A request unanswered `REQUEST_UNANSWERED_CLOSE_MS` after it was
   * asked is not asked again: it is closed as expired (`closer.expire`, the relation's own close,
   * in the transaction that judged it). The primary's step of the door pass.
   * MUTATION: not run — a requester recovered before the accept waits for it for good, and the
   *   acceptor's messages wait AWAITING_DOOR for good.
   */
  async reaskUnansweredRequests(
    finder: IntroDoorFinder,
    closer: { expire(tx: Tx, peerUserId: string, contact: ContactBody): Promise<void> },
    facts?: DoorPassFacts,
  ): Promise<{ reasked: number; expired: number }> {
    const primary = facts ? facts.primary : await this.deps.isPrimary();
    if (!primary) return { reasked: 0, expired: 0 };
    // Theirs too: a request held here closes on the same thirty days from the
    // same `created_at` the requester counts from, so neither side accepts what the other closed.
    // Fresh, and judged on the listing's own bodies: each one acted on is read again in the
    // transaction that acts (`expireRequest`, `reask`).
    // MUTATION: each request read again fresh, one by one — a turn a request every pass.
    const held = await this.listContacts(["requested_out", "requested_in"], "fresh");
    if (held.length === 0) return { reasked: 0, expired: 0 };
    const standing = facts ? facts.ownDeviceIds : await this.deps.ownDeviceIds();
    let expired = 0;
    let blocked: ReadonlySet<string> | null = null;
    const due: Array<{ peerUserId: string; via: "intro" | "lookup" }> = [];
    for (const { peerUserId, contact } of held) {
      // On the server's clock (`requestExpired`): a device clock a month ahead closes nothing.
      // MUTATION: never closed — a request nobody can answer stays "Request sent" for good.
      // MUTATION (the device clock): a primary whose clock runs ahead erases every pending request.
      if (requestExpired(contact, this.deps.serverNowMs())) {
        if (await this.expireRequest(peerUserId, contact, closer)) expired++;
        continue;
      }
      if (contact.state !== "requested_out") continue;
      // No own roster held: which door is alive cannot be judged, and nothing is asked on a guess.
      if (standing === null) continue;
      const via = this.reaskVia(contact, standing);
      if (via === null) {
        // Said, not silent: a pending request this pass leaves alone names
        // why, or a stuck pair cannot be told from one that needs nothing.
        logger.info("dm_request.reask_not_due", { why: this.reaskNotDueWhy(contact, standing) });
        continue;
      }
      blocked ??= await blockedPeers(this.deps.recordList, "fresh");
      if (blocked.has(peerUserId)) continue;
      due.push({ peerUserId, via });
    }
    if (standing === null) logger.info("dm_request.reask_unjudged", { reason: "no-own-roster" });
    let reasked = 0;
    let pooled = false;
    // MUTATION: every due request in one pass, in order — a burst of lookups links them.
    for (const { peerUserId, via } of shuffled(due).slice(0, DOORLESS_LOOKUPS_PER_PASS)) {
      // MUTATION: no reserve — a recovery's re-asks leave the person's own search exhausted.
      if (!(await finder.spare(DOORLESS_TOKEN_RESERVE))) {
        logger.info("dm_request.reask_deferred", { reason: "token-reserve" });
        break;
      }
      if (!pooled) {
        await this.ensurePool();
        pooled = true;
      }
      let outcome: Awaited<ReturnType<DoorKeeper["reask"]>>;
      try {
        outcome = await this.reask(peerUserId, via, finder);
      } catch (err) {
        // The pool short of its reserve (the transaction rolled back): the next pass, after the
        // refill, asks.
        if (!(err instanceof DoorPoolEmptyError)) throw err;
        logger.info("dm_request.reask_deferred", { reason: "pool-empty" });
        break;
      }
      if (outcome === "reasked") reasked++;
      else if (outcome !== "moot") logger.warn("dm_request.reask_unreached", { outcome });
    }
    if (reasked + expired > 0) logger.info("dm_request.reask_pass", { reasked, expired });
    return { reasked, expired };
  }

  /**
   * How a `requested_out` relation is asked again, or null when it is not due: a friend QR's
   * request never; one with a live reply door (unexpired, issued by a device `standing` lists)
   * not yet; else through the peer's intro door while it is open and alive, else by a lookup of
   * the peer's name at most once per `DOORLESS_LOOKUP_EVERY_MS`.
   */
  /** Why `reaskVia` answered null, for the log only; the same tests in the same order. */
  private reaskNotDueWhy(
    contact: ContactBody,
    standing: ReadonlySet<string>,
  ): "qr" | "reply-alive" | "lookup-recent" {
    if (contact.scanned_qr !== undefined) return "qr";
    const nowMin = this.nowMin();
    const replyId = requestReplyDoorId(contact);
    const replyAlive = contact.doors_to_peer.some(
      d => d.door_id === replyId && d.expires_min > nowMin && standing.has(d.issued_by_device),
    );
    return replyAlive ? "reply-alive" : "lookup-recent";
  }

  private reaskVia(contact: ContactBody, standing: ReadonlySet<string>): "intro" | "lookup" | null {
    // MUTATION: a QR request asked again — through an intro door it never went through.
    if (contact.scanned_qr !== undefined) return null;
    const nowMin = this.nowMin();
    // THIS request's reply door, nothing else handed the peer: a co-member's pair doors carry no
    // answer to the request (the acceptor's accept went to the reply door).
    // MUTATION: any live door handed — a co-member requester never asks again.
    // MUTATION: the issuer not asked — the removed device's reply door reads as alive, and the
    //   recovered requester never asks again.
    const replyId = requestReplyDoorId(contact);
    const replyAlive = contact.doors_to_peer.some(
      d => d.door_id === replyId && d.expires_min > nowMin && standing.has(d.issued_by_device),
    );
    if (replyAlive) return null;
    const intro = contact.peer_intro;
    if (intro && intro.closed_at === undefined && intro.expires_min > nowMin) return "intro";
    if (this.now() - (contact.doorless_lookup_at ?? 0) < DOORLESS_LOOKUP_EVERY_MS) return null;
    return "lookup";
  }

  private async reask(
    peerUserId: string,
    via: "intro" | "lookup",
    finder: IntroDoorFinder,
  ): Promise<
    | "reasked"
    | "moot"
    | "no-name"
    | "no-pinned-key"
    | "not-found"
    | "other-account"
    | "lookup-failed"
  > {
    const contact = await readContact(this.freshReader, peerUserId);
    if (!contact) return "moot";
    const handle = contact.verified_handle ?? null;
    const key = contact.pinned_account_key ?? null;
    let found: Awaited<ReturnType<IntroDoorFinder["find"]>> = null;
    let failed: string | null = null;
    if (via === "lookup" && handle && key) {
      try {
        found = await finder.find(handle, key);
      } catch (err) {
        // Its tokens may be spent: the contact is stamped like any other outcome (`reachDoorless`).
        failed = err instanceof Error ? err.name : "unknown";
      }
    }
    return this.deps.db.runInTransaction(async tx => {
      const held = await readContact(tx, peerUserId);
      const standing = await this.deps.ownDeviceIds(tx);
      if (
        !held ||
        held.state !== "requested_out" ||
        held.conversation_id !== contact.conversation_id ||
        standing === null ||
        this.reaskVia(held, standing) !== via
      ) {
        return "moot";
      }
      let asking = held;
      if (via === "lookup") {
        const stamped: ContactBody = { ...held, doorless_lookup_at: this.now() };
        // MUTATION: the found account not compared — a name taken over since is asked in our name.
        if (!found || found.userId !== peerUserId) {
          await this.deps.records.put("contact", peerUserId, stamped, tx);
          if (failed) return "lookup-failed";
          if (!handle) return "no-name";
          if (!key) return "no-pinned-key";
          return found ? "other-account" : "not-found";
        }
        asking = { ...stamped, peer_intro: handedIntro(held.peer_intro, found.introDoor) };
      }
      // A request of this relation still unsent here names the dead reply door: the re-ask
      // replaces it, or the peer would take that door from it.
      await closeUnsentRelationRows(tx, {
        userId: this.deps.selfUserId,
        peerUserId,
        conversationId: held.conversation_id,
        handovers: false,
        why: "request_reasked",
      });
      const [reply] = await this.takeFromPool(tx, 1, { reserve: HANDOVER_POOL_RESERVE });
      const nowMin = this.nowMin();
      const next: ContactBody = {
        ...asking,
        asked_at: askedAtOf(held),
        reply_door: { door_id: reply.door_id, at: this.wordNow() },
        doors_to_peer: [
          ...liveDoorsToPeer(asking.doors_to_peer, nowMin),
          handedEntry(reply, this.deps.deviceId, this.now(), asking),
        ],
      };
      await this.deps.records.put("contact", peerUserId, next, tx);
      await projectHandedDoor(tx, reply.door_id, peerUserId);
      await this.queuePresenceFlagsFor(tx, [
        { doorId: reply.door_id, show: await this.showsPresenceTo(tx, next) },
      ]);
      // The relation as it was asked: its conversation, its generation on the wire and the
      // moment it was asked (`asked_at`, which `requestWithin` sent as the request's
      // `created_at`). The peer tells a re-ask from a new ask by these, before any
      // rule that would read it as a late copy or a start-over.
      // MUTATION: `created_at` of now — a peer that lost the relation lays it as asked today, and
      //   the thirty days restart on its side.
      await enqueueRelationRow(this.deps.outbox, tx, "dm.request", peerUserId, {
        to_user_id: peerUserId,
        conversation_id: held.conversation_id,
        generation: wireGeneration(held),
        created_at: new Date(askedAtOf(held)).toISOString(),
        reply_door: { door_id: reply.door_id, token: reply.token, expires_min: reply.expires_min },
      });
      logger.info("dm_request.reasked", { via });
      return "reasked";
    });
  }

  /** The request closed as expired, judged again in the transaction that closes it. */
  private async expireRequest(
    peerUserId: string,
    seen: ContactBody,
    closer: { expire(tx: Tx, peerUserId: string, contact: ContactBody): Promise<void> },
  ): Promise<boolean> {
    return this.deps.db.runInTransaction(async tx => {
      const held = await readContact(tx, peerUserId);
      if (
        !held ||
        held.state !== seen.state ||
        held.conversation_id !== seen.conversation_id ||
        !requestExpired(held, this.deps.serverNowMs())
      ) {
        return false;
      }
      await closer.expire(tx, peerUserId, held);
      return true;
    });
  }

  // ---------------- revocation

  /**
   * Every door handed to `contact`'s peer revoked inside `tx` (`queueRevokeHandedTo`), and the
   * record they leave: no handed door, and the next generation (`to_gen` + 1), so
   * the merge with a sibling's copy from before drops the revoked doors instead of bringing them
   * back. The caller puts the record it returns, or hands a door on it.
   * MUTATION: `to_gen` not raised — a sibling's copy returns the revoked doors, and one the peer
   *   named counts as its road.
   */
  async revokeAllHandedTo(tx: Tx, contact: ContactBody): Promise<ContactBody> {
    await this.queueRevokeHandedTo(tx, contact);
    // Stamped with this device: a sibling's revocation from the same base raises the
    // same generation, and the merge must tell the two apart.
    return {
      ...contact,
      doors_to_peer: [],
      to_gen: (contact.to_gen ?? 0) + 1,
      to_gen_by: this.deps.deviceId,
    };
  }

  /**
   * The doors THIS device issued and handed to a contact whose record no longer lists them,
   * revoked: a sibling's revocation of every handed door (its `to_gen`) drops,
   * at the merge, a door this device handed meanwhile — one the sibling's `door.revoke` never
   * named, open on the server for the rest of its week. Read from this device's projection
   * (`issued_doors`, the doors it minted and to whom each went), unexpired, never an own door.
   * A step of the door pass, on every device: each revokes the doors it issued.
   * MUTATION: not run — a door handed while a sibling revoked the rest stays open, in nobody's
   *   record, until it expires.
   */
  async revokeUnlistedIssuedDoors(): Promise<{ revoked: number }> {
    // Judged first on fresh reads (the doors issued, then the records that list them): the
    // transaction, which reads both again and decides, opens only when a door is unlisted.
    // MUTATION: the transaction opened every pass — one that finds nothing, every pass.
    const issued = this.issuedByPeer(
      await this.deps.db.getAllFresh<{ door_id: string; handed_to_user_id: string }>(
        ISSUED_HANDED_SQL,
        [this.deps.deviceId, this.deps.selfUserId, this.nowMin()],
      ),
    );
    if (issued.size === 0) return { revoked: 0 };
    const listed = new Map<string, ReadonlySet<string>>();
    for (const { peerUserId, contact } of await this.listContacts(ALL_CONTACT_STATES, "fresh")) {
      listed.set(peerUserId, new Set(contact.doors_to_peer.map(d => d.door_id)));
    }
    const anyUnlisted = [...issued].some(([peer, ids]) =>
      ids.some(id => !(listed.get(peer)?.has(id) ?? false)),
    );
    if (!anyUnlisted) return { revoked: 0 };
    return this.deps.db.runInTransaction(async tx => {
      const byPeer = this.issuedByPeer(
        await tx.getAll<{ door_id: string; handed_to_user_id: string }>(ISSUED_HANDED_SQL, [
          this.deps.deviceId,
          this.deps.selfUserId,
          this.nowMin(),
        ]),
      );
      let revoked = 0;
      let deferred = 0;
      for (const [peerUserId, ids] of byPeer) {
        const contact = await readContact(tx, peerUserId);
        const listed = new Set(contact?.doors_to_peer.map(d => d.door_id) ?? []);
        const gone = ids.filter(id => !listed.has(id));
        if (gone.length === 0) continue;
        // A rotation's revoke waits behind its hand-over: this device sees
        // neither, so it waits as long as the record says the rotating device's revoke does.
        // MUTATION: not asked — a sibling revokes the doors it issued ahead of the hand-over.
        if (contact && revokeDeferred(contact, this.wordNow())) {
          deferred += gone.length;
          continue;
        }
        await this.queueRevokeDoors(tx, gone);
        revoked += gone.length;
      }
      if (revoked > 0) logger.info("doors.unlisted_issued_revoked", { revoked });
      if (deferred > 0) logger.info("doors.unlisted_issued_revoke_deferred", { deferred });
      return { revoked };
    });
  }

  /** The issued doors' rows, by the peer each was handed to. */
  private issuedByPeer(
    rows: ReadonlyArray<{ door_id: string; handed_to_user_id: string }>,
  ): Map<string, string[]> {
    const byPeer = new Map<string, string[]>();
    for (const r of rows) {
      const list = byPeer.get(r.handed_to_user_id);
      if (list) list.push(r.door_id);
      else byPeer.set(r.handed_to_user_id, [r.door_id]);
    }
    return byPeer;
  }

  /**
   * Close every door we handed `contact`'s peer, inside `tx`: `door.revoke`
   * with door ids only, at most 128 per op. The payload names no peer — it is
   * sent to the server as it stands, and "who the doors were handed to" is the
   * one thing the server must not learn. Returns the outbox ids.
   */
  queueRevokeHandedTo(
    tx: Tx,
    contact: ContactBody,
    opts: { afterOutboxId?: string; except?: readonly string[] } = {},
  ): Promise<string[]> {
    // `except`: a door left to run out (a cancel's reply door: its receiver reads our
    // roster through it when it judges the cancel).
    const kept = new Set(opts.except ?? []);
    return this.queueRevokeDoors(
      tx,
      contact.doors_to_peer.map(d => d.door_id).filter(id => !kept.has(id)),
      opts.afterOutboxId !== undefined ? { afterOutboxId: opts.afterOutboxId } : {},
    );
  }

  /**
   * `door.revoke` of `ids` (≤ 128 per op), their projection rows gone: `queueRevokeHandedTo`'s.
   * `deadlineMs`: the revoke waits for `afterOutboxId` no later than this (a rotation's,
   * `handOverThenRevokeAll`); absent, it waits for it however long (a close's).
   * The projection closes NOW whatever the wait: a deferred revoke whose rows stayed would be
   * queued again, unparented, by the next pass's `revokeUnlistedIssuedDoors`.
   * MUTATION: the projection left to the send — that pass revokes the doors at once.
   */
  private async queueRevokeDoors(
    tx: Tx,
    ids: readonly string[],
    opts: { afterOutboxId?: string; deadlineMs?: number } = {},
  ): Promise<string[]> {
    if (opts.deadlineMs !== undefined && opts.afterOutboxId === undefined) {
      throw new Error("queueRevokeDoors: a deadline with nothing to wait for");
    }
    await projectClosedDoors(tx, ids);
    const out: string[] = [];
    for (let i = 0; i < ids.length; i += DOOR_IDS_PER_CALL) {
      const batch = ids.slice(i, i + DOOR_IDS_PER_CALL);
      const { outbox_id } = await this.deps.outbox.enqueue(tx, {
        op: DOOR_REVOKE_OP,
        idempotency_key: newEventId(),
        // AFTER the close, never WITH it:
        // the revoke waits for the close to settle — sent, or refused for good
        // — and does not take its fate. As a child (`parent_outbox_id`) a close
        // refused for good (no contact door left, the routine case once the
        // peer revoked first) closed the revoke PARENT_FAILED, and the doors
        // handed to the peer stayed open until they expired.
        ...(opts.afterOutboxId ? { parent_ids: [opts.afterOutboxId] } : {}),
        ...(opts.deadlineMs !== undefined
          ? { parent_deadline_at: new Date(opts.deadlineMs).toISOString() }
          : {}),
        payload: { door_ids: batch },
      });
      out.push(outbox_id);
    }
    return out;
  }

  // ---------------- presence flags

  /**
   * Whether our presence shows through the doors handed to this contact. Online status and
   * last seen are ONE value for the whole account: Ghost Trail on, they show to no contact;
   * off, to every contact. A Ghost Trail exception (a contact's own, or a private group's
   * this account exempted) lifts read receipts, mentions and the member list for that
   * conversation, never presence.
   */
  // `contact` stays in the signature: every caller asks per contact, and the answer is the
  // same for all of them.
  async showsPresenceTo(tx: Tx, _contact: ContactBody): Promise<boolean> {
    // MUTATION: `_contact.exempt.ghost_trail` let through — an exempted contact sees us online
    //   and our last seen under Ghost Trail.
    return !(await this.deps.ghostTrailOn(tx));
  }

  /** Queue the presence flags of `doors` (≤ 128 ids per list per op), door ids only. */
  async queuePresenceFlagsFor(
    tx: Tx,
    doors: Array<{ doorId: string; show: boolean }>,
  ): Promise<void> {
    const show = doors.filter(d => d.show).map(d => d.doorId);
    const hide = doors.filter(d => !d.show).map(d => d.doorId);
    for (let i = 0; i < Math.max(show.length, hide.length); i += DOOR_IDS_PER_CALL) {
      await this.deps.outbox.enqueue(tx, {
        op: DOOR_PRESENCE_FLAGS_OP,
        idempotency_key: newEventId(),
        payload: {
          show: show.slice(i, i + DOOR_IDS_PER_CALL),
          hide: hide.slice(i, i + DOOR_IDS_PER_CALL),
        },
      });
    }
  }

  /**
   * Every door we handed, flagged as Ghost Trail says NOW: on → hidden, off → shown. Run on a
   * Ghost Trail toggle, and once after an update while Ghost Trail is on (`onlyWhileHidden`:
   * Ghost Trail off, nothing is queued and `null` is returned). An exception changes no flag.
   * The server answers `hidden` for every door while Ghost Trail is on, whatever its flag.
   */
  async syncPresenceFlags(
    opts: { onlyWhileHidden?: boolean } = {},
  ): Promise<{ shown: number; hidden: number } | null> {
    return this.deps.db.runInTransaction(async tx => {
      // MUTATION: the check dropped — the pass after an update queues a show for every door.
      if (opts.onlyWhileHidden && !(await this.deps.ghostTrailOn(tx))) return null;
      const doors: Array<{ doorId: string; show: boolean }> = [];
      for (const { contact } of await this.listContacts(PRESENCE_FLAGGED_STATES, tx)) {
        const show = await this.showsPresenceTo(tx, contact);
        for (const d of contact.doors_to_peer) doors.push({ doorId: d.door_id, show });
      }
      await this.queuePresenceFlagsFor(tx, doors);
      return { shown: doors.filter(d => d.show).length, hidden: doors.filter(d => !d.show).length };
    });
  }

  // ---------------- ring flags

  /**
   * Queue the ring flags of `doors` (≤ 128 ids per list per op), door ids only: a call block
   * silences the doors handed to that person, an unblock lets them ring again. The payload names
   * no peer, as a presence flag's does not.
   */
  async queueRingFlagsFor(
    tx: Tx,
    doors: ReadonlyArray<{ doorId: string; rings: boolean }>,
    opts: { parentOutboxId?: string } = {},
  ): Promise<string | undefined> {
    return queueRingFlags(tx, this.deps.outbox, doors, opts);
  }

  // ---------------- the friend QR

  /**
   * Mint a friend QR's door: its own kind, one at a time, recorded in this
   * device's pool with its secret and its 24-hour validity. The QR shows the
   * door and the secret; nothing else of it leaves this device.
   */
  async mintQrDoor(): Promise<QrDoor> {
    // Before the mint: an unmeasured clock spends no code and revokes nothing.
    // MUTATION: judged on the device clock — a phone clock off refuses or keeps a code wrongly.
    if (!this.deps.serverTimeMeasured()) throw new QrServerTimeUnknownError();
    const res = await this.deps.rpc.invoke<{ doors?: unknown }>("door.mint", {
      kind: "qr",
      count: 1,
    });
    const [door] = this.readMinted(res, 1);
    const serverMin = this.serverMin();
    if (door.expires_min > serverMin + QR_LIFE_MIN + 1) {
      // MUTATION: kept — a code that lives a day on a server this build was not written for.
      await this.deps.db.runInTransaction(async tx => {
        await projectMintedDoors(tx, [door], "qr", this.deps.deviceId);
        await projectClosedDoors(tx, [door.door_id]);
        await this.deps.outbox.enqueue(tx, {
          op: DOOR_REVOKE_OP,
          idempotency_key: newEventId(),
          payload: { door_ids: [door.door_id] },
        });
      });
      throw new QrDoorLifeMismatchError(door.expires_min - serverMin);
    }
    const qr: QrDoor = {
      ...door,
      kind: "qr",
      secret: toHex(randomBytes(16)),
      // The server's word on the code's end, never this device's clock plus a constant.
      // MUTATION: the device clock plus a life — a phone clock off shows dead codes or kills live ones.
      valid_until_min: door.expires_min,
    };
    await this.deps.db.runInTransaction(async tx => {
      let pool = await readPoolBody(tx, this.deps.deviceId);
      // At most QR_MAX_HELD codes at once: the oldest past it goes first, so the pool record
      // keeps its size (a run-out code kept for a late read goes before a live one).
      const over = pool.qr.length + 1 - QR_MAX_HELD;
      if (over > 0) {
        const oldest = [...pool.qr]
          .sort((a, b) => a.valid_until_min - b.valid_until_min)
          .slice(0, over)
          .map(q => q.door_id);
        await this.closeQrDoors(tx, pool, oldest);
        pool = await readPoolBody(tx, this.deps.deviceId);
      }
      await this.deps.records.put(
        "door-pool",
        this.deps.deviceId,
        { doors: pool.doors, qr: [...pool.qr, qr] },
        tx,
      );
      await projectMintedDoors(tx, [door], "qr", this.deps.deviceId);
    });
    return qr;
  }

  /**
   * The QR whose secret a request carries, taken inside the applying transaction: one-shot — it
   * leaves the pool (and its door is revoked if still live) in the same commit. It counts when the
   * server took the deposit while the code was live (`depositedMin`, the server's own stamp on
   * it), however late this phone reads it: a scan in time, read with the phone in a pocket, still
   * makes friends. Null when no QR of THIS device has that secret, or the deposit came after its
   * end (another device of ours showed it, it was used, ended by the person, or dropped).
   */
  async takeQrBySecret(tx: Tx, secret: string, depositedMin: number): Promise<QrDoor | null> {
    const pool = await readPoolBody(tx, this.deps.deviceId);
    // MUTATION: judged by the clock at apply — a scan in time read late is a request card.
    const hit = pool.qr.find(q => q.secret === secret && q.valid_until_min > depositedMin);
    if (!hit) return null;
    await this.closeQrDoors(tx, pool, [hit.door_id]);
    return hit;
  }

  /**
   * The relation a friend QR of ours made, once its scan was accepted here: the peer and the
   * conversation, or null while none of `doorIds` (the codes a screen showed) is used.
   * Read through the write connection: the caller asks right after `contacts_changed`, and the
   * read connection may still answer from before that commit.
   */
  async qrUse(
    doorIds: readonly string[],
  ): Promise<{ peerUserId: string; conversationId: string; doorId: string } | null> {
    const held = await this.deps.db.runInTransaction(tx => this.listContacts(["active"], tx));
    const hit = held.find(
      h => h.contact.via_qr !== undefined && doorIds.includes(h.contact.via_qr),
    );
    return hit && hit.contact.via_qr !== undefined
      ? {
          peerUserId: hit.peerUserId,
          conversationId: hit.contact.conversation_id,
          doorId: hit.contact.via_qr,
        }
      : null;
  }

  /**
   * The conversations of requests this phone made by scanning a friend QR and
   * the showing phone has not accepted yet. The requests lists leave them
   * out: the scan is the whole ask, it is accepted at once, and showing it as a
   * "sent request" would tell a person who just made a friend that they asked
   * for one. Through the write connection, as `qrUse`: it is asked on the emit
   * of the commit that laid the record.
   */
  async scannedRequests(): Promise<Set<string>> {
    const held = await this.deps.db.runInTransaction(tx =>
      this.listContacts(["requested_out"], tx),
    );
    return new Set(
      held.filter(h => h.contact.scanned_qr !== undefined).map(h => h.contact.conversation_id),
    );
  }

  /**
   * The friend QR `doorId` while it can still be used: in this device's pool and not yet run out
   * on the server's clock. Null once it was used, withdrawn or ran out (another device's code is
   * never here). What a QR screen asks before it shows a code again after a reload.
   */
  async heldQr(doorId: string): Promise<QrDoor | null> {
    const pool = await this.deps.db.runInTransaction(tx => readPoolBody(tx, this.deps.deviceId));
    // MUTATION: the device clock — a phone ahead hides live codes, one behind shows dead ones.
    const serverMin = this.serverMin();
    return pool.qr.find(q => q.door_id === doorId && q.valid_until_min > serverMin) ?? null;
  }

  /**
   * The screen showing these codes ended them (left, or a new code asked for): out of the pool at
   * once, a later request through them is an ordinary one. A door still live is revoked; one that
   * ran out the server ended itself.
   */
  async withdrawQr(doorIds: string | readonly string[]): Promise<void> {
    const ids = typeof doorIds === "string" ? [doorIds] : [...doorIds];
    await this.deps.db.runInTransaction(async tx => {
      const pool = await readPoolBody(tx, this.deps.deviceId);
      const held = ids.filter(id => pool.qr.some(q => q.door_id === id));
      if (held.length > 0) await this.closeQrDoors(tx, pool, held);
    });
  }

  /**
   * Every QR kept past its end for `QR_KEPT_AFTER_END_MIN`, out of the pool (run with the pool
   * pass). No `door.revoke`: the server ended the door itself, and a revoke would tell it this
   * phone was awake then.
   */
  async expireQrDoors(): Promise<{ expired: number }> {
    return this.deps.db.runInTransaction(async tx => {
      const pool = await readPoolBody(tx, this.deps.deviceId);
      const dead = qrDoorsDead(pool.qr, this.serverMin());
      if (dead.length > 0) await this.closeQrDoors(tx, pool, dead);
      return { expired: dead.length };
    });
  }

  /**
   * `doorIds` out of the pool, projected closed; a `door.revoke` for those still live on the
   * server's clock alone.
   */
  private async closeQrDoors(
    tx: Tx,
    pool: { doors: PoolDoor[]; qr: QrDoor[] },
    doorIds: string[],
  ): Promise<void> {
    await this.deps.records.put(
      "door-pool",
      this.deps.deviceId,
      { doors: pool.doors, qr: pool.qr.filter(q => !doorIds.includes(q.door_id)) },
      tx,
    );
    await projectClosedDoors(tx, doorIds);
    const serverMin = this.serverMin();
    // MUTATION: a run-out code revoked too — one more call to the server, timed to this phone.
    const live = pool.qr
      .filter(q => doorIds.includes(q.door_id) && q.valid_until_min > serverMin)
      .map(q => q.door_id);
    if (live.length === 0) return;
    await this.deps.outbox.enqueue(tx, {
      op: DOOR_REVOKE_OP,
      idempotency_key: newEventId(),
      payload: { door_ids: live },
    });
  }

  // ---------------- the primary's own state: intro door, own doors, call grant key

  /**
   * The intro door: the primary mints one every epoch (the old one keeps
   * working until it expires), records it in `intro:self`, and has the private
   * directory republished so a stranger's lookup finds the new one.
   */
  async rotateIntroIfDue(facts?: DoorPassFacts): Promise<"current" | "rotated" | "not-primary"> {
    // Any other device whose records are current keeps it once the held one has
    // `STAND_IN_DOOR_MARGIN_MS` or less left: a primary left closed never leaves the account
    // without an intro door. "not-primary" means "not due here".
    // MUTATION: the primary alone — a primary closed past the door's life makes the account
    //   unreachable to every contact that lost its doors.
    const { primary, recordsCurrent, ownDeviceIds } = facts ?? (await this.readPassFacts());
    if (!primary && !recordsCurrent) {
      sayDutyLeft("intro-door", "records-not-current");
      return "not-primary";
    }
    // Fresh: a rotation that just committed must be seen, or the next pass mints and
    // republishes a second intro door.
    const raw = await this.introDoorRaw(this.freshReader);
    // An intro door minted by a device the own roster no longer lists (a full recovery's old
    // device, its record restored) is dead with it: minted again and republished.
    // MUTATION: the issuer not judged — the directory keeps naming a dead door after a recovery.
    const held = raw ? liveOwnDoors([raw], ownDeviceIds)[0] : undefined;
    const epochMin = this.deps.timing.doorEpochMs / 60_000;
    // An intro door is minted with the full TTL; it is due once an epoch of it is spent.
    if (primary && held && held.expires_min - this.nowMin() > INTRO_TTL_MIN - epochMin) {
      return "current";
    }
    // MUTATION: the primary's threshold here — a sibling mints a second intro door every epoch.
    if (!primary && held && (held.expires_min - this.nowMin()) * 60_000 > STAND_IN_DOOR_MARGIN_MS) {
      sayDutyLeft("intro-door", "not-primary");
      return "not-primary";
    }
    const res = await this.deps.rpc.invoke<{ doors?: unknown }>("door.mint", {
      kind: "intro",
      count: 1,
    });
    const [door] = this.readMinted(res, 1);
    await this.deps.db.runInTransaction(async tx => {
      await this.deps.records.put(
        "intro",
        "self",
        { ...door, issued_by_device: this.deps.deviceId },
        tx,
      );
      await projectMintedDoors(tx, [door], "intro", this.deps.deviceId);
    });
    await this.deps.republishDirectory();
    logger.info("doors.intro_rotated", {});
    return "rotated";
  }

  private async introDoorRaw(via: RecordReader): Promise<OwnIntroDoor | null> {
    const raw = await readRecordBody(via, "intro", "self");
    if (raw === null) return null;
    if (!isHandedDoor(raw)) throw new ContactRecordMalformedError("intro", "self", "door");
    return raw as OwnIntroDoor;
  }

  /**
   * Own doors, the primary's: kept at two open doors into our own
   * mailboxes, taken from the primary's pool, so every own device can deposit
   * own copies on an anonymous socket.
   */
  async ensureOwnDoors(facts?: DoorPassFacts): Promise<"current" | "added" | "not-primary"> {
    // Any other device whose records are current keeps them once no own door has more than
    // `STAND_IN_DOOR_MARGIN_MS` left: own copies (read positions, a call's answer) never wait
    // for a primary left closed. "not-primary" means "not due here".
    const { primary, recordsCurrent, ownDeviceIds } = facts ?? (await this.readPassFacts());
    if (!primary && !recordsCurrent) {
      sayDutyLeft("own-doors", "records-not-current");
      return "not-primary";
    }
    // Fresh: an own door laid just now must be seen, or a second one is taken from the pool.
    const listed = liveOwnDoors(
      await readPool(this.freshReader, "own-doors", "self"),
      ownDeviceIds,
    );
    const nowMin = this.nowMin();
    if (!primary) {
      if (listed.some(d => (d.expires_min - nowMin) * 60_000 > STAND_IN_DOOR_MARGIN_MS)) {
        sayDutyLeft("own-doors", "not-primary");
        return "not-primary";
      }
    } else if (listed.some(d => d.expires_min - nowMin > this.deps.timing.doorEpochMs / 60_000)) {
      // The transaction's own test, from the read above: nothing to take, so no pool fill and
      // no transaction that would find the same.
      // MUTATION: decided only in the transaction — every pass fills the pool and opens one.
      return "current";
    }
    await this.ensurePool();
    return this.deps.db.runInTransaction(async tx => {
      // Only the doors of a device the current own roster lists count, and only they are kept:
      // after a full recovery the restored record's doors are the old device's (`liveOwnDoors`).
      // MUTATION: dead-issuer doors kept — "current" while the old device's door has life left,
      //   and every own copy waits on it.
      const all = await readPool(tx, "own-doors", "self");
      const held = liveOwnDoors(all, await this.deps.ownDeviceIds(tx));
      const nowMin = this.nowMin();
      const epochMin = this.deps.timing.doorEpochMs / 60_000;
      // Fresh enough: an own door with more than an epoch of life left.
      const fresh = held.filter(d => d.expires_min - nowMin > epochMin);
      if (fresh.length >= 1) return "current" as const;
      const [taken] = await this.takeFromPool(tx, 1);
      const door: PoolDoor = { ...taken, issued_by_device: this.deps.deviceId };
      const alive = held
        .filter(d => d.expires_min > nowMin)
        .sort((a, b) => b.expires_min - a.expires_min);
      // The newest open one is kept beside the new one, so a device mid-deposit
      // is never left without a door; a contact never sees these ids.
      // The closed ones stay as tombstones until they expire, so no merge reopens them.
      const nowAll = this.nowMin();
      const tombstones = all.filter(d => d.closed_at !== undefined && d.expires_min > nowAll);
      const doors = [door, ...alive.slice(0, DOORS_KEPT_PER_PEER - 1), ...tombstones];
      await this.deps.records.put("own-doors", "self", { doors }, tx);
      // What waited for an own door (an own copy) goes now.
      emitDoorsChanged(tx, this.deps.selfUserId);
      // Taking it from the pool took it out of the pool record.
      await projectHandedDoor(tx, door.door_id, this.deps.selfUserId);
      // An own door carries the ring's end between this account's devices (`call.taken`,
      // stored with `r` phase end under the own ring key), and the server
      // takes an end only through a raised door. Only this account's devices
      // hold it. MUTATION: left silent — an answer on one device never stops its siblings.
      await this.queueRingFlagsFor(tx, [{ doorId: door.door_id, rings: true }]);
      return "added" as const;
    });
  }
}
