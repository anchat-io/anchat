/**
 * The group state chain, link v4: the chain becomes the
 * group's AUTHORITY, not only its roster.
 *
 * WHY v4, AND WHY ITS OWN FILE
 *
 * A v3 link records who is in the group and nothing else (`canonical.ts`
 * `GroupStateLinkFields`). Everything the server decided about a private group
 * (roles, owner, settings, rooms, acceptance) was outside it. This version takes the
 * server out of private groups, so those facts move INTO the signed link, and
 * `groupRules.ts` is the one function that says who may change which of them.
 *
 * The v3 link (`canonical.ts`, `groupState.ts`, `groupStateWire.ts`) is NOT
 * touched here: public groups still keep their chain on the server's guard
 * (`oramahost/groupstateguard.go`). It is a different group class,
 * not a second reader of the same group: no private group is ever read as v3
 * (devnet's are wiped), and a v3 blob handed to this decoder is
 * refused by its label (`GROUP_LINK_VERSION`).
 *
 * This file lives apart from `canonical.ts` because the link carries tier
 * certificates and `tierCert.ts` already builds on `canonicalBytes`; a link
 * module that both import would be a cycle.
 *
 * A LINK IS A SNAPSHOT AFTER THE CHANGE (v3's rule): verifiable without
 * replaying. `kind` says which change it is; the rules check that the snapshot
 * differs from the one before in exactly the way that kind allows.
 *
 * CANONICAL ORDER (all framed by `canonicalBytes`): label, suite,
 * conversation id, seq, prev hash, kind, members (count, then per member sorted
 * by user id: id, account key, role, status, joined-at-seq), settings (name,
 * description, avatar flag + cid + key, screenshot block, member list hidden,
 * background id, settings json), rooms (count, then per room sorted by room id:
 * room id, conversation id, name, emoji, description, is-default, sort order),
 * tier certificates (count, then each certificate's wire bytes sorted by user
 * id then bytes), proof (flag + bytes), author, created at. Booleans are "1" /
 * "0"; an absent avatar or proof is flag "0" with empty bytes, so an absent
 * value and an empty one are different bytes.
 */

import { sha256 } from "@/data/crypto/core";
import { concat, stringToBytes } from "@/data/crypto/utils/encoding";
import {
  signWithAccountIdentity,
  verifyAccountIdentitySignature,
  type AccountIdentityKeyPair,
} from "./accountIdentity";
import { canonicalBytes, parseCanonical } from "./canonical";
import { requireKnownSuite } from "./cipherSuite";
import { parseStrictTime } from "./strictTime";
import { decodeTierCert, encodeTierCert, type TierCert } from "./tierCert";

const LABEL_GROUP_STATE_V4 = "anchat-group-state-v4";
const LABEL_GROUP_STATE_HASH_V4 = "anchat-group-state-hash-v4";
/** The v3 labels, named only to refuse them by name. */
const LABELS_REFUSED_AS_OLD = new Set(["anchat-group-state-v3", "anchat-group-state-v2"]);

export const GROUP_GENESIS_PREV_HASH = new Uint8Array(32);

export type GroupRole = "OWNER" | "ADMIN" | "MEMBER";
export type GroupMemberStatus = "INVITED" | "ACCEPTED";

export const GROUP_LINK_KINDS = [
  "genesis",
  "invite",
  "accept",
  "decline",
  "cancel",
  "remove",
  "leave",
  "role",
  "owner",
  "settings",
  "room",
  "rekey",
  "succession",
  "delete",
  // The owner's restate, applied whatever came before it, judged only with
  // `sig_owner` verified (`judgeRestate`); never an extension (`judgeExtension` refuses it).
  "restate",
  // A member's key rotation. Changes nothing in the state; the new publics
  // travel as the keys claim beside the link, and the entry carries `clear.keys`.
  "keys",
  // An admin re-records a listed member's keys from its signed request
  // (embedded beside the link). Managerial; changes nothing in the state.
  "rejoin",
  // An admin offers to take the ownership, its offer (signed with its
  // account key) beside the link. Changes nothing in the state; the owner's root
  // entry carrying the `owner` link that names it does.
  "owner-offer",
] as const;
export type GroupLinkKind = (typeof GROUP_LINK_KINDS)[number];

export interface GroupMemberV4 {
  userId: string;
  /** `I_acct`, the key a safety number binds. Never changes for a user id in a chain. */
  accountPublicKey: Uint8Array;
  role: GroupRole;
  status: GroupMemberStatus;
  /**
   * The chain seq at which this member's `accept` link was written: the floor of
   * the join, a number of THIS chain and never a server seq. 0 while
   * INVITED, and for the creator.
   */
  joinedAtSeq: number;
}

export interface GroupAvatarRef {
  cid: string;
  key: string;
}

/** The `conversations` columns of a group that the server used to hold. */
export interface GroupSettings {
  name: string;
  description: string;
  avatar: GroupAvatarRef | null;
  screenshotBlock: boolean;
  memberListHidden: boolean;
  backgroundId: string;
  settingsJson: string;
}

export interface GroupRoom {
  roomId: string;
  conversationId: string;
  name: string;
  emoji: string;
  description: string;
  isDefault: boolean;
  sortOrder: number;
}

export interface GroupStateLinkV4Fields {
  suite: number;
  conversationId: string;
  /** Position in the chain; 0 is the genesis. */
  seq: number;
  /** Hash of the link this one extends; all-zero for genesis. */
  prevStateHash: Uint8Array;
  kind: GroupLinkKind;
  /** The membership AFTER this change (a departed member is absent). */
  members: ReadonlyArray<GroupMemberV4>;
  settings: GroupSettings;
  rooms: ReadonlyArray<GroupRoom>;
  /** Tier certificates the rules of this link ask for. */
  tierCerts: ReadonlyArray<TierCert>;
  /** Succession and the delete that closes a vanished owner's group: the vanish proof. Otherwise null. */
  proof: Uint8Array | null;
  /** The member whose `I_acct` signs the link. */
  authorUserId: string;
  /** Strict ISO time (`strictTime.ts`). */
  createdAt: string;
}

export interface SignedGroupStateLinkV4 extends GroupStateLinkV4Fields {
  authorSig: Uint8Array;
}

const byUserId = (a: { userId: string }, b: { userId: string }): number =>
  a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
}

/** The certificates in the one order their bytes are written. */
function sortedCerts(certs: ReadonlyArray<TierCert>): Uint8Array[] {
  return certs
    .map(c => ({ userId: c.userId, bytes: encodeTierCert(c) }))
    .sort((a, b) =>
      a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : compareBytes(a.bytes, b.bytes),
    )
    .map(c => c.bytes);
}

const flag = (b: boolean): string => (b ? "1" : "0");

/** The exact bytes the author signs, and the hash covers. */
export function canonicalGroupStateLinkV4(f: GroupStateLinkV4Fields): Uint8Array {
  const members = [...f.members].sort(byUserId);
  const rooms = [...f.rooms].sort((a, b) =>
    a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0,
  );
  const fields: Array<string | number | Uint8Array> = [
    LABEL_GROUP_STATE_V4,
    requireKnownSuite(f.suite, "group-state link"),
    f.conversationId,
    f.seq,
    f.prevStateHash,
    f.kind,
    members.length,
  ];
  for (const m of members) {
    fields.push(m.userId, m.accountPublicKey, m.role, m.status, m.joinedAtSeq);
  }
  const s = f.settings;
  fields.push(
    s.name,
    s.description,
    flag(s.avatar !== null),
    s.avatar?.cid ?? "",
    s.avatar?.key ?? "",
    flag(s.screenshotBlock),
    flag(s.memberListHidden),
    s.backgroundId,
    s.settingsJson,
    rooms.length,
  );
  for (const r of rooms) {
    fields.push(
      r.roomId,
      r.conversationId,
      r.name,
      r.emoji,
      r.description,
      flag(r.isDefault),
      r.sortOrder,
    );
  }
  const certs = sortedCerts(f.tierCerts);
  fields.push(certs.length, ...certs);
  fields.push(flag(f.proof !== null), f.proof ?? new Uint8Array(0));
  fields.push(f.authorUserId, f.createdAt);
  return canonicalBytes(fields);
}

/** The group state hash: commits to the whole history, as v3's does. */
export function groupStateHashV4(f: GroupStateLinkV4Fields): Uint8Array {
  return sha256(concat(stringToBytes(LABEL_GROUP_STATE_HASH_V4), canonicalGroupStateLinkV4(f)));
}

/** A link refused for what it IS, before any rule: the reason is its name. */
export type LinkShapeVerdict = { ok: true } | { ok: false; detail: string };

const KIND_SET: ReadonlySet<string> = new Set(GROUP_LINK_KINDS);
const ROLE_SET: ReadonlySet<string> = new Set(["OWNER", "ADMIN", "MEMBER"]);
const STATUS_SET: ReadonlySet<string> = new Set(["INVITED", "ACCEPTED"]);

/** What a link must be whoever signed it: checked on every read, stored links included. */
export function groupLinkV4Shape(f: GroupStateLinkV4Fields): LinkShapeVerdict {
  if (!Number.isSafeInteger(f.seq) || f.seq < 0) return { ok: false, detail: "seq" };
  if (f.prevStateHash.length !== 32) return { ok: false, detail: "prev hash is not 32 bytes" };
  if (!KIND_SET.has(f.kind)) return { ok: false, detail: "kind" };
  if (f.conversationId === "" || f.authorUserId === "") return { ok: false, detail: "empty id" };
  try {
    parseStrictTime(f.createdAt, "createdAt");
  } catch {
    return { ok: false, detail: "createdAt" };
  }
  const ids = new Set<string>();
  for (const m of f.members) {
    if (m.userId === "" || ids.has(m.userId)) return { ok: false, detail: "duplicate member" };
    ids.add(m.userId);
    if (m.accountPublicKey.length !== 32) return { ok: false, detail: "account key" };
    if (!ROLE_SET.has(m.role) || !STATUS_SET.has(m.status)) return { ok: false, detail: "role" };
    if (!Number.isSafeInteger(m.joinedAtSeq) || m.joinedAtSeq < 0) {
      return { ok: false, detail: "joinedAtSeq" };
    }
  }
  const roomIds = new Set<string>();
  for (const r of f.rooms) {
    if (r.roomId === "" || roomIds.has(r.roomId)) return { ok: false, detail: "duplicate room" };
    roomIds.add(r.roomId);
    if (!Number.isSafeInteger(r.sortOrder)) return { ok: false, detail: "room sort order" };
  }
  return { ok: true };
}

/** Sign one link. Authorisation is `judgeLink`'s, never the signer's. */
export function signGroupStateLinkV4(
  fields: GroupStateLinkV4Fields,
  accountIdentity: AccountIdentityKeyPair,
): SignedGroupStateLinkV4 {
  const shape = groupLinkV4Shape(fields);
  if (!shape.ok) throw new Error(`signGroupStateLinkV4: ${shape.detail}`);
  return {
    ...fields,
    authorSig: signWithAccountIdentity(canonicalGroupStateLinkV4(fields), accountIdentity),
  };
}

export function verifyGroupStateLinkV4Signature(
  link: SignedGroupStateLinkV4,
  authorAccountPublicKey: Uint8Array,
): boolean {
  return verifyAccountIdentitySignature(
    canonicalGroupStateLinkV4(link),
    link.authorSig,
    authorAccountPublicKey,
  );
}

/** Thrown by the decoder; `reason` is the name a verdict would carry. */
export class GroupLinkDecodeError extends Error {
  constructor(
    readonly reason: "GROUP_LINK_VERSION" | "GROUP_LINK_MALFORMED",
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "GroupLinkDecodeError";
  }
}

const dec = new TextDecoder("utf-8", { fatal: true });

class Reader {
  private i = 0;
  constructor(private readonly frames: Uint8Array[]) {}
  bytes(): Uint8Array {
    if (this.i >= this.frames.length) bad("truncated");
    return this.frames[this.i++];
  }
  str(): string {
    try {
      return dec.decode(this.bytes());
    } catch {
      return bad("not utf-8");
    }
  }
  int(what: string): number {
    const s = this.str();
    if (!/^(0|[1-9][0-9]*)$/.test(s)) bad(`${what} is not an integer`);
    const n = Number(s);
    if (!Number.isSafeInteger(n)) bad(`${what} is out of range`);
    return n;
  }
  flag(what: string): boolean {
    const s = this.str();
    if (s !== "0" && s !== "1") bad(`${what} is not a flag`);
    return s === "1";
  }
  done(): void {
    if (this.i !== this.frames.length) bad("trailing frames");
  }
}

function bad(detail: string): never {
  throw new GroupLinkDecodeError("GROUP_LINK_MALFORMED", detail);
}

/**
 * Rebuild a link's fields from `canonicalGroupStateLinkV4` bytes. Strict, and
 * the bytes must be the CANONICAL ones: re-encoding the result gives exactly
 * what was read, so a reordered member list is not a second spelling of one
 * link. An older label is refused by name, not as noise.
 */
export function decodeGroupStateLinkV4(bytes: Uint8Array): GroupStateLinkV4Fields {
  let frames: Uint8Array[];
  try {
    frames = parseCanonical(bytes);
  } catch (e) {
    return bad((e as Error).message);
  }
  const r = new Reader(frames);
  const label = r.str();
  if (LABELS_REFUSED_AS_OLD.has(label)) {
    throw new GroupLinkDecodeError("GROUP_LINK_VERSION", `${label} is not read`);
  }
  if (label !== LABEL_GROUP_STATE_V4) bad("label");
  const suite = r.int("suite");
  const conversationId = r.str();
  const seq = r.int("seq");
  const prevStateHash = r.bytes();
  const kind = r.str();
  if (!KIND_SET.has(kind)) bad("kind");
  const memberCount = r.int("member count");
  const members: GroupMemberV4[] = [];
  for (let i = 0; i < memberCount; i++) {
    const userId = r.str();
    const accountPublicKey = r.bytes();
    const role = r.str();
    const status = r.str();
    if (!ROLE_SET.has(role) || !STATUS_SET.has(status)) bad("role or status");
    members.push({
      userId,
      accountPublicKey,
      role: role as GroupRole,
      status: status as GroupMemberStatus,
      joinedAtSeq: r.int("joinedAtSeq"),
    });
  }
  const name = r.str();
  const description = r.str();
  const hasAvatar = r.flag("avatar flag");
  const cid = r.str();
  const key = r.str();
  if (!hasAvatar && (cid !== "" || key !== "")) bad("absent avatar carries bytes");
  const settings: GroupSettings = {
    name,
    description,
    avatar: hasAvatar ? { cid, key } : null,
    screenshotBlock: r.flag("screenshot block"),
    memberListHidden: r.flag("member list hidden"),
    backgroundId: r.str(),
    settingsJson: r.str(),
  };
  const roomCount = r.int("room count");
  const rooms: GroupRoom[] = [];
  for (let i = 0; i < roomCount; i++) {
    rooms.push({
      roomId: r.str(),
      conversationId: r.str(),
      name: r.str(),
      emoji: r.str(),
      description: r.str(),
      isDefault: r.flag("is default"),
      sortOrder: r.int("sort order"),
    });
  }
  const certCount = r.int("certificate count");
  const tierCerts: TierCert[] = [];
  for (let i = 0; i < certCount; i++) {
    try {
      tierCerts.push(decodeTierCert(r.bytes()));
    } catch (e) {
      if (e instanceof GroupLinkDecodeError) throw e;
      bad((e as Error).message);
    }
  }
  const hasProof = r.flag("proof flag");
  const proofBytes = r.bytes();
  if (!hasProof && proofBytes.length !== 0) bad("absent proof carries bytes");
  const authorUserId = r.str();
  const createdAt = r.str();
  r.done();
  const fields: GroupStateLinkV4Fields = {
    suite,
    conversationId,
    seq,
    prevStateHash,
    kind: kind as GroupLinkKind,
    members,
    settings,
    rooms,
    tierCerts,
    proof: hasProof ? proofBytes : null,
    authorUserId,
    createdAt,
  };
  const again = canonicalGroupStateLinkV4(fields);
  if (again.length !== bytes.length || again.some((v, i) => v !== bytes[i])) {
    bad("not in canonical form");
  }
  return fields;
}

/** The signed link as one byte string: `canonical(link bytes, author signature)`. */
export function encodeSignedGroupStateLinkV4(link: SignedGroupStateLinkV4): Uint8Array {
  return canonicalBytes([canonicalGroupStateLinkV4(link), link.authorSig]);
}

export function decodeSignedGroupStateLinkV4(bytes: Uint8Array): SignedGroupStateLinkV4 {
  let frames: Uint8Array[];
  try {
    frames = parseCanonical(bytes);
  } catch (e) {
    return bad((e as Error).message);
  }
  if (frames.length !== 2) bad("a signed link is a link and a signature");
  if (frames[1].length !== 64) bad("signature is not 64 bytes");
  return { ...decodeGroupStateLinkV4(frames[0]), authorSig: frames[1] };
}
