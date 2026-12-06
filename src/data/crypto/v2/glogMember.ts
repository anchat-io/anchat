/**
 * What a member of a private group's log sends besides entries: the device proof of a
 * keys claim, the rejoin request, the owner's offer, the slot record, the door and
 * rejoin boxes (rows of their own), the group index entry, the root
 * entry's owner copy, and the account-key (`I_acct`) signatures these carry. The
 * owner key is never the recovery key's: every owner key derives from a
 * random owner root held on the owner's devices.
 *
 * PURE: encodings, seals and signatures; no storage, no clock, no network.
 *
 * DECISIONS TAKEN HERE (each a place the design leaves open):
 *  - a box row names its SENDER inside the seal, and its context names only the recipient
 *    (`log_id ‖ recipient account`): rows are unlabelled, so a recipient
 *    could not know which sender's context to try; the door is proved by `door.keys`
 *    under the sender's pinned `I_acct` before anything is sent through it, so a
 *    false sender name opens nothing;
 *  - the slot's `slot_seq` is in the slot's clear header: its key's info binds it, so a reader must know it before opening;
 *  - a rejoin request's `I_acct` signature does not cover its door: the entry embeds the
 *    request "without its door" and every member checks the signature;
 *  - the owner offer carries no trusted-device list (there is no trusted set).
 */

import {
  hkdfSha256,
  openWithKey,
  randomBytes,
  sealToKey,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
  type SealOpenKey,
} from "@/data/crypto/core";
import { concat, constantTimeEqual, stringToBytes } from "@/data/crypto/utils/encoding";
import {
  signWithAccountIdentity,
  verifyAccountIdentitySignature,
  type AccountIdentityKeyPair,
} from "./accountIdentity";
import { canonicalBytes, parseCanonical } from "./canonical";
import { decodeKeysClaim, encodeKeysClaim, type KeysClaim, type RosterHead } from "./glogState";
import { GlogWireError, MLKEM768_PUBLIC_BYTES, u64be, type GlogHybridPublic } from "./glogWire";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const EMPTY = new Uint8Array(0);
const L = (s: string): Uint8Array => stringToBytes(s);

function frames(bytes: Uint8Array): Uint8Array[] {
  try {
    return parseCanonical(bytes);
  } catch (e) {
    throw new GlogWireError((e as Error).message);
  }
}

class Rd {
  private i = 0;
  constructor(private readonly f: Uint8Array[]) {}
  static of(b: Uint8Array): Rd {
    return new Rd(frames(b));
  }
  bytes(len?: number): Uint8Array {
    if (this.i >= this.f.length) throw new GlogWireError("truncated");
    const b = this.f[this.i++];
    if (len !== undefined && b.length !== len) throw new GlogWireError(`expected ${len} bytes`);
    return b;
  }
  str(): string {
    try {
      return utf8.decode(this.bytes());
    } catch (e) {
      if (e instanceof GlogWireError) throw e;
      throw new GlogWireError("not utf-8");
    }
  }
  int(what: string): number {
    const s = this.str();
    if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new GlogWireError(`${what} is not an integer`);
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new GlogWireError(`${what} is out of range`);
    return n;
  }
  label(want: string): void {
    if (this.str() !== want) throw new GlogWireError(`label ${want}`);
  }
  done(): void {
    if (this.i !== this.f.length) throw new GlogWireError("trailing frames");
  }
}

// ── a device's proof inside a keys claim ─────────────────────────────

/**
 * `sig_Idev` by a device of the roster the claim carries, with the device's FULL
 * credential (the roster lists only its hash, `rosterChain.ts`). The credential is
 * opaque here; the roster verifier reads it.
 */
export interface DeviceProof {
  deviceId: string;
  credential: Uint8Array;
  sig: Uint8Array;
}

export function encodeDeviceProof(p: DeviceProof): Uint8Array {
  return canonicalBytes(["anchat-glog-device-proof-v1", p.deviceId, p.credential, p.sig]);
}

export function decodeDeviceProof(b: Uint8Array): DeviceProof {
  const r = Rd.of(b);
  r.label("anchat-glog-device-proof-v1");
  const p = { deviceId: r.str(), credential: r.bytes(), sig: r.bytes(64) };
  r.done();
  return p;
}

// ── the recovery key's signatures ────────────────────────

/** `Sign_R("anchat-glog-rejoin-pub-v1" ‖ rejoin_kem_pub)`. */
export function rejoinPubMessage(pub: GlogHybridPublic): Uint8Array {
  return concat(L("anchat-glog-rejoin-pub-v1"), pub.x25519, pub.mlkem);
}

/**
 * What a co-member's re-announce to an account back from a full recovery is signed with: the group's CURRENT admin key (`admin_pub` at `admin_gen`, which the recovered
 * device verifies from the log's own key chain), over the log, the recovered account, the
 * conversation id the admin names, the door it hands and the announcing account. So the
 * recovered device knows, before it hands anything or claims any conversation id, that an
 * admin of THAT log sent it and named THAT conversation.
 */
export function recoveryAnnounceMessage(a: {
  logId: Uint8Array;
  recoveredAccountId: string;
  conversationId: string;
  doorId: string;
  announcerAccountId: string;
  adminGen: number;
}): Uint8Array {
  return canonicalBytes([
    "anchat-glog-recovery-announce-v1",
    a.logId,
    a.recoveredAccountId,
    a.conversationId,
    a.doorId,
    a.announcerAccountId,
    a.adminGen,
  ]);
}

/** `Sign_{index_sign}("anchat-glog-index-claim-v1" ‖ account_id)`. */
export function indexClaimMessage(accountId: string): Uint8Array {
  return concat(L("anchat-glog-index-claim-v1"), L(accountId));
}

/** `"anchat-glog-index-read-v1" ‖ index_id ‖ page ‖ unix_minute ‖ counter`. */
export function indexReadMessage(
  indexId: Uint8Array,
  page: number,
  unixMinute: number,
  counter: number,
): Uint8Array {
  return concat(
    L("anchat-glog-index-read-v1"),
    indexId,
    u64be(page),
    u64be(unixMinute),
    u64be(counter),
  );
}

/** `index_id = H(index_sign_pub)`. */
/**
 * What `group-index-prune` verifies under `index_sign_pub` (`oh.GlogIndexPruneMsg`):
 * `"anchat-glog-index-prune-v1" ‖ index_id ‖ u64(n) ‖ entry_ids in request order ‖ u64(minute) ‖ u64(counter)`.
 */
export function indexPruneMessage(
  indexId: Uint8Array,
  entryIds: readonly Uint8Array[],
  unixMinute: number,
  counter: number,
): Uint8Array {
  return concat(
    L("anchat-glog-index-prune-v1"),
    indexId,
    u64be(entryIds.length),
    ...entryIds,
    u64be(unixMinute),
    u64be(counter),
  );
}

export const indexIdOf = (indexSignPub: Uint8Array): Uint8Array => sha256(indexSignPub);

// ── the rejoin request ─────────────────────────────────────────────────

export interface RejoinRequest {
  logId: Uint8Array;
  /** The member's fresh keys, its roster links and `sig_Idev`, signed under its `I_acct`. */
  claim: KeysClaim;
  /** The log tail the member read ("binds the log tail it read"). */
  tail: { rev: number; hash: Uint8Array };
  /** `I_acct` over the request (the claim's own signature covers the claim). */
  accountSig: Uint8Array;
}

function rejoinBody(r: Omit<RejoinRequest, "accountSig">): Uint8Array {
  return canonicalBytes([
    "anchat-glog-rejoin-request-v1",
    r.logId,
    encodeKeysClaim(r.claim),
    r.tail.rev,
    r.tail.hash,
  ]);
}

export function signRejoinRequest(
  r: Omit<RejoinRequest, "accountSig">,
  identity: AccountIdentityKeyPair,
): RejoinRequest {
  return { ...r, accountSig: signWithAccountIdentity(rejoinBody(r), identity) };
}

export function verifyRejoinRequestSignature(
  r: RejoinRequest,
  accountPublicKey: Uint8Array,
): boolean {
  return verifyAccountIdentitySignature(rejoinBody(r), r.accountSig, accountPublicKey);
}

export function encodeRejoinRequest(r: RejoinRequest): Uint8Array {
  return canonicalBytes([rejoinBody(r), r.accountSig]);
}

export function decodeRejoinRequest(b: Uint8Array): RejoinRequest {
  const outer = Rd.of(b);
  const body = outer.bytes();
  const accountSig = outer.bytes(64);
  outer.done();
  const r = Rd.of(body);
  r.label("anchat-glog-rejoin-request-v1");
  const logId = r.bytes(32);
  const claim = decodeKeysClaim(r.bytes());
  const rev = r.int("tail rev");
  const hash = r.bytes(32);
  r.done();
  if (!constantTimeEqual(claim.logId, logId)) throw new GlogWireError("rejoin claim log");
  return { logId, claim, tail: { rev, hash }, accountSig };
}

export const rejoinRequestHash = (r: RejoinRequest): Uint8Array => sha256(encodeRejoinRequest(r));

// ── the owner's offer ───────────────────────────────────────

/**
 * An admin's offer to take the ownership: the owner key it will hold (from an owner root it
 * drew for this offer, never handed over), its roster links from the head the log records to
 * its current head, signed by its account key `I_acct` (no recovery key). Every
 * reader checks the signature under the `I_acct` the log records for the admin, and the links
 * under the same key, so the offer is judged from the log alone.
 */
export interface OwnerOffer {
  logId: Uint8Array;
  accountId: string;
  ownerPubNext: Uint8Array;
  ownerKemNext: GlogHybridPublic;
  /** The offering admin's roster links from the head the log records to its current head. */
  rosterLinks: Uint8Array[];
  rosterHead: RosterHead;
  /** `Sign_{I_acct}("anchat-glog-owner-offer-v2" ‖ log_id ‖ H(offer))`. */
  accountSig: Uint8Array;
}

function offerBody(o: Omit<OwnerOffer, "accountSig">): Uint8Array {
  return canonicalBytes([
    "anchat-glog-owner-offer-body-v1",
    o.logId,
    o.accountId,
    o.ownerPubNext,
    o.ownerKemNext.x25519,
    o.ownerKemNext.mlkem,
    o.rosterLinks.length,
    ...o.rosterLinks,
    o.rosterHead.version,
    o.rosterHead.hash,
  ]);
}

export function ownerOfferMessage(o: Omit<OwnerOffer, "accountSig">): Uint8Array {
  return concat(L("anchat-glog-owner-offer-v2"), o.logId, sha256(offerBody(o)));
}

export function signOwnerOffer(
  o: Omit<OwnerOffer, "accountSig">,
  identity: AccountIdentityKeyPair,
): OwnerOffer {
  return { ...o, accountSig: signWithAccountIdentity(ownerOfferMessage(o), identity) };
}

export function encodeOwnerOffer(o: OwnerOffer): Uint8Array {
  return canonicalBytes([offerBody(o), o.accountSig]);
}

export function decodeOwnerOffer(b: Uint8Array): OwnerOffer {
  const outer = Rd.of(b);
  const body = outer.bytes();
  const accountSig = outer.bytes(64);
  outer.done();
  const r = Rd.of(body);
  r.label("anchat-glog-owner-offer-body-v1");
  const logId = r.bytes(32);
  const accountId = r.str();
  const ownerPubNext = r.bytes(32);
  const ownerKemNext = { x25519: r.bytes(32), mlkem: r.bytes(MLKEM768_PUBLIC_BYTES) };
  const n = r.int("roster link count");
  const rosterLinks: Uint8Array[] = [];
  for (let i = 0; i < n; i++) rosterLinks.push(r.bytes());
  const rosterHead = { version: r.int("roster version"), hash: r.bytes(32) };
  r.done();
  return { logId, accountId, ownerPubNext, ownerKemNext, rosterLinks, rosterHead, accountSig };
}

/** The offer is the admin's: signed by the `I_acct` the log records for it. */
export function verifyOwnerOffer(o: OwnerOffer, accountPublicKey: Uint8Array): boolean {
  return verifyAccountIdentitySignature(ownerOfferMessage(o), o.accountSig, accountPublicKey);
}

export const ownerOfferHash = (o: OwnerOffer): Uint8Array => sha256(encodeOwnerOffer(o));

// ── the slot record ──────────────────────────────────────────────────

/** Rev. 25 #3: boxes are rows of their own, so a slot holds only its member's record: one class, 16 KiB. */
export const GLOG_SLOT_CLASSES = [16 * 1024] as const;

export interface SlotSeq {
  keysRev: number;
  n: number;
}

export function compareSlotSeq(a: SlotSeq, b: SlotSeq): number {
  return a.keysRev !== b.keysRev ? a.keysRev - b.keysRev : a.n - b.n;
}

export interface SlotRecord {
  logId: Uint8Array;
  setGen: number;
  tokenPub: Uint8Array;
  slotSeq: SlotSeq;
  accountId: string;
  keyCounter: number;
  rosterHead: RosterHead;
  deviceIds: string[];
  /** The member's profile key (opaque here), inside the sealed slot. */
  profile: Uint8Array;
}

function slotBody(s: SlotRecord): Uint8Array {
  return canonicalBytes([
    "anchat-glog-slot-record-v1",
    s.logId,
    s.setGen,
    s.tokenPub,
    s.slotSeq.keysRev,
    s.slotSeq.n,
    s.accountId,
    s.keyCounter,
    s.rosterHead.version,
    s.rosterHead.hash,
    s.deviceIds.length,
    ...s.deviceIds,
    s.profile,
  ]);
}

/** What the slot's `sig_Idev` signs: `"anchat-glog-slot-v1" ‖ H(slot)`. */
export const slotDeviceMessage = (s: SlotRecord): Uint8Array =>
  concat(L("anchat-glog-slot-v1"), sha256(slotBody(s)));

export interface SignedSlot {
  record: SlotRecord;
  deviceId: string;
  sig: Uint8Array;
}

function slotKey(
  stateKey: Uint8Array,
  s: { logId: Uint8Array; setGen: number; tokenPub: Uint8Array; slotSeq: SlotSeq },
) {
  return hkdfSha256(
    stateKey,
    s.logId,
    concat(
      L("anchat-glog-slot-v1"),
      s.logId,
      u64be(s.setGen),
      s.tokenPub,
      u64be(s.slotSeq.keysRev),
      u64be(s.slotSeq.n),
    ),
    32,
  );
}

/** `slot_seq(16) ‖ nonce(24) ‖ secretbox(pad(record ‖ sig))`, the whole padded to a slot class. */
export function sealSlot(stateKey: Uint8Array, s: SignedSlot): Uint8Array {
  const inner = canonicalBytes([slotBody(s.record), s.deviceId, s.sig]);
  const head = concat(u64be(s.record.slotSeq.keysRev), u64be(s.record.slotSeq.n));
  const need = head.length + 24 + 16 + 4 + inner.length;
  const cls = GLOG_SLOT_CLASSES.find(c => c >= need);
  if (!cls) throw new GlogWireError("a slot larger than 16 KiB");
  const padded = new Uint8Array(cls - head.length - 24 - 16);
  new DataView(padded.buffer).setUint32(0, inner.length);
  padded.set(inner, 4);
  const nonce = randomBytes(24);
  return concat(head, nonce, secretboxSeal(slotKey(stateKey, s.record), nonce, padded));
}

/** The slot, or null when it does not open under this generation's key for this row. */
export function openSlot(
  stateKey: Uint8Array,
  logId: Uint8Array,
  setGen: number,
  tokenPub: Uint8Array,
  blob: Uint8Array,
): SignedSlot | null {
  if (blob.length < 16 + 24 + 16 + 4) return null;
  const dv = new DataView(blob.buffer, blob.byteOffset, 16);
  const hi = (o: number) => dv.getUint32(o) * 2 ** 32 + dv.getUint32(o + 4);
  const slotSeq = { keysRev: hi(0), n: hi(8) };
  const key = slotKey(stateKey, { logId, setGen, tokenPub, slotSeq });
  const padded = secretboxOpenOrNull(key, blob.slice(16, 40), blob.slice(40));
  if (!padded) return null;
  const len = new DataView(padded.buffer, padded.byteOffset, 4).getUint32(0);
  if (len > padded.length - 4) throw new GlogWireError("slot length");
  for (let i = 4 + len; i < padded.length; i++)
    if (padded[i] !== 0) throw new GlogWireError("slot padding");
  const outer = Rd.of(padded.slice(4, 4 + len));
  const body = outer.bytes();
  const deviceId = outer.str();
  const sig = outer.bytes(64);
  outer.done();
  const r = Rd.of(body);
  r.label("anchat-glog-slot-record-v1");
  const record: SlotRecord = {
    logId: r.bytes(32),
    setGen: r.int("set gen"),
    tokenPub: r.bytes(32),
    slotSeq: { keysRev: r.int("keys rev"), n: r.int("n") },
    accountId: r.str(),
    keyCounter: r.int("key counter"),
    rosterHead: { version: r.int("roster version"), hash: r.bytes(32) },
    deviceIds: [],
    profile: EMPTY,
  };
  const n = r.int("device count");
  for (let i = 0; i < n; i++) record.deviceIds.push(r.str());
  record.profile = r.bytes();
  r.done();
  if (
    !constantTimeEqual(record.logId, logId) ||
    record.setGen !== setGen ||
    !constantTimeEqual(record.tokenPub, tokenPub) ||
    compareSlotSeq(record.slotSeq, slotSeq) !== 0
  ) {
    throw new GlogWireError("slot header");
  }
  return { record, deviceId, sig };
}

// ── boxes ──────────────────────────────────────────

/** A door handed in a box: what `door.handover` hands (`HandedDoor`), with its issuing device. */
export interface BoxDoor {
  doorId: string;
  token: string;
  expiresMin: number;
  issuerDevice: string;
}

export const DOOR_BOX_LABEL = "anchat-glog-box-v1";
export const REJOIN_BOX_LABEL = "anchat-glog-rejoin-v1";
/** P0-C measured a door box at 561 bytes; one class for every door box. */
export const DOOR_BOX_BYTES = 768;
/** A rejoin box: hybrid header plus a door and the admin's `I_acct` signature. */
export const REJOIN_BOX_BYTES = 1792;

function boxContext(logId: Uint8Array, recipient: string): Uint8Array {
  return concat(logId, L(recipient));
}

function doorFrames(d: BoxDoor): Array<string | number> {
  return [d.doorId, d.token, d.expiresMin, d.issuerDevice];
}

function readDoor(r: Rd): BoxDoor {
  return { doorId: r.str(), token: r.str(), expiresMin: r.int("expires"), issuerDevice: r.str() };
}

export interface DoorBox {
  /** The sender's account: proved by `door.keys` under its pinned `I_acct` before use. */
  from: string;
  door: BoxDoor;
}

export function sealDoorBox(
  logId: Uint8Array,
  recipient: string,
  boxPub: Uint8Array,
  b: DoorBox,
): Uint8Array {
  return sealToKey({
    label: DOOR_BOX_LABEL,
    context: boxContext(logId, recipient),
    recipient: { form: "x25519", x25519Public: boxPub },
    plaintext: canonicalBytes(["anchat-glog-door-box-v1", b.from, ...doorFrames(b.door)]),
    classBytes: DOOR_BOX_BYTES,
  });
}

export function openDoorBox(
  logId: Uint8Array,
  self: string,
  boxSecret: Uint8Array,
  blob: Uint8Array,
): DoorBox | null {
  if (blob.length !== DOOR_BOX_BYTES) return null;
  const o = openWithKey({
    label: DOOR_BOX_LABEL,
    context: boxContext(logId, self),
    key: { form: "x25519", x25519Secret: boxSecret },
    sealed: blob,
  });
  if (!o.mine) return null;
  const r = Rd.of(o.plaintext);
  r.label("anchat-glog-door-box-v1");
  const out = { from: r.str(), door: readDoor(r) };
  r.done();
  return out;
}

export interface RejoinBox {
  door: BoxDoor;
  adminAccountId: string;
  adminAccountPublicKey: Uint8Array;
  /** The admin's `I_acct` over everything above, for this log and member. */
  sig: Uint8Array;
}

function rejoinBoxSigned(logId: Uint8Array, member: string, b: Omit<RejoinBox, "sig">) {
  return canonicalBytes([
    "anchat-glog-rejoin-box-v1",
    logId,
    member,
    ...doorFrames(b.door),
    b.adminAccountId,
    b.adminAccountPublicKey,
  ]);
}

export function sealRejoinBox(
  logId: Uint8Array,
  member: string,
  rejoinPub: GlogHybridPublic,
  b: Omit<RejoinBox, "sig">,
  identity: AccountIdentityKeyPair,
): Uint8Array {
  const sig = signWithAccountIdentity(rejoinBoxSigned(logId, member, b), identity);
  return sealToKey({
    label: REJOIN_BOX_LABEL,
    context: boxContext(logId, member),
    recipient: { form: "hybrid", x25519Public: rejoinPub.x25519, mlkemPublic: rejoinPub.mlkem },
    plaintext: canonicalBytes([
      ...doorFrames(b.door),
      b.adminAccountId,
      b.adminAccountPublicKey,
      sig,
    ]),
    classBytes: REJOIN_BOX_BYTES,
  });
}

/** A rejoin box whose admin signature verifies under the key it names; null when not this member's. */
export function openRejoinBox(
  logId: Uint8Array,
  member: string,
  key: Extract<SealOpenKey, { form: "hybrid" }>,
  blob: Uint8Array,
): RejoinBox | null {
  if (blob.length !== REJOIN_BOX_BYTES) return null;
  const o = openWithKey({
    label: REJOIN_BOX_LABEL,
    context: boxContext(logId, member),
    key,
    sealed: blob,
  });
  if (!o.mine) return null;
  const r = Rd.of(o.plaintext);
  const door = readDoor(r);
  const adminAccountId = r.str();
  const adminAccountPublicKey = r.bytes(32);
  const sig = r.bytes(64);
  r.done();
  const b = { door, adminAccountId, adminAccountPublicKey };
  if (
    !verifyAccountIdentitySignature(rejoinBoxSigned(logId, member, b), sig, adminAccountPublicKey)
  ) {
    return null;
  }
  return { ...b, sig };
}

// ── the group index entry ────────────────────────────────────────────

export const INDEX_ENTRY_LABEL = "anchat-glog-index-v1";
/** One class for every entry (a member's or an owner's with its root): 395 bytes of plaintext. */
export const INDEX_ENTRY_BYTES = 1536;

/**
 * An index entry names the log AND the conversation it is (P3c, the way back after a full
 * loss): a recovered phone holds no record of its groups (its account records were sealed to
 * the lost devices), and the log id alone says nothing it could show. Both are sealed inside
 * the entry, so the server learns neither.
 *
 * For a group the account OWNS it also carries the group's owner root, sealed to
 * the same `index_kem`, which only `R` (the seed and the six words, at a recovery) opens: the
 * one way an owner that lost every device gets its owner key back.
 */
export interface IndexEntryBody {
  logId: Uint8Array;
  conversationId: string;
  /** The owner root of a group the account owns; null for a group it is a member of. */
  ownerRoot: Uint8Array | null;
}

export function sealIndexEntry(
  indexId: Uint8Array,
  indexKemPub: GlogHybridPublic,
  e: IndexEntryBody,
): Uint8Array {
  if (e.conversationId.length === 0 || e.conversationId.length > 64) {
    throw new GlogWireError("index entry: conversation id");
  }
  if (e.ownerRoot && e.ownerRoot.length !== 32) throw new GlogWireError("index entry: owner root");
  return sealToKey({
    label: INDEX_ENTRY_LABEL,
    context: indexId,
    recipient: { form: "hybrid", x25519Public: indexKemPub.x25519, mlkemPublic: indexKemPub.mlkem },
    plaintext: canonicalBytes([
      "anchat-glog-index-entry-v3",
      e.logId,
      e.conversationId,
      e.ownerRoot ?? EMPTY,
    ]),
    classBytes: INDEX_ENTRY_BYTES,
  });
}

/** The entry's log, conversation and owner root, or null when it is not this index's (junk a session added). */
export function openIndexEntry(
  indexId: Uint8Array,
  key: Extract<SealOpenKey, { form: "hybrid" }>,
  blob: Uint8Array,
): IndexEntryBody | null {
  const o = openWithKey({ label: INDEX_ENTRY_LABEL, context: indexId, key, sealed: blob });
  if (!o.mine) return null;
  try {
    const r = Rd.of(o.plaintext);
    r.label("anchat-glog-index-entry-v3");
    const logId = r.bytes(32);
    const conversationId = r.str();
    const root = r.bytes();
    r.done();
    if (conversationId.length === 0 || conversationId.length > 64) return null;
    if (root.length !== 0 && root.length !== 32) return null;
    return { logId, conversationId, ownerRoot: root.length ? root : null };
  } catch {
    // Sealed to this index, but not an entry this build writes: named by the caller as junk.
    return null;
  }
}

// ── a root entry's owner copy ────────────────────────────────────────

export const OWNER_COPY_LABEL = "anchat-glog-owner-copy-v1";
export const OWNER_COPY_BYTES = 1280;

export interface OwnerCopy {
  stateHash: Uint8Array;
  adminsNonce: Uint8Array;
}

export function sealOwnerCopy(
  logId: Uint8Array,
  rev: number,
  ownerKem: GlogHybridPublic,
  c: OwnerCopy,
): Uint8Array {
  return sealToKey({
    label: OWNER_COPY_LABEL,
    context: concat(logId, u64be(rev)),
    recipient: { form: "hybrid", x25519Public: ownerKem.x25519, mlkemPublic: ownerKem.mlkem },
    plaintext: canonicalBytes(["anchat-glog-owner-copy-body-v1", c.stateHash, c.adminsNonce]),
    classBytes: OWNER_COPY_BYTES,
  });
}

export function openOwnerCopy(
  logId: Uint8Array,
  rev: number,
  key: Extract<SealOpenKey, { form: "hybrid" }>,
  blob: Uint8Array,
): OwnerCopy | null {
  const o = openWithKey({
    label: OWNER_COPY_LABEL,
    context: concat(logId, u64be(rev)),
    key,
    sealed: blob,
  });
  if (!o.mine) return null;
  const r = Rd.of(o.plaintext);
  r.label("anchat-glog-owner-copy-body-v1");
  const out = { stateHash: r.bytes(32), adminsNonce: r.bytes(32) };
  r.done();
  return out;
}

/**
 * A 32-byte owner root (every account's): `glogOwnerKeys(root, log_id)`.
 * Drawn at create, by an admin for its offer, and by the owner's device at a rotation.
 */
export const drawOwnerRoot = (): Uint8Array => randomBytes(32);

// ── a slot's profile key ─────────────────────────────────────────────

const L_SLOT_PROFILE = "anchat-glog-slot-profile-v1";

/**
 * What a slot's `profile_wrap` carries: the member's own profile key at the tier a
 * private group's co-member is given (`profileAudience.ts`: a private group gives FULL), its
 * epoch, and the derived key (never `K_p`). The slot is sealed under `state_key[g]` and signed
 * by a listed device, so only members read it and only the member's own device writes it.
 * Empty bytes: the account holds no profile key yet.
 */
export interface SlotProfile {
  tier: number;
  epoch: number;
  key: Uint8Array;
}

export function encodeSlotProfile(p: SlotProfile): Uint8Array {
  return canonicalBytes([L_SLOT_PROFILE, p.tier, p.epoch, p.key]);
}

export function decodeSlotProfile(b: Uint8Array): SlotProfile | null {
  if (b.length === 0) return null;
  const r = Rd.of(b);
  r.label(L_SLOT_PROFILE);
  const out = { tier: r.int("tier"), epoch: r.int("epoch"), key: r.bytes(32) };
  r.done();
  return out;
}
