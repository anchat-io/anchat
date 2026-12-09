/**
 * ACCOUNT RECORDS: the account's own state, sealed to its own devices.
 *
 * Mutes, chat pins, folders, filings, backgrounds, person blocks, contacts and the
 * door bookkeeping used to be rows the server could read, each naming the account
 * and, for most, a conversation or another account. They are now one object per
 * thing, which the server stores and cannot open:
 *
 *   R_rec     = HKDF-SHA-256(ikm = the account seed, salt = "", info = "anchat-account-records-v1", 32)
 *   K_rec(e)  = HKDF-SHA-256(R_rec, salt = "", canonicalBytes(["anchat-account-records-v1", user_id, e]), 32)
 *   K_rid(e)  = HKDF-SHA-256(R_rec, salt = "", canonicalBytes(["anchat-account-record-id-v1", user_id, e]), 32)
 *   record_id = hex(HMAC-SHA-256(K_rid(e), canonicalBytes([kind, key]))[0..16])
 *
 *   plain = canonicalBytes(["anchat-account-record-v1", suite, user_id, record_id, e, kind, key, set_at, body])
 *   blob  = u8 1 ‖ u8 suite ‖ u32be e ‖ nonce(24) ‖ secretbox(K_rec(e), nonce, Padmé-content(plain))
 *
 * THE ROOT IS THE SEED'S, not a random one. Every device of an account holds the seed
 * (SeedStorage), so every device derives
 * the same root and a full recovery with no device left reads every record back: mutes,
 * pins, folders, backgrounds, blocks and contacts survive. A seed compromise already
 * exposes the account, so deriving from it adds no exposure. The info string is the
 * same label the record key's frame opens with; the two inputs differ (raw bytes against a
 * length-framed list, and the seed against the root), so they never collide.
 *
 * ONE EPOCH. A seed does not rotate, so neither does the root: the epoch stays in the
 * format (the header, the plaintext and both derivations carry it, so a later root can
 * be introduced without a new format) and this build reads and writes epoch 1 only. Any
 * other epoch is refused by name (`record-bound-mismatch`), never tried.
 *
 * WHAT IS BOUND. The suite, the account, the record id, the epoch, the kind and the key are
 * inside the sealed bytes, and the reader compares each with what the row and its own
 * expectation say: a gateway that serves one account's record as another's, one record as
 * another, or a record under the wrong id fails that comparison, never a decryption. The id
 * is recomputed from the sealed (kind, key), so a box sealed for one thing cannot be filed
 * under another's id. The version is NOT bound: it is the server's compare-and-set counter,
 * and the same sealed bytes are correct at any version.
 *
 * WHAT THE SERVER LEARNS: that the account wrote some record at some minute, how many it
 * has, and each one's size to a Padmé class (stated).
 */

import { canonicalBytes, parseCanonical } from "./canonical";
import { CURRENT_SUITE, requireKnownSuite } from "./cipherSuite";
import { padPlaintext, unpadPlaintext } from "./padding";
import {
  hkdfSha256,
  hmacSha256,
  randomBytes,
  secretboxOpenOrNull,
  secretboxSeal,
} from "@/data/crypto/core";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";

/** The info of the root's derivation from the seed. Protocol, not configuration. */
export const LABEL_RECORDS_ROOT = "anchat-account-records-v1";
/** The first frame of the record key's info. */
export const LABEL_RECORD_KEY = "anchat-account-records-v1";
/** The first frame of the record-id key's info. */
export const LABEL_RECORD_ID_KEY = "anchat-account-record-id-v1";
/** The first frame of every sealed record. */
export const LABEL_RECORD = "anchat-account-record-v1";

/** The one epoch this build reads and writes (see the header: the seed does not rotate). */
export const RECORDS_EPOCH = 1;
/** The first byte of a blob: the format. */
export const RECORD_FORMAT = 1;

export const RECORDS_ROOT_BYTES = 32;
const KEY_BYTES = 32;
const NONCE_BYTES = 24;
const HEADER_BYTES = 1 + 1 + 4;
const MAC_BYTES = 16;
/** 16 bytes of HMAC, as 32 lowercase hex characters. */
export const RECORD_ID_PATTERN = /^[0-9a-f]{32}$/;
/**
 * The server's bound on a blob as a request carries it (`VALIDATION_FAILED
 * blob_size`, `oh.AccountRecordBlobMax`): 32 KiB, so a device's door pool fits
 * (a batch of 32 doors).
 */
export const MAX_RECORD_BLOB_BASE64 = 32768;

export const RECORD_KINDS = [
  "contact",
  "mute",
  "conv-pin",
  "folder",
  "folder-item",
  "background",
  "block",
  "door-pool",
  "own-doors",
  "intro",
  "directory-secret",
  // What a private group used to keep for this
  // account on the server, per conversation, now the account's own sealed record.
  "group-seen",
  "group-block",
  "group-exempt",
  // The publics `R` derives for the group log (index and rejoin keys) and their
  // signatures, made while `R` was open, so a device approved later has them without the words.
  "group-keys",
  // A person's calls blocked (the doors handed to them stop ringing, `door.ring-flags`),
  // and the account's "don't accept calls" (`mailbox.rings-off`). The server holds only the flags.
  "call-block",
  "calls-off",
  // The profile-root escrow key's public halves and `R`'s
  // certificate over them, made while `R` was open, so every device seals the escrow without the
  // words.
  "profile-escrow-key",
  // The notices this account has seen (AnChat's own, and the derived ones),
  // so a notice seen on one device is seen on every device of the account, a linked one included. The server holds the box and learns no notice from it.
  "notices-seen",
  // The notices this account deleted and the ones whose Chats banner it closed, so a delete or a close on one device is one on every device of the account.
  // A kind of its own beside `notices-seen`: that body's validator refuses an unknown field, so
  // extending it would make an older build unable to open, and so to put, its seen marks.
  "notices-closed",
  // The received requests the Chats row was closed over:
  // the requests row's close follows the account too.
  "requests-closed",
] as const;
export type RecordKind = (typeof RECORD_KINDS)[number];

export const isRecordKind = (v: unknown): v is RecordKind =>
  typeof v === "string" && (RECORD_KINDS as readonly string[]).includes(v);

// -----------------------------------------------------------------------------
// Bodies
// -----------------------------------------------------------------------------

/**
 * `co_member`: no DM, but a private group's co-member this account reaches through pair doors.
 * Its `conversation_id` is the synthetic `co-member:<peer>` (no conversation).
 */
/** The `conversation_id` a co-member's record carries: it names no conversation. */
export const coMemberConversationId = (peerUserId: string): string => `co-member:${peerUserId}`;
export const isCoMemberConversationId = (id: string): boolean => id.startsWith("co-member:");

export type ContactState = "requested_out" | "requested_in" | "active" | "co_member" | "closed";

/** A door a co-member's introduction named, waiting for its owner to be proved. */
export interface IntroPending {
  conversation_id: string;
  door: HeldDoorToken;
  issuer_device: string;
  /** The member that relayed it (the return leg goes back through it). */
  relayed_by: string;
  /** True: this door answers one of ours; nothing is sent back for it. */
  reply: boolean;
  at: number;
}

export interface DoorFromPeer {
  door_id: string;
  token: string;
  expires_min: number;
  issuer_device: string;
  closed_at?: number;
  /**
   * ms: when this account first received the door: the newest door
   * received is the one asked first and the one a hand-over names as held. The merge keeps the
   * earlier. Absent: received before the field (ranked last, by expiry).
   */
  received_at?: number;
  /**
   * A version of the peer's verified roster that listed `issuer_device`: the one the
   * merging device held when the hand-over carrying the door opened. Only a held roster at least
   * this new is read as proof the device was removed. The merge keeps the lower.
   */
  listed_in?: number;
}
/**
 * A door this account handed the peer. It holds the token: the door's only
 * record once it is handed (a pool holds unhanded doors alone), and what a
 * request or a QR handshake names as its reply door. Sealed to the account's
 * own devices, as the pool is.
 */
export interface DoorToPeer {
  door_id: string;
  token: string;
  expires_min: number;
  issued_by_device: string;
  handed_at: number;
  /**
   * The contact's `to_gen` when this door was handed: a revocation of
   * every handed door raises `to_gen`, and the merge drops an entry of an older generation, so a
   * sibling's copy cannot bring a revoked door back. Absent: generation 0.
   */
  gen?: number;
  /**
   * The hand-over that carried it was sealed with its own roster proof, or through a stranger's
   * door as a first contact (6e U1): the peer can open it holding no door of ours.
   * Set at the seal; the merge keeps it if either copy has it.
   */
  proofed?: boolean;
  /** The hand-over that carried it was sealed plain. Merged like `proofed`. */
  plain?: boolean;
  /**
   * Handed by a hand-over row: with neither `proofed` nor `plain`, that row is not
   * sealed yet. Merged like `proofed`: every flag of an entry only ever turns on.
   */
  queued?: boolean;
  /**
   * Its hand-over row was parked, out of attempts: it no longer holds the contact's
   * next hand-over. Merged like `proofed`.
   */
  parked?: boolean;
  /**
   * Handed in a private group's door box, not by a hand-over: it
   * never counts as the newest hand-over, so a box mint postpones no renewal.
   */
  box?: boolean;
}
export interface HeldDoorToken {
  door_id: string;
  token: string;
  expires_min: number;
}
export interface PoolDoor extends HeldDoorToken {
  kind: string;
  /** An own door's minting device; an own door without one is absent. */
  issued_by_device?: string;
  /**
   * ms: an own door answered DOOR_CLOSED (4403). Kept, so the merge with a device that still
   * holds the door open cannot bring it back (`mergeOwnDoors`).
   */
  closed_at?: number;
}

export interface ContactBody {
  conversation_id: string;
  /**
   * The relation's generation ON THIS ACCOUNT's record: what orders two copies of DIFFERENT
   * relations in the merge (`mergeContact`; two copies of one DM are ordered by its phase). Only
   * ever raised for a new relation: a request
   * this account RECEIVES is laid at `max(asked, held + 1)` (`receivedGeneration`), never at the
   * requester's number alone, so a new relation outranks every older copy a sibling may still put.
   */
  generation: number;
  /**
   * The generation the relation's events carry on the wire (the requester's, `dm.request`'s
   * `generation`), when it differs from `generation`: the accept and the close name
   * it (`wireGeneration`), the requester checks its accept against it. Absent: `generation`.
   * First written by build 46: a sibling on an older build refuses the record as
   * `record-malformed` (accepted while every device of an account is a development build
   * updated together).
   */
  wire_gen?: number;
  /**
   * On a record that names no conversation (`co-member:<peer>`): the DM whose close left it
   * (`closedRecord`, review fix 5/6). A co-member record a close left and one a group made are
   * two facts: the first is the END of that DM — it wins the merge over every copy of the DM,
   * whatever generation a sibling laid the DM at, and a sibling that lays it erases that DM and
   * no other (`layDmFromRecord`); the second ends nothing. Absent: it ended no DM.
   */
  ended_conv?: string;
  state: ContactState;
  state_at: number;
  doors_from_peer: DoorFromPeer[];
  doors_to_peer: DoorToPeer[];
  /**
   * The ring key the peer handed us (`door.handover`'s `ring_key`): `K_ring(peer→us)`, with
   * the generation of the peer's contact record it was derived under. A call to the peer seals its ring
   * `r` under it; none held, a call to them is `RING_KEY_MISSING`. The higher generation wins.
   */
  peer_ring_key?: { key: string; generation: number };
  /** `closed_at` (ms): the door answered DOOR_CLOSED and is never asked again (doorKeeper's `markClosed`). */
  peer_intro?: HeldDoorToken & { closed_at?: number };
  /** The friend QR door this contact came through: how the showing device learns it was used. */
  via_qr?: string;
  /** The friend QR this device scanned to make the request: such a request is listed nowhere. */
  scanned_qr?: string;
  /**
   * A received request (`requested_in`) whose requester's tier is not judged yet: it
   * is shown nowhere until a verified tier certificate allows it. Cleared when allowed; a
   * refusal closes the record. First written by build 47: an older sibling refuses
   * the record as `record-malformed` (development builds are updated together).
   */
  tier_check?: "pending";
  /** The private groups that make this account a co-member; empty/absent for a plain contact. */
  via_groups?: string[];
  /** Introduction doors named for this peer and not yet proved. */
  intro_pending?: IntroPending[];
  /** ms: when this device last asked a third member to re-introduce this peer. */
  intro_asked_at?: number;
  /** ms: when this device last handed this peer a door through a re-introduction relay. */
  intro_relayed_at?: number;
  /**
   * The version of THIS account's roster the peer last said it holds (its newest `door.handover`'s
   * `holds_roster`): where a roster proof to it starts. Absent: it never said.
   */
  peer_holds_roster?: number;
  /**
   * The door of OURS the peer last said it holds (its newest `door.handover`'s `holds_door`, or
   * none — `door_id: null` — for a door-bearing hand-over that named none, or a door adopted from
   * the peer's box), and when this account received that word. Last
   * writer wins on `at`. A statement admits nobody: it only spares a proof or a box.
   */
  peer_names?: { door_id: string | null; at: number };
  /**
   * The door of the PEER's this account last told it it holds (`holds_door` of the newest
   * hand-over or statement it queued), and when, on the SERVER's clock as the writing device read
   * it (the one clock siblings share). Last writer wins on `at`. A statement is owed
   * while the door this account would name now differs from it (`handoverDue`).
   */
  named?: { door_id: string | null; at: number };
  /**
   * The generation of the doors handed to the peer: raised by every
   * revocation of all of them (`revokeAllHandedTo`). The merge keeps the higher and drops the
   * handed doors of a lower one. Absent: 0.
   */
  to_gen?: number;
  /**
   * The device whose revocation of every handed door raised `to_gen` to its value.
   * Two copies of one generation raised by two devices are two revocations from one base: the
   * merge raises the generation once more. Absent: never judged (a new relation, an older build).
   */
  to_gen_by?: string;
  /**
   * Handed doors revoked one by one (a refused hand-over's door, a removed own
   * device's, the oldest past `HANDED_DOORS_KEPT_PER_PEER`), with when each runs out: the merge
   * keeps the union (each until a day past its expiry) and drops a handed door it names, so a
   * sibling's copy cannot bring one back. What `to_gen` is for all of them, for one.
   */
  revoked_to?: Array<{ door_id: string; expires_min: number }>;
  /**
   * A rotation's `door.revoke` waits behind its hand-over: the
   * revocation of every handed door that raised `to_gen` to `gen` queued its revoke after the
   * hand-over of the next door (`door_id`), held until that row settles or `until` (ms on the
   * SERVER's clock as the writer read it: its reading + `HANDOVER_SEAL_WAIT_MS`; a mark further
   * ahead than that holds nothing). `until: 0` once the revoke was released (the door keeper's
   * one transition, `releaseDeferredRevoke`). While the mark of the record's own `to_gen`
   * stands, no device revokes the doors it issued that the record no longer lists
   * (`revokeUnlistedIssuedDoors`):
   * a sibling sees neither the primary's outbox nor its hand-over, and its own revoke would
   * land first and undo the order. The merge keeps the higher `gen`, and for one `gen` the
   * lower `until` (an end is the later word). First written by build 48: an older
   * sibling refuses the record as `record-malformed` (development builds are updated together).
   */
  revoke_deferred?: { gen: number; door_id: string; until: number };
  /**
   * The last word on a hand-over refused for good: when, and how long the door pass
   * waits before it hands another (`wait_ms`, doubled per refusal in a row up to the door epoch, an
   * epoch at once for a refusal that names the hand-over itself; 0 once a hand-over landed). `at`
   * is the SERVER's clock as the writing device read it. Last writer wins on `at`.
   */
  handover_refused?: { at: number; wait_ms: number };
  /**
   * The version of the PEER's roster this account last re-handed its doors for after the peer
   * revoked a device (`PairDoors.rehandAfterRevocation`): once per roster head, however
   * many groups the pair shares. Absent: never re-handed.
   */
  rehanded_for_roster?: number;
  /**
   * ms: when this account last looked the peer up by name for want of any door to it
   * (`DoorKeeper.reachDoorlessContacts`): a lookup token is spent at most once a day per contact.
   */
  doorless_lookup_at?: number;
  /**
   * The peer's username as this account VERIFIED it (its profile's handle proved against the
   * directory, `handle_verified_for`), kept so a restored account can look the peer up by name
   * when no door is left; never a name merely shown.
   */
  verified_handle?: string;
  /**
   * The peer's account key (Ed25519, base64) as this account pinned it: what a restored account
   * checks an account found by name against before any of its roster is believed (never trust
   * on first use again after a restore).
   */
  pinned_account_key?: string;
  /**
   * This account's accept of the relation and whether the requester confirmed it: `door_ids` the doors the hand-overs the accept rides behind carried (at most 8), `at`
   * when the first accept was queued, `cleared_at` when the requester's word named one of those
   * doors or its own accept arrived (the SERVER's clock as the writer read it; never compared
   * across devices). Unconfirmed while present and not cleared. Within the state winner's
   * conversation the merge keeps the union of the doors, the earlier `at`, and the clear of
   * either copy (a confirmed accept is never sent again, so a clear is final for its relation). An
   * older sibling keeps it unjudged (forward compatibility).
   */
  accept_unconfirmed?: { at: number; door_ids: string[]; cleared_at?: number };
  /**
   * When the relation's request was asked, on the SERVER's clock (ms): the
   * requester's `created_at`. The thirty days of an unanswered request count from it on both
   * sides. The merge keeps it with the state winner's conversation.
   */
  asked_at?: number;
  /**
   * The reply door a `requested_out` relation's request handed, with when it
   * was handed (server clock): the later wins the merge, within the state winner's conversation.
   */
  reply_door?: { door_id: string; at: number };
  /**
   * `voice_mask` is this account's own matter: the mask is applied while
   * recording, so the record carries it to this account's devices and no
   * `privacy.exempt` ever tells the contact (contactSignals.ts).
   */
  exempt: { ghost_trail: boolean; wallet_cloak: boolean; voice_mask: boolean; set_at: number };
}
export interface MuteBody {
  /** ISO-8601 end of the mute; null is "until I unmute". */
  muted_until: string | null;
}
export interface ConvPinBody {
  pinned: boolean;
  /** The pin's place in the pinned list: the moment it was pinned, in ms. */
  order: number;
}
export interface FolderBody {
  name: string;
  order: number;
}
export interface FolderItemBody {
  folder_id: string | null;
  /** Pinned inside its folder: the filing owns it, so a move unpins. */
  folder_pinned: boolean;
}
export interface BackgroundBody {
  background_id: string;
}
export interface BlockBody {
  blocked: boolean;
}
/** A friend QR's door, held in the pool of the device that shows it. */
export interface PoolQrDoor extends HeldDoorToken {
  kind: "qr";
  /** 32 lowercase hex (16 random bytes). */
  secret: string;
  valid_until_min: number;
}
export interface DoorPoolBody {
  doors: PoolDoor[];
  /** The QR doors this device minted and has not yet seen used or expire. */
  qr?: PoolQrDoor[];
}
/** Taken from the primary's pool, so each keeps its pool shape (`DoorKeeper.ensureOwnDoors`). */
export interface OwnDoorsBody {
  doors: PoolDoor[];
}
export interface IntroBody extends HeldDoorToken {
  /** The device that minted it; an intro door without one, or of a removed device, is dead. */
  issued_by_device?: string;
}
export interface DirectorySecretBody {
  /** The name or pair code this secret is for (the form is the record's key). */
  value: string;
  /** The OPRF output of `value`, standard base64. */
  y: string;
  /**
   * The record format and intro door id this form's record was last published
   * with (`introRecordPublishedMark`), `removed`, or null (never) (C5's
   * DirectoryPublisher).
   */
  published: string | null;
}

/**
 * How far this account has seen the mentions and the reactions of a conversation that
 * exists on devices only: a private group, its rooms, a DM (`participant.seen-cursor` of
 * `main`, formerly an own-feed event). The kind stays `group-seen` on the wire. Two ISO-8601
 * instants as the participant row holds them (`last_seen_mention_at` and
 * `last_seen_reaction_at`), null for "never seen any". The key is the conversation.
 */
export interface GroupSeenBody {
  mention_at: string | null;
  reaction_at: string | null;
}
/**
 * This account blocked a private group (`block.group`, formerly a `group_blocks` row):
 * an invitation or a state link naming the conversation is dropped on the device, and
 * the account left it. The key is the conversation; the same shape as a person's `block`.
 */
export interface GroupBlockBody {
  blocked: boolean;
  /**
   * The group's name when it was blocked, so Settings -> Blocked Groups can name it on a
   * device that never held the group (the leave erases the conversation, and a private
   * group has no server row to name it).
   */
  name?: string;
}
/**
 * This account's own exceptions of one private group (`conversation.privacy-exception-set`
 * of a group, formerly a participant row): the three flags and the moment, as a contact
 * record's `exempt` states them for a DM. The key is the conversation.
 */
export interface GroupExemptBody {
  ghost_trail: boolean;
  wallet_cloak: boolean;
  voice_mask: boolean;
  set_at: number;
}

/**
 * What `R` derives for the private groups' log: `index_kem` and
 * `index_sign` (the group index, publics only), the index claim
 * `Sign_{index_sign}("anchat-glog-index-claim-v1" ‖ account_id)`, `rejoin_kem` and
 * `Sign_R(rejoin_kem_pub)`, and `rejoin_kem`'s SECRET halves (kept on the account's
 * devices, so a member whose removal a restate undid opens its rejoin boxes without the words).
 * Standard base64. The key is "self". The index keys' secrets are never in it: only `R` opens
 * the index, whose owner entries carry owner roots.
 */
export interface GroupKeysBody {
  index_kem_x25519: string;
  index_kem_mlkem: string;
  index_sign_pub: string;
  index_claim_sig: string;
  rejoin_x25519: string;
  rejoin_mlkem: string;
  rejoin_sig: string;
  rejoin_x25519_secret: string;
  rejoin_mlkem_seed: string;
}

/**
 * This account does not accept calls from `peer_user_id`. The key is the peer; an
 * unblock is a tombstone. What the server holds is a flag on each door handed to them
 * (`door.ring-flags`), never the pair.
 */
export interface CallBlockBody {
  peer_user_id: string;
  /** ms: when the block was made. */
  blocked_at: number;
}
/** The account's "don't accept calls". The key is "self". */
export interface CallsOffBody {
  off: boolean;
}

/**
 * The profile-root escrow key (protocol P6): the public halves of
 * `escrow_kem` (derived from `R_seed`) and `Sign_R(canonicalBytes("anchat-profile-escrow-key-v1",
 * suite, user_id, x25519, mlkem))`. Standard base64. The key is "self". Never a secret half: only
 * the recovery words open what is sealed to it. Every device verifies `sig` against the
 * `recovery_pub` of its own verified chain before it seals (`profileEscrow.ts`).
 */
export interface ProfileEscrowKeyBody {
  x25519: string;
  mlkem: string;
  sig: string;
}

/**
 * The notices this account has seen: every notice key (`Notice.key`:
 * `system:<notice_id>`, `sub_ending:<subscription>:<expiry>`) seen on any device of the account,
 * with when the notice ends (`until`, ms: a system notice's `expires_at`, a derived notice's
 * subscription expiry). The key is "self". A UNION (`mergeNoticesSeen`): a mark is never undone
 * by another device's copy; it leaves only once its notice has ended (`NOTICE_SEEN_KEPT_PAST_END_MS`
 * after `until`), a withdrawn notice's included: a mark one device dropped earlier, the union
 * would bring back from another's copy. No tombstone: the record is never deleted.
 */
export interface NoticesSeenBody {
  seen: NoticeSeenEntry[];
}
export interface NoticeSeenEntry {
  key: string;
  until: number;
}
/** A notice's mark in any of the notice records: its key and when the notice ends (ms). */
export type NoticeMark = NoticeSeenEntry;

/**
 * The notices this account deleted (`deleted`) and the ones whose Chats banner it closed
 * (`dismissed`). The key is "self". Each list is marks as `notices-seen` holds them
 * (`{key, until}`, `until` = when the notice ends), by key, each key once, at most
 * `NOTICES_CLOSED_MAX`. The merge is the same union per list
 * (`mergeNoticeMarks`): a delete or a close is never undone by another device's older copy, and a
 * mark leaves only a day after its notice ended. No tombstone: the record is never deleted.
 */
export interface NoticesClosedBody {
  deleted: NoticeMark[];
  dismissed: NoticeMark[];
}

/**
 * The received requests the Chats row was closed over: request keys
 * (`@/shared/requestKeys`), by key, each once, at most `REQUESTS_CLOSED_RECORD_MAX`. The key is
 * "self". A request has no end, so neither has a mark: the close REPLACES the set with the
 * requests listed at that moment (at most `REQUESTS_CLOSED_MAX`, as `requests_dismissed` always
 * was), and two copies merge as a union (`mergeRequestsClosed`), so a close made concurrently on
 * another device is never lost. No tombstone.
 */
export interface RequestsClosedBody {
  closed: string[];
}

/** A deleted record of a last-writer-wins kind: a put, never a missing row. */
export interface Tombstone {
  deleted: true;
}

export interface RecordBodies {
  contact: ContactBody;
  mute: MuteBody;
  "conv-pin": ConvPinBody;
  folder: FolderBody;
  "folder-item": FolderItemBody;
  background: BackgroundBody;
  block: BlockBody;
  "door-pool": DoorPoolBody;
  "own-doors": OwnDoorsBody;
  intro: IntroBody;
  "directory-secret": DirectorySecretBody;
  "group-seen": GroupSeenBody;
  "group-block": GroupBlockBody;
  "group-exempt": GroupExemptBody;
  "group-keys": GroupKeysBody;
  "call-block": CallBlockBody;
  "calls-off": CallsOffBody;
  "profile-escrow-key": ProfileEscrowKeyBody;
  "notices-seen": NoticesSeenBody;
  "notices-closed": NoticesClosedBody;
  "requests-closed": RequestsClosedBody;
}

/** What a record holds: its kind's body, or a tombstone where the kind allows one. */
export type RecordBody = RecordBodies[RecordKind] | Tombstone;

/** The kinds whose delete is a tombstone (last-writer-wins on `set_at`). */
export const TOMBSTONE_KINDS: ReadonlySet<RecordKind> = new Set<RecordKind>([
  "mute",
  "conv-pin",
  "folder",
  "folder-item",
  "background",
  "block",
  "intro",
  "directory-secret",
  "group-seen",
  "group-block",
  "group-exempt",
  "call-block",
]);

/**
 * `deleted: true` is a tombstone, whatever else a later build put beside it ("Records written by later builds"): its other fields are unknown to this build and inert.
 */
export const isTombstone = (body: unknown): body is Tombstone =>
  isObject(body) && body.deleted === true;

// -----------------------------------------------------------------------------
// Errors
// -----------------------------------------------------------------------------

export type AccountRecordErrorReason =
  | "record-malformed"
  | "record-decrypt-failed"
  | "record-bound-mismatch"
  | "record-too-large"
  | "record-received-too-large";

/** A record that cannot be sealed or read, each reason its own fact. */
export class AccountRecordError extends Error {
  readonly reason: AccountRecordErrorReason;
  constructor(reason: AccountRecordErrorReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = "AccountRecordError";
    this.reason = reason;
  }
}

const malformed = (detail: string) => new AccountRecordError("record-malformed", detail);

// -----------------------------------------------------------------------------
// Keys and ids
// -----------------------------------------------------------------------------

/** The records root from the account seed. The caller drops it after use. */
export function deriveRecordsRoot(seed: Uint8Array): Uint8Array {
  if (!(seed instanceof Uint8Array) || seed.length === 0) {
    throw malformed("the seed must be a non-empty byte string");
  }
  return hkdfSha256(seed, "", LABEL_RECORDS_ROOT, RECORDS_ROOT_BYTES);
}

function requireRootAndAccount(root: Uint8Array, userId: string, epoch: number): void {
  if (!(root instanceof Uint8Array) || root.length !== RECORDS_ROOT_BYTES) {
    throw malformed("the records root must be 32 bytes");
  }
  if (typeof userId !== "string" || userId === "") throw malformed("user_id required");
  if (epoch !== RECORDS_EPOCH) {
    throw new AccountRecordError(
      "record-bound-mismatch",
      `epoch ${epoch} is not the one this build reads (${RECORDS_EPOCH})`,
    );
  }
}

export function deriveRecordKey(root: Uint8Array, userId: string, epoch: number): Uint8Array {
  requireRootAndAccount(root, userId, epoch);
  return hkdfSha256(
    root,
    new Uint8Array(0),
    canonicalBytes([LABEL_RECORD_KEY, userId, epoch]),
    KEY_BYTES,
  );
}

export function deriveRecordIdKey(root: Uint8Array, userId: string, epoch: number): Uint8Array {
  requireRootAndAccount(root, userId, epoch);
  return hkdfSha256(
    root,
    new Uint8Array(0),
    canonicalBytes([LABEL_RECORD_ID_KEY, userId, epoch]),
    KEY_BYTES,
  );
}

/** The id the server files a (kind, key) under: an HMAC, never a readable key. */
export function recordIdOf(idKey: Uint8Array, kind: RecordKind, key: string): string {
  if (!(idKey instanceof Uint8Array) || idKey.length !== KEY_BYTES) {
    throw malformed("the record-id key must be 32 bytes");
  }
  requireKindAndKey(kind, key);
  return toHex(hmacSha256(idKey, canonicalBytes([kind, key])).slice(0, 16));
}

// -----------------------------------------------------------------------------
// Canonical JSON (the body's one byte form)
// -----------------------------------------------------------------------------

/**
 * The body's bytes: object keys sorted, no whitespace, integers only. Two devices that
 * hold the same body seal the same bytes, and the last-writer-wins tie-break compares
 * them, so there must be exactly one form.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw malformed(`a body number ${value} is not an integer`);
    return String(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isObject(value)) {
    const keys = Object.keys(value)
      .filter(k => value[k] !== undefined)
      .sort();
    return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  throw malformed(`a body holds a ${typeof value}`);
}

// -----------------------------------------------------------------------------
// Body validation, per kind
// -----------------------------------------------------------------------------

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const SELF_KEY = "self";
const DIRECTORY_FORMS = new Set(["username", "code"]);

function requireKindAndKey(kind: unknown, key: unknown): asserts kind is RecordKind {
  if (!isRecordKind(kind)) throw malformed(`unknown record kind ${String(kind)}`);
  if (typeof key !== "string" || key === "") throw malformed(`${kind}: key required`);
  if (
    (kind === "own-doors" ||
      kind === "intro" ||
      kind === "group-keys" ||
      kind === "calls-off" ||
      kind === "profile-escrow-key" ||
      kind === "notices-seen" ||
      kind === "notices-closed" ||
      kind === "requests-closed") &&
    key !== SELF_KEY
  ) {
    throw malformed(`${kind}: the key is "${SELF_KEY}"`);
  }
  if (kind === "directory-secret" && !DIRECTORY_FORMS.has(key)) {
    throw malformed(`directory-secret: the key is a form (username or code)`);
  }
}

type Shape = Record<string, (v: unknown) => boolean>;
const str = (v: unknown) => typeof v === "string" && v !== "";
const anyStr = (v: unknown) => typeof v === "string";
const int = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const bool = (v: unknown) => typeof v === "boolean";
const strOrNull = (v: unknown) => v === null || str(v);
/** An instant as the seen-cursor columns hold it: ISO-8601, so two compare as text. */
const isoOrNull = (v: unknown) =>
  v === null || (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v));

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * An object of named fields a validator walked: its path (`contact.doors_to_peer[]`) and the
 * fields this build does not know. Collected only while `visitsOf` runs.
 */
interface FieldVisit {
  what: string;
  unknown: string[];
}
let collecting: Map<object, FieldVisit> | null = null;
const RESERVED_FIELD_NAMES: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/**
 * Every required field present and of its type, every optional one of its type if present.
 * A field this build does not know is NOT a reason to refuse ("Records
 * written by later builds"): it is kept, unjudged, and carried by every merge and rewrite
 * (`carryUnknownFields`). Only a KNOWN field that fails its check is `record-malformed`.
 */
function exact(what: string, v: unknown, required: Shape, optional: Shape = {}): void {
  if (!isObject(v)) throw malformed(`${what} is not an object`);
  for (const [k, ok] of Object.entries(required)) {
    if (!hasOwn(v, k) || !ok(v[k])) throw malformed(`${what}.${k} is missing or of the wrong type`);
  }
  const unknown: string[] = [];
  for (const k of Object.keys(v)) {
    // Never a field name: carried by assignment, `__proto__` would become the body's prototype.
    // MUTATION: kept as an unknown field — a later carry sets the merged body's prototype.
    if (RESERVED_FIELD_NAMES.has(k)) throw malformed(`${what} has a reserved field name ${k}`);
    if (hasOwn(required, k)) continue;
    // MUTATION: refuse it (`${what} has an unknown field`) — a record a later build wrote is
    //   refused whole, and its state never reaches this device.
    if (!hasOwn(optional, k)) {
      unknown.push(k);
      continue;
    }
    if (!optional[k](v[k])) throw malformed(`${what}.${k} is of the wrong type`);
  }
  if (collecting) collecting.set(v, { what, unknown });
}

const listOf = (what: string, check: (e: unknown, i: number) => void) => (v: unknown) => {
  if (!Array.isArray(v)) return false;
  v.forEach((e, i) => check(e, i));
  return true;
};

const heldDoor = (what: string) => (e: unknown) =>
  exact(what, e, { door_id: str, token: str, expires_min: int });
/**
 * A door of a pool (and of `own-doors`, taken from one): a held door and its kind; an own door
 * names the device that minted it (`issued_by_device`), dead with that device.
 */
const poolDoor = (what: string) => (e: unknown) =>
  exact(
    what,
    e,
    { door_id: str, token: str, kind: str, expires_min: int },
    { issued_by_device: str, closed_at: int },
  );

/** Standard base64 of exactly `n` bytes, in its one spelling. */
const b64Of = (n: number) => (v: unknown) => {
  if (typeof v !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) return false;
  const bytes = fromBase64(v);
  return bytes.length === n && toBase64(bytes) === v;
};

const CONTACT_STATES = new Set<ContactState>([
  "requested_out",
  "requested_in",
  "active",
  "co_member",
  "closed",
]);

// The notes below that an older sibling refuses a field as `record-malformed` speak of builds
// from before forward compatibility; from it on, an unknown field is kept,
// unjudged.
const VALIDATORS: { [K in RecordKind]: (body: unknown) => void } = {
  contact: b => {
    exact(
      "contact",
      b,
      {
        conversation_id: str,
        generation: int,
        state: v => CONTACT_STATES.has(v as ContactState),
        state_at: int,
        // `received_at`, `listed_in` (and on `doors_to_peer`, `gen`, `proofed`, `box`, `plain`,
        // `queued`, `parked`; on the contact, `peer_names`, `named`, `to_gen`, `to_gen_by`,
        // `revoked_to`, `handover_refused`) are first written with the stated door: a sibling on an older build refuses the record
        // as `record-malformed`, as `peer_intro.closed_at` did. Accepted while every device of an account is a development
        // build updated together.
        doors_from_peer: listOf("contact.doors_from_peer", e =>
          exact(
            "contact.doors_from_peer[]",
            e,
            { door_id: str, token: str, expires_min: int, issuer_device: str },
            { closed_at: int, received_at: int, listed_in: int },
          ),
        ),
        // `peer_held_at` was written only by an older build: still read (a record it put),
        // and stripped by every reader and by the merge (`withoutLegacyStamp`); never written.
        doors_to_peer: listOf("contact.doors_to_peer", e =>
          exact(
            "contact.doors_to_peer[]",
            e,
            {
              door_id: str,
              token: str,
              expires_min: int,
              issued_by_device: str,
              handed_at: int,
            },
            {
              gen: int,
              peer_held_at: int,
              proofed: bool,
              box: bool,
              plain: bool,
              queued: bool,
              parked: bool,
            },
          ),
        ),
        exempt: v => {
          exact("contact.exempt", v, {
            ghost_trail: bool,
            wallet_cloak: bool,
            voice_mask: bool,
            set_at: int,
          });
          return true;
        },
      },
      {
        peer_ring_key: v => {
          exact("contact.peer_ring_key", v, { key: str, generation: int });
          return (
            /^[A-Za-z0-9+/]{43}=$/.test((v as { key: string }).key) &&
            (v as { generation: number }).generation >= 0
          );
        },
        // `closed_at` is first written by build 106 (the first after BUILD_NUMBER 105,
        // doors fix-round): a sibling on an older build refuses the whole contact record as
        // `record-malformed` (its validator was `heldDoor`, exact). Accepted while every device
        // of an account is a development build updated together; before a store build ships
        // beside an older one, the readers must accept it a release ahead of the writer.
        peer_intro: v => {
          exact(
            "contact.peer_intro",
            v,
            { door_id: str, token: str, expires_min: int },
            { closed_at: int },
          );
          return true;
        },
        wire_gen: int,
        via_qr: v => typeof v === "string" && /^[0-9a-f]{32}$/.test(v),
        scanned_qr: v => typeof v === "string" && /^[0-9a-f]{32}$/.test(v),
        tier_check: v => v === "pending",
        via_groups: v => Array.isArray(v) && v.length <= 64 && v.every(g => str(g)),
        intro_pending: v =>
          Array.isArray(v) &&
          v.length <= 8 &&
          v.every(e => {
            exact("contact.intro_pending[]", e, {
              conversation_id: str,
              door: d => {
                heldDoor("contact.intro_pending[].door")(d);
                return true;
              },
              issuer_device: str,
              relayed_by: str,
              reply: bool,
              at: int,
            });
            return true;
          }),
        intro_asked_at: v => typeof v === "number" && Number.isInteger(v) && v >= 0,
        intro_relayed_at: v => typeof v === "number" && Number.isInteger(v) && v >= 0,
        peer_holds_roster: int,
        peer_names: v => {
          exact("contact.peer_names", v, { door_id: strOrNull, at: int });
          return true;
        },
        named: v => {
          exact("contact.named", v, { door_id: strOrNull, at: int });
          return true;
        },
        to_gen: int,
        to_gen_by: str,
        revoked_to: listOf("contact.revoked_to", e =>
          exact("contact.revoked_to[]", e, { door_id: str, expires_min: int }),
        ),
        revoke_deferred: v => {
          exact("contact.revoke_deferred", v, { gen: int, door_id: str, until: int });
          return true;
        },
        handover_refused: v => {
          exact("contact.handover_refused", v, { at: int, wait_ms: int });
          return true;
        },
        // Round 6c's stamp, superseded by `handover_refused`: read, never carried on.
        handover_refused_at: int,
        rehanded_for_roster: int,
        doorless_lookup_at: int,
        verified_handle: v => typeof v === "string" && v.length > 0 && v.length <= 64,
        pinned_account_key: v => typeof v === "string" && /^[A-Za-z0-9+/]{43}=$/.test(v),
        accept_unconfirmed: v => {
          exact(
            "contact.accept_unconfirmed",
            v,
            {
              at: int,
              door_ids: d => Array.isArray(d) && d.length > 0 && d.length <= 8 && d.every(str),
            },
            { cleared_at: int },
          );
          return true;
        },
        asked_at: int,
        reply_door: v => {
          exact("contact.reply_door", v, { door_id: str, at: int });
          return true;
        },
        // First written by build 47 (review fix 5/6): an older sibling refuses the
        // record as `record-malformed` (development builds are updated together).
        ended_conv: v => str(v) && !isCoMemberConversationId(v as string),
      },
    );
    // Only a record that names no conversation can name the DM it ended.
    const c = b as { conversation_id: string; ended_conv?: string };
    if (c.ended_conv !== undefined && !isCoMemberConversationId(c.conversation_id)) {
      throw malformed("contact.ended_conv on a record that names a conversation");
    }
  },
  mute: b => exact("mute", b, { muted_until: strOrNull }),
  "conv-pin": b => exact("conv-pin", b, { pinned: bool, order: int }),
  folder: b => exact("folder", b, { name: anyStr, order: int }),
  "folder-item": b => exact("folder-item", b, { folder_id: strOrNull, folder_pinned: bool }),
  background: b => exact("background", b, { background_id: str }),
  block: b => exact("block", b, { blocked: bool }),
  "door-pool": b =>
    exact(
      "door-pool",
      b,
      { doors: listOf("door-pool.doors", poolDoor("door-pool.doors[]")) },
      {
        qr: listOf("door-pool.qr", e =>
          exact("door-pool.qr[]", e, {
            door_id: str,
            token: str,
            kind: v => v === "qr",
            expires_min: int,
            secret: v => typeof v === "string" && /^[0-9a-f]{32}$/.test(v),
            valid_until_min: int,
          }),
        ),
      },
    ),
  "own-doors": b =>
    exact("own-doors", b, { doors: listOf("own-doors.doors", poolDoor("own-doors.doors[]")) }),
  // The intro door names the device that minted it: a full recovery's restored record is dead.
  intro: b =>
    exact("intro", b, { door_id: str, token: str, expires_min: int }, { issued_by_device: str }),
  "directory-secret": b =>
    exact("directory-secret", b, { value: str, y: str, published: strOrNull }),
  "group-seen": b => exact("group-seen", b, { mention_at: isoOrNull, reaction_at: isoOrNull }),
  "group-block": b => exact("group-block", b, { blocked: bool }, { name: str }),
  "group-exempt": b =>
    exact("group-exempt", b, {
      ghost_trail: bool,
      wallet_cloak: bool,
      voice_mask: bool,
      set_at: int,
    }),
  "group-keys": b =>
    exact("group-keys", b, {
      index_kem_x25519: b64Of(32),
      index_kem_mlkem: b64Of(1184),
      index_sign_pub: b64Of(32),
      index_claim_sig: b64Of(64),
      rejoin_x25519: b64Of(32),
      rejoin_mlkem: b64Of(1184),
      rejoin_sig: b64Of(64),
      rejoin_x25519_secret: b64Of(32),
      rejoin_mlkem_seed: b64Of(64),
    }),
  "call-block": b => exact("call-block", b, { peer_user_id: str, blocked_at: int }),
  "calls-off": b => exact("calls-off", b, { off: bool }),
  "profile-escrow-key": b =>
    exact("profile-escrow-key", b, { x25519: b64Of(32), mlkem: b64Of(1184), sig: b64Of(64) }),
  "notices-seen": b => {
    exact("notices-seen", b, {
      seen: listOf("notices-seen.seen", e =>
        exact("notices-seen.seen[]", e, {
          key: v => str(v) && (v as string).length <= NOTICE_SEEN_KEY_MAX,
          until: int,
        }),
      ),
    });
    const seen = (b as NoticesSeenBody).seen;
    if (seen.length > NOTICES_SEEN_MAX) {
      throw malformed(`notices-seen holds ${seen.length} marks, past ${NOTICES_SEEN_MAX}`);
    }
    // One byte form: by key, each key once (two devices holding one set seal the same bytes).
    for (let i = 1; i < seen.length; i++) {
      if (seen[i - 1].key >= seen[i].key) throw malformed("notices-seen.seen is not by key, once");
    }
  },
  "notices-closed": b => {
    const marks = (what: string) =>
      listOf(what, e =>
        exact(`${what}[]`, e, {
          key: v => str(v) && (v as string).length <= NOTICE_CLOSED_KEY_MAX,
          until: int,
        }),
      );
    exact("notices-closed", b, {
      deleted: marks("notices-closed.deleted"),
      dismissed: marks("notices-closed.dismissed"),
    });
    const body = b as NoticesClosedBody;
    for (const [what, list] of [
      ["deleted", body.deleted],
      ["dismissed", body.dismissed],
    ] as const) {
      if (list.length > NOTICES_CLOSED_MAX) {
        throw malformed(
          `notices-closed.${what} holds ${list.length} marks, past ${NOTICES_CLOSED_MAX}`,
        );
      }
      inKeyOrderOnce(
        `notices-closed.${what}`,
        list.map(m => m.key),
      );
    }
  },
  "requests-closed": b => {
    exact("requests-closed", b, {
      closed: listOf("requests-closed.closed", e => {
        if (!str(e) || (e as string).length > REQUEST_CLOSED_KEY_MAX) {
          throw malformed("requests-closed.closed[] is not a request key");
        }
      }),
    });
    const closed = (b as RequestsClosedBody).closed;
    if (closed.length > REQUESTS_CLOSED_RECORD_MAX) {
      throw malformed(
        `requests-closed holds ${closed.length} keys, past ${REQUESTS_CLOSED_RECORD_MAX}`,
      );
    }
    inKeyOrderOnce("requests-closed.closed", closed);
  },
};

/** One byte form for a set: by key, each key once (two devices holding one set seal the same bytes). */
function inKeyOrderOnce(what: string, keys: readonly string[]): void {
  for (let i = 1; i < keys.length; i++) {
    if (keys[i - 1] >= keys[i]) throw malformed(`${what} is not by key, once`);
  }
}

/** The body is its kind's (or a tombstone of a kind that has them), or the named reason it is not. */
export function validateRecordBody(kind: RecordKind, body: unknown): asserts body is RecordBody {
  if (isTombstone(body)) {
    if (!TOMBSTONE_KINDS.has(kind)) throw malformed(`${kind} has no tombstone`);
    if (Object.keys(body).some(k => RESERVED_FIELD_NAMES.has(k))) {
      throw malformed(`a ${kind} tombstone has a reserved field name`);
    }
    return;
  }
  const visits = new Map<object, FieldVisit>();
  collecting = visits;
  try {
    VALIDATORS[kind](body);
  } finally {
    collecting = null;
  }
  // `deleted` is reserved at the top level: `true` is a tombstone, and no
  // later build may give an unknown top-level `deleted` another meaning (`notices-closed`'s own
  // known `deleted` list apart).
  // MUTATION: allowed — a later build's `deleted: true` beside a body reads as a tombstone here.
  if (isObject(body) && visits.get(body)?.unknown.includes("deleted")) {
    throw malformed(`${kind}: deleted is reserved at the top level`);
  }
}

// -----------------------------------------------------------------------------
// Fields a later build wrote ("Records written by later builds")
// -----------------------------------------------------------------------------

/** Every object of named fields in a valid body, with the fields this build does not know. */
function visitsOf(kind: RecordKind, body: RecordBody): Map<object, FieldVisit> {
  const visits = new Map<object, FieldVisit>();
  if (isTombstone(body)) return visits;
  collecting = visits;
  try {
    VALIDATORS[kind](body);
  } finally {
    collecting = null;
  }
  return visits;
}

/**
 * The fields of a valid body this build does not know, by path (`contact.peer_ring_key.x`):
 * for the log, never with a value. A tombstone's fields beside `deleted` are unknown too.
 */
export function unknownFieldsOf(kind: RecordKind, body: RecordBody): string[] {
  if (isTombstone(body)) {
    return Object.keys(body)
      .filter(k => k !== "deleted")
      .map(k => `${kind}.${k}`);
  }
  return [...visitsOf(kind, body).values()].flatMap(v => v.unknown.map(k => `${v.what}.${k}`));
}

/**
 * What one element of a list of objects IS, so a field a later build put on an element rides
 * with that element across a merge or a rewrite. Every list of objects a validator walks has
 * its entry: a missing one throws when a body that holds such a list is carried (a build
 * defect, never a record's).
 */
const ELEMENT_ID: Readonly<Record<string, (e: Record<string, unknown>) => string>> = {
  "contact.doors_from_peer[]": e => String(e.door_id),
  "contact.doors_to_peer[]": e => String(e.door_id),
  "contact.revoked_to[]": e => String(e.door_id),
  "contact.intro_pending[]": e =>
    `${String(e.conversation_id)}:${String((e.door as { door_id?: unknown }).door_id)}`,
  "door-pool.doors[]": e => String(e.door_id),
  "door-pool.qr[]": e => String(e.door_id),
  "own-doors.doors[]": e => String(e.door_id),
  "notices-seen.seen[]": e => String(e.key),
  "notices-closed.deleted[]": e => String(e.key),
  "notices-closed.dismissed[]": e => String(e.key),
};

/**
 * What a nested object of named fields IS (the singleton beside its record, not an element of a
 * list): a field a later build put on it describes THAT value, so a rewrite or a merge that
 * replaces it with another identity (a new ring key, another door, a later word) does not hand
 * the new value the old one's unknown fields. `null`: the object is a set of settings with no
 * identity of its own, and its unknown fields ride with it through every change. Every nested
 * object a validator walks has its entry: a missing one throws when it is carried (a build
 * defect, never a record's).
 */
const SINGLETON_ID: Readonly<Record<string, ((o: Record<string, unknown>) => string) | null>> = {
  "contact.exempt": null,
  "contact.peer_ring_key": o => `${String(o.generation)}:${String(o.key)}`,
  "contact.peer_intro": o => String(o.door_id),
  "contact.peer_names": o => `${String(o.at)}:${String(o.door_id)}`,
  "contact.named": o => `${String(o.at)}:${String(o.door_id)}`,
  "contact.revoke_deferred": o => `${String(o.gen)}:${String(o.door_id)}`,
  "contact.handover_refused": o => String(o.at),
  "contact.accept_unconfirmed": o => String(o.at),
  "contact.reply_door": o => `${String(o.at)}:${String(o.door_id)}`,
  "contact.intro_pending[].door": o => String(o.door_id),
};

/**
 * `target` with the unknown fields of `source` (same kind, `source` valid), at every depth:
 * the top level, each object of named fields both hold under a known field whose identity is
 * the same (`SINGLETON_ID`), and each element of a list both hold under a known field (matched
 * by `ELEMENT_ID`). A field already in `target` is kept unless `override` (then `source`'s value
 * stands). Nothing known is touched, and a known object or element `target` no longer holds is
 * not brought back. `whole` (a merge): which copy each object of both copies belongs to, and
 * `from` the copy `source` is. An object the merge took whole from a copy keeps that copy's
 * unknown fields: from the OTHER copy it takes only the fields it lacks, and only when that
 * copy's object there is the same value (`SINGLETON_ID`, `ELEMENT_ID`) — so no merged object
 * pairs one value's known fields with another value's unknown ones, and a field one copy of the
 * same value lacks is not lost to the merge's pick. A copy where anything changed; `target`
 * itself is never mutated.
 */
function carryInto(
  target: unknown,
  source: unknown,
  visits: Map<object, FieldVisit>,
  override: boolean,
  whole: ReadonlyMap<object, string> | null,
  from: string,
): unknown {
  if (!isObject(target) || !isObject(source)) return target;
  const visit = visits.get(source);
  if (!visit) return target;
  let out: Record<string, unknown> | null = null;
  const set = (k: string, v: unknown) => {
    out ??= { ...target };
    out[k] = v;
  };
  for (const k of visit.unknown) {
    if (override || !hasOwn(target, k)) set(k, source[k]);
  }
  for (const [k, sv] of Object.entries(source)) {
    if (visit.unknown.includes(k) || !hasOwn(target, k)) continue;
    const tv = target[k];
    if (isObject(sv) && isObject(tv)) {
      const owner = whole?.get(tv);
      if (owner === from || !sameSingleton(tv, sv, visits)) continue;
      // MUTATION: `override` for an object taken whole from the other copy — it pairs that
      //   copy's known fields with this copy's unknown ones.
      const next = carryInto(tv, sv, visits, owner === undefined && override, whole, from);
      if (next !== tv) set(k, next);
    } else if (Array.isArray(sv) && Array.isArray(tv)) {
      const next = carryList(tv, sv, visits, override, whole, from);
      if (next !== tv) set(k, next);
    }
  }
  return out ?? target;
}

/** The two are one value by their path's identity (`SINGLETON_ID`). */
function sameSingleton(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  visits: Map<object, FieldVisit>,
): boolean {
  const visit = visits.get(source);
  if (!visit) return false;
  const idOf = SINGLETON_ID[visit.what];
  if (idOf === undefined) throw new Error(`account record: no identity for ${visit.what}`);
  // MUTATION: true — a new ring key inherits the old key's later fields.
  return idOf === null || idOf(target) === idOf(source);
}

function carryList(
  target: unknown[],
  source: unknown[],
  visits: Map<object, FieldVisit>,
  override: boolean,
  whole: ReadonlyMap<object, string> | null,
  from: string,
): unknown[] {
  const byId = new Map<string, Record<string, unknown>>();
  let idOf: ((e: Record<string, unknown>) => string) | null = null;
  for (const e of source) {
    const visit = isObject(e) ? visits.get(e) : undefined;
    if (!visit) continue;
    idOf = ELEMENT_ID[visit.what] ?? null;
    if (!idOf) throw new Error(`account record: no element identity for ${visit.what}`);
    byId.set(idOf(e as Record<string, unknown>), e as Record<string, unknown>);
  }
  if (!idOf) return target;
  let changed = false;
  const out = target.map(t => {
    if (!isObject(t)) return t;
    const owner = whole?.get(t);
    if (owner === from) return t;
    const s = byId.get(idOf!(t));
    if (!s) return t;
    const next = carryInto(t, s, visits, owner === undefined && override, whole, from);
    if (next !== t) changed = true;
    return next;
  });
  return changed ? out : target;
}

/**
 * A rewrite by this build (`next`, built from the known fields of what it held) with every
 * field of `held` this build does not know carried through unchanged: a build never deletes a
 * field it does not understand. A tombstone on either side carries nothing (the fields went
 * with the value that held them). The record's size bound still applies at the seal
 * (`record-too-large`).
 * MUTATION: return `next` — a sibling on this build rewriting a contact a later build wrote
 *   drops the later build's fields for every device.
 */
export function carryUnknownFields(
  kind: RecordKind,
  next: RecordBody,
  held: RecordBody,
): RecordBody {
  if (isTombstone(next) || isTombstone(held)) return next;
  return carryInto(next, held, visitsOf(kind, held), false, null, "held") as RecordBody;
}

/** Whose unknown fields a union merge carries: both copies', the winner's alone, or none. */
type CarriedFrom = "both" | "winner" | "none";

/**
 * A merged body (built by a union merge from the known fields of both copies) with the unknown
 * fields of both: the loser's where the winner has none, and on a clash the WINNER's — the copy
 * whose known fields won the merge, so the unknown value travels with the state it was written
 * beside. An object the merge took whole from one copy keeps that copy's (`carryInto`'s
 * `whole`). `from` narrows it when the record would not fit its bound (`mergeRecordWithin`).
 */
function mergeUnknownFields(
  kind: RecordKind,
  merged: RecordBody,
  winner: RecordBody,
  loser: RecordBody,
  from: CarriedFrom,
): RecordBody {
  if (from === "none") return merged;
  const winnerVisits = visitsOf(kind, winner);
  const loserVisits = visitsOf(kind, loser);
  const whole = new Map<object, string>();
  for (const o of loserVisits.keys()) whole.set(o, "loser");
  for (const o of winnerVisits.keys()) whole.set(o, "winner");
  const fromLoser =
    from === "both" ? carryInto(merged, loser, loserVisits, false, whole, "loser") : merged;
  return carryInto(fromLoser, winner, winnerVisits, true, whole, "winner") as RecordBody;
}

// -----------------------------------------------------------------------------
// Seal and open
// -----------------------------------------------------------------------------

export interface PlainRecord {
  kind: RecordKind;
  key: string;
  /** The writer's hybrid clock (ms × 1024 + counter). */
  setAt: number;
  body: RecordBody;
}

export interface SealRecordInput extends PlainRecord {
  root: Uint8Array;
  userId: string;
  /** Test seam: the nonce. Production draws 24 random bytes. */
  nonce?: Uint8Array;
}

export interface SealedRecord {
  recordId: string;
  blob: Uint8Array;
}

function requireSetAt(setAt: unknown): asserts setAt is number {
  if (!Number.isSafeInteger(setAt) || (setAt as number) < 1) {
    throw malformed("set_at must be a positive integer");
  }
}

export function sealRecord(input: SealRecordInput): SealedRecord {
  const epoch = RECORDS_EPOCH;
  requireRootAndAccount(input.root, input.userId, epoch);
  requireKindAndKey(input.kind, input.key);
  requireSetAt(input.setAt);
  validateRecordBody(input.kind, input.body);
  const recordId = recordIdOf(
    deriveRecordIdKey(input.root, input.userId, epoch),
    input.kind,
    input.key,
  );
  const plain = canonicalBytes([
    LABEL_RECORD,
    CURRENT_SUITE.id,
    input.userId,
    recordId,
    epoch,
    input.kind,
    input.key,
    input.setAt,
    canonicalJson(input.body),
  ]);
  const padded = padPlaintext(plain, "content");
  const nonce = input.nonce ?? randomBytes(NONCE_BYTES);
  if (nonce.length !== NONCE_BYTES) throw malformed("the nonce must be 24 bytes");
  const box = secretboxSeal(deriveRecordKey(input.root, input.userId, epoch), nonce, padded);
  const blob = new Uint8Array(HEADER_BYTES + NONCE_BYTES + box.length);
  blob[0] = RECORD_FORMAT;
  blob[1] = CURRENT_SUITE.id;
  new DataView(blob.buffer).setUint32(2, epoch);
  blob.set(nonce, HEADER_BYTES);
  blob.set(box, HEADER_BYTES + NONCE_BYTES);
  // Refused here rather than sent: the server would refuse it `blob_size` for good.
  if (base64Length(blob.length) > MAX_RECORD_BLOB_BASE64) {
    throw new AccountRecordError(
      "record-too-large",
      `a ${input.kind} record seals to ${base64Length(blob.length)} base64 characters, past ${MAX_RECORD_BLOB_BASE64}`,
    );
  }
  return { recordId, blob };
}

const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4;

export interface OpenRecordInput {
  root: Uint8Array;
  /** What the reader expects: its own account. */
  userId: string;
  /** The id the row is filed under. */
  recordId: string;
  blob: Uint8Array;
}

export interface OpenedRecord extends PlainRecord {
  recordId: string;
  epoch: number;
}

const dec = new TextDecoder("utf-8", { fatal: true });
const text = (b: Uint8Array, what: string): string => {
  try {
    return dec.decode(b);
  } catch {
    throw malformed(`${what} is not valid UTF-8`);
  }
};
const num = (b: Uint8Array, what: string): number => {
  const s = text(b, what);
  if (!/^(0|[1-9][0-9]*)$/.test(s)) throw malformed(`${what} is not an integer`);
  const n = Number(s);
  if (!Number.isSafeInteger(n)) throw malformed(`${what} is out of range`);
  return n;
};

export function openRecord(input: OpenRecordInput): OpenedRecord {
  if (!RECORD_ID_PATTERN.test(input.recordId)) throw malformed("record_id is not 32 lowercase hex");
  const blob = input.blob;
  // The seal's bound holds on the way in too: a body carrying fields this build does not know
  // is still one record of at most MAX_RECORD_BLOB_BASE64.
  // Its own name: `record-too-large` is THIS device's seal refused, settled as a put that can
  // never land; this is a record another device's copy came with (a conflict, a listing).
  if (base64Length(blob.length) > MAX_RECORD_BLOB_BASE64) {
    throw new AccountRecordError(
      "record-received-too-large",
      `a record of ${base64Length(blob.length)} base64 characters, past ${MAX_RECORD_BLOB_BASE64}`,
    );
  }
  if (blob.length < HEADER_BYTES + NONCE_BYTES + MAC_BYTES) {
    throw malformed("too short to hold a header, a nonce and a box");
  }
  if (blob[0] !== RECORD_FORMAT) throw malformed(`format ${blob[0]} is not one this build reads`);
  // A fact about THIS build, before anything about the bytes: an unknown suite asks for an
  // update, a zero is not a suite at all.
  if (blob[1] === 0) throw malformed("the header names no cipher suite");
  const suite = requireKnownSuite(blob[1], "account record");
  const epoch = new DataView(blob.buffer, blob.byteOffset, blob.byteLength).getUint32(2);
  requireRootAndAccount(input.root, input.userId, epoch);
  const padded = secretboxOpenOrNull(
    deriveRecordKey(input.root, input.userId, epoch),
    blob.slice(HEADER_BYTES, HEADER_BYTES + NONCE_BYTES),
    blob.slice(HEADER_BYTES + NONCE_BYTES),
  );
  if (!padded) {
    throw new AccountRecordError(
      "record-decrypt-failed",
      "the box does not open under this account's root",
    );
  }
  let fields: Uint8Array[];
  try {
    fields = parseCanonical(unpadPlaintext(padded, "content"));
  } catch (e) {
    // The box opened, so the writer built it wrong: its own fact, never a decrypt failure.
    throw malformed(e instanceof Error ? e.message : String(e));
  }
  if (fields.length !== 9 || text(fields[0], "label") !== LABEL_RECORD) {
    throw malformed("not an account record");
  }
  const mismatch = (what: string) =>
    new AccountRecordError(
      "record-bound-mismatch",
      `the sealed ${what} differs from the row's or the reader's`,
    );
  if (num(fields[1], "suite") !== suite) throw mismatch("suite");
  if (text(fields[2], "user_id") !== input.userId) throw mismatch("account");
  if (text(fields[3], "record_id") !== input.recordId) throw mismatch("record id");
  if (num(fields[4], "epoch") !== epoch) throw mismatch("epoch");
  const kind = text(fields[5], "kind");
  const key = text(fields[6], "key");
  requireKindAndKey(kind, key);
  const setAt = num(fields[7], "set_at");
  requireSetAt(setAt);
  let body: unknown;
  const json = text(fields[8], "body");
  try {
    body = JSON.parse(json);
  } catch {
    throw malformed("the body is not JSON");
  }
  validateRecordBody(kind, body);
  if (canonicalJson(body) !== json) throw malformed("the body is not in its canonical form");
  // Filed under the id of what it says it is: a box sealed for one thing never stands for another.
  if (
    recordIdOf(deriveRecordIdKey(input.root, input.userId, epoch), kind, key) !== input.recordId
  ) {
    throw mismatch("kind and key (their id)");
  }
  return { recordId: input.recordId, epoch, kind, key, setAt, body };
}

// -----------------------------------------------------------------------------
// The writer's clock
// -----------------------------------------------------------------------------

/** The next `set_at` of a record whose last one was `previous` (a hybrid logical clock). */
export function nextSetAt(nowMs: number, previous: number | null): number {
  const wall = Math.floor(nowMs) * 1024;
  return previous === null ? wall : Math.max(wall, previous + 1);
}

/** The ms part of a `set_at`. */
export const setAtMs = (setAt: number): number => Math.floor(setAt / 1024);

// -----------------------------------------------------------------------------
// Merge, per kind
// -----------------------------------------------------------------------------

export interface MergeContext {
  nowMs: number;
  /** This device: the only writer of its own `door-pool`. */
  ownDeviceId: string;
}

/** Last writer wins on `set_at`; a tie (two devices on one clock value) goes to the larger body, so both sides pick one. */
function lastWriterWins(local: PlainRecord, remote: PlainRecord): PlainRecord {
  if (local.setAt !== remote.setAt) return local.setAt > remote.setAt ? local : remote;
  return canonicalJson(local.body) >= canonicalJson(remote.body) ? local : remote;
}

/**
 * Which of two copies of a contact record holds the relation's state (review fixes 5 and 6).
 *
 * A copy is ABOUT a DM (`dmOf`): its own conversation, or — on a record that names none — the DM
 * whose close left it (`ended_conv`). A DM's state only moves forward: requested → active →
 * ended, and a new relation is a new conversation (a request always draws one). Generations do
 * NOT order two copies of one DM: each device lays a received request at `max(asked, held + 1)`
 * of what IT held (`receivedGeneration`), so two siblings lay the same request at 2 and 3, and
 * the friendship accepted at 2 lost to the sibling's request at 3, for good.
 *
 *   two copies of               | decided by                                   | generation kept
 *   ----------------------------|----------------------------------------------|-----------------
 *   ONE DM (same `dmOf`)        | phase, then `state_at`:                      | the higher; an
 *                               |   requested_out / requested_in   1           | end over the DM
 *                               |   active                         2           | itself one above
 *                               |   closed, or the co_member /     3           | the DM's
 *                               |   closed a close of it left                  |
 *   different relations (other  | generation, then rank, then `state_at`:      | the winner's
 *   DMs, a co-member record     |   co_member                      0           |
 *   that ended no DM, two       |   requested_out / requested_in   1           |
 *   co-member records of        |   active                         2           |
 *   different ends)             |   closed                         3           |
 *
 * Every tie after that goes to the larger canonical body, so both sides pick one.
 *
 * So no stale copy undoes a later state of one DM (an active friendship is never a request
 * again, a close never comes back open), and every new relation still wins by its generation:
 * a request after an end, a co-member record after a removal. A pending request ranks above a
 * co-member record of the same generation (fix 6): a sibling that joined a group with the peer
 * from an older base, not having seen the request, laid `co_member` at the request's
 * generation, and it must not end the request (the requester erased the conversation, the
 * peer's accept was refused `no_such_request`). The group is kept by the `via_groups` union.
 */
const CONTACT_RANK: Record<ContactState, number> = {
  co_member: 0,
  requested_out: 1,
  requested_in: 1,
  active: 2,
  closed: 3,
};

const DM_PHASE: Record<ContactState, number> = {
  requested_out: 1,
  requested_in: 1,
  active: 2,
  closed: 3,
  co_member: 3,
};

/** The DM a copy is about: its conversation, or the one whose close left it. */
const dmOf = (c: ContactBody): string | undefined =>
  isCoMemberConversationId(c.conversation_id) ? c.ended_conv : c.conversation_id;

/** The copy that holds the relation's state, and the generation the merge keeps. */
function relationWinner(
  local: ContactBody,
  remote: ContactBody,
): { st: ContactBody; generation: number } {
  const dm = dmOf(local);
  const sameDm = dm !== undefined && dm === dmOf(remote);
  // MUTATION: generation first for one DM too — the sibling's request laid at 3 undoes the
  //   friendship accepted at 2, and a sibling's close from a lower base is undone by it.
  const key = (c: ContactBody) =>
    sameDm ? [DM_PHASE[c.state], c.state_at] : [c.generation, CONTACT_RANK[c.state], c.state_at];
  const lk = key(local);
  const rk = key(remote);
  const i = lk.findIndex((v, n) => v !== rk[n]);
  const remoteWins = i >= 0 ? rk[i] > lk[i] : canonicalJson(remote) > canonicalJson(local);
  const st = remoteWins ? remote : local;
  if (!sameDm) return { st, generation: st.generation };
  const other = remoteWins ? local : remote;
  // An end that left no conversation, over a copy of the DM it ended: a new generation above
  // it, as `closedRecord` lays it, whichever generation the DM's copy was laid at.
  // MUTATION: the higher alone — the end can share a generation with a sibling's copy of
  //   another relation laid from the same base, and lose to it by rank.
  const above =
    isCoMemberConversationId(st.conversation_id) && !isCoMemberConversationId(other.conversation_id)
      ? other.generation + 1
      : other.generation;
  return { st, generation: Math.max(st.generation, above) };
}

const byDoorId = <T extends { door_id: string }>(a: T, b: T) =>
  a.door_id < b.door_id ? -1 : a.door_id > b.door_id ? 1 : 0;

/** A door past its life by more than a day is dropped from a merged list. */
const DOOR_GRACE_MIN = 1440;

/** A handed door as this build writes it: the legacy stamp (`peer_held_at`) is never carried on. */
export function withoutLegacyStamp(d: DoorToPeer): DoorToPeer {
  if (!("peer_held_at" in d)) return d;
  const { peer_held_at: _legacy, ...rest } = d as DoorToPeer & { peer_held_at?: number };
  return rest;
}

/** Of two stamped words, the later; a tie the larger (canonical JSON), so both sides agree. */
function laterWord<T extends { at: number }>(a: T | undefined, b: T | undefined): T | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonicalJson(a) >= canonicalJson(b) ? a : b;
}

/** Two rotations' deferred-revoke marks: the higher generation; for one, the lower `until`. */
function laterDeferral(
  a: ContactBody["revoke_deferred"],
  b: ContactBody["revoke_deferred"],
): ContactBody["revoke_deferred"] {
  if (!a) return b;
  if (!b) return a;
  if (a.gen !== b.gen) return a.gen > b.gen ? a : b;
  if (a.until !== b.until) return a.until < b.until ? a : b;
  // Two marks of one generation, one end (two devices' rotations from one base raise the
  // generation once more at the merge, so this is a tie only a broken copy makes): the larger,
  // so both sides pick one, as `laterWord` does.
  // MUTATION: the first copy kept — two siblings' merges keep different marks for good.
  return canonicalJson(a) >= canonicalJson(b) ? a : b;
}

/**
 * The other copy holds the same received request, with its tier check cleared. The
 * same request is the same conversation: two siblings may lay it at two generations.
 */
function judgedElsewhere(pending: ContactBody, other: ContactBody): boolean {
  return (
    other.state === "requested_in" &&
    other.conversation_id === pending.conversation_id &&
    other.tier_check === undefined
  );
}

function mergeContact(local: ContactBody, remote: ContactBody, nowMs: number): ContactBody {
  const nowMin = Math.floor(nowMs / 60_000);
  const { st, generation } = relationWinner(local, remote);

  const from = new Map<string, DoorFromPeer>();
  for (const d of [...local.doors_from_peer, ...remote.doors_from_peer]) {
    const held = from.get(d.door_id);
    const closed = Math.max(held?.closed_at ?? -1, d.closed_at ?? -1);
    // When it was first received: the earlier of the two copies' (a copy without the field is
    // silent on it). MUTATION: the later kept — a sibling's re-delivery makes an old door rank as
    // the newest, and it is named as held over the door the peer handed last.
    const received = [held?.received_at, d.received_at].filter((v): v is number => v !== undefined);
    // A roster version that listed its issuer: the lower of the two (either lists it; the lower
    // lets a roster newer than it prove the removal sooner). MUTATION: dropped — a sibling's copy
    // without it leaves a removed device's door open for its week.
    const listed = [held?.listed_in, d.listed_in].filter((v): v is number => v !== undefined);
    const next: DoorFromPeer = { ...(held ?? d) };
    if (closed >= 0) next.closed_at = closed;
    else delete next.closed_at;
    if (received.length > 0) next.received_at = Math.min(...received);
    if (listed.length > 0) next.listed_in = Math.min(...listed);
    from.set(d.door_id, next);
  }
  // A handed door past its expiry and grace is closed on the server: it leaves
  // the record, so a contact's record holds the doors of about one TTL, not
  // every renewal since the relation began.
  // A revocation of every handed door raised `to_gen` (`revokeAllHandedTo`): the higher wins, and
  // a door handed under a lower one is gone on both sides — a sibling's copy from before the
  // revocation cannot bring it back, stamped or counted.
  // MUTATION: a plain union by id — the revoked doors return from a sibling and read as stated,
  //   and the rotation that revoked them fires again every hour.
  // Two revocations from one base: both raised the same generation, each by its own
  // device, and neither saw the door the other handed after it, which may have gone to a device
  // the first one's revocation removed. The generation is raised once more and both go; the door pass
  // hands the peer one door again (`handoverDue`), and each device revokes on the server the doors
  // it issued that no record lists (`revokeUnlistedIssuedDoors`). The device kept is the larger,
  // so both sides pick one.
  // MUTATION: the shared generation kept — a door handed to a device the other sibling's
  //   revocation removed stays open under the new generation.
  const lb = local.to_gen_by;
  const rb = remote.to_gen_by;
  const collided =
    lb !== undefined &&
    rb !== undefined &&
    lb !== rb &&
    local.to_gen !== undefined &&
    local.to_gen === remote.to_gen
      ? { larger: lb > rb ? lb : rb }
      : null;
  const toGen = Math.max(local.to_gen ?? 0, remote.to_gen ?? 0) + (collided ? 1 : 0);
  const toGenBy = collided
    ? collided.larger
    : (local.to_gen ?? 0) > (remote.to_gen ?? 0)
      ? lb
      : (remote.to_gen ?? 0) > (local.to_gen ?? 0)
        ? rb
        : (lb ?? rb);
  // Doors revoked one by one: the union, each kept until a day past its expiry, and
  // a handed door either copy revoked is gone from both — as `to_gen` does for all of them.
  // MUTATION: the revocations not merged — a refused hand-over's door returns from a sibling,
  //   counts as the newest hand, and the pass owes the peer nothing for an epoch.
  const revoked = new Map<string, { door_id: string; expires_min: number }>();
  for (const r of [...(local.revoked_to ?? []), ...(remote.revoked_to ?? [])]) {
    if (r.expires_min + DOOR_GRACE_MIN <= nowMin) continue;
    if (!revoked.has(r.door_id)) revoked.set(r.door_id, r);
  }
  const to = new Map<string, DoorToPeer>();
  for (const d of [...local.doors_to_peer, ...remote.doors_to_peer]) {
    if (d.expires_min + DOOR_GRACE_MIN <= nowMin) continue;
    if ((d.gen ?? 0) < toGen || revoked.has(d.door_id)) continue;
    const held = to.get(d.door_id);
    // Sealed (with its proof, or plain), queued by a hand-over, or handed in a box, on either
    // copy: so on both (6e U1). Each flag only ever turns on, so the union is
    // the newest word: a sibling's copy from before the seal cannot make the hand-over unsealed.
    // MUTATION: the first copy's flags kept — a sibling's merge unsays the seal, and the pass
    //   holds the contact's next hand-over as if the last one were still on its way.
    const flag = (k: "proofed" | "box" | "plain" | "queued" | "parked") =>
      held?.[k] === true || d[k] === true ? { [k]: true } : {};
    to.set(d.door_id, {
      ...(held ?? withoutLegacyStamp(d)),
      ...flag("proofed"),
      ...flag("box"),
      ...flag("plain"),
      ...flag("queued"),
      ...flag("parked"),
    });
  }

  const ringKey = (() => {
    const l = local.peer_ring_key;
    const r = remote.peer_ring_key;
    if (!l) return r;
    if (!r) return l;
    if (r.generation !== l.generation) return r.generation > l.generation ? r : l;
    // One generation, two keys: never so from one honest peer; the larger is kept on both sides.
    return r.key > l.key ? r : l;
  })();
  const intro = (() => {
    const l = local.peer_intro;
    const r = remote.peer_intro;
    if (!l) return r;
    if (!r) return l;
    // One door on both sides: closed if either side saw it closed (as `doors_from_peer`),
    // so a sibling's record that still holds it open cannot reopen it.
    if (l.door_id === r.door_id) {
      const closed = Math.max(l.closed_at ?? -1, r.closed_at ?? -1);
      const door = { door_id: l.door_id, token: l.token, expires_min: l.expires_min };
      return closed >= 0 ? { ...door, closed_at: closed } : door;
    }
    return r.expires_min > l.expires_min ? r : l;
  })();
  const exempt =
    remote.exempt.set_at > local.exempt.set_at ||
    (remote.exempt.set_at === local.exempt.set_at &&
      canonicalJson(remote.exempt) > canonicalJson(local.exempt))
      ? remote.exempt
      : local.exempt;

  const merged: ContactBody = {
    conversation_id: st.conversation_id,
    generation,
    state: st.state,
    state_at: st.state_at,
    doors_from_peer: [...from.values()]
      .filter(d => d.expires_min + DOOR_GRACE_MIN > nowMin)
      .sort(byDoorId),
    doors_to_peer: [...to.values()].sort(byDoorId),
    exempt,
  };
  // The wire generation belongs to the relation that won the state, and it stays
  // the DM's when the merge keeps a higher generation than the winner's own.
  // MUTATION: dropped — a sibling's merge loses it and its accept names a generation the
  //   requester never asked under, which drops it.
  if (!isCoMemberConversationId(st.conversation_id)) {
    const wire = st.wire_gen ?? st.generation;
    if (wire !== generation) merged.wire_gen = wire;
  }
  // The DM an end left no conversation for (fixes 5/6): it goes with the state it belongs to.
  if (st.ended_conv !== undefined) merged.ended_conv = st.ended_conv;
  // A request's tier check: pending only while no copy of THAT relation says it was
  // judged. The judgement only clears it (a refusal closes the record, which wins by rank), so a
  // copy of the same request without it is the later word.
  // MUTATION: the state winner's kept — a sibling's older copy hides a request already allowed.
  if (st.tier_check === "pending" && !judgedElsewhere(st, st === remote ? local : remote)) {
    merged.tier_check = "pending";
  }
  if (ringKey) merged.peer_ring_key = ringKey;
  if (intro) merged.peer_intro = intro;
  if (toGen > 0) merged.to_gen = toGen;
  if (toGen > 0 && toGenBy !== undefined) merged.to_gen_by = toGenBy;
  // Two words with their instant: the later wins on either side (a word that names no door,
  // or another, supersedes an older one — a merge with a sibling's copy from before it cannot
  // bring the older back). A tie goes to the larger, so both sides pick one.
  // MUTATION: the local word kept — a sibling's older copy unsays the peer's newest statement.
  const peerNames = laterWord(local.peer_names, remote.peer_names);
  if (peerNames) merged.peer_names = peerNames;
  const named = laterWord(local.named, remote.named);
  if (named) merged.named = named;
  if (revoked.size > 0) merged.revoked_to = [...revoked.values()].sort(byDoorId);
  // A rotation's deferred revoke: the newer rotation's mark, and for one
  // rotation the end of the wait over the wait.
  // MUTATION: the local mark kept — a sibling merging the primary's rotation has no mark and
  //   revokes its issued doors at once, ahead of the hand-over.
  const deferred = laterDeferral(local.revoke_deferred, remote.revoke_deferred);
  if (deferred) merged.revoke_deferred = deferred;
  // The later word on a refusal wins: a refusal's back-off, or a landed hand-over's end of it.
  // Round 6c's `handover_refused_at` is not carried on (`handover_refused` supersedes it).
  const refused = laterWord(local.handover_refused, remote.handover_refused);
  if (refused) merged.handover_refused = refused;
  // The groups either device holds the relation through, and the introductions
  // either still waits on, are facts of both: a union, never one side's list. A
  // group leaves through `reconcileViaGroups`, which writes the shorter list after
  // the merge, so the union cannot resurrect it for long.
  const groups = [...new Set([...(local.via_groups ?? []), ...(remote.via_groups ?? [])])].sort();
  if (groups.length > 0) merged.via_groups = groups;
  const pend = new Map<string, IntroPending>();
  for (const e of [...(local.intro_pending ?? []), ...(remote.intro_pending ?? [])]) {
    pend.set(`${e.conversation_id}:${e.door.door_id}`, e);
  }
  if (pend.size > 0) merged.intro_pending = [...pend.values()].slice(0, 8);
  const asked = Math.max(local.intro_asked_at ?? -1, remote.intro_asked_at ?? -1);
  if (asked >= 0) merged.intro_asked_at = asked;
  const relayed = Math.max(local.intro_relayed_at ?? -1, remote.intro_relayed_at ?? -1);
  if (relayed >= 0) merged.intro_relayed_at = relayed;
  // Two devices told different versions: the LOWER is kept. A floor too low only makes a roster
  // proof longer (its older links are skipped by the reader); one too high leaves a gap the
  // reader refuses.
  // MUTATION: the higher kept — a peer whose trust moved back is proved a chain it cannot walk.
  const holds = [local.peer_holds_roster, remote.peer_holds_roster].filter(
    (v): v is number => v !== undefined,
  );
  if (holds.length > 0) merged.peer_holds_roster = Math.min(...holds);
  // The higher wins: either device's re-hand for that revocation revoked the doors.
  const rehanded = Math.max(local.rehanded_for_roster ?? -1, remote.rehanded_for_roster ?? -1);
  if (rehanded >= 0) merged.rehanded_for_roster = rehanded;
  // The later lookup wins: either device's lookup spent the day's token for this contact.
  const looked = Math.max(local.doorless_lookup_at ?? -1, remote.doorless_lookup_at ?? -1);
  if (looked >= 0) merged.doorless_lookup_at = looked;
  // Both copies project the same verified facts; a copy that has one keeps it.
  const handle = local.verified_handle ?? remote.verified_handle;
  if (handle !== undefined) merged.verified_handle = handle;
  const key = local.pinned_account_key ?? remote.pinned_account_key;
  if (key !== undefined) merged.pinned_account_key = key;
  // The accept's wait belongs to the relation that won the state (a new relation starts without
  // one): of the copies of that conversation, every door either names, the earlier accept, and
  // the clear of either — a sibling's copy from before the clear never brings the wait back.
  // MUTATION: the state winner's kept — a sibling's older copy brings back a wait the requester
  //   answered, and the doorless reach sends the accept again.
  const unconfirmed = mergedAccept(
    [local, remote]
      .filter(c => c.conversation_id === st.conversation_id)
      .map(c => c.accept_unconfirmed),
  );
  if (unconfirmed) merged.accept_unconfirmed = unconfirmed;
  // The request's own facts go with its conversation: when it was asked (one value for one
  // request; the earlier if two copies differ), and the reply door it handed last.
  // MUTATION: dropped — a sibling's merge loses when the request was asked, and it never closes.
  const sameRelation = [local, remote].filter(c => c.conversation_id === st.conversation_id);
  const askedAts = sameRelation.map(c => c.asked_at).filter((v): v is number => v !== undefined);
  if (askedAts.length > 0) merged.asked_at = Math.min(...askedAts);
  const reply = laterWord(sameRelation[0]?.reply_door, sameRelation[1]?.reply_door);
  if (reply && st.reply_door !== undefined) merged.reply_door = reply;
  return merged;
}

/** Two copies' accept waits as one: the union of the doors (8 kept, in id order: both sides keep the same), the earlier `at`, either clear. */
function mergedAccept(
  words: ReadonlyArray<ContactBody["accept_unconfirmed"]>,
): ContactBody["accept_unconfirmed"] {
  const held = words.filter((w): w is NonNullable<typeof w> => w !== undefined);
  if (held.length === 0) return undefined;
  const doors = [...new Set(held.flatMap(w => w.door_ids))].sort().slice(-8);
  const clears = held.map(w => w.cleared_at).filter((v): v is number => v !== undefined);
  return {
    at: Math.min(...held.map(w => w.at)),
    door_ids: doors,
    ...(clears.length > 0 ? { cleared_at: Math.min(...clears) } : {}),
  };
}

/**
 * The own doors two devices hold: their union by id, a door closed on either side closed
 * (`closed_at` = max), as a contact's doors merge — a closed own door never comes back from a
 * device that still held it open.
 * MUTATION: a plain union — the first device with the old record reopens the closed door, and
 *   the primary answers "current" and never mints.
 */
function mergeOwnDoors(a: readonly PoolDoor[], b: readonly PoolDoor[], nowMs: number): PoolDoor[] {
  const closedAt = new Map<string, number>();
  for (const d of [...a, ...b]) {
    if (d.closed_at !== undefined) {
      closedAt.set(d.door_id, Math.max(closedAt.get(d.door_id) ?? -1, d.closed_at));
    }
  }
  return unionDoors(a, b, nowMs).map(d => {
    const closed = closedAt.get(d.door_id);
    return closed === undefined ? d : { ...d, closed_at: closed };
  });
}

function unionDoors<T extends HeldDoorToken>(a: readonly T[], b: readonly T[], nowMs: number): T[] {
  const nowMin = Math.floor(nowMs / 60_000);
  const byId = new Map<string, T>();
  for (const d of [...a, ...b]) if (!byId.has(d.door_id)) byId.set(d.door_id, d);
  return [...byId.values()].filter(d => d.expires_min + DOOR_GRACE_MIN > nowMin).sort(byDoorId);
}

/** At most this many seen marks in the record: far past the notices an account holds at once. */
export const NOTICES_SEEN_MAX = 128;
/** A notice key's bound (`system:` + an id, `sub_ending:` + an id and an instant). */
export const NOTICE_SEEN_KEY_MAX = 200;
/** A mark is kept this long past its notice's end, so a device whose clock runs behind still holds it. */
export const NOTICE_SEEN_KEPT_PAST_END_MS = 24 * 60 * 60 * 1000;

/**
 * The seen marks of two copies, as one: the union by key (the later `until` kept), without the
 * marks whose notice ended more than `NOTICE_SEEN_KEPT_PAST_END_MS` before `nowMs`, at most
 * `NOTICES_SEEN_MAX` (the notices that end last kept), by key. Pure and symmetric: it is the
 * merge, and the write of a device that saw more (`recordNoticesSeen`).
 */
export function mergeNoticesSeen(
  a: readonly NoticeSeenEntry[],
  b: readonly NoticeSeenEntry[],
  nowMs: number,
): NoticeSeenEntry[] {
  return mergeNoticeMarks(a, b, nowMs, NOTICES_SEEN_MAX);
}

/**
 * At most this many marks in each list of `notices-closed`: the write
 * refuses past it (`NoticesClosedFullError`), and the record holds no more. The MERGE of two
 * devices' copies is bounded by the same figure and keeps the marks that end LAST
 * (`mergeNoticeMarks`, deterministic and symmetric): when two devices' union passes 64 live marks,
 * the ones that end soonest are dropped and their notices show again on every device. A wider
 * record bound for merges was weighed and refused: two lists of 128 real keys (`sub_ending:` + an
 * id + an instant, 72 characters) do not seal under `MAX_RECORD_BLOB_BASE64`. Reaching it needs
 * two devices that each closed or deleted dozens of live notices at once.
 */
export const NOTICES_CLOSED_MAX = 64;
/**
 * A key's bound in `notices-closed`: two full lists of the longest keys seal under
 * `MAX_RECORD_BLOB_BASE64` (notices-closed-two-devices.test.ts seals one). Real keys are under 80.
 */
export const NOTICE_CLOSED_KEY_MAX = 120;
/** At most this many request keys in one close (`dismissRequestsRow` refuses past it). */
export const REQUESTS_CLOSED_MAX = 128;
/**
 * At most this many request keys in the record: the union of two closes
 * (`mergeRequestsClosed`). A merge past it keeps the first by key (deterministic and symmetric);
 * a key dropped draws the row again, never hides a request.
 */
export const REQUESTS_CLOSED_RECORD_MAX = 2 * REQUESTS_CLOSED_MAX;
/**
 * A request key's bound (`join:` + two ids is the longest, 78): a full record of the longest keys
 * seals under `MAX_RECORD_BLOB_BASE64` (notices-closed-two-devices.test.ts seals one).
 */
export const REQUEST_CLOSED_KEY_MAX = 80;

/**
 * Two copies of `requests-closed`, as one: the union of their keys, by key, at most
 * `REQUESTS_CLOSED_RECORD_MAX` (the first by key kept). A close REPLACES the set on the device
 * that makes it; a merge runs only when another device's close landed first (a lost
 * compare-and-set, or a laid copy over an unsent put), so both closes stand: a request either
 * device closed the row over stays closed. Pure and symmetric.
 */
export function mergeRequestsClosed(a: readonly string[], b: readonly string[]): string[] {
  return [...new Set([...a, ...b])]
    .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
    .slice(0, REQUESTS_CLOSED_RECORD_MAX);
}

/**
 * The notice marks of two copies of a list, as one: the union by key (the later `until` kept),
 * without the marks whose notice ended more than `NOTICE_SEEN_KEPT_PAST_END_MS` before `nowMs`,
 * at most `max` (the notices that end last kept), by key. Pure and symmetric: the merge of every
 * notice list (`notices-seen`, both lists of `notices-closed`), and the write of the device that
 * adds marks to one.
 */
export function mergeNoticeMarks(
  a: readonly NoticeMark[],
  b: readonly NoticeMark[],
  nowMs: number,
  max: number,
): NoticeMark[] {
  const byKey = new Map<string, number>();
  for (const e of [...a, ...b]) {
    const held = byKey.get(e.key);
    if (held === undefined || e.until > held) byKey.set(e.key, e.until);
  }
  return [...byKey.entries()]
    .filter(([, until]) => until + NOTICE_SEEN_KEPT_PAST_END_MS >= nowMs)
    .map(([key, until]) => ({ key, until }))
    .sort((x, y) => y.until - x.until || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0))
    .slice(0, max)
    .sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
}

/** The kinds whose merge builds a new body from both copies (the others keep one copy whole). */
const UNION_MERGED = new Set<RecordKind>([
  "contact",
  "own-doors",
  "notices-seen",
  "notices-closed",
  "requests-closed",
]);

/**
 * The record two devices' versions of one (kind, key) converge on. Pure and symmetric for every
 * kind but `door-pool`, whose only writer is the device it names.
 *
 * Fields a later build wrote survive it: a kind kept whole by last writer
 * wins (or the door pool's writer) keeps the kept copy's whole, and a union merge carries both
 * copies' (`mergeUnknownFields`), the winner's value on a clash — a contact's winner is the copy
 * that holds the relation's state (`relationWinner`); the other union kinds have none, so it is the
 * last writer's (`lastWriterWins`, `set_at` then the larger body).
 * MUTATION: the merged body alone — two devices on this build merging a later build's copy
 *   drop its fields for good.
 */
export function mergeRecord(
  local: PlainRecord,
  remote: PlainRecord,
  ctx: MergeContext,
): PlainRecord {
  return mergeCarrying(local, remote, ctx, "both");
}

function mergeCarrying(
  local: PlainRecord,
  remote: PlainRecord,
  ctx: MergeContext,
  from: CarriedFrom,
): PlainRecord {
  if (local.kind !== remote.kind || local.key !== remote.key) {
    throw malformed("merge of two different records");
  }
  const merged = mergeKnownFields(local, remote, ctx);
  if (!UNION_MERGED.has(local.kind)) return merged;
  const remoteWins =
    local.kind === "contact"
      ? relationWinner(local.body as ContactBody, remote.body as ContactBody).st === remote.body
      : lastWriterWins(local, remote) === remote;
  const [winner, loser] = remoteWins ? [remote, local] : [local, remote];
  return {
    ...merged,
    body: mergeUnknownFields(local.kind, merged.body, winner.body, loser.body, from),
  };
}

/**
 * The base64 length `sealRecord` gives `rec` for `userId` (the record id is always 32 hex
 * characters and the nonce a fixed size, so the length is the plaintext's alone).
 */
export function sealedBase64Length(rec: PlainRecord, userId: string): number {
  const plain = canonicalBytes([
    LABEL_RECORD,
    CURRENT_SUITE.id,
    userId,
    "0".repeat(32),
    RECORDS_EPOCH,
    rec.kind,
    rec.key,
    rec.setAt,
    canonicalJson(rec.body),
  ]);
  return base64Length(
    HEADER_BYTES + NONCE_BYTES + padPlaintext(plain, "content").length + MAC_BYTES,
  );
}

const fits = (rec: PlainRecord, userId: string) =>
  sealedBase64Length(rec, userId) <= MAX_RECORD_BLOB_BASE64;

/**
 * What became of the unknown fields when the record with all of them would not fit its bound:
 * nothing (`null`), the loser's left out (`loser`), or every one left out (`all`).
 */
export type UnknownFieldsDropped = null | "loser" | "all";

/**
 * `mergeRecord`, held to the record's size bound. Two copies that each fit
 * can carry unknown fields that do not fit together; a merge stored that way could never be put
 * (`record-too-large` at every seal, for good). So the carried fields give way, never the known
 * ones: the loser's first, then the winner's — a named outcome the caller logs, and a record that
 * is put. Known fields alone fit by their own bounds; if even they do not, the seal says so.
 * MUTATION: the full merge kept — the merge is stored and every later put of it is refused.
 */
export function mergeRecordWithin(
  local: PlainRecord,
  remote: PlainRecord,
  ctx: MergeContext & { userId: string },
): { record: PlainRecord; unknownDropped: UnknownFieldsDropped } {
  const full = mergeCarrying(local, remote, ctx, "both");
  if (fits(full, ctx.userId)) return { record: full, unknownDropped: null };
  const winnerOnly = mergeCarrying(local, remote, ctx, "winner");
  if (fits(winnerOnly, ctx.userId)) return { record: winnerOnly, unknownDropped: "loser" };
  return { record: mergeCarrying(local, remote, ctx, "none"), unknownDropped: "all" };
}

/**
 * `carryUnknownFields`, held to the bound the same way: a rewrite whose carried fields would
 * not fit beside what this build wrote is the writer's body alone (`dropped: true`, logged by
 * the caller), never a record that can never be put.
 */
export function carryUnknownFieldsWithin(
  rec: PlainRecord,
  held: RecordBody,
  userId: string,
): { body: RecordBody; dropped: boolean } {
  const body = carryUnknownFields(rec.kind, rec.body, held);
  if (body === rec.body || fits({ ...rec, body }, userId)) return { body, dropped: false };
  return { body: rec.body, dropped: true };
}

function mergeKnownFields(local: PlainRecord, remote: PlainRecord, ctx: MergeContext): PlainRecord {
  const setAt = Math.max(local.setAt, remote.setAt);
  switch (local.kind) {
    case "contact":
      return {
        ...local,
        setAt,
        body: mergeContact(local.body as ContactBody, remote.body as ContactBody, ctx.nowMs),
      };
    case "own-doors":
      return {
        ...local,
        setAt,
        body: {
          doors: mergeOwnDoors(
            (local.body as OwnDoorsBody).doors,
            (remote.body as OwnDoorsBody).doors,
            ctx.nowMs,
          ),
        },
      };
    case "notices-seen":
      return {
        ...local,
        setAt,
        body: {
          seen: mergeNoticesSeen(
            (local.body as NoticesSeenBody).seen,
            (remote.body as NoticesSeenBody).seen,
            ctx.nowMs,
          ),
        },
      };
    case "notices-closed": {
      const l = local.body as NoticesClosedBody;
      const r = remote.body as NoticesClosedBody;
      return {
        ...local,
        setAt,
        body: {
          deleted: mergeNoticeMarks(l.deleted, r.deleted, ctx.nowMs, NOTICES_CLOSED_MAX),
          dismissed: mergeNoticeMarks(l.dismissed, r.dismissed, ctx.nowMs, NOTICES_CLOSED_MAX),
        },
      };
    }
    case "requests-closed":
      return {
        ...local,
        setAt,
        body: {
          closed: mergeRequestsClosed(
            (local.body as RequestsClosedBody).closed,
            (remote.body as RequestsClosedBody).closed,
          ),
        },
      };
    case "door-pool":
      // Written by the device it names only: that device's own copy stands, any other
      // device takes the writer's.
      return local.key === ctx.ownDeviceId ? { ...local, setAt } : remote;
    default:
      return lastWriterWins(local, remote);
  }
}
