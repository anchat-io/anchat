/**
 * The group log's entry on the wire: the clear half, the sealed half, the removal
 * copy, and every byte string a signature or a receipt covers.
 *
 * WHAT THE SERVER READS AND WHAT IT CANNOT. The server parses the clear half (it
 * applies its ops: a new set, an admin or owner key, a root entry, `ends_self`,
 * `keys`, a final op) and nothing else. `sealed` and `removal_sealed` are opaque to
 * it. So the clear half is the one structure here the Go side must parse byte for
 * byte; its encoding is `canonicalBytes` frames in a FIXED order, each optional
 * section introduced by its tag, every tag at most once and in the order below.
 *
 *   clear_body = frames(
 *     "anchat-glog-clear-v1", v, log_id(32), rev, prev_hash(32), nonce(24),
 *     sealed_len (u32be, 4 bytes: fixed width, so the clear's length does not move
 *                 with the padding it describes),
 *     ["set",     set_gen, n, token_pub(32)…, m, wrap…, owner_wrap (empty when none)]
 *     ["full"]    a FULL checkpoint rides this rekey: only with "set"; the
 *                 server allows the 2 MiB class only to such an entry (light rekeys 512 KiB)
 *     ["admin",   admin_gen, admin_pub_next(32)]
 *     ["owner",   owner_gen, owner_pub_next(32), owner_kem_next (x25519 32 ‖ mlkem 1184)]
 *     ["root",    root_seq, prev_root_hash(32), admins_commit(32)]
 *     ["restate"] ["ends_self"] ["keys"]
 *     ["final",   "delete" | "move"])
 *
 *   clear (the stored column) = frames("anchat-glog-clear-wire-v1", clear_body,
 *                                       sig_admin | empty, sig_owner | empty)
 *
 * DECISIONS THIS FILE TAKES THAT THE DESIGN LEAVES OPEN:
 *  - where `sig_admin` / `sig_owner` live: the design has them "over H(clear)" and
 *    the server table has no column for them, so they wrap the clear body in the
 *    stored `clear` column; `entry_hash` covers them through `H(clear)`;
 *  - each is over `label ‖ SHA-256(clear_body)` with its own label (domain separation);
 *  - `root` carries `admins_commit` where an earlier design had `trust_commit`
 *    (the trusted set is gone);
 *  - genesis is rev 0 carrying `set`, `admin` (gen 0), `owner` (gen 0) and `root`
 *    (seq 0, zero prev): the first root entry;
 *  - numbers in the hashed messages are u64 big-endian; `H` is SHA-256; an absent
 *    `removal_sealed` hashes as SHA-256 of the empty string;
 *  - `removal_sealed` = nonce(24) ‖ secretbox, padded to 4, 16 or 64 KiB (the design
 *    says neither where its nonce lives nor whether it is padded);
 *  - the entry key's info uses `H(clear_body)` (the signatures are over the body, so
 *    the body is what is sealed against), and the removal copy has its own label.
 */

import {
  hkdfSha256,
  randomBytes,
  secretboxOpenOrNull,
  secretboxSeal,
  sha256,
} from "@/data/crypto/core";
import { concat, constantTimeEqual, stringToBytes } from "@/data/crypto/utils/encoding";
import { canonicalBytes, parseCanonical } from "./canonical";

// ── sizes ───────────────────────────────────────────────────────────────────

const KiB = 1024;
/** The whole-entry classes. An entry is exactly one of them. */
export const GLOG_ENTRY_CLASSES = [
  4 * KiB,
  16 * KiB,
  64 * KiB,
  256 * KiB,
  512 * KiB,
  1024 * KiB,
  2048 * KiB,
] as const;
/** The largest class an entry without a `set` may use (a full link snapshot, charged by bytes). */
export const GLOG_MAX_CLASS_NO_SET = 256 * KiB;
/** The largest class of a rekey or a root entry carrying a FULL checkpoint (`clear.full`). */
export const GLOG_MAX_CLASS_SET = 2048 * KiB;
/** The largest class of a light rekey (~430 KiB at 256 members). */
export const GLOG_MAX_CLASS_LIGHT_SET = 512 * KiB;
/** The removal copy's classes. */
export const GLOG_REMOVAL_CLASSES = [4 * KiB, 16 * KiB, 64 * KiB] as const;
/** One write token per started 16 KiB of what a write stores. */
export const GLOG_TOKEN_UNIT_BYTES = 16 * KiB;

export const GLOG_LOG_ID_BYTES = 32;
export const GLOG_NONCE_BYTES = 24;
export const GLOG_HASH_BYTES = 32;
const SECRETBOX_TAG_BYTES = 16;
/** `u32be(len)` before the plaintext inside every padded box. */
const PAD_HEADER_BYTES = 4;

export const GLOG_CLEAR_VERSION = 1;
export const ZERO_HASH = new Uint8Array(GLOG_HASH_BYTES);

// ── labels ──────────────────────────────────────────────────────────────────

const L_CLEAR = "anchat-glog-clear-v1";
const L_CLEAR_WIRE = "anchat-glog-clear-wire-v1";
const L_APPEND = "anchat-glog-append-v1";
const L_ENTRY_HASH = "anchat-glog-entry-hash-v1";
const L_RECEIPT = "anchat-glog-receipt-v1";
const L_SLOT = "anchat-glog-slot-v1";
const L_SLOT_RECEIPT = "anchat-glog-slot-receipt-v1";
const L_BOX = "anchat-glog-box-put-v1";
const L_ADMIN_SIG = "anchat-glog-admin-sig-v1";
const L_OWNER_SIG = "anchat-glog-owner-sig-v1";
const L_OWNER_CALL = "anchat-glog-owner-call-v1";
const L_ENTRY_KEY = "anchat-glog-entry-v1";
const L_REMOVAL_KEY = "anchat-glog-removal-v1";
const L_BODY = "anchat-glog-body-v1";

// ── small encodings ─────────────────────────────────────────────────────────

const utf8 = new TextDecoder("utf-8", { fatal: true });

export function u64be(n: number): Uint8Array {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`glog: ${n} is not a u64 we write`);
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(n / 2 ** 32));
  view.setUint32(4, n >>> 0);
  return out;
}

function u32be(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n);
  return out;
}

function readU32be(b: Uint8Array): number {
  if (b.length !== 4) throw new GlogWireError("a u32 is 4 bytes");
  return new DataView(b.buffer, b.byteOffset, 4).getUint32(0);
}

export function hexOf(b: Uint8Array): string {
  return Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
}

export function bytesOfHex(h: string): Uint8Array {
  if (h.length % 2 !== 0 || !/^[0-9a-f]*$/.test(h)) throw new Error("glog: not lowercase hex");
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  return out;
}

const H = (b: Uint8Array): Uint8Array => sha256(b);
const label = (s: string): Uint8Array => stringToBytes(s);
const EMPTY = new Uint8Array(0);

/** A clear, sealed or removal part the server cannot parse, or a reader refuses for its shape. */
export class GlogWireError extends Error {
  constructor(detail: string) {
    super(`GLOG_MALFORMED: ${detail}`);
    this.name = "GlogWireError";
  }
}

// ── the clear half ──────────────────────────────────────────────────────────

/** A hybrid public key as the log records it. */
export interface GlogHybridPublic {
  x25519: Uint8Array;
  mlkem: Uint8Array;
}

export const MLKEM768_PUBLIC_BYTES = 1184;

export interface GlogClearSet {
  setGen: number;
  tokens: Uint8Array[];
  wraps: Uint8Array[];
  /** Empty when the log has no owner key to wrap to. */
  ownerWrap: Uint8Array;
}

export interface GlogClear {
  v: number;
  logId: Uint8Array;
  rev: number;
  prevHash: Uint8Array;
  nonce: Uint8Array;
  sealedLen: number;
  set?: GlogClearSet;
  /** The rekey carries a FULL checkpoint (every member's recorded publics): the 2 MiB class. */
  full?: true;
  admin?: { adminGen: number; adminPubNext: Uint8Array };
  owner?: { ownerGen: number; ownerPubNext: Uint8Array; ownerKemNext: GlogHybridPublic };
  root?: { rootSeq: number; prevRootHash: Uint8Array; adminsCommit: Uint8Array };
  restate?: true;
  endsSelf?: true;
  keys?: true;
  final?: "delete" | "move";
}

/** What the server learns of an entry from its clear half, and what decides its class. */
export type GlogClearShape =
  "rekey" | "admin" | "owner" | "root" | "leave" | "keys" | "final" | "other";

export function encodeClearBody(c: GlogClear): Uint8Array {
  const f: Array<string | number | Uint8Array> = [
    L_CLEAR,
    c.v,
    c.logId,
    c.rev,
    c.prevHash,
    c.nonce,
    u32be(c.sealedLen),
  ];
  if (c.set) {
    f.push("set", c.set.setGen, c.set.tokens.length, ...c.set.tokens);
    f.push(c.set.wraps.length, ...c.set.wraps, c.set.ownerWrap);
  }
  if (c.full) {
    if (!c.set) throw new GlogWireError("full without set");
    f.push("full");
  }
  if (c.admin) f.push("admin", c.admin.adminGen, c.admin.adminPubNext);
  if (c.owner) {
    f.push(
      "owner",
      c.owner.ownerGen,
      c.owner.ownerPubNext,
      concat(c.owner.ownerKemNext.x25519, c.owner.ownerKemNext.mlkem),
    );
  }
  if (c.root) f.push("root", c.root.rootSeq, c.root.prevRootHash, c.root.adminsCommit);
  if (c.restate) f.push("restate");
  if (c.endsSelf) f.push("ends_self");
  if (c.keys) f.push("keys");
  if (c.final) f.push("final", c.final);
  return canonicalBytes(f);
}

const TAG_ORDER = [
  "set",
  "full",
  "admin",
  "owner",
  "root",
  "restate",
  "ends_self",
  "keys",
  "final",
];

class Frames {
  private i = 0;
  constructor(private readonly frames: Uint8Array[]) {}
  more(): boolean {
    return this.i < this.frames.length;
  }
  peekStr(): string | null {
    if (this.i >= this.frames.length) return null;
    try {
      return utf8.decode(this.frames[this.i]);
    } catch {
      return null;
    }
  }
  bytes(len?: number): Uint8Array {
    if (this.i >= this.frames.length) throw new GlogWireError("truncated");
    const b = this.frames[this.i++];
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
  int(what: string, max = Number.MAX_SAFE_INTEGER): number {
    const s = this.str();
    if (!/^(0|[1-9][0-9]*)$/.test(s)) throw new GlogWireError(`${what} is not an integer`);
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n > max) throw new GlogWireError(`${what} is out of range`);
    return n;
  }
  done(): void {
    if (this.i !== this.frames.length) throw new GlogWireError("trailing frames");
  }
}

function framesOf(bytes: Uint8Array): Frames {
  try {
    return new Frames(parseCanonical(bytes));
  } catch (e) {
    throw new GlogWireError((e as Error).message);
  }
}

/** The members a set may name (the server refuses a set above 256). */
export const GLOG_MAX_SET = 256;

export function decodeClearBody(bytes: Uint8Array): GlogClear {
  const r = framesOf(bytes);
  if (r.str() !== L_CLEAR) throw new GlogWireError("clear label");
  const c: GlogClear = {
    v: r.int("v"),
    logId: r.bytes(GLOG_LOG_ID_BYTES),
    rev: r.int("rev"),
    prevHash: r.bytes(GLOG_HASH_BYTES),
    nonce: r.bytes(GLOG_NONCE_BYTES),
    sealedLen: readU32be(r.bytes(4)),
  };
  if (c.v !== GLOG_CLEAR_VERSION) throw new GlogWireError(`clear version ${c.v}`);
  let lastTag = -1;
  while (r.more()) {
    const tag = r.str();
    const at = TAG_ORDER.indexOf(tag);
    if (at < 0) throw new GlogWireError(`unknown tag ${tag}`);
    if (at <= lastTag) throw new GlogWireError(`tag ${tag} out of order or repeated`);
    lastTag = at;
    switch (tag) {
      case "set": {
        const setGen = r.int("set_gen");
        const n = r.int("token count", GLOG_MAX_SET);
        const tokens: Uint8Array[] = [];
        for (let i = 0; i < n; i++) tokens.push(r.bytes(32));
        const m = r.int("wrap count", GLOG_MAX_SET);
        const wraps: Uint8Array[] = [];
        for (let i = 0; i < m; i++) wraps.push(r.bytes());
        c.set = { setGen, tokens, wraps, ownerWrap: r.bytes() };
        break;
      }
      case "full":
        if (!c.set) throw new GlogWireError("full without set");
        c.full = true;
        break;
      case "admin":
        c.admin = { adminGen: r.int("admin_gen"), adminPubNext: r.bytes(32) };
        break;
      case "owner": {
        const ownerGen = r.int("owner_gen");
        const ownerPubNext = r.bytes(32);
        const kem = r.bytes(32 + MLKEM768_PUBLIC_BYTES);
        c.owner = {
          ownerGen,
          ownerPubNext,
          ownerKemNext: { x25519: kem.slice(0, 32), mlkem: kem.slice(32) },
        };
        break;
      }
      case "root":
        c.root = {
          rootSeq: r.int("root_seq"),
          prevRootHash: r.bytes(GLOG_HASH_BYTES),
          adminsCommit: r.bytes(GLOG_HASH_BYTES),
        };
        break;
      case "restate":
        c.restate = true;
        break;
      case "ends_self":
        c.endsSelf = true;
        break;
      case "keys":
        c.keys = true;
        break;
      case "final": {
        const f = r.str();
        if (f !== "delete" && f !== "move") throw new GlogWireError("final op");
        c.final = f;
        break;
      }
    }
  }
  r.done();
  // Strict: re-encoding gives the same bytes, so one clear has one spelling.
  const again = encodeClearBody(c);
  if (!constantTimeEqual(again, bytes)) throw new GlogWireError("clear not canonical");
  return c;
}

export function clearShape(c: GlogClear): GlogClearShape {
  if (c.root) return "root";
  if (c.set) return "rekey";
  if (c.owner) return "owner";
  if (c.admin) return "admin";
  if (c.final) return "final";
  if (c.endsSelf) return "leave";
  if (c.keys) return "keys";
  return "other";
}

/**
 * Which key a clear's ops need. A final entry, a delete as much as a move, is
 * the owner key's alone (only the owner deletes a group, as on main).
 */
export function clearAuthorityNeeded(c: GlogClear): {
  adminOrOwner: boolean;
  ownerOnly: boolean;
} {
  const ownerOnly = !!(c.owner || c.root || c.restate || c.final);
  const adminOrOwner = !!(c.set || c.admin);
  return { adminOrOwner, ownerOnly };
}

/** The stored `clear` column: the body and the signatures by the keys its ops name. */
export interface GlogClearWire {
  body: Uint8Array;
  sigAdmin: Uint8Array | null;
  sigOwner: Uint8Array | null;
}

export function encodeClearWire(w: GlogClearWire): Uint8Array {
  return canonicalBytes([L_CLEAR_WIRE, w.body, w.sigAdmin ?? EMPTY, w.sigOwner ?? EMPTY]);
}

export function decodeClearWire(bytes: Uint8Array): GlogClearWire {
  const r = framesOf(bytes);
  if (r.str() !== L_CLEAR_WIRE) throw new GlogWireError("clear wire label");
  const body = r.bytes();
  const sa = r.bytes();
  const so = r.bytes();
  r.done();
  if (sa.length !== 0 && sa.length !== 64) throw new GlogWireError("admin signature length");
  if (so.length !== 0 && so.length !== 64) throw new GlogWireError("owner signature length");
  return { body, sigAdmin: sa.length ? sa : null, sigOwner: so.length ? so : null };
}

export const adminSigMessage = (clearBody: Uint8Array): Uint8Array =>
  concat(label(L_ADMIN_SIG), H(clearBody));
export const ownerSigMessage = (clearBody: Uint8Array): Uint8Array =>
  concat(label(L_OWNER_SIG), H(clearBody));

// ── the hashed messages ──────────────────────────────────────────────

export interface GlogEntryParts {
  /** The stored clear column (`encodeClearWire`). */
  clear: Uint8Array;
  sealed: Uint8Array;
  /** Null when the entry removes, bans or cancels nobody. */
  removalSealed: Uint8Array | null;
}

function partHashes(rev: number, prevHash: Uint8Array, logId: Uint8Array, p: GlogEntryParts) {
  return concat(logId, u64be(rev), prevHash, H(p.clear), H(p.sealed), H(p.removalSealed ?? EMPTY));
}

export function appendMessage(
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  p: GlogEntryParts,
): Uint8Array {
  return concat(label(L_APPEND), partHashes(rev, prevHash, logId, p));
}

export function entryHash(
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  p: GlogEntryParts,
): Uint8Array {
  return H(concat(label(L_ENTRY_HASH), partHashes(rev, prevHash, logId, p)));
}

export function receiptMessage(logId: Uint8Array, rev: number, hash: Uint8Array): Uint8Array {
  return concat(label(L_RECEIPT), logId, u64be(rev), hash);
}

export function slotMessage(
  logId: Uint8Array,
  setGen: number,
  expectedPutCount: number,
  blob: Uint8Array,
): Uint8Array {
  return concat(label(L_SLOT), logId, u64be(setGen), u64be(expectedPutCount), H(blob));
}

export function slotReceiptMessage(
  logId: Uint8Array,
  tokenPub: Uint8Array,
  setGen: number,
  putCount: number,
  blobHash: Uint8Array,
): Uint8Array {
  return concat(label(L_SLOT_RECEIPT), logId, tokenPub, u64be(setGen), u64be(putCount), blobHash);
}

/** A box row's write message (the protocol names the table, not the message: decided here). */
export function boxPutMessage(logId: Uint8Array, setGen: number, blob: Uint8Array): Uint8Array {
  return concat(label(L_BOX), logId, u64be(setGen), H(blob));
}

/** A box is addressed by the hash of its bytes, so no party picks `box_id`. */
export const boxIdOf = (blob: Uint8Array): Uint8Array => H(blob);

export function ownerCallMessage(
  fn: string,
  logId: Uint8Array,
  requestHash: Uint8Array,
  unixMinute: number,
  counter: number,
): Uint8Array {
  return concat(
    label(L_OWNER_CALL),
    canonicalBytes([fn]),
    logId,
    requestHash,
    u64be(unixMinute),
    u64be(counter),
  );
}

/*
 * The owner key's READ requests ("`H(request)` the read's own request hash"), as the
 * server builds them (`oramahost/glog.go` GlogReadReq / GlogSlotIndexReq / GlogSlotGetReq):
 * plain concatenation under a label each, integers u64be, the flag one byte. An owner-key
 * call signs `ownerCallMessage(fn, log_id, H(request), minute, counter)`; for an append
 * the request hash is `H(appendMessage(...))`. Only these three reads take an owner call:
 * the box reads are paid with read tokens alone.
 */
const L_READ_REQ = "anchat-glog-read-req-v1";
const L_SLOT_INDEX_REQ = "anchat-glog-slot-index-req-v1";
const L_SLOT_GET_REQ = "anchat-glog-slot-get-req-v1";

/** `label ‖ log_id ‖ u64(since_rev) ‖ u8(want_kept) ‖ u64(kept_from_rev)`. */
export function readRequestMessage(
  logId: Uint8Array,
  sinceRev: number,
  wantKept: boolean,
  keptFromRev: number,
): Uint8Array {
  return concat(
    label(L_READ_REQ),
    logId,
    u64be(sinceRev),
    new Uint8Array([wantKept ? 1 : 0]),
    u64be(keptFromRev),
  );
}

/** `label ‖ log_id`. */
export function slotIndexRequestMessage(logId: Uint8Array): Uint8Array {
  return concat(label(L_SLOT_INDEX_REQ), logId);
}

/** `label ‖ log_id ‖ blob_hash…`, in the order the request names them. */
export function slotGetRequestMessage(logId: Uint8Array, blobHashes: Uint8Array[]): Uint8Array {
  return concat(label(L_SLOT_GET_REQ), logId, ...blobHashes);
}

/** The request hash an owner-key call signs, per function. */
export const appendRequestHash = (
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  p: GlogEntryParts,
): Uint8Array => H(appendMessage(logId, rev, prevHash, p));
export const readRequestHash = (
  logId: Uint8Array,
  sinceRev: number,
  wantKept: boolean,
  keptFromRev: number,
): Uint8Array => H(readRequestMessage(logId, sinceRev, wantKept, keptFromRev));
export const slotIndexRequestHash = (logId: Uint8Array): Uint8Array =>
  H(slotIndexRequestMessage(logId));
export const slotGetRequestHash = (logId: Uint8Array, blobHashes: Uint8Array[]): Uint8Array =>
  H(slotGetRequestMessage(logId, blobHashes));

// ── sizes and padding ───────────────────────────────────────────────────────

export function entryBytes(p: GlogEntryParts): number {
  return p.clear.length + p.sealed.length + (p.removalSealed?.length ?? 0);
}

/** The smallest class that holds `bytes`, or null past `max`. */
export function classFor(bytes: number, max: number): number | null {
  for (const c of GLOG_ENTRY_CLASSES) if (c >= bytes && c <= max) return c;
  return null;
}

export function writeTokensFor(storedBytes: number): number {
  return Math.max(1, Math.ceil(storedBytes / GLOG_TOKEN_UNIT_BYTES));
}

function pad(data: Uint8Array, total: number): Uint8Array {
  if (data.length + PAD_HEADER_BYTES > total) throw new GlogWireError("does not fit its class");
  const out = new Uint8Array(total);
  out.set(u32be(data.length), 0);
  out.set(data, PAD_HEADER_BYTES);
  return out;
}

function unpad(padded: Uint8Array): Uint8Array {
  if (padded.length < PAD_HEADER_BYTES) throw new GlogWireError("padded box too short");
  const len = readU32be(padded.slice(0, PAD_HEADER_BYTES));
  if (len > padded.length - PAD_HEADER_BYTES) throw new GlogWireError("padded length");
  for (let i = PAD_HEADER_BYTES + len; i < padded.length; i++) {
    if (padded[i] !== 0) throw new GlogWireError("padding is not zeros");
  }
  return padded.slice(PAD_HEADER_BYTES, PAD_HEADER_BYTES + len);
}

// ── the sealed half and the removal copy ─────────────────────────────

function keyInfo(lbl: string, rev: number, prevHash: Uint8Array, clearBody: Uint8Array) {
  return concat(label(lbl), u64be(rev), prevHash, H(clearBody));
}

export function entryKey(
  stateKey: Uint8Array,
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  clearBody: Uint8Array,
): Uint8Array {
  return hkdfSha256(stateKey, logId, keyInfo(L_ENTRY_KEY, rev, prevHash, clearBody), 32);
}

/** A key derived like the entry key under another secret and label (the admin layer). */
export function layerKey(
  secret: Uint8Array,
  logId: Uint8Array,
  lbl: string,
  rev: number,
  prevHash: Uint8Array,
  clearBody: Uint8Array,
): Uint8Array {
  return hkdfSha256(secret, logId, keyInfo(lbl, rev, prevHash, clearBody), 32);
}

export function sealSealed(
  key: Uint8Array,
  nonce: Uint8Array,
  body: Uint8Array,
  sealedLen: number,
): Uint8Array {
  return secretboxSeal(key, nonce, pad(body, sealedLen - SECRETBOX_TAG_BYTES));
}

/** The body, or null when the box does not open under this key. Malformed padding throws. */
export function openSealed(
  key: Uint8Array,
  nonce: Uint8Array,
  sealed: Uint8Array,
): Uint8Array | null {
  const padded = secretboxOpenOrNull(key, nonce, sealed);
  return padded === null ? null : unpad(padded);
}

export function removalClassFor(linkBytes: number): number {
  const need = GLOG_NONCE_BYTES + SECRETBOX_TAG_BYTES + PAD_HEADER_BYTES + linkBytes;
  for (const c of GLOG_REMOVAL_CLASSES) if (c >= need) return c;
  throw new GlogWireError("a removal link larger than 64 KiB");
}

export function sealRemoval(
  stateKeyOld: Uint8Array,
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  clearBody: Uint8Array,
  link: Uint8Array,
  nonce: Uint8Array = randomBytes(GLOG_NONCE_BYTES),
): Uint8Array {
  const total = removalClassFor(link.length);
  const key = layerKey(stateKeyOld, logId, L_REMOVAL_KEY, rev, prevHash, clearBody);
  const box = secretboxSeal(key, nonce, pad(link, total - GLOG_NONCE_BYTES - SECRETBOX_TAG_BYTES));
  return concat(nonce, box);
}

export function openRemoval(
  stateKeyOld: Uint8Array,
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  clearBody: Uint8Array,
  removal: Uint8Array,
): Uint8Array | null {
  if (removal.length < GLOG_NONCE_BYTES + SECRETBOX_TAG_BYTES) return null;
  const key = layerKey(stateKeyOld, logId, L_REMOVAL_KEY, rev, prevHash, clearBody);
  const padded = secretboxOpenOrNull(
    key,
    removal.slice(0, GLOG_NONCE_BYTES),
    removal.slice(GLOG_NONCE_BYTES),
  );
  return padded === null ? null : unpad(padded);
}

/** The admin layer: `nonce ‖ secretbox(layer key, nonce, plaintext)`, unpadded (the body is). */
export function sealLayer(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const nonce = randomBytes(GLOG_NONCE_BYTES);
  return concat(nonce, secretboxSeal(key, nonce, plaintext));
}

export function openLayer(key: Uint8Array, sealed: Uint8Array): Uint8Array | null {
  if (sealed.length < GLOG_NONCE_BYTES + SECRETBOX_TAG_BYTES) return null;
  return secretboxOpenOrNull(
    key,
    sealed.slice(0, GLOG_NONCE_BYTES),
    sealed.slice(GLOG_NONCE_BYTES),
  );
}

export const ADMIN_LAYER_LABEL = "anchat-glog-admin-layer-v1";

// ── the sealed plaintext ────────────────────────────────────────────────────

/**
 * What `sealed` holds. `intentId` names the change inside the entry so a device
 * that sees two entries of one change land treats the second as invalid ("the entry id inside the link"; the v4 link has no such field, so it sits beside it).
 */
export interface GlogBody {
  intentId: string;
  /** `encodeSignedGroupStateLinkV4`. */
  link: Uint8Array;
  adminLayer: Uint8Array | null;
  checkpoint: Uint8Array | null;
  /** A member's keys claim (accept, keys, rejoin): `glogState.encodeKeysClaim`. */
  memberKeys: Uint8Array | null;
  /** A move: the new `log_id` and its genesis hash, never in clear. */
  moveTo: { logId: Uint8Array; genesisHash: Uint8Array } | null;
  /**
   * What a `rejoin` embeds (the member's signed request, without its door) or an
   * `owner-offer` carries (the offer and its `I_acct` signature): `glogMember` encodings,
   * read by the link's kind. Decided here: the v4 link has no field for either.
   */
  attached: Uint8Array | null;
  /** A root entry's `owner_copy`: a seal to the owner key chain's `owner_kem`. */
  ownerCopy: Uint8Array | null;
}

const opt = (b: Uint8Array | null): [string, Uint8Array] => (b ? ["1", b] : ["0", EMPTY]);

export function encodeBody(b: GlogBody): Uint8Array {
  return canonicalBytes([
    L_BODY,
    b.intentId,
    b.link,
    ...opt(b.adminLayer),
    ...opt(b.checkpoint),
    ...opt(b.memberKeys),
    ...opt(b.moveTo ? concat(b.moveTo.logId, b.moveTo.genesisHash) : null),
    ...opt(b.attached),
    ...opt(b.ownerCopy),
  ]);
}

export function decodeBody(bytes: Uint8Array): GlogBody {
  const r = framesOf(bytes);
  if (r.str() !== L_BODY) throw new GlogWireError("body label");
  const intentId = r.str();
  const link = r.bytes();
  const take = (): Uint8Array | null => {
    const f = r.str();
    const v = r.bytes();
    if (f === "0") {
      if (v.length) throw new GlogWireError("absent field carries bytes");
      return null;
    }
    if (f !== "1") throw new GlogWireError("flag");
    return v;
  };
  const adminLayer = take();
  const checkpoint = take();
  const memberKeys = take();
  const move = take();
  const attached = take();
  const ownerCopy = take();
  r.done();
  if (move && move.length !== 64) throw new GlogWireError("move_to");
  return {
    intentId,
    link,
    adminLayer,
    checkpoint,
    memberKeys,
    moveTo: move ? { logId: move.slice(0, 32), genesisHash: move.slice(32) } : null,
    attached,
    ownerCopy,
  };
}

// ── assembling an entry to its class ────────────────────────────────────────

export interface AssembleInput {
  clear: Omit<GlogClear, "sealedLen">;
  body: Uint8Array;
  /** The key of the generation in force AFTER the entry. */
  stateKey: Uint8Array;
  /** The removal copy's link and the key of the generation the removed member holds. */
  removal?: { link: Uint8Array; stateKeyOld: Uint8Array; nonce?: Uint8Array };
  signAdmin?: (message: Uint8Array) => Uint8Array;
  signOwner?: (message: Uint8Array) => Uint8Array;
  maxClass: number;
}

export interface AssembledEntry {
  rev: number;
  prevHash: Uint8Array;
  parts: GlogEntryParts;
  clear: GlogClear;
  entryClass: number;
}

/**
 * Seal and pad an entry so that clear + sealed + removal is exactly one class.
 * The clear's length does not depend on `sealed_len` (fixed width), so one pass with a
 * provisional length measures it; the signatures are fixed-size.
 */
export function assembleEntry(i: AssembleInput): AssembledEntry {
  const provisional: GlogClear = { ...i.clear, sealedLen: 0 };
  const sigLen = (i.signAdmin ? 64 : 0) + (i.signOwner ? 64 : 0);
  const clearLen = encodeClearWire({
    body: encodeClearBody(provisional),
    sigAdmin: i.signAdmin ? new Uint8Array(64) : null,
    sigOwner: i.signOwner ? new Uint8Array(64) : null,
  }).length;
  void sigLen;
  const removalLen = i.removal ? removalClassFor(i.removal.link.length) : 0;
  const minSealed = i.body.length + PAD_HEADER_BYTES + SECRETBOX_TAG_BYTES;
  const cls = classFor(clearLen + removalLen + minSealed, i.maxClass);
  if (cls === null) throw new GlogEntryTooLargeError(clearLen + removalLen + minSealed, i.maxClass);
  const clear: GlogClear = { ...i.clear, sealedLen: cls - clearLen - removalLen };
  const body = encodeClearBody(clear);
  const wire = encodeClearWire({
    body,
    sigAdmin: i.signAdmin ? i.signAdmin(adminSigMessage(body)) : null,
    sigOwner: i.signOwner ? i.signOwner(ownerSigMessage(body)) : null,
  });
  if (wire.length !== clearLen) throw new Error("glog: the clear's length moved with its padding");
  const sealed = sealSealed(
    entryKey(i.stateKey, clear.logId, clear.rev, clear.prevHash, body),
    clear.nonce,
    i.body,
    clear.sealedLen,
  );
  const removalSealed = i.removal
    ? sealRemoval(
        i.removal.stateKeyOld,
        clear.logId,
        clear.rev,
        clear.prevHash,
        body,
        i.removal.link,
        i.removal.nonce,
      )
    : null;
  const parts: GlogEntryParts = { clear: wire, sealed, removalSealed };
  if (entryBytes(parts) !== cls) throw new Error("glog: an entry missed its class");
  return { rev: clear.rev, prevHash: clear.prevHash, parts, clear, entryClass: cls };
}

/** An entry that fits no class it may use: the builder's to refuse by name (`GLOG_TOO_LARGE`). */
export class GlogEntryTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly maxClass: number,
  ) {
    super(`GLOG_TOO_LARGE: ${bytes} bytes over the ${maxClass} class`);
    this.name = "GlogEntryTooLargeError";
  }
}

/** Whether a whole entry's length is a class and within what its clear allows (the server's check). */
export function entrySizeAllowed(p: GlogEntryParts, c: GlogClear): boolean {
  const n = entryBytes(p);
  const max = c.set
    ? c.full
      ? GLOG_MAX_CLASS_SET
      : GLOG_MAX_CLASS_LIGHT_SET
    : GLOG_MAX_CLASS_NO_SET;
  return (GLOG_ENTRY_CLASSES as readonly number[]).includes(n) && n <= max;
}

export const newNonce = (): Uint8Array => randomBytes(GLOG_NONCE_BYTES);

/** `entry_hash` from a kept clear and the hashes of its pruned halves. */
export function entryHashFromHashes(
  logId: Uint8Array,
  rev: number,
  prevHash: Uint8Array,
  clear: Uint8Array,
  sealedHash: Uint8Array,
  removalHash: Uint8Array,
): Uint8Array {
  return H(
    concat(label(L_ENTRY_HASH), logId, u64be(rev), prevHash, H(clear), sealedHash, removalHash),
  );
}

export const hashOfPart = (b: Uint8Array | null): Uint8Array => H(b ?? EMPTY);
