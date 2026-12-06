/**
 * What the group log asks of the rest of the app,
 * as ports the composition root fills: the roster chain, this device's signing key, the
 * owner roots this device holds, the account's rejoin key, and the pair doors and deposits of the
 * delivery plane (`DoorKeeper`, the DM-class deposit of `grp.control`). The group-log modules import no
 * implementation of any of them; the specs and the fuzz world fill them in memory.
 */

import type { Tx } from "@/infrastructure/db";
import type { GlogHybridKey, GlogSigningKey } from "@/data/crypto/core";
import type { GlogHybridPublic } from "@/data/crypto/v2/glogWire";
import type { KeysClaim, RosterHead } from "@/data/crypto/v2/glogState";
import type { BoxDoor } from "@/data/crypto/v2/glogMember";
import type { StoredMemberKeys } from "./GroupLogStore";

// ── the roster chain ─────────────────────────────────────────────────

/** What a verified roster says: the facts the log's rules judge by. */
export interface VerifiedRoster {
  /** The newest roster head the carried links reach. */
  head: RosterHead;
  /** `recovery_pub` of the account, fixed for its life (`rosterChain.ts`); null without words. */
  recoveryPub: Uint8Array | null;
  /** The devices the head lists. */
  deviceIds: string[];
  /** Some link from the recorded head on removes a device (a revocation). */
  shrank: boolean;
}

export type RosterVerdict = ({ ok: true } & VerifiedRoster) | { ok: false; reason: string };

/**
 * The roster half of a keys claim, a rejoin request or an owner offer: the carried
 * links walked by `rosterChain` from the head the log records for the account (the head
 * link included), under its pinned `I_acct`; and, when asked, the claim's `sig_Idev` by a
 * device the walked roster lists, with the device's full credential.
 */
export interface KeysClaimRosterVerifier {
  verify(
    claim: KeysClaim,
    ctx: {
      accountPublicKey: Uint8Array;
      /**
       * The head the links must start from: the member's recorded keys' head, or for an
       * accept the head its invite recorded (Rev. 25 #4); null walks from genesis.
       */
      previousHead: RosterHead | null;
      requireDevice: boolean;
    },
  ): RosterVerdict;
  verifyRoster(input: {
    accountId: string;
    accountPublicKey: Uint8Array;
    rosterLinks: Uint8Array[];
    rosterHead: RosterHead;
    previous: RosterHead | null;
  }): RosterVerdict;
}

// ── this account and device ─────────────────────────────────────────────────

/** This account's own roster (the roster chain is not this module's). */
export interface OwnRosterSource {
  head(): RosterHead;
  /** The links from `head` (that link included) to the current head; from genesis when null. */
  linksSince(head: RosterHead | null): Uint8Array[];
  /** The devices the current head lists, sorted. */
  deviceIds(): string[];
  /** This device decides the account's periodic duties (`isPrimary()`, as `renewDue` does). */
  isPrimary(): boolean;
}

/** This device's `I_dev`: a keys claim's and a slot's device signature. */
export interface DeviceSigner {
  deviceId: string;
  /** The device's full credential, as the roster's hash names it. */
  credential(): Uint8Array;
  sign(message: Uint8Array): Uint8Array;
}

/**
 * Why the account's `group-keys` record cannot go into a claim, each its own fact:
 *
 * - `GROUP_KEYS_RECORD_UNVERIFIED`: its `rejoin_sig` does not verify under the `recovery_pub`
 *   this device's verified own roster commits to (or the record is not self-consistent). Every
 *   reader of a claim carrying it would refuse it (`GROUP_REJOIN_KEY_MISMATCH`).
 * - `GROUP_KEYS_RECORD_UNCHECKED`: there is a record, and no verified own roster yet to judge
 *   it by (a new account before its genesis landed).
 * - `GROUP_KEYS_RECORD_UNREAD`: the record has not been read yet on this stack.
 */
export type GroupKeysUnusable =
  | "GROUP_KEYS_RECORD_UNVERIFIED"
  | "GROUP_KEYS_RECORD_UNCHECKED"
  | "GROUP_KEYS_RECORD_UNREAD";

/**
 * The rejoin key a keys claim records: none (an account without a record: no words, or made
 * before the group log), the verified one, or a record that cannot be used, by name.
 */
export type RejoinKeyAnswer =
  | { kind: "none" }
  | { kind: "held"; rejoin: { pub: GlogHybridPublic; sig: Uint8Array } }
  | { kind: "unusable"; reason: GroupKeysUnusable };

/** The account's rejoin key, recorded with its `Sign_R` while `R` was open. */
export interface RejoinKeySource {
  current(): RejoinKeyAnswer;
}

/** A claim of this account was not built: its `group-keys` record cannot be used. */
export class GroupKeysRecordUnusableError extends Error {
  constructor(readonly reason: GroupKeysUnusable) {
    super(`${reason}: the account's group-keys record cannot go into a keys claim`);
    this.name = "GroupKeysRecordUnusableError";
  }
}

/**
 * The `rejoin` field of a claim this account builds: the verified key, null without a record,
 * and never a record a reader would refuse — that is thrown by name.
 */
export function rejoinForClaim(
  source: RejoinKeySource | undefined,
): { pub: GlogHybridPublic; sig: Uint8Array } | null {
  if (!source) return null;
  const a = source.current();
  if (a.kind === "held") return a.rejoin;
  if (a.kind === "none") return null;
  throw new GroupKeysRecordUnusableError(a.reason);
}

// ── the owner key ───────────────────────────────────────────

export interface OwnerKeys {
  sign: GlogSigningKey;
  kem: GlogHybridKey;
}

/**
 * The owner keys of a log, derived from an owner root this device holds (every
 * owner key comes from a random root held on the owner's devices, never from the words).
 * The caller zeroes what it is handed when it is done with it.
 */
export interface OwnerKeySource {
  /** The keys of `logId` whose signing public is `ownerPub`; null when no held root derives it. */
  keysFor(
    conversationId: string,
    logId: Uint8Array,
    ownerPub: Uint8Array,
    tx: Tx,
  ): Promise<OwnerKeys | null>;
}

// ── pair doors and deposits ────────────────────────────────────────

/** What `door.keys` through a peer's door proved. */
export interface PeerDoorProof {
  accountPublicKey: Uint8Array;
  rosterHead: RosterHead;
  recoveryPub: Uint8Array | null;
  /** Each listed device's signing key: what a slot's `sig_Idev` is checked under. */
  devices: Map<string, Uint8Array>;
}

/** A door handed for a box, an invitation or a rejoin request, or why none was. */
export type HandedDoor = { door: BoxDoor } | { refused: "GROUP_PEER_BLOCKED" | "DOOR_POOL_EMPTY" };

/** The DM-class group control events the log adds. */
export type GroupLogControlType =
  | "glog.invite"
  | "glog.notice"
  | "glog.slot"
  | "group.secret"
  | "group.secret-want"
  | "group.rejoin-request"
  | "group.rejoin-ask"
  | "group.leave-request";

export interface GroupPeerPort {
  /** A live door the peer handed this account: this account can deposit to the peer. */
  hasLiveDoorFrom(peer: string, tx: Tx): Promise<boolean>;
  /**
   * The devices this account's current verified own roster lists, through `tx` (null: none held):
   * read ONCE per reach and handed to every member's `roads`.
   */
  ownStandingDevices(tx: Tx): Promise<ReadonlySet<string> | null>;
  /**
   * Both roads of the pair, from ONE read of its record: `from`, a live door the peer handed
   * this account (`hasLiveDoorFrom`); `to`, a live door of ours the peer has NAMED as held (`statedDoors`, judged against `own`, the reach's `ownStandingDevices`) — a door on
   * record it never named may never have reached it; `handing`, a hand-over of this generation
   * younger than `HANDOVER_SPARES_BOX_MS` is on the record (it carries its own door
   * and, uncovered, its proof, so no box need be minted beside it). What the box rule judges a
   * co-member by.
   */
  roads(
    peer: string,
    tx: Tx,
    own: ReadonlySet<string> | null,
  ): Promise<{ from: boolean; to: boolean; handing: boolean }>;
  /**
   * The door `doorId` this account handed the peer is still live: on the pair's record, not
   * expired, the record not closed. A box carries one door; whoever revoked it (a revocation's
   * re-hand, a door rotation, the removal cut, a DM's close, a block) took it off the record, so a
   * box whose door this answers false is a box no door stands behind.
   */
  handedDoorLive(peer: string, doorId: string, tx: Tx): Promise<boolean>;
  /**
   * A door of this account handed to `peer` for a box, recorded on the peer's contact
   * with this group in `via_groups` ("recorded on the pair's contact record
   * like any door handed over"); or why none was handed, by name: the pair is blocked
   * (`GROUP_PEER_BLOCKED`) or the pool holds none (`DOOR_POOL_EMPTY`, it refills on
   * the door pass and the caller's work waits for it).
   */
  handDoorFor(tx: Tx, peer: string, conversationId: string): Promise<HandedDoor>;
  /** `door.keys` through `door` (or, null, through the live door the peer handed this account). */
  proveDoor(door: BoxDoor | null, peer: string): Promise<PeerDoorProof>;
  /** A proved door from the peer, held as the pair's door, the group in `via_groups`. */
  adoptDoorFrom(tx: Tx, peer: string, conversationId: string, door: BoxDoor): Promise<void>;
  /** Blocked either way (`blockPerson.ts`). */
  isBlocked(peer: string, tx: Tx): Promise<boolean>;
  /**
   * The removal cut: this group leaves the peer's `via_groups`; only if no relation remains,
   * the doors handed to it are revoked after U(0, 6 h), and its door to this account is
   * kept until `afterOutboxId` (the removal notice) settles or the door expires.
   */
  removalCut(
    tx: Tx,
    conversationId: string,
    peer: string,
    afterOutboxId: string | null,
  ): Promise<void>;
  /**
   * A device revocation, once per roster head of the peer (a pair sharing several groups reads
   * the revocation once per group): close the peer's doors whose issuing device the new roster no
   * longer lists, revoke every door handed to the peer, and hand a fresh one over a door still
   * open, or leave it to a box (`GroupLogReach.writeBoxes`).
   */
  rehandAfterRevocation(
    tx: Tx,
    peer: string,
    roster: { version: number; deviceIds: readonly string[] },
  ): Promise<void>;
  /** A pairwise group control to the peer's account, after `delayMs` (jittered). */
  sendControl(
    tx: Tx,
    peer: string,
    type: GroupLogControlType,
    body: Record<string, unknown>,
    opts: { conversationId: string; delayMs: number },
  ): Promise<string>;
  /**
   * A group control to this account's other devices by own-door deposit;
   * with `toDevice`, to that one device of the account alone (the hand-over to a new own
   * device).
   */
  sendToOwnDevices(
    tx: Tx,
    type: GroupLogControlType,
    body: Record<string, unknown>,
    opts: { conversationId: string; toDevice?: string },
  ): Promise<void>;
}
