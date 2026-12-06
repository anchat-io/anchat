/**
 * What the sealed half of a group-log entry carries besides the link: members'
 * recorded keys and the claims that record them, the checkpoint (full or light),
 * the admin layer with the set index, the wrap's plaintext, and the hashes members
 * bind to (the membership hash, the admins commitment).
 *
 * PURE: encodings, hashes and signatures; no storage, no clock, no network.
 *
 * DECISIONS TAKEN HERE:
 *  - a member's keys travel as a CLAIM beside the link (`memberKeys` in the body),
 *    signed under the member's `I_acct`: the v4 link has no field for them, and the
 *    design says the `accept` / `keys` / `rejoin` "link carries" them;
 *  - the key hash of a light rekey covers the member's publics and its rejoin key and
 *    signature; the roster head and `keys_rev` travel beside it in clear;
 *  - `anchored_on` carries the authors of its chain (the design asks a reader to exclude every
 *    author "walked to its root", which a reader below the base cannot open);
 *  - the admin signing key's seed lives in the admin layer (`admin_secret[g]` is redrawn
 *    at every rekey while `admin_pub` changes only with `clear.admin`).
 */

import { sha256 } from "@/data/crypto/core";
import { concat, constantTimeEqual, stringToBytes } from "@/data/crypto/utils/encoding";
import {
  signWithAccountIdentity,
  verifyAccountIdentitySignature,
  type AccountIdentityKeyPair,
} from "./accountIdentity";
import { canonicalBytes, parseCanonical } from "./canonical";
import { GlogWireError, MLKEM768_PUBLIC_BYTES, type GlogHybridPublic } from "./glogWire";

const L_KEY_HASH = "anchat-glog-member-key-v1";
const L_KEYS_CLAIM = "anchat-glog-member-keys-v1";
const L_CHECKPOINT = "anchat-glog-checkpoint-v1";
const L_CHECKPOINT_INVITED = "anchat-glog-checkpoint-invited-v1";
const L_ADMIN = "anchat-glog-admin-v1";
const L_MEMBERS = "anchat-glog-members-v1";
const L_ADMINS = "anchat-glog-admins-v1";

const EMPTY = new Uint8Array(0);
const utf8 = new TextDecoder("utf-8", { fatal: true });

class R {
  private i = 0;
  constructor(private readonly f: Uint8Array[]) {}
  static of(bytes: Uint8Array): R {
    try {
      return new R(parseCanonical(bytes));
    } catch (e) {
      throw new GlogWireError((e as Error).message);
    }
  }
  bytes(len?: number): Uint8Array {
    if (this.i >= this.f.length) throw new GlogWireError("truncated");
    const b = this.f[this.i++];
    if (len !== undefined && b.length !== len) throw new GlogWireError(`expected ${len} bytes`);
    return b;
  }
  optBytes(len: number): Uint8Array | null {
    const b = this.bytes();
    if (b.length === 0) return null;
    if (b.length !== len) throw new GlogWireError(`expected ${len} bytes or none`);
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
  /** Whether any field is left (an optional trailing section). */
  more(): boolean {
    return this.i < this.f.length;
  }
  flag(what: string): boolean {
    const s = this.str();
    if (s !== "0" && s !== "1") throw new GlogWireError(`${what} is not a flag`);
    return s === "1";
  }
  done(): void {
    if (this.i !== this.f.length) throw new GlogWireError("trailing frames");
  }
}

const flag = (b: boolean): string => (b ? "1" : "0");

// ── a member's recorded keys ───────────────────────────────────

export interface RosterHead {
  version: number;
  hash: Uint8Array;
}

/** What the log records for one member's key counter. */
export interface MemberKeyRecord {
  accountId: string;
  keyCounter: number;
  wrapPub: GlogHybridPublic;
  boxPub: Uint8Array;
  tokenBase: Uint8Array;
  /** `rejoin_kem_pub` and its `Sign_R`; null for an account without words. */
  rejoin: { pub: GlogHybridPublic; sig: Uint8Array } | null;
  rosterHead: RosterHead;
  /** The rev of the member's last `keys` entry or `rejoin` (its `accept` rev before either). */
  keysRev: number;
}

function keyFields(r: MemberKeyRecord): Array<string | number | Uint8Array> {
  return [
    r.accountId,
    r.keyCounter,
    r.wrapPub.x25519,
    r.wrapPub.mlkem,
    r.boxPub,
    r.tokenBase,
    r.rejoin?.pub.x25519 ?? EMPTY,
    r.rejoin?.pub.mlkem ?? EMPTY,
    r.rejoin?.sig ?? EMPTY,
  ];
}

/** Rev. 25 #1: what a light rekey carries per member instead of its publics. */
export function memberKeyHash(r: MemberKeyRecord): Uint8Array {
  return sha256(concat(stringToBytes(L_KEY_HASH), canonicalBytes(keyFields(r))));
}

function encodeRecordFrames(r: MemberKeyRecord): Array<string | number | Uint8Array> {
  return [...keyFields(r), r.rosterHead.version, r.rosterHead.hash, r.keysRev];
}

function readRecord(rd: R): MemberKeyRecord {
  const accountId = rd.str();
  const keyCounter = rd.int("key counter");
  const wrapPub = { x25519: rd.bytes(32), mlkem: rd.bytes(MLKEM768_PUBLIC_BYTES) };
  const boxPub = rd.bytes(32);
  const tokenBase = rd.bytes(32);
  const rx = rd.optBytes(32);
  const rm = rd.optBytes(MLKEM768_PUBLIC_BYTES);
  const rs = rd.optBytes(64);
  if ((rx === null) !== (rm === null) || (rx === null) !== (rs === null)) {
    throw new GlogWireError("rejoin key half present");
  }
  const version = rd.int("roster version");
  const hash = rd.bytes(32);
  const keysRev = rd.int("keys rev");
  return {
    accountId,
    keyCounter,
    wrapPub,
    boxPub,
    tokenBase,
    rejoin: rx && rm && rs ? { pub: { x25519: rx, mlkem: rm }, sig: rs } : null,
    rosterHead: { version, hash },
    keysRev,
  };
}

export function encodeMemberKeyRecord(r: MemberKeyRecord): Uint8Array {
  return canonicalBytes(encodeRecordFrames(r));
}

export function decodeMemberKeyRecord(bytes: Uint8Array): MemberKeyRecord {
  const rd = R.of(bytes);
  const rec = readRecord(rd);
  rd.done();
  return rec;
}

export function sameKeyRecord(a: MemberKeyRecord, b: MemberKeyRecord): boolean {
  return (
    constantTimeEqual(memberKeyHash(a), memberKeyHash(b)) &&
    a.rosterHead.version === b.rosterHead.version &&
    constantTimeEqual(a.rosterHead.hash, b.rosterHead.hash) &&
    a.keysRev === b.keysRev
  );
}

// ── the keys claim an accept, a keys entry or a rejoin carries ─────

export interface KeysClaim {
  logId: Uint8Array;
  /** The record WITHOUT `keysRev`: the rev is the entry's, known only when it lands. */
  record: Omit<MemberKeyRecord, "keysRev">;
  /** The member's roster links from the head the log last recorded, opaque here. */
  rosterLinks: Uint8Array[];
  /** `sig_Idev` by a device of the carried roster (a `keys` entry); opaque here. */
  deviceProof: Uint8Array | null;
  /** `I_acct` over everything above. */
  accountSig: Uint8Array;
}

function claimBody(c: Omit<KeysClaim, "accountSig">): Uint8Array {
  const r = { ...c.record, keysRev: 0 };
  return canonicalBytes([
    L_KEYS_CLAIM,
    c.logId,
    ...keyFields(r),
    r.rosterHead.version,
    r.rosterHead.hash,
    c.rosterLinks.length,
    ...c.rosterLinks,
    c.deviceProof ?? EMPTY,
  ]);
}

/**
 * What a claim's `sig_Idev` signs: the claim with an empty device proof, under its
 * own label, so the proof can sit inside the body `I_acct` signs.
 */
export function keysClaimDeviceMessage(
  c: Omit<KeysClaim, "accountSig" | "deviceProof">,
): Uint8Array {
  return concat(
    stringToBytes("anchat-glog-keys-device-v1"),
    sha256(claimBody({ ...c, deviceProof: null })),
  );
}

export function signKeysClaim(
  c: Omit<KeysClaim, "accountSig">,
  identity: AccountIdentityKeyPair,
): KeysClaim {
  return { ...c, accountSig: signWithAccountIdentity(claimBody(c), identity) };
}

export function verifyKeysClaimSignature(c: KeysClaim, accountPublicKey: Uint8Array): boolean {
  return verifyAccountIdentitySignature(claimBody(c), c.accountSig, accountPublicKey);
}

export function encodeKeysClaim(c: KeysClaim): Uint8Array {
  return canonicalBytes([claimBody(c), c.accountSig]);
}

export function decodeKeysClaim(bytes: Uint8Array): KeysClaim {
  const outer = R.of(bytes);
  const body = outer.bytes();
  const accountSig = outer.bytes(64);
  outer.done();
  const rd = R.of(body);
  if (rd.str() !== L_KEYS_CLAIM) throw new GlogWireError("keys claim label");
  const logId = rd.bytes(32);
  const accountId = rd.str();
  const keyCounter = rd.int("key counter");
  const wrapPub = { x25519: rd.bytes(32), mlkem: rd.bytes(MLKEM768_PUBLIC_BYTES) };
  const boxPub = rd.bytes(32);
  const tokenBase = rd.bytes(32);
  const rx = rd.optBytes(32);
  const rm = rd.optBytes(MLKEM768_PUBLIC_BYTES);
  const rs = rd.optBytes(64);
  if ((rx === null) !== (rm === null) || (rx === null) !== (rs === null)) {
    throw new GlogWireError("rejoin key half present");
  }
  const version = rd.int("roster version");
  const hash = rd.bytes(32);
  const n = rd.int("roster link count");
  const rosterLinks: Uint8Array[] = [];
  for (let i = 0; i < n; i++) rosterLinks.push(rd.bytes());
  const dp = rd.bytes();
  rd.done();
  return {
    logId,
    record: {
      accountId,
      keyCounter,
      wrapPub,
      boxPub,
      tokenBase,
      rejoin: rx && rm && rs ? { pub: { x25519: rx, mlkem: rm }, sig: rs } : null,
      rosterHead: { version, hash },
    },
    rosterLinks,
    deviceProof: dp.length ? dp : null,
    accountSig,
  };
}

// ── the checkpoint ───────────────────────────────────────

export type CheckpointMember =
  /**
   * `keysAtMs`: when the member's last `keys` or `rejoin` link was made (its `createdAt`), 0
   * for an accept or the creator. A log fact every reader needs to judge the 7-day bound of
   * the member's next rotation or rejoin the same way: an anchor reader holds no
   * earlier entry to read it from.
   */
  | { kind: "full"; record: MemberKeyRecord; keysAtMs: number }
  | {
      kind: "light";
      accountId: string;
      keyHash: Uint8Array;
      /**
       * The member's `box_pub` beside its hash: an
       * anchor reader that holds only hashes must still box a co-member before the next
       * full checkpoint. Covered by `keyHash` (`keyFields`), so a reader holding the
       * record checks it against the record; an anchor reader trusts it as it trusts the
       * rest of the checkpoint (the design's stated residual).
       */
      boxPub: Uint8Array;
      rosterHead: RosterHead;
      keysRev: number;
      keysAtMs: number;
    };

/** Why a rekey was written; `correction` is counted per log per day. */
export type RekeyCause =
  | "genesis"
  | "membership"
  | "accept"
  | "leave"
  | "keys"
  | "correction"
  | "periodic"
  | "rewrap"
  | "restate";

const CAUSES: ReadonlySet<string> = new Set<RekeyCause>([
  "genesis",
  "membership",
  "accept",
  "leave",
  "keys",
  "correction",
  "periodic",
  "rewrap",
  "restate",
]);

export interface KeyChainLink {
  gen: number;
  pub: Uint8Array;
  rev: number;
}

export interface Checkpoint {
  full: boolean;
  /** The head link after this entry, signed (`encodeSignedGroupStateLinkV4`); null when it is the entry's own link. */
  headLink: Uint8Array | null;
  headHash: Uint8Array;
  members: CheckpointMember[];
  /** `account_id → token_pub` of the set this entry installs. */
  tokenMap: Array<{ accountId: string; tokenPub: Uint8Array }>;
  /** The newest root entry and its admins list, which hashes to its `admins_commit`. */
  lastRoot: { rev: number; entryHash: Uint8Array; adminsNonce: Uint8Array; admins: Uint8Array[] };
  /** Set by a writer that is itself an unconfirmed anchor reader. */
  anchoredOn: { rev: number; entryHash: Uint8Array; chainAuthors: string[] } | null;
  cause: RekeyCause;
  adminChain: KeyChainLink[];
  ownerChain: KeyChainLink[];
  /**
   * Rev. 25 #4: every pending invitee of the head with the roster head its inviter verified
   * through their 1:1 door (recorded by the invite entry). An accept carries roster links from
   * that head, so a reader that anchors after the invite must hold it to judge the accept.
   * Encoded as a trailing section present only when non-empty, so a checkpoint with no
   * invitee keeps the bytes it always had.
   */
  invited: Array<{ accountId: string; rosterHead: RosterHead }>;
}

export function encodeCheckpoint(c: Checkpoint): Uint8Array {
  const f: Array<string | number | Uint8Array> = [
    L_CHECKPOINT,
    flag(c.full),
    flag(c.headLink !== null),
    c.headLink ?? EMPTY,
    c.headHash,
    c.members.length,
  ];
  for (const m of c.members) {
    if (c.full !== (m.kind === "full")) throw new Error("glog: a checkpoint mixes full and light");
    if (m.kind === "full") f.push(canonicalBytes([...encodeRecordFrames(m.record), m.keysAtMs]));
    else
      f.push(
        canonicalBytes([
          m.accountId,
          m.keyHash,
          m.boxPub,
          m.rosterHead.version,
          m.rosterHead.hash,
          m.keysRev,
          m.keysAtMs,
        ]),
      );
  }
  f.push(c.tokenMap.length);
  for (const t of c.tokenMap) f.push(t.accountId, t.tokenPub);
  f.push(c.lastRoot.rev, c.lastRoot.entryHash, c.lastRoot.adminsNonce, c.lastRoot.admins.length);
  f.push(...c.lastRoot.admins);
  f.push(flag(c.anchoredOn !== null));
  f.push(c.anchoredOn?.rev ?? 0, c.anchoredOn?.entryHash ?? EMPTY);
  f.push(c.anchoredOn?.chainAuthors.length ?? 0, ...(c.anchoredOn?.chainAuthors ?? []));
  f.push(c.cause);
  for (const chain of [c.adminChain, c.ownerChain]) {
    f.push(chain.length);
    for (const l of chain) f.push(l.gen, l.pub, l.rev);
  }
  if (c.invited.length > 0) {
    const sorted = [...c.invited].sort((a, b) =>
      a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
    );
    f.push(L_CHECKPOINT_INVITED, sorted.length);
    for (const i of sorted) f.push(i.accountId, i.rosterHead.version, i.rosterHead.hash);
  }
  return canonicalBytes(f);
}

export function decodeCheckpoint(bytes: Uint8Array): Checkpoint {
  const rd = R.of(bytes);
  if (rd.str() !== L_CHECKPOINT) throw new GlogWireError("checkpoint label");
  const full = rd.flag("full");
  const hasHead = rd.flag("head link");
  const headBytes = rd.bytes();
  if (!hasHead && headBytes.length) throw new GlogWireError("absent head link carries bytes");
  const headHash = rd.bytes(32);
  const n = rd.int("member count");
  const members: CheckpointMember[] = [];
  for (let i = 0; i < n; i++) {
    const inner = R.of(rd.bytes());
    if (full) {
      members.push({ kind: "full", record: readRecord(inner), keysAtMs: inner.int("keys at") });
    } else {
      members.push({
        kind: "light",
        accountId: inner.str(),
        keyHash: inner.bytes(32),
        boxPub: inner.bytes(32),
        rosterHead: { version: inner.int("roster version"), hash: inner.bytes(32) },
        keysRev: inner.int("keys rev"),
        keysAtMs: inner.int("keys at"),
      });
    }
    inner.done();
  }
  const t = rd.int("token map count");
  const tokenMap: Checkpoint["tokenMap"] = [];
  for (let i = 0; i < t; i++) tokenMap.push({ accountId: rd.str(), tokenPub: rd.bytes(32) });
  const rootRev = rd.int("root rev");
  const rootHash = rd.bytes(32);
  const adminsNonce = rd.bytes(32);
  const a = rd.int("admins count");
  const admins: Uint8Array[] = [];
  for (let i = 0; i < a; i++) admins.push(rd.bytes(32));
  const hasAnchor = rd.flag("anchored_on");
  const aRev = rd.int("anchored rev");
  const aHash = rd.bytes();
  const ac = rd.int("chain author count");
  const chainAuthors: string[] = [];
  for (let i = 0; i < ac; i++) chainAuthors.push(rd.str());
  if (hasAnchor && aHash.length !== 32) throw new GlogWireError("anchored_on hash");
  if (!hasAnchor && (aHash.length || ac || aRev))
    throw new GlogWireError("absent anchored_on carries data");
  const cause = rd.str();
  if (!CAUSES.has(cause)) throw new GlogWireError(`cause ${cause}`);
  const chains: KeyChainLink[][] = [];
  for (let k = 0; k < 2; k++) {
    const len = rd.int("chain length");
    const chain: KeyChainLink[] = [];
    for (let i = 0; i < len; i++)
      chain.push({ gen: rd.int("gen"), pub: rd.bytes(32), rev: rd.int("rev") });
    chains.push(chain);
  }
  const invited: Checkpoint["invited"] = [];
  if (rd.more()) {
    if (rd.str() !== L_CHECKPOINT_INVITED) throw new GlogWireError("checkpoint trailing section");
    const k = rd.int("invited count");
    if (k === 0) throw new GlogWireError("an empty invited section is absent");
    let last = "";
    for (let i = 0; i < k; i++) {
      const accountId = rd.str();
      if (accountId <= last) throw new GlogWireError("invited not in order");
      last = accountId;
      invited.push({
        accountId,
        rosterHead: { version: rd.int("invited roster version"), hash: rd.bytes(32) },
      });
    }
  }
  rd.done();
  return {
    invited,
    full,
    headLink: hasHead ? headBytes : null,
    headHash,
    members,
    tokenMap,
    lastRoot: { rev: rootRev, entryHash: rootHash, adminsNonce, admins },
    anchoredOn: hasAnchor ? { rev: aRev, entryHash: aHash, chainAuthors } : null,
    cause: cause as RekeyCause,
    adminChain: chains[0],
    ownerChain: chains[1],
  };
}

// ── the admin layer ────────────────────────────────────────────

/** One row of the set index: everything an admin needs to recompute a member's token and wrap. */
export type SetIndexRow =
  | { kind: "member"; accountId: string; keyCounter: number; rM: Uint8Array; seedM: Uint8Array }
  | {
      kind: "invite";
      accountId: string;
      rM: Uint8Array;
      seedM: Uint8Array;
      inviteWrapPub: GlogHybridPublic;
      inviteBasePub: Uint8Array;
      inviter: string;
      /** The inviter was removed: its rekeys wrap nothing to this invite key. */
      lapsed: boolean;
    };

export interface BanRow {
  userId: string;
  bannedBy: string;
  setAtMs: number;
}

export interface AdminLayer {
  /** The seed of `admin_pub[admin_gen]`. */
  adminSignSeed: Uint8Array;
  setIndex: SetIndexRow[];
  /** Empty when the log has no owner key (`owner_wrap` empty). */
  seedOwner: Uint8Array;
  bans: BanRow[];
  /**
   * The nonce of this entry's `removal_sealed` ("deterministic given the link and
   * its nonce, recorded in the admin layer"); empty when the entry removes nobody.
   */
  removalNonce: Uint8Array;
}

export function encodeAdminLayer(a: AdminLayer): Uint8Array {
  const f: Array<string | number | Uint8Array> = [L_ADMIN, a.adminSignSeed, a.setIndex.length];
  for (const s of a.setIndex) {
    if (s.kind === "member") {
      f.push(canonicalBytes(["member", s.accountId, s.keyCounter, s.rM, s.seedM]));
    } else {
      f.push(
        canonicalBytes([
          "invite",
          s.accountId,
          s.rM,
          s.seedM,
          s.inviteWrapPub.x25519,
          s.inviteWrapPub.mlkem,
          s.inviteBasePub,
          s.inviter,
          flag(s.lapsed),
        ]),
      );
    }
  }
  f.push(a.seedOwner, a.bans.length);
  for (const b of a.bans) f.push(b.userId, b.bannedBy, b.setAtMs);
  f.push(a.removalNonce);
  return canonicalBytes(f);
}

export function decodeAdminLayer(bytes: Uint8Array): AdminLayer {
  const rd = R.of(bytes);
  if (rd.str() !== L_ADMIN) throw new GlogWireError("admin layer label");
  const adminSignSeed = rd.bytes(32);
  const n = rd.int("set index count");
  const setIndex: SetIndexRow[] = [];
  for (let i = 0; i < n; i++) {
    const s = R.of(rd.bytes());
    const kind = s.str();
    if (kind === "member") {
      setIndex.push({
        kind,
        accountId: s.str(),
        keyCounter: s.int("key counter"),
        rM: s.bytes(32),
        seedM: s.bytes(32),
      });
    } else if (kind === "invite") {
      setIndex.push({
        kind,
        accountId: s.str(),
        rM: s.bytes(32),
        seedM: s.bytes(32),
        inviteWrapPub: { x25519: s.bytes(32), mlkem: s.bytes(MLKEM768_PUBLIC_BYTES) },
        inviteBasePub: s.bytes(32),
        inviter: s.str(),
        lapsed: s.flag("lapsed"),
      });
    } else {
      throw new GlogWireError(`set index kind ${kind}`);
    }
    s.done();
  }
  const seedOwner = rd.bytes();
  const b = rd.int("ban count");
  const bans: BanRow[] = [];
  for (let i = 0; i < b; i++)
    bans.push({ userId: rd.str(), bannedBy: rd.str(), setAtMs: rd.int("set at") });
  const removalNonce = rd.bytes();
  if (removalNonce.length !== 0 && removalNonce.length !== 24) {
    throw new GlogWireError("removal nonce length");
  }
  rd.done();
  return { adminSignSeed, setIndex, seedOwner, bans, removalNonce };
}

// ── the wrap's plaintext ─────────────────────────────────────────────

export const WRAP_LABEL = "anchat-glog-wrap-v1";
export const OWNER_WRAP_LABEL = "anchat-glog-owner-wrap-v1";
/** One size for every wrap (an admin's wrap is not larger than a member's); P0-C measured 1,265 B. */
export const WRAP_CLASS_BYTES = 1265;

export interface WrapPlain {
  stateKey: Uint8Array;
  rM: Uint8Array;
  adminSecret: Uint8Array | null;
}

/** `state_key ‖ r_m ‖ admin_secret?`; the seal's own length prefix tells the two apart, inside the box. */
export function encodeWrapPlain(p: WrapPlain): Uint8Array {
  return p.adminSecret ? concat(p.stateKey, p.rM, p.adminSecret) : concat(p.stateKey, p.rM);
}

export function decodeWrapPlain(b: Uint8Array): WrapPlain {
  if (b.length !== 64 && b.length !== 96) throw new GlogWireError("wrap plaintext length");
  return {
    stateKey: b.slice(0, 32),
    rM: b.slice(32, 64),
    adminSecret: b.length === 96 ? b.slice(64, 96) : null,
  };
}

/** `owner_wrap`'s plaintext: `state_key ‖ admin_secret`. */
export function encodeOwnerWrapPlain(stateKey: Uint8Array, adminSecret: Uint8Array): Uint8Array {
  return concat(stateKey, adminSecret);
}

// ── hashes members bind to ──────────────────────────────────────────────────

/** `H("anchat-glog-members-v1" ‖ log_id ‖ sorted (account_id, I_acct) of ACCEPTED)`. */
export function membershipHash(
  logId: Uint8Array,
  accepted: ReadonlyArray<{ userId: string; accountPublicKey: Uint8Array }>,
): Uint8Array {
  const sorted = [...accepted].sort((a, b) =>
    a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0,
  );
  return sha256(
    concat(
      stringToBytes(L_MEMBERS),
      logId,
      canonicalBytes(sorted.flatMap(m => [m.userId, m.accountPublicKey])),
    ),
  );
}

function compareBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

/** `H("anchat-glog-admins-v1" ‖ nonce ‖ admin I_acct keys)`, the keys sorted. */
export function adminsCommit(nonce: Uint8Array, adminKeys: ReadonlyArray<Uint8Array>): Uint8Array {
  const sorted = [...adminKeys].sort(compareBytes);
  return sha256(concat(stringToBytes(L_ADMINS), nonce, ...sorted));
}

// ── an invite's attested roster heads (Rev. 25 #4) ──────────────────────────

const L_INVITE_HEADS = "anchat-glog-invite-heads-v1";

/**
 * What an invite entry carries beside its link (`body.attached`): each invitee's roster head
 * as the inviter verified it through their 1:1 door. The invitee's `accept` carries roster
 * links from that head only, and every reader judges the accept's claim from it (the
 * verifier's first link must BE that head). Required on every invite, in account order.
 */
export function encodeInviteHeads(
  heads: ReadonlyArray<{ accountId: string; rosterHead: RosterHead }>,
): Uint8Array {
  const sorted = [...heads].sort((a, b) =>
    a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0,
  );
  const f: Array<string | number | Uint8Array> = [L_INVITE_HEADS, sorted.length];
  for (const h of sorted) f.push(h.accountId, h.rosterHead.version, h.rosterHead.hash);
  return canonicalBytes(f);
}

export function decodeInviteHeads(bytes: Uint8Array): Map<string, RosterHead> {
  const rd = R.of(bytes);
  if (rd.str() !== L_INVITE_HEADS) throw new GlogWireError("invite heads label");
  const n = rd.int("invite heads count");
  const out = new Map<string, RosterHead>();
  let last = "";
  for (let i = 0; i < n; i++) {
    const accountId = rd.str();
    if (accountId <= last) throw new GlogWireError("invite heads not in order");
    last = accountId;
    out.set(accountId, { version: rd.int("invite roster version"), hash: rd.bytes(32) });
  }
  rd.done();
  return out;
}
