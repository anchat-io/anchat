/**
 * The group log's tables on a device (migration 0230): the repository
 * `GroupLogApplier` and `GroupLogWriter` read and write through. Every method takes the
 * `tx` it runs under (the rule: inside a transaction the only way to the
 * database is `tx`).
 *
 * Bytes are stored as base64 text, hashes as lowercase hex.
 */

import { constantTimeEqual, fromBase64, toBase64 } from "@/data/crypto/utils/encoding";
import type { SqlArg, Tx } from "@/infrastructure/db";
import { parseDeviceIds } from "@/data/crypto/v2/ownRosterDiff";
import { bytesOfHex, hexOf, type GlogHybridPublic } from "@/data/crypto/v2/glogWire";
import {
  decodeAdminLayer,
  decodeMemberKeyRecord,
  encodeAdminLayer,
  encodeMemberKeyRecord,
  memberKeyHash,
  type AdminLayer,
  type KeyChainLink,
  type MemberKeyRecord,
  type RosterHead,
} from "@/data/crypto/v2/glogState";
import {
  decodeSignedGroupStateLinkV4,
  encodeSignedGroupStateLinkV4,
  type SignedGroupStateLinkV4,
} from "@/data/crypto/v2/groupStateV4";
import { groupStateOf, type GroupState } from "@/data/crypto/v2/groupRules";
import {
  GROUP_RESTORE_CHANGED,
  type WayBackAnswer,
} from "@/data/repositories/AccountRestoreRepository";

export type LogMode = "prefix" | "anchor" | "awaiting";
export type LogLifecycle = "live" | "deleted" | "moved" | "left";

/** Why a log is not followed further, a fact apart from its lifecycle (the rule: "two facts"). */
export type LogStatus =
  | "GROUP_LOG_EQUIVOCATED"
  | "GROUP_LOG_WITHHELD"
  | "GROUP_LOG_FORGED"
  | "GROUP_LOG_MALFORMED"
  | "GLOG_RECEIPT_INVALID"
  | "GROUP_REMOVED"
  | "GROUP_EVICTED_INVALID"
  | "GROUP_REMOVED_UNSEEN"
  | "GROUP_REKEY_MISSED"
  | "GROUP_INVITE_LAPSED"
  | "GROUP_ROOT_CHAIN_BROKEN";

/** Frozen: membership changes stop being applied until the evidence is resolved. */
/**
 * Emitted after the commit that puts a sibling's hand-over back (`siblingHandoverRefused`): the
 * duties try it again after their backoff (`GroupLogDuties.scheduleSiblingRetry`).
 */
export const OWN_SIBLING_REOWED = "own_sibling_reowed";

export const FREEZING_STATUSES: ReadonlySet<LogStatus> = new Set<LogStatus>([
  "GROUP_LOG_EQUIVOCATED",
  "GROUP_LOG_WITHHELD",
  "GROUP_LOG_FORGED",
  "GROUP_LOG_MALFORMED",
  "GLOG_RECEIPT_INVALID",
  "GROUP_ROOT_CHAIN_BROKEN",
]);

export interface LogState {
  conversationId: string;
  logId: Uint8Array;
  tailRev: number | null;
  tailHash: Uint8Array | null;
  setGen: number | null;
  adminGen: number | null;
  adminPub: Uint8Array | null;
  ownerGen: number | null;
  ownerPub: Uint8Array | null;
  ownerKemPub: GlogHybridPublic | null;
  head: GroupState | null;
  headLink: SignedGroupStateLinkV4 | null;
  mode: LogMode;
  anchor: { rev: number; hash: Uint8Array; author: string; chain: string[] } | null;
  lastRoot: {
    rev: number;
    hash: Uint8Array;
    rootSeq: number;
    admins: Uint8Array[];
    nonce: Uint8Array | null;
  } | null;
  lastFull: { rev: number; ms: number } | null;
  /**
   * The full checkpoints this device applied on the server-clock UTC day `day` (the server
   * lands at most `GLOG_FULL_CHECKPOINTS_PER_DAY` a day per log): what the builder reads
   * before it makes a rekey full. Counted at apply, so a full landed today is never missed
   * by the head the builder builds on (it applies every entry first).
   */
  fullsToday: { day: number; count: number } | null;
  /**
   * A manager was made after the last full checkpoint and no full one carried the keys yet
   * (the day's were used): the next rekey is full, so the new admin holds every public.
   */
  fullOwed: boolean;
  adminChain: KeyChainLink[];
  ownerChain: KeyChainLink[];
  state: LogLifecycle;
  status: LogStatus | null;
  statusRev: number | null;
  lastCorrectionDay: number | null;
  /**
   * The rev of the last valid entry at which someone entitled to the admin key stopped being
   * entitled (a manager no longer one, a manager's device revoked); null: none marked here.
   * Read through `adminRotationOwed`, never as a flag of its own.
   */
  adminStaleRev: number | null;
  /**
   * While this device waits to be wrapped again (`awaiting`): when it first recorded unread an
   * entry whose clear half shows a departure. Its head may then miss a departure, and no listed
   * sender is judged on it (`behindOnDepartures`); a member the next anchor no longer lists is
   * dated no later than this. Null: nothing missed.
   */
  unreadDepartureMs: number | null;
  /**
   * The tail when the update that closed the admin key's past arrived (migration 0355); null
   * once read, or for a log that began after it. The daily pass asks once whether this account
   * owns the group and, if so, marks the log owed a rotation at this rev.
   */
  ownerRotationFrom: number | null;
}

/**
 * Whether the admin key in force predates the last moment someone entitled to it stopped being
 * entitled: then every set an admin builds rotates it, and an admin device owes a rekey that
 * does. Derived from two revs, so a rotation landing anywhere (this device's, another admin's,
 * the owner's root entry) clears it on every device. STRICTLY greater: a removal or a demotion
 * rotates in its own entry (the same rev), and owes nothing more.
 * MUTATION: `>=` — every entry that rotated in itself owes another rotation, for ever.
 */
export function adminRotationOwed(s: Pick<LogState, "adminStaleRev" | "adminChain">): boolean {
  if (s.adminStaleRev === null) return false;
  const last = s.adminChain.length ? s.adminChain[s.adminChain.length - 1].rev : -1;
  return s.adminStaleRev > last;
}

export interface GenKeys {
  setGen: number;
  stateKey: Uint8Array;
  adminSecret: Uint8Array | null;
  rM: Uint8Array | null;
  tokenBase: "member" | "invite" | null;
  keyCounter: number | null;
  tokenPub: Uint8Array | null;
}

export interface StoredMemberKeys {
  accountId: string;
  /** Null when only the hash is known: a light checkpoint carries no counter. */
  keyCounter: number | null;
  /** Null when only the hash is known (anchored on a light checkpoint). */
  record: MemberKeyRecord | null;
  keyHash: Uint8Array;
  /**
   * `box_pub[k]`: from the record, or from a light checkpoint beside the hash, so
   * a door box can be sealed to a member this device holds only hashes of.
   */
  boxPub: Uint8Array;
  rosterHead: RosterHead;
  keysRev: number;
  /** When the member's last `keys` or `rejoin` link was made (ms); null for an accept or a checkpoint. */
  keysAtMs?: number | null;
}

/** A member-keys row that names no `box_pub` and holds no record: a store this build did not write. */
export class GroupLogMemberKeysRowError extends Error {
  constructor(accountId: string) {
    super(`group_log_member_keys: the row of ${accountId} holds neither a record nor box_pub`);
    this.name = "GroupLogMemberKeysRowError";
  }
}

/** A sibling's secret as kept (`group_log_sibling_follows`): the fields sealed whole. */
export interface StoredSiblingFollow {
  conversationId: string;
  fromDeviceId: string;
  sealed: string;
  receivedMs: number;
}

interface SiblingFollowRow {
  conversation_id: string;
  from_device_id: string;
  sealed: string;
  received_ms: number;
}

function siblingFollowOf(r: SiblingFollowRow): StoredSiblingFollow {
  return {
    conversationId: r.conversation_id,
    fromDeviceId: r.from_device_id,
    sealed: r.sealed,
    receivedMs: Number(r.received_ms),
  };
}

export type EntryVerdict = "applied" | "invalid" | "unread";

export interface StoredEntry {
  rev: number;
  entryHash: Uint8Array;
  verdict: EntryVerdict;
  reason: string | null;
  authorUserId: string | null;
  intentId: string | null;
  linkKind: string | null;
  hasSet: boolean;
  receipt: Uint8Array;
}

export interface OverlayRow {
  outboxId: string;
  conversationId: string;
  intentId: string;
  intent: string;
  built: string | null;
  baseRev: number | null;
  baseHash: string | null;
  rounds: number;
  neverParks: boolean;
}

const b64 = (b: Uint8Array | null): string | null => (b ? toBase64(b) : null);
const ub64 = (s: string | null): Uint8Array | null => (s ? fromBase64(s) : null);
const hex = (b: Uint8Array | null): string | null => (b ? hexOf(b) : null);
const unhex = (s: string | null): Uint8Array | null => (s ? bytesOfHex(s) : null);

interface LogRow {
  conversation_id: string;
  log_id: string;
  tail_rev: number | null;
  tail_hash: string | null;
  set_gen: number | null;
  admin_gen: number | null;
  admin_pub: string | null;
  owner_gen: number | null;
  owner_pub: string | null;
  owner_kem_pub: string | null;
  head_link: string | null;
  head_hash: string | null;
  mode: LogMode;
  anchor_rev: number | null;
  anchor_hash: string | null;
  anchor_author: string | null;
  anchor_chain: string;
  last_root_rev: number | null;
  last_root_hash: string | null;
  root_seq: number | null;
  last_root_admins: string;
  last_root_nonce: string | null;
  last_full_rev: number | null;
  last_full_ms: number | null;
  admin_chain: string;
  owner_chain: string;
  state: LogLifecycle;
  status: LogStatus | null;
  status_rev: number | null;
  last_correction_day: number | null;
  full_day: number | null;
  full_day_count: number | null;
  full_owed: number;
  admin_stale_rev: number | null;
  unread_departure_ms: number | null;
  owner_rotation_from: number | null;
}

const chainJson = (c: KeyChainLink[]): string =>
  JSON.stringify(c.map(l => ({ gen: l.gen, pub: toBase64(l.pub), rev: l.rev })));
const chainOf = (s: string): KeyChainLink[] =>
  (JSON.parse(s) as Array<{ gen: number; pub: string; rev: number }>).map(l => ({
    gen: l.gen,
    pub: fromBase64(l.pub),
    rev: l.rev,
  }));

function kemOf(s: string | null): GlogHybridPublic | null {
  if (!s) return null;
  const b = fromBase64(s);
  return { x25519: b.slice(0, 32), mlkem: b.slice(32) };
}
function kemText(k: GlogHybridPublic | null): string | null {
  if (!k) return null;
  const out = new Uint8Array(32 + k.mlkem.length);
  out.set(k.x25519, 0);
  out.set(k.mlkem, 32);
  return toBase64(out);
}

function stateOf(r: LogRow): LogState {
  const headLink = r.head_link ? decodeSignedGroupStateLinkV4(fromBase64(r.head_link)) : null;
  return {
    conversationId: r.conversation_id,
    logId: bytesOfHex(r.log_id),
    tailRev: r.tail_rev,
    tailHash: unhex(r.tail_hash),
    setGen: r.set_gen,
    adminGen: r.admin_gen,
    adminPub: ub64(r.admin_pub),
    ownerGen: r.owner_gen,
    ownerPub: ub64(r.owner_pub),
    ownerKemPub: kemOf(r.owner_kem_pub),
    head: headLink ? groupStateOf(headLink) : null,
    headLink,
    mode: r.mode,
    anchor:
      r.anchor_rev !== null
        ? {
            rev: r.anchor_rev,
            hash: bytesOfHex(r.anchor_hash ?? ""),
            author: r.anchor_author ?? "",
            chain: JSON.parse(r.anchor_chain) as string[],
          }
        : null,
    lastRoot:
      r.last_root_rev !== null
        ? {
            rev: r.last_root_rev,
            hash: bytesOfHex(r.last_root_hash ?? ""),
            rootSeq: r.root_seq ?? 0,
            admins: (JSON.parse(r.last_root_admins) as string[]).map(a => fromBase64(a)),
            nonce: ub64(r.last_root_nonce),
          }
        : null,
    lastFull: r.last_full_rev !== null ? { rev: r.last_full_rev, ms: r.last_full_ms ?? 0 } : null,
    fullsToday: r.full_day !== null ? { day: r.full_day, count: r.full_day_count ?? 0 } : null,
    fullOwed: r.full_owed === 1,
    adminChain: chainOf(r.admin_chain),
    ownerChain: chainOf(r.owner_chain),
    state: r.state,
    status: r.status,
    statusRev: r.status_rev,
    lastCorrectionDay: r.last_correction_day,
    adminStaleRev: r.admin_stale_rev,
    unreadDepartureMs: r.unread_departure_ms,
    ownerRotationFrom: r.owner_rotation_from,
  };
}

/**
 * A fresh read of its own on the write connection (`LocalDb.getFresh`): what a caller that
 * holds no transaction reads one row with, in place of a transaction around one SELECT.
 */
export interface GroupLogFreshReader {
  getFresh<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
}

export class GroupLogStore {
  /**
   * The log's row: through the caller's transaction, or, for a caller that opens none, a fresh
   * read of its own. One statement either way; the fresh read sees everything committed before
   * its turn, as the transaction's first read did, without a BEGIN and a COMMIT around it.
   */
  async load(conversationId: string, via: Tx | GroupLogFreshReader): Promise<LogState | null> {
    const sql = `SELECT * FROM group_logs WHERE conversation_id = ?`;
    const r =
      "getFresh" in via
        ? await via.getFresh<LogRow>(sql, [conversationId])
        : await via.get<LogRow>(sql, [conversationId]);
    return r ? stateOf(r) : null;
  }

  async conversationOfLog(logId: Uint8Array, tx: Tx): Promise<string | null> {
    const r = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM group_logs WHERE log_id = ?`,
      [hexOf(logId)],
    );
    return r?.conversation_id ?? null;
  }

  async save(s: LogState, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_logs
         (conversation_id, log_id, tail_rev, tail_hash, set_gen, admin_gen, admin_pub, owner_gen,
          owner_pub, owner_kem_pub, head_link, head_hash, mode, anchor_rev, anchor_hash,
          anchor_author, anchor_chain, last_root_rev, last_root_hash, root_seq, last_root_admins,
          last_root_nonce, last_full_rev, last_full_ms, admin_chain, owner_chain, state, status,
          status_rev, last_correction_day, full_day, full_day_count, full_owed, admin_stale_rev,
          unread_departure_ms, owner_rotation_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         tail_rev = excluded.tail_rev, tail_hash = excluded.tail_hash, set_gen = excluded.set_gen,
         admin_gen = excluded.admin_gen, admin_pub = excluded.admin_pub,
         owner_gen = excluded.owner_gen, owner_pub = excluded.owner_pub,
         owner_kem_pub = excluded.owner_kem_pub, head_link = excluded.head_link,
         head_hash = excluded.head_hash, mode = excluded.mode, anchor_rev = excluded.anchor_rev,
         anchor_hash = excluded.anchor_hash, anchor_author = excluded.anchor_author,
         anchor_chain = excluded.anchor_chain, last_root_rev = excluded.last_root_rev,
         last_root_hash = excluded.last_root_hash, root_seq = excluded.root_seq,
         last_root_admins = excluded.last_root_admins, last_root_nonce = excluded.last_root_nonce,
         last_full_rev = excluded.last_full_rev, last_full_ms = excluded.last_full_ms,
         admin_chain = excluded.admin_chain, owner_chain = excluded.owner_chain,
         state = excluded.state, status = excluded.status, status_rev = excluded.status_rev,
         last_correction_day = excluded.last_correction_day,
         full_day = excluded.full_day, full_day_count = excluded.full_day_count,
         full_owed = excluded.full_owed, admin_stale_rev = excluded.admin_stale_rev,
         unread_departure_ms = excluded.unread_departure_ms,
         owner_rotation_from = excluded.owner_rotation_from`,
      [
        s.conversationId,
        hexOf(s.logId),
        s.tailRev,
        hex(s.tailHash),
        s.setGen,
        s.adminGen,
        b64(s.adminPub),
        s.ownerGen,
        b64(s.ownerPub),
        kemText(s.ownerKemPub),
        s.headLink ? toBase64(encodeSignedGroupStateLinkV4(s.headLink)) : null,
        s.head ? hexOf(s.head.hash) : null,
        s.mode,
        s.anchor?.rev ?? null,
        s.anchor ? hexOf(s.anchor.hash) : null,
        s.anchor?.author ?? null,
        JSON.stringify(s.anchor?.chain ?? []),
        s.lastRoot?.rev ?? null,
        s.lastRoot ? hexOf(s.lastRoot.hash) : null,
        s.lastRoot?.rootSeq ?? null,
        JSON.stringify((s.lastRoot?.admins ?? []).map(a => toBase64(a))),
        b64(s.lastRoot?.nonce ?? null),
        s.lastFull?.rev ?? null,
        s.lastFull?.ms ?? null,
        chainJson(s.adminChain),
        chainJson(s.ownerChain),
        s.state,
        s.status,
        s.statusRev,
        s.lastCorrectionDay,
        s.fullsToday?.day ?? null,
        s.fullsToday?.count ?? null,
        s.fullOwed ? 1 : 0,
        s.adminStaleRev,
        s.unreadDepartureMs,
        s.ownerRotationFrom,
      ],
    );
  }

  // ── keys per generation ───────────────────────────────────────────────────

  async genKeys(conversationId: string, tx: Tx): Promise<Map<number, GenKeys>> {
    const rows = await tx.getAll<{
      set_gen: number;
      state_key: string;
      admin_secret: string | null;
      r_m: string | null;
      token_base: "member" | "invite" | null;
      key_counter: number | null;
      token_pub: string | null;
    }>(`SELECT * FROM group_log_keys WHERE conversation_id = ?`, [conversationId]);
    return new Map(
      rows.map(r => [
        r.set_gen,
        {
          setGen: r.set_gen,
          stateKey: fromBase64(r.state_key),
          adminSecret: ub64(r.admin_secret),
          rM: ub64(r.r_m),
          tokenBase: r.token_base,
          keyCounter: r.key_counter,
          tokenPub: ub64(r.token_pub),
        },
      ]),
    );
  }

  async putGenKeys(conversationId: string, k: GenKeys, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_keys
         (conversation_id, set_gen, state_key, admin_secret, r_m, token_base, key_counter, token_pub)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, set_gen) DO UPDATE SET
         state_key = excluded.state_key, admin_secret = excluded.admin_secret, r_m = excluded.r_m,
         token_base = excluded.token_base, key_counter = excluded.key_counter,
         token_pub = excluded.token_pub`,
      [
        conversationId,
        k.setGen,
        toBase64(k.stateKey),
        b64(k.adminSecret),
        b64(k.rM),
        k.tokenBase,
        k.keyCounter,
        b64(k.tokenPub),
      ],
    );
  }

  /** Two generations are kept: the current and the one before. */
  async pruneGenKeys(conversationId: string, keepFrom: number, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_keys WHERE conversation_id = ? AND set_gen < ?`, [
      conversationId,
      keepFrom,
    ]);
    await tx.execute(`DELETE FROM group_log_tokens WHERE conversation_id = ? AND set_gen < ?`, [
      conversationId,
      keepFrom,
    ]);
  }

  // ── members' recorded keys ────────────────────────────────────────────────

  async memberKeys(conversationId: string, tx: Tx): Promise<Map<string, StoredMemberKeys>> {
    const rows = await tx.getAll<{
      account_id: string;
      key_counter: number | null;
      record: string | null;
      key_hash: string;
      roster_version: number;
      roster_hash: string;
      keys_rev: number;
      keys_at_ms: number | null;
      box_pub: string | null;
    }>(`SELECT * FROM group_log_member_keys WHERE conversation_id = ?`, [conversationId]);
    return new Map(
      rows.map(r => {
        const record = r.record ? decodeMemberKeyRecord(fromBase64(r.record)) : null;
        // Every writer since migration 0236 states `box_pub`; a row written before it holds the
        // record (an anchor on a light checkpoint wrote none, and the group log never ran before 0236).
        const boxPub = r.box_pub ? fromBase64(r.box_pub) : (record?.boxPub ?? null);
        if (!boxPub) throw new GroupLogMemberKeysRowError(r.account_id);
        return [
          r.account_id,
          {
            accountId: r.account_id,
            keyCounter: r.key_counter,
            record,
            keyHash: bytesOfHex(r.key_hash),
            boxPub,
            rosterHead: { version: r.roster_version, hash: bytesOfHex(r.roster_hash) },
            keysRev: r.keys_rev,
            keysAtMs: r.keys_at_ms,
          },
        ] as const;
      }),
    );
  }

  async replaceMemberKeys(
    conversationId: string,
    all: Map<string, StoredMemberKeys>,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(`DELETE FROM group_log_member_keys WHERE conversation_id = ?`, [
      conversationId,
    ]);
    for (const m of all.values()) {
      await tx.execute(
        `INSERT INTO group_log_member_keys
           (conversation_id, account_id, key_counter, record, key_hash, roster_version,
            roster_hash, keys_rev, keys_at_ms, box_pub)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          conversationId,
          m.accountId,
          m.keyCounter,
          m.record ? toBase64(encodeMemberKeyRecord(m.record)) : null,
          hexOf(m.keyHash),
          m.rosterHead.version,
          hexOf(m.rosterHead.hash),
          m.keysRev,
          m.keysAtMs ?? null,
          toBase64(m.boxPub),
        ],
      );
    }
  }

  // ── token maps, membership hashes ─────────────────────────────────────────

  async putTokenMap(
    conversationId: string,
    setGen: number,
    map: ReadonlyArray<{ accountId: string; tokenPub: Uint8Array }>,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(`DELETE FROM group_log_tokens WHERE conversation_id = ? AND set_gen = ?`, [
      conversationId,
      setGen,
    ]);
    for (const t of map) {
      await tx.execute(
        `INSERT INTO group_log_tokens (conversation_id, set_gen, account_id, token_pub)
         VALUES (?, ?, ?, ?)`,
        [conversationId, setGen, t.accountId, toBase64(t.tokenPub)],
      );
    }
  }

  async tokenMap(
    conversationId: string,
    setGen: number,
    tx: Tx,
  ): Promise<Array<{ accountId: string; tokenPub: Uint8Array }>> {
    const rows = await tx.getAll<{ account_id: string; token_pub: string }>(
      `SELECT account_id, token_pub FROM group_log_tokens
        WHERE conversation_id = ? AND set_gen = ? ORDER BY account_id`,
      [conversationId, setGen],
    );
    return rows.map(r => ({ accountId: r.account_id, tokenPub: fromBase64(r.token_pub) }));
  }

  async putMembershipHash(
    conversationId: string,
    rev: number,
    h: Uint8Array,
    tx: Tx,
    members: readonly string[] = [],
  ): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_membership (conversation_id, rev, membership_hash, members)
       VALUES (?, ?, ?, ?)`,
      [conversationId, rev, hexOf(h), JSON.stringify([...members].sort())],
    );
  }

  /** The membership changes at and after `rev`, oldest first, with the one in force at `rev`. */
  async membershipSince(
    conversationId: string,
    rev: number,
    tx: Tx,
  ): Promise<Array<{ rev: number; hash: Uint8Array; members: string[] }>> {
    const inForce = await tx.get<{ rev: number }>(
      `SELECT rev FROM group_log_membership WHERE conversation_id = ? AND rev <= ?
        ORDER BY rev DESC LIMIT 1`,
      [conversationId, rev],
    );
    const rows = await tx.getAll<{ rev: number; membership_hash: string; members: string }>(
      `SELECT rev, membership_hash, members FROM group_log_membership
        WHERE conversation_id = ? AND rev >= ? ORDER BY rev`,
      [conversationId, inForce?.rev ?? rev],
    );
    return rows.map(r => ({
      rev: r.rev,
      hash: bytesOfHex(r.membership_hash),
      members: JSON.parse(r.members) as string[],
    }));
  }

  /** The membership hash in force at `rev`: the newest recorded at or below it. */
  async membershipHashAt(conversationId: string, rev: number, tx: Tx): Promise<Uint8Array | null> {
    const r = await tx.get<{ membership_hash: string }>(
      `SELECT membership_hash FROM group_log_membership
        WHERE conversation_id = ? AND rev <= ? ORDER BY rev DESC LIMIT 1`,
      [conversationId, rev],
    );
    return r ? bytesOfHex(r.membership_hash) : null;
  }

  // ── entries ───────────────────────────────────────────────────────────────

  async putEntry(conversationId: string, e: StoredEntry, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_entries
         (conversation_id, rev, entry_hash, verdict, reason, author_user_id, intent_id, link_kind,
          has_set, receipt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        conversationId,
        e.rev,
        hexOf(e.entryHash),
        e.verdict,
        e.reason,
        e.authorUserId,
        e.intentId,
        e.linkKind,
        e.hasSet ? 1 : 0,
        toBase64(e.receipt),
      ],
    );
  }

  /** The entries that carried a change id, by verdict: how the write loop learns its change landed. */
  async entriesOfIntent(
    conversationId: string,
    intentId: string,
    tx: Tx,
  ): Promise<
    Array<{
      rev: number;
      verdict: EntryVerdict;
      reason: string | null;
      entryHash: Uint8Array;
      receipt: Uint8Array;
    }>
  > {
    const rows = await tx.getAll<{
      rev: number;
      verdict: EntryVerdict;
      reason: string | null;
      entry_hash: string;
      receipt: string;
    }>(
      `SELECT rev, verdict, reason, entry_hash, receipt FROM group_log_entries
        WHERE conversation_id = ? AND intent_id = ? ORDER BY rev`,
      [conversationId, intentId],
    );
    return rows.map(r => ({
      rev: r.rev,
      verdict: r.verdict,
      reason: r.reason,
      entryHash: bytesOfHex(r.entry_hash),
      receipt: fromBase64(r.receipt),
    }));
  }

  async entries(conversationId: string, tx: Tx): Promise<StoredEntry[]> {
    const rows = await tx.getAll<{
      rev: number;
      entry_hash: string;
      verdict: EntryVerdict;
      reason: string | null;
      author_user_id: string | null;
      intent_id: string | null;
      link_kind: string | null;
      has_set: number;
      receipt: string;
    }>(`SELECT * FROM group_log_entries WHERE conversation_id = ? ORDER BY rev`, [conversationId]);
    return rows.map(r => ({
      rev: r.rev,
      entryHash: bytesOfHex(r.entry_hash),
      verdict: r.verdict,
      reason: r.reason,
      authorUserId: r.author_user_id,
      intentId: r.intent_id,
      linkKind: r.link_kind,
      hasSet: r.has_set === 1,
      receipt: fromBase64(r.receipt),
    }));
  }

  /** The newest rekey at or after `rev` (a rekey after a cause makes the cause's own rekey moot). */
  async rekeyAtOrAfter(conversationId: string, rev: number, tx: Tx): Promise<number | null> {
    const r = await tx.get<{ rev: number }>(
      `SELECT rev FROM group_log_entries
        WHERE conversation_id = ? AND has_set = 1 AND rev >= ? ORDER BY rev DESC LIMIT 1`,
      [conversationId, rev],
    );
    return r?.rev ?? null;
  }

  // ── receipts handed over by deposits ───────────────────────────────

  async heldReceipt(
    conversationId: string,
    rev: number,
    tx: Tx,
  ): Promise<{ entryHash: Uint8Array; shortReadMs: number | null } | null> {
    const r = await tx.get<{ entry_hash: string; short_read_ms: number | null }>(
      `SELECT entry_hash, short_read_ms FROM group_log_receipts_held
        WHERE conversation_id = ? AND rev = ?`,
      [conversationId, rev],
    );
    return r ? { entryHash: bytesOfHex(r.entry_hash), shortReadMs: r.short_read_ms } : null;
  }

  async putHeldReceipt(
    conversationId: string,
    rev: number,
    entryHash: Uint8Array,
    receipt: Uint8Array,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT OR IGNORE INTO group_log_receipts_held (conversation_id, rev, entry_hash, receipt)
       VALUES (?, ?, ?, ?)`,
      [conversationId, rev, hexOf(entryHash), toBase64(receipt)],
    );
  }

  async highestHeldReceiptRev(conversationId: string, tx: Tx): Promise<number | null> {
    const r = await tx.get<{ rev: number | null }>(
      `SELECT MAX(rev) AS rev FROM group_log_receipts_held WHERE conversation_id = ?`,
      [conversationId],
    );
    return r?.rev ?? null;
  }

  async markShortRead(conversationId: string, rev: number, atMs: number, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE group_log_receipts_held SET short_read_ms = ?
        WHERE conversation_id = ? AND rev = ? AND short_read_ms IS NULL`,
      [atMs, conversationId, rev],
    );
  }

  async clearShortReads(conversationId: string, belowOrAt: number, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE group_log_receipts_held SET short_read_ms = NULL
        WHERE conversation_id = ? AND rev <= ?`,
      [conversationId, belowOrAt],
    );
  }

  // ── this account's secrets ────────────────────────────────────────────────

  async secrets(
    conversationId: string,
    tx: Tx,
  ): Promise<Array<{ kind: "member" | "invite"; keyCounter: number; secret: Uint8Array }>> {
    const rows = await tx.getAll<{
      kind: "member" | "invite";
      key_counter: number;
      secret: string;
    }>(
      `SELECT kind, key_counter, secret FROM group_log_member_secrets
        WHERE conversation_id = ? AND kind IN ('member','invite') ORDER BY kind, key_counter`,
      [conversationId],
    );
    return rows.map(r => ({
      kind: r.kind,
      keyCounter: r.key_counter,
      secret: fromBase64(r.secret),
    }));
  }

  async putSecret(
    conversationId: string,
    kind: "member" | "invite",
    keyCounter: number,
    secret: Uint8Array,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_member_secrets (conversation_id, kind, key_counter, secret)
       VALUES (?, ?, ?, ?)`,
      [conversationId, kind, keyCounter, toBase64(secret)],
    );
    // A secret opens boxes and slots the last look could not: that look no longer stands.
    // MUTATION: the mark kept across a new secret — a box only the new secret opens waits until
    //   someone writes in the group.
    await this.reachInputChanged(conversationId, tx);
  }

  // ── the last settled look at the slots and boxes ─────────────────────────────

  /**
   * The mark of the last look at this group's slots and boxes that settled everything it found
   * (`GroupLogRuntime.reachNow`), as `putReachMark` wrote it; null: none stands, look.
   */
  async reachMark(conversationId: string, tx: Tx): Promise<string | null> {
    const r = await tx.get<{ reach_mark: string | null }>(
      `SELECT reach_mark FROM group_logs WHERE conversation_id = ?`,
      [conversationId],
    );
    return r?.reach_mark ?? null;
  }

  /** The count `reachInputChanged` raises: read by a look in its first transaction. */
  async reachEpoch(conversationId: string, tx: Tx): Promise<number> {
    const r = await tx.get<{ reach_epoch: number }>(
      `SELECT reach_epoch FROM group_logs WHERE conversation_id = ?`,
      [conversationId],
    );
    return r?.reach_epoch ?? 0;
  }

  /**
   * A look that settled: `mark` kept, only while nothing changed what it could read since it
   * began (`epoch` still stands). True when written.
   * MUTATION: written whatever the epoch — a look that ran while a new secret arrived keeps its
   *   mark, and the box that secret opens is never read.
   */
  async putReachMark(
    conversationId: string,
    mark: string,
    epoch: number,
    tx: Tx,
  ): Promise<boolean> {
    const r = await tx.execute(
      `UPDATE group_logs SET reach_mark = ? WHERE conversation_id = ? AND reach_epoch = ?`,
      [mark, conversationId, epoch],
    );
    return r.rowsAffected > 0;
  }

  /** A look that did not settle (or one that failed): the next one looks again. */
  async clearReachMark(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE group_logs SET reach_mark = NULL WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  /**
   * Something on this device changed what a look at the group's slots and boxes could read or
   * judge (a secret, an applied entry): the kept mark goes, and a look already running keeps
   * none.
   */
  async reachInputChanged(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE group_logs SET reach_mark = NULL, reach_epoch = reach_epoch + 1
        WHERE conversation_id = ?`,
      [conversationId],
    );
  }

  /**
   * The live groups this device KNOWS it is behind on, by conversation id: a receipt held above
   * the applied tail, no head read yet, or a log awaiting its base (what `knownBehind` and
   * `behindOnDepartures` hold a group's messages for). A frozen log never moves again and is
   * not listed.
   */
  async behindConversations(tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{
      conversation_id: string;
      tail_rev: number | null;
      no_head: number;
      mode: string | null;
      status: LogStatus | null;
      top: number | null;
    }>(
      `SELECT g.conversation_id, g.tail_rev, g.head_link IS NULL AS no_head, g.mode, g.status,
              (SELECT MAX(h.rev) FROM group_log_receipts_held h
                WHERE h.conversation_id = g.conversation_id) AS top
         FROM group_logs g
        WHERE g.state = 'live'
        ORDER BY g.conversation_id`,
    );
    return rows
      .filter(r => r.status === null || !FREEZING_STATUSES.has(r.status))
      .filter(
        r =>
          r.no_head === 1 ||
          r.mode === "awaiting" ||
          (r.top !== null && (r.tail_rev === null || r.top > r.tail_rev)),
      )
      .map(r => r.conversation_id);
  }

  /** Forward secrecy: member secrets below `keepFrom` go once a rekey wraps to a newer one. */
  async pruneMemberSecrets(conversationId: string, keepFrom: number, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM group_log_member_secrets
        WHERE conversation_id = ? AND kind = 'member' AND key_counter < ?`,
      [conversationId, keepFrom],
    );
  }

  async dropSecret(
    conversationId: string,
    kind: "member" | "invite",
    keyCounter: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `DELETE FROM group_log_member_secrets WHERE conversation_id = ? AND kind = ? AND key_counter = ?`,
      [conversationId, kind, keyCounter],
    );
  }

  /**
   * The owner roots this device holds for the group: the one the log's
   * owner key derives from, and any drawn for a change not landed yet (an offer, a rotation).
   * Oldest first. `glogOwnerKeys(root, log_id)` derives the keys; the log's owner key says
   * which root is the owner's.
   */
  async ownerRoots(conversationId: string, tx: Tx): Promise<Uint8Array[]> {
    const rows = await tx.getAll<{ secret: string }>(
      `SELECT secret FROM group_log_member_secrets
        WHERE conversation_id = ? AND kind = 'owner' ORDER BY key_counter`,
      [conversationId],
    );
    return rows.map(r => fromBase64(r.secret));
  }

  /** Held once: a root already held is not added again. */
  async putOwnerRoot(conversationId: string, root: Uint8Array, tx: Tx): Promise<void> {
    const held = await this.ownerRoots(conversationId, tx);
    if (held.some(r => constantTimeEqual(r, root))) return;
    await tx.execute(
      `INSERT INTO group_log_member_secrets (conversation_id, kind, key_counter, secret)
       SELECT ?, 'owner', COALESCE(MAX(key_counter), -1) + 1, ?
         FROM group_log_member_secrets WHERE conversation_id = ? AND kind = 'owner'`,
      [conversationId, toBase64(root), conversationId],
    );
  }

  /** Every owner root but those `keep` names goes (a rotation or a transfer superseded them). */
  async keepOwnerRoots(conversationId: string, keep: Uint8Array[], tx: Tx): Promise<void> {
    const kept = new Set(keep.map(r => toBase64(r)));
    for (const root of await this.ownerRoots(conversationId, tx)) {
      const b = toBase64(root);
      if (kept.has(b)) continue;
      await tx.execute(
        `DELETE FROM group_log_member_secrets
          WHERE conversation_id = ? AND kind = 'owner' AND secret = ?`,
        [conversationId, b],
      );
    }
  }

  // ── co-members as this device reaches them ───────────────────────────

  async peer(conversationId: string, accountId: string, tx: Tx): Promise<PeerRow | null> {
    const r = await tx.get<PeerDbRow>(
      `SELECT * FROM group_log_peers WHERE conversation_id = ? AND account_id = ?`,
      [conversationId, accountId],
    );
    return r ? peerOf(r) : null;
  }

  async peers(conversationId: string, tx: Tx): Promise<Map<string, PeerRow>> {
    const rows = await tx.getAll<PeerDbRow>(
      `SELECT * FROM group_log_peers WHERE conversation_id = ?`,
      [conversationId],
    );
    return new Map(rows.map(r => [r.account_id, peerOf(r)]));
  }

  async putPeer(conversationId: string, p: PeerRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_peers
         (conversation_id, account_id, slot_keys_rev, slot_n, slot_set_gen, slot_put_count,
          slot_receipt, roster_version, roster_hash, verified_ms, keys_revoked, recovery_pub,
          invite_rev, invite_roster_version, invite_roster_hash, invite_rev_at_most)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        conversationId,
        p.accountId,
        p.slotSeq?.keysRev ?? null,
        p.slotSeq?.n ?? null,
        p.slotSetGen,
        p.slotPutCount,
        b64(p.slotReceipt),
        p.rosterHead?.version ?? null,
        p.rosterHead ? hexOf(p.rosterHead.hash) : null,
        p.verifiedMs,
        p.keysRevoked ? 1 : 0,
        b64(p.recoveryPub),
        p.inviteRev,
        p.inviteRosterHead?.version ?? null,
        p.inviteRosterHead ? hexOf(p.inviteRosterHead.hash) : null,
        p.inviteRevAtMost,
      ],
    );
  }

  async dropPeer(conversationId: string, accountId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_peers WHERE conversation_id = ? AND account_id = ?`, [
      conversationId,
      accountId,
    ]);
    await tx.execute(`DELETE FROM group_log_boxes WHERE conversation_id = ? AND account_id = ?`, [
      conversationId,
      accountId,
    ]);
  }

  // ── this account's slot ──────────────────────────────────────

  async mySlot(conversationId: string, setGen: number, tx: Tx): Promise<MySlotRow | null> {
    const r = await tx.get<{
      put_count: number;
      slot_keys_rev: number;
      slot_n: number;
      receipt: string | null;
      written_ms: number;
      profile_stamp: string | null;
    }>(`SELECT * FROM group_log_my_slot WHERE conversation_id = ? AND set_gen = ?`, [
      conversationId,
      setGen,
    ]);
    return r
      ? {
          setGen,
          putCount: r.put_count,
          slotSeq: { keysRev: r.slot_keys_rev, n: r.slot_n },
          receipt: ub64(r.receipt),
          writtenMs: r.written_ms,
          profileStamp: r.profile_stamp,
        }
      : null;
  }

  /** The newest slot this account wrote in any generation: where its slot_seq counts on from. */
  async lastMySlot(conversationId: string, tx: Tx): Promise<MySlotRow | null> {
    const r = await tx.get<{ set_gen: number }>(
      `SELECT set_gen FROM group_log_my_slot WHERE conversation_id = ?
        ORDER BY slot_keys_rev DESC, slot_n DESC LIMIT 1`,
      [conversationId],
    );
    return r ? this.mySlot(conversationId, r.set_gen, tx) : null;
  }

  async putMySlot(conversationId: string, m: MySlotRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_my_slot
         (conversation_id, set_gen, put_count, slot_keys_rev, slot_n, receipt, written_ms,
          profile_stamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        conversationId,
        m.setGen,
        m.putCount,
        m.slotSeq.keysRev,
        m.slotSeq.n,
        b64(m.receipt),
        m.writtenMs,
        m.profileStamp,
      ],
    );
    await tx.execute(`DELETE FROM group_log_my_slot WHERE conversation_id = ? AND set_gen < ?`, [
      conversationId,
      m.setGen - 1,
    ]);
  }

  // ── boxes this device put ────────────────────────────────────

  async boxes(conversationId: string, tx: Tx): Promise<BoxRow[]> {
    const rows = await tx.getAll<{
      account_id: string;
      kind: "door" | "rejoin";
      set_gen: number;
      box_id: string;
      door_id: string;
      minted_ms: number;
    }>(`SELECT * FROM group_log_boxes WHERE conversation_id = ?`, [conversationId]);
    return rows.map(r => ({
      accountId: r.account_id,
      kind: r.kind,
      setGen: r.set_gen,
      boxId: bytesOfHex(r.box_id),
      doorId: r.door_id,
      mintedMs: r.minted_ms,
    }));
  }

  async putBox(conversationId: string, b: BoxRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_boxes
         (conversation_id, account_id, kind, set_gen, box_id, door_id, minted_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [conversationId, b.accountId, b.kind, b.setGen, hexOf(b.boxId), b.doorId, b.mintedMs],
    );
  }

  async dropBox(
    conversationId: string,
    accountId: string,
    kind: "door" | "rejoin",
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `DELETE FROM group_log_boxes WHERE conversation_id = ? AND account_id = ? AND kind = ?`,
      [conversationId, accountId, kind],
    );
  }

  // ── owner offers ───────────────────────────────────────────────────

  async putOffer(
    conversationId: string,
    hash: Uint8Array,
    accountId: string,
    rev: number,
    offer: Uint8Array,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_offers (conversation_id, offer_hash, account_id, rev, offer)
       VALUES (?, ?, ?, ?, ?)`,
      [conversationId, hexOf(hash), accountId, rev, toBase64(offer)],
    );
  }

  async offer(
    conversationId: string,
    hash: Uint8Array,
    tx: Tx,
  ): Promise<{ accountId: string; rev: number; offer: Uint8Array } | null> {
    const r = await tx.get<{ account_id: string; rev: number; offer: string }>(
      `SELECT account_id, rev, offer FROM group_log_offers WHERE conversation_id = ? AND offer_hash = ?`,
      [conversationId, hexOf(hash)],
    );
    return r ? { accountId: r.account_id, rev: r.rev, offer: fromBase64(r.offer) } : null;
  }

  /** The newest offer `accountId` recorded in the log: what the owner's transfer names. */
  async offerOf(
    conversationId: string,
    accountId: string,
    tx: Tx,
  ): Promise<{ hash: Uint8Array; rev: number } | null> {
    const r = await tx.get<{ offer_hash: string; rev: number }>(
      `SELECT offer_hash, rev FROM group_log_offers WHERE conversation_id = ? AND account_id = ?
        ORDER BY rev DESC LIMIT 1`,
      [conversationId, accountId],
    );
    return r ? { hash: bytesOfHex(r.offer_hash), rev: r.rev } : null;
  }

  /**
   * Every offer `accountId` recorded stops counting: it is no accepted admin any
   * more (demoted, removed, gone, or the heir a transfer made owner), or its keys were restored
   * by a `rejoin`, after which the root its offer named may be gone with the lost device.
   */
  async dropOffersOf(conversationId: string, accountId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_offers WHERE conversation_id = ? AND account_id = ?`, [
      conversationId,
      accountId,
    ]);
  }

  // ── member-secret draws ────────────────────────────────────────────

  async draw(conversationId: string, tx: Tx): Promise<DrawRow | null> {
    const r = await tx.get<{
      cause: DrawRow["cause"];
      due_ms: number;
      drawer_device: string | null;
    }>(`SELECT cause, due_ms, drawer_device FROM group_log_draws WHERE conversation_id = ?`, [
      conversationId,
    ]);
    return r ? { cause: r.cause, dueMs: r.due_ms, drawerDevice: r.drawer_device } : null;
  }

  async putDraw(conversationId: string, d: DrawRow | null, tx: Tx): Promise<void> {
    if (!d) {
      await tx.execute(`DELETE FROM group_log_draws WHERE conversation_id = ?`, [conversationId]);
      return;
    }
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_draws (conversation_id, cause, due_ms, drawer_device)
       VALUES (?, ?, ?, ?)`,
      [conversationId, d.cause, d.dueMs, d.drawerDevice],
    );
  }

  /**
   * This device's own create of the group is still queued: the group exists here
   * from the tap (`beginAsCreator`), its log on the server only once the create lands, and the
   * create's overlay goes in the transaction that applies the genesis. Until then there is no
   * log to read: a read is answered `GLOG_UNKNOWN` ("no such log"), an expected state, not a
   * failure.
   */
  async awaitsOwnCreate(conversationId: string, tx: Tx): Promise<boolean> {
    const rows = await tx.getAll<{ intent: string }>(
      `SELECT intent FROM group_log_overlay WHERE conversation_id = ?`,
      [conversationId],
    );
    return rows.some(r => (JSON.parse(r.intent) as { kind: string }).kind === "create");
  }

  async liveConversations(tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ conversation_id: string }>(
      `SELECT conversation_id FROM group_logs WHERE state = 'live' ORDER BY conversation_id`,
    );
    return rows.map(r => r.conversation_id);
  }

  // ── the hand-over to a new own device ─────

  /**
   * A recorded head of this account's roster lists `deviceIds`: every OTHER device it lists
   * that this device has not seen yet is owed the account's groups; a device it no longer
   * lists is dropped (never handed anything). Returns the devices newly owed.
   */
  async noteOwnDevices(
    deviceIds: readonly string[],
    selfDeviceId: string,
    nowMs: number,
    tx: Tx,
  ): Promise<string[]> {
    const others = deviceIds.filter(d => d !== selfDeviceId);
    const held = await tx.getAll<{ device_id: string }>(
      `SELECT device_id FROM group_log_sibling_handover`,
    );
    for (const { device_id } of held) {
      // MUTATION: kept — a device the roster dropped before it served is handed the groups.
      if (!others.includes(device_id)) {
        await tx.execute(`DELETE FROM group_log_sibling_handover WHERE device_id = ?`, [device_id]);
      }
    }
    const seen = new Set(held.map(h => h.device_id));
    const added = others.filter(d => !seen.has(d));
    for (const d of added) {
      await tx.execute(
        `INSERT INTO group_log_sibling_handover (device_id, state, noted_at_ms) VALUES (?, 'owed', ?)`,
        [d, nowMs],
      );
    }
    return added;
  }

  /** The devices owed the hand-over that were noted at or after `sinceMs` (the poll window). */
  async owedSiblingsNotedSince(sinceMs: number, tx: Pick<Tx, "getAll">): Promise<string[]> {
    const rows = await tx.getAll<{ device_id: string }>(
      `SELECT device_id FROM group_log_sibling_handover
        WHERE state = 'owed' AND noted_at_ms >= ? ORDER BY device_id`,
      [sinceMs],
    );
    return rows.map(r => r.device_id);
  }

  async owedSiblings(tx: Pick<Tx, "getAll">): Promise<string[]> {
    const rows = await tx.getAll<{ device_id: string }>(
      `SELECT device_id FROM group_log_sibling_handover WHERE state = 'owed' ORDER BY device_id`,
    );
    return rows.map(r => r.device_id);
  }

  /**
   * A hand-over's deposit row was REFUSED (the planner's settle, in the transaction that
   * settles the row): the device is owed again while the recorded head of this account's
   * roster (`own_roster_seen`) lists it, so the next fact hands it over anew; a device the head
   * no longer lists is dropped (a refusal for good: nothing is ever sent to it). Returns which.
   */
  async siblingHandoverRefused(
    selfUserId: string,
    deviceId: string,
    nowMs: number,
    tx: Tx,
  ): Promise<"owed" | "dropped"> {
    const head = await tx.get<{ device_ids: string }>(
      `SELECT device_ids FROM own_roster_seen WHERE user_id = ?`,
      [selfUserId],
    );
    // MUTATION: re-owed whatever the head says — a removed device is asked again for ever.
    if (!head || !parseDeviceIds(head.device_ids).includes(deviceId)) {
      await tx.execute(`DELETE FROM group_log_sibling_handover WHERE device_id = ?`, [deviceId]);
      return "dropped";
    }
    await tx.execute(
      `INSERT INTO group_log_sibling_handover (device_id, state, noted_at_ms) VALUES (?, 'owed', ?)
       ON CONFLICT(device_id) DO UPDATE SET state = 'owed'`,
      [deviceId, nowMs],
    );
    // After the commit: the hand-over is tried again after its backoff.
    tx.emit(OWN_SIBLING_REOWED);
    return "owed";
  }

  /**
   * Claim the hand-over to `deviceId`: `owed` → `handed`, a compare-and-set in the handing
   * transaction. False when another run claimed it first, or nothing is owed.
   */
  async takeOwedSibling(deviceId: string, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `UPDATE group_log_sibling_handover SET state = 'handed' WHERE device_id = ? AND state = 'owed'`,
      [deviceId],
    );
    return rowsAffected > 0;
  }

  // ── the group index and the watch ──────────────────────────────────

  async queueIndexPut(logId: Uint8Array, dueMs: number, tx: Tx): Promise<void> {
    await tx.execute(`INSERT OR IGNORE INTO group_log_index_puts (log_id, due_ms) VALUES (?, ?)`, [
      hexOf(logId),
      dueMs,
    ]);
  }

  async dueIndexPuts(nowMs: number, tx: Tx): Promise<Uint8Array[]> {
    const rows = await tx.getAll<{ log_id: string }>(
      `SELECT log_id FROM group_log_index_puts WHERE due_ms <= ? ORDER BY due_ms`,
      [nowMs],
    );
    return rows.map(r => bytesOfHex(r.log_id));
  }

  async doneIndexPut(logId: Uint8Array, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_index_puts WHERE log_id = ?`, [hexOf(logId)]);
  }

  /**
   * Owe `logId`'s entry by `dueMs` at the latest: an entry already owed later is brought
   * forward (an owned group's entry is put at once), never pushed back.
   */
  async queueIndexPutBy(logId: Uint8Array, dueMs: number, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_index_puts (log_id, due_ms) VALUES (?, ?)
       ON CONFLICT(log_id) DO UPDATE SET due_ms = MIN(due_ms, excluded.due_ms)`,
      [hexOf(logId), dueMs],
    );
  }

  /** Every entry still owed, due or not: what a deliberate Forget puts before it wipes. */
  async owedIndexPuts(tx: Tx): Promise<Uint8Array[]> {
    const rows = await tx.getAll<{ log_id: string }>(
      `SELECT log_id FROM group_log_index_puts ORDER BY due_ms`,
    );
    return rows.map(r => bytesOfHex(r.log_id));
  }

  // ── the index's pin and the way back's facts (migration 0294) ──────

  /** The index is owed its pin (the claim put alone), unless a put to it already landed. */
  async oweIndexPin(indexId: Uint8Array, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_index_state (index_id, pinned) VALUES (?, 0)
       ON CONFLICT(index_id) DO NOTHING`,
      [hexOf(indexId)],
    );
  }

  async indexPinOwed(indexId: Uint8Array, tx: Tx): Promise<boolean> {
    const r = await tx.get<{ pinned: number }>(
      `SELECT pinned FROM group_log_index_state WHERE index_id = ?`,
      [hexOf(indexId)],
    );
    return r !== null && Number(r.pinned) === 0;
  }

  /** A put to the index landed (the claim alone or an entry): it is pinned to this account. */
  async indexPinned(indexId: Uint8Array, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_index_state (index_id, pinned) VALUES (?, 1)
       ON CONFLICT(index_id) DO UPDATE SET pinned = 1`,
      [hexOf(indexId)],
    );
  }

  async putWayBackRead(
    read: { answer: WayBackAnswer; entries: number; error: string | null; atMs: number },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_way_back_read (id, answer, entries, error, read_ms, rearm)
       VALUES (1, ?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET answer = excluded.answer, entries = excluded.entries,
         error = excluded.error, read_ms = excluded.read_ms, rearm = 0`,
      [read.answer, read.entries, read.error, read.atMs],
    );
    tx.emit(GROUP_RESTORE_CHANGED);
  }

  async wayBackRead(tx: Tx): Promise<{
    answer: WayBackAnswer;
    entries: number;
    error: string | null;
    readMs: number;
    rearm: boolean;
  } | null> {
    const r = await tx.get<{
      answer: WayBackAnswer;
      entries: number;
      error: string | null;
      read_ms: number;
      rearm: number;
    }>(`SELECT answer, entries, error, read_ms, rearm FROM group_log_way_back_read WHERE id = 1`);
    return r
      ? {
          answer: r.answer,
          entries: Number(r.entries),
          error: r.error,
          readMs: Number(r.read_ms),
          rearm: Number(r.rearm) === 1,
        }
      : null;
  }

  /** Something new arrived for the way back (a co-member's announce): the next run reads again. */
  async rearmWayBack(tx: Tx): Promise<void> {
    await tx.execute(`UPDATE group_log_way_back_read SET rearm = 1 WHERE id = 1`);
  }

  async putWayBackLog(
    logId: Uint8Array,
    conversationId: string,
    source: "index" | "announce",
    state: "reading" | "read" | "failed",
    error: string | null,
    atMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_way_back_logs (log_id, conversation_id, source, state, error, updated_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(log_id) DO UPDATE SET source = excluded.source,
         conversation_id = excluded.conversation_id, state = excluded.state,
         error = excluded.error, updated_ms = excluded.updated_ms
       -- An index row is never written over by an announce; an index row supersedes an
       -- announce row: the index is sealed to this account's own R.
       WHERE excluded.source = 'index' OR group_log_way_back_logs.source = 'announce'`,
      [hexOf(logId), conversationId, source, state, error, atMs],
    );
    tx.emit(GROUP_RESTORE_CHANGED);
  }

  async recoveryAnnounced(
    logId: Uint8Array,
    accountId: string,
    recoveryLink: string,
    tx: Tx,
  ): Promise<boolean> {
    const r = await tx.get<{ n: number }>(
      `SELECT 1 AS n FROM group_log_recovery_announces
        WHERE log_id = ? AND account_id = ? AND recovery_link = ?`,
      [hexOf(logId), accountId, recoveryLink],
    );
    return r !== null;
  }

  /** This device was restored by a recovery that began at or after `sinceMs` (`account_restore`). */
  async recoveredSince(sinceMs: number, tx: Tx): Promise<boolean> {
    const r = await tx.get<{ n: number }>(
      `SELECT 1 AS n FROM account_restore WHERE path = 'recovery' AND started_ms >= ?`,
      [sinceMs],
    );
    return r !== null;
  }

  // ── re-announces (migration 0294) ──────────────────────────────

  /** The re-announces owed, younger than `sinceMs` (older ones are dropped here). */
  async recoveryOwed(
    sinceMs: number,
    tx: Tx,
  ): Promise<Array<{ accountId: string; recoveryLink: string }>> {
    await tx.execute(`DELETE FROM group_log_recovery_owed WHERE owed_ms < ?`, [sinceMs]);
    const rows = await tx.getAll<{ account_id: string; recovery_link: string }>(
      `SELECT account_id, recovery_link FROM group_log_recovery_owed ORDER BY owed_ms`,
    );
    return rows.map(r => ({ accountId: r.account_id, recoveryLink: r.recovery_link }));
  }

  /**
   * Keep a re-announce this device took. "known": this sender already announced this log (the
   * stored one stands); "capped": the sender already has `cap` logs announced here.
   */
  async putAnnounceIn(
    a: {
      logId: Uint8Array;
      sender: string;
      conversationId: string;
      /** The control's own fields (JSON). */
      announce: string;
      atMs: number;
    },
    cap: number,
    tx: Tx,
  ): Promise<"taken" | "known" | "capped"> {
    const known = await tx.get<{ n: number }>(
      `SELECT 1 AS n FROM group_log_announces_in WHERE log_id = ? AND sender = ?`,
      [hexOf(a.logId), a.sender],
    );
    if (known) {
      // The freshest copy stands: its door is the one re-asks go through.
      await tx.execute(
        `UPDATE group_log_announces_in SET conversation_id = ?, announce = ?, received_ms = ?
          WHERE log_id = ? AND sender = ? AND received_ms <= ?`,
        [a.conversationId, a.announce, a.atMs, hexOf(a.logId), a.sender, a.atMs],
      );
      return "known";
    }
    const n = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM group_log_announces_in WHERE sender = ?`,
      [a.sender],
    );
    if (Number(n?.n ?? 0) >= cap) return "capped";
    await tx.execute(
      `INSERT INTO group_log_announces_in
         (log_id, sender, conversation_id, announce, received_ms, state) VALUES (?, ?, ?, ?, ?, 'pending')`,
      [hexOf(a.logId), a.sender, a.conversationId, a.announce, a.atMs],
    );
    return "taken";
  }

  async openAnnouncesIn(
    tx: Tx,
  ): Promise<
    Array<{ logId: Uint8Array; sender: string; conversationId: string; announce: string }>
  > {
    const rows = await tx.getAll<{
      log_id: string;
      sender: string;
      conversation_id: string;
      announce: string;
    }>(
      `SELECT log_id, sender, conversation_id, announce FROM group_log_announces_in
        WHERE state IN ('pending', 'requested') ORDER BY received_ms`,
    );
    return rows.map(r => ({
      logId: bytesOfHex(r.log_id),
      sender: r.sender,
      conversationId: r.conversation_id,
      announce: r.announce,
    }));
  }

  async settleAnnounceIn(
    logId: Uint8Array,
    sender: string,
    state: "requested" | "member" | "dropped",
    error: string | null,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE group_log_announces_in SET state = ?, error = ? WHERE log_id = ? AND sender = ?`,
      [state, error, hexOf(logId), sender],
    );
  }

  // ── a rejoin request that met the lock, owed at the unlock (migration 0322) ──

  /**
   * The rejoin request to this group's own admins met the lock (the request is the account's
   * signature): owed until a request is drawn, across a restart. Written again for a group
   * already owed, it keeps the first time.
   */
  async oweRejoin(conversationId: string, nowMs: number, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_rejoin_owed (conversation_id, owed_ms) VALUES (?, ?)
       ON CONFLICT(conversation_id) DO NOTHING`,
      [conversationId, nowMs],
    );
  }

  /** The groups whose rejoin request waits for the unlock, oldest first. */
  async owedRejoins(tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ conversation_id: string }>(
      `SELECT conversation_id FROM group_log_rejoin_owed ORDER BY owed_ms, conversation_id`,
    );
    return rows.map(r => r.conversation_id);
  }

  /** The debt is paid (or ended) in this transaction. True: there was one to take. */
  async takeOwedRejoin(conversationId: string, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM group_log_rejoin_owed WHERE conversation_id = ?`,
      [conversationId],
    );
    return rowsAffected > 0;
  }

  // ── a sibling's secret, kept until its log is followed (migration 0304) ──

  /**
   * Keep a sibling's `group.secret` (sealed whole under this device's own seal) in the
   * transaction that applied it. A later one for the conversation replaces the row; an older one
   * never replaces a newer (`received_ms`).
   */
  async putSiblingFollow(
    f: { conversationId: string; fromDeviceId: string; sealed: string; receivedMs: number },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_sibling_follows (conversation_id, from_device_id, sealed, received_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET from_device_id = excluded.from_device_id,
         sealed = excluded.sealed, received_ms = excluded.received_ms
       WHERE excluded.received_ms >= group_log_sibling_follows.received_ms`,
      [f.conversationId, f.fromDeviceId, f.sealed, f.receivedMs],
    );
  }

  async siblingFollow(conversationId: string, tx: Tx): Promise<StoredSiblingFollow | null> {
    const r = await tx.get<SiblingFollowRow>(
      `SELECT conversation_id, from_device_id, sealed, received_ms
         FROM group_log_sibling_follows WHERE conversation_id = ?`,
      [conversationId],
    );
    return r ? siblingFollowOf(r) : null;
  }

  async siblingFollows(tx: Tx): Promise<StoredSiblingFollow[]> {
    const rows = await tx.getAll<SiblingFollowRow>(
      `SELECT conversation_id, from_device_id, sealed, received_ms
         FROM group_log_sibling_follows ORDER BY received_ms`,
    );
    return rows.map(siblingFollowOf);
  }

  /** Delete the row only while it is still the one named (a newer secret survives). True: deleted. */
  async deleteSiblingFollow(
    f: Pick<StoredSiblingFollow, "conversationId" | "sealed" | "receivedMs">,
    tx: Tx,
  ): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM group_log_sibling_follows
        WHERE conversation_id = ? AND received_ms = ? AND sealed = ?`,
      [f.conversationId, f.receivedMs, f.sealed],
    );
    return rowsAffected > 0;
  }

  /** Drop the rows kept since before `sinceMs`; answers the conversations dropped. */
  async dropSiblingFollowsBefore(sinceMs: number, tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ conversation_id: string }>(
      `SELECT conversation_id FROM group_log_sibling_follows WHERE received_ms < ?`,
      [sinceMs],
    );
    await tx.execute(`DELETE FROM group_log_sibling_follows WHERE received_ms < ?`, [sinceMs]);
    return rows.map(r => r.conversation_id);
  }

  /** The devices the recorded head of this account's roster (`own_roster_seen`) lists. */
  async ownRosterDeviceIds(selfUserId: string, tx: Tx): Promise<string[] | null> {
    const head = await tx.get<{ device_ids: string }>(
      `SELECT device_ids FROM own_roster_seen WHERE user_id = ?`,
      [selfUserId],
    );
    return head ? parseDeviceIds(head.device_ids) : null;
  }

  // ── a provisional follow and its re-key ────────────────────────

  async markProvisional(
    conversationId: string,
    logId: Uint8Array,
    sender: string,
    atMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_provisional (conversation_id, log_id, sender, since_ms)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [conversationId, hexOf(logId), sender, atMs],
    );
  }

  /** A verified entry confirmed the provisional id: the log is no longer provisional. */
  async clearProvisional(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_provisional WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  async isProvisional(conversationId: string, tx: Tx): Promise<boolean> {
    const r = await tx.get<{ n: number }>(
      `SELECT 1 AS n FROM group_log_provisional WHERE conversation_id = ?`,
      [conversationId],
    );
    return r !== null;
  }

  /**
   * Move a provisional log's rows from `from` to `to` and keep it provisional:
   * a re-announce's verified claim of the conversation its admin named, or a provisional holder
   * evicted back to its own key. False when `to` already holds a log here (nothing moved).
   */
  async moveProvisional(from: string, to: string, tx: Tx): Promise<boolean> {
    if (from === to) return true;
    if (await tx.get(`SELECT 1 AS n FROM group_logs WHERE conversation_id = ?`, [to])) return false;
    for (const t of [...LOG_TABLES, "group_log_way_back_logs", "group_log_provisional"]) {
      await tx.execute(`UPDATE ${t} SET conversation_id = ? WHERE conversation_id = ?`, [to, from]);
    }
    return true;
  }

  /**
   * A provisional follow's conversation id was contradicted by what proves it (an index entry,
   * an entry this device opened): every row of the log moves to `to`, and it is no longer
   * provisional. False when `to` already holds a log here (nothing moved).
   */
  async rekeyConversation(from: string, to: string, tx: Tx): Promise<boolean> {
    if (from === to) {
      await tx.execute(`DELETE FROM group_log_provisional WHERE conversation_id = ?`, [from]);
      return true;
    }
    if (await tx.get(`SELECT 1 AS n FROM group_logs WHERE conversation_id = ?`, [to])) return false;
    for (const t of [...LOG_TABLES, "group_log_way_back_logs"]) {
      await tx.execute(`UPDATE ${t} SET conversation_id = ? WHERE conversation_id = ?`, [to, from]);
    }
    await tx.execute(`DELETE FROM group_log_provisional WHERE conversation_id = ?`, [from]);
    return true;
  }

  /**
   * Note a re-announce of `logId` to `accountId` for its recovery link. False when this device
   * already announced it (once per group, account and recovery link).
   */
  async noteRecoveryAnnounce(
    logId: Uint8Array,
    accountId: string,
    recoveryLink: string,
    atMs: number,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `INSERT INTO group_log_recovery_announces (log_id, account_id, recovery_link, announced_ms)
       VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [hexOf(logId), accountId, recoveryLink, atMs],
    );
    return res.rowsAffected > 0;
  }

  async putWatch(
    logId: Uint8Array,
    conversationId: string,
    reason: "removed" | "way-back",
    sinceRev: number,
    untilMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_watch (log_id, conversation_id, reason, since_rev, until_ms)
       VALUES (?, ?, ?, ?, ?)`,
      [hexOf(logId), conversationId, reason, sinceRev, untilMs],
    );
  }

  async watches(tx: Tx): Promise<
    Array<{
      logId: Uint8Array;
      conversationId: string;
      reason: "removed" | "way-back";
      sinceRev: number;
      untilMs: number;
    }>
  > {
    const rows = await tx.getAll<{
      log_id: string;
      conversation_id: string;
      reason: "removed" | "way-back";
      since_rev: number;
      until_ms: number;
    }>(`SELECT * FROM group_log_watch ORDER BY until_ms`);
    return rows.map(r => ({
      logId: bytesOfHex(r.log_id),
      conversationId: r.conversation_id,
      reason: r.reason,
      sinceRev: r.since_rev,
      untilMs: r.until_ms,
    }));
  }

  async dropWatch(logId: Uint8Array, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_watch WHERE log_id = ?`, [hexOf(logId)]);
  }

  /**
   * Hold a queued outbox row until `atMs` (a jitter): written in the
   * transaction that queued it, so the row is never due before its delay.
   */
  // ── invitations ───────────────────────────────────────────────────────────

  /** An invitation owed once the invite entry `intentId` lands: the invite secret drawn for it. */
  async putInvitationOut(
    i: { intentId: string; conversationId: string; invitee: string; inviteSecret: Uint8Array },
    nowMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_invitations_out
         (intent_id, conversation_id, invitee, invite_secret, created_ms)
       VALUES (?, ?, ?, ?, ?)`,
      [i.intentId, i.conversationId, i.invitee, toBase64(i.inviteSecret), nowMs],
    );
  }

  async invitationsOut(
    conversationId: string,
    tx: Tx,
  ): Promise<
    Array<{ intentId: string; invitee: string; inviteSecret: Uint8Array; createdMs: number }>
  > {
    const rows = await tx.getAll<{
      intent_id: string;
      invitee: string;
      invite_secret: string;
      created_ms: number;
    }>(
      `SELECT intent_id, invitee, invite_secret, created_ms FROM group_log_invitations_out
        WHERE conversation_id = ? ORDER BY created_ms, invitee`,
      [conversationId],
    );
    return rows.map(r => ({
      intentId: r.intent_id,
      invitee: r.invitee,
      inviteSecret: fromBase64(r.invite_secret),
      createdMs: r.created_ms,
    }));
  }

  async dropInvitationOut(intentId: string, invitee: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_invitations_out WHERE intent_id = ? AND invitee = ?`, [
      intentId,
      invitee,
    ]);
  }

  /** Conversations that owe invitations (the daily pass sends what landed). */
  async conversationsOwingInvitations(tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM group_log_invitations_out ORDER BY conversation_id`,
    );
    return rows.map(r => r.conversation_id);
  }

  async putInvitationIn(i: InvitationIn, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_invitations_in
         (conversation_id, log_id, inviter, invite_rev, entry_hash, receipt, invite_secret,
          genesis_owner_pub, door, received_ms, tries, tell_owed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        i.conversationId,
        hexOf(i.logId),
        i.inviter,
        i.inviteRev,
        hexOf(i.entryHash),
        toBase64(i.receipt),
        toBase64(i.inviteSecret),
        hexOf(i.genesisOwnerPub),
        JSON.stringify(i.door),
        i.receivedMs,
        i.tries,
        i.tellOwed ? 1 : 0,
      ],
    );
  }

  async invitationsIn(tx: Tx): Promise<InvitationIn[]> {
    const rows = await tx.getAll<{
      conversation_id: string;
      log_id: string;
      inviter: string;
      invite_rev: number;
      entry_hash: string;
      receipt: string;
      invite_secret: string;
      genesis_owner_pub: string;
      door: string;
      received_ms: number;
      tries: number;
      tell_owed: number;
    }>(`SELECT * FROM group_log_invitations_in ORDER BY received_ms`);
    return rows.map(r => ({
      conversationId: r.conversation_id,
      logId: bytesOfHex(r.log_id),
      inviter: r.inviter,
      inviteRev: r.invite_rev,
      entryHash: bytesOfHex(r.entry_hash),
      receipt: fromBase64(r.receipt),
      inviteSecret: fromBase64(r.invite_secret),
      genesisOwnerPub: bytesOfHex(r.genesis_owner_pub),
      door: JSON.parse(r.door) as InvitationIn["door"],
      receivedMs: r.received_ms,
      tries: r.tries,
      tellOwed: r.tell_owed === 1,
    }));
  }

  async dropInvitationIn(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_invitations_in WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  /**
   * Everything this device holds of one log, gone: an invitation to a group this account left,
   * was removed from or declined starts the log afresh (a re-invitation is a new reading).
   */
  async forget(conversationId: string, tx: Tx): Promise<void> {
    for (const t of [...LOG_TABLES, "group_log_provisional"]) {
      await tx.execute(`DELETE FROM ${t} WHERE conversation_id = ?`, [conversationId]);
    }
  }

  /**
   * A log this device never opened (no head) is read again from its start: what its reading wrote goes (`READING_TABLES`), what the account holds stays — the
   * secrets that may open it now among them. The caller begins the reading again
   * (`beginAfterLoss`) in the same transaction.
   */
  async rewindReading(conversationId: string, tx: Tx): Promise<void> {
    for (const t of READING_TABLES) {
      await tx.execute(`DELETE FROM ${t} WHERE conversation_id = ?`, [conversationId]);
    }
  }

  /**
   * A new unopened state of a log with no head (migration 0327): owed a
   * judgement and, if still unopened then, one ask of the siblings (`group.secret-want`). One row
   * per log: a newer state replaces the held set; a read owed again (`reread`) stays owed.
   */
  async oweSecretWant(
    conversationId: string,
    held: string,
    reread: boolean,
    atMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_secret_wants (conversation_id, held, reread, owed_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         held = excluded.held,
         reread = MAX(group_log_secret_wants.reread, excluded.reread),
         owed_ms = excluded.owed_ms`,
      [conversationId, held, reread ? 1 : 0, atMs],
    );
  }

  /** The owed row of a log (`oweSecretWant`), or null. */
  async secretWantOwed(
    conversationId: string,
    tx: Tx,
  ): Promise<{ held: string; reread: boolean; owedMs: number } | null> {
    const r = await tx.get<{ held: string; reread: number; owed_ms: number }>(
      `SELECT held, reread, owed_ms FROM group_log_secret_wants WHERE conversation_id = ?`,
      [conversationId],
    );
    return r ? { held: r.held, reread: r.reread === 1, owedMs: r.owed_ms } : null;
  }

  /** Every log owed a judgement (`settleSecretWants`'s pass). */
  async secretWantsOwed(tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ conversation_id: string }>(
      `SELECT conversation_id FROM group_log_secret_wants ORDER BY owed_ms, conversation_id`,
    );
    return rows.map(r => r.conversation_id);
  }

  /** The reading owed again has started (in the transaction that rewound it). */
  async secretWantReread(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE group_log_secret_wants SET reread = 0 WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  /** The owed row ends: the ask queued, or the log opened. True when there was one. */
  async takeSecretWant(conversationId: string, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM group_log_secret_wants WHERE conversation_id = ?`,
      [conversationId],
    );
    return rowsAffected > 0;
  }

  async delayOutboxRow(outboxId: string, atMs: number, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE outbox SET next_attempt_at = ? WHERE outbox_id = ?`, [
      new Date(atMs).toISOString(),
      outboxId,
    ]);
  }

  // ── the admin layer, on an admin's device only ────────────────────────────

  async adminLayer(
    conversationId: string,
    tx: Tx,
  ): Promise<{ setGen: number; layer: AdminLayer } | null> {
    const r = await tx.get<{ set_gen: number; layer: string }>(
      `SELECT set_gen, layer FROM group_log_admin_layer WHERE conversation_id = ?`,
      [conversationId],
    );
    return r ? { setGen: r.set_gen, layer: decodeAdminLayer(fromBase64(r.layer)) } : null;
  }

  async putAdminLayer(
    conversationId: string,
    setGen: number,
    layer: AdminLayer,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_admin_layer (conversation_id, set_gen, layer) VALUES (?, ?, ?)`,
      [conversationId, setGen, toBase64(encodeAdminLayer(layer))],
    );
  }

  async dropAdminLayer(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_log_admin_layer WHERE conversation_id = ?`, [
      conversationId,
    ]);
  }

  // ── facts ─────────────────────────────────────────────────────────────────

  async putFact(
    conversationId: string,
    rev: number | null,
    code: string,
    detail: string | null,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_log_facts (conversation_id, rev, code, detail) VALUES (?, ?, ?, ?)`,
      [conversationId, rev, code, detail],
    );
  }

  async facts(
    conversationId: string,
    tx: Tx,
  ): Promise<Array<{ rev: number | null; code: string; detail: string | null }>> {
    return tx.getAll(
      `SELECT rev, code, detail FROM group_log_facts WHERE conversation_id = ? ORDER BY fact_id`,
      [conversationId],
    );
  }

  // ── the overlay ─────────────────────────────────────────────────────

  async putOverlay(o: OverlayRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR REPLACE INTO group_log_overlay
         (outbox_id, conversation_id, intent_id, intent, built, base_rev, base_hash, rounds, never_parks)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        o.outboxId,
        o.conversationId,
        o.intentId,
        o.intent,
        o.built,
        o.baseRev,
        o.baseHash,
        o.rounds,
        o.neverParks ? 1 : 0,
      ],
    );
    // What the screens read of a change in flight (a group on its way out, `groupLeaving.ts`).
    tx.emit(`group_log_changed:${o.conversationId}`);
    // An invitation answered and in flight is no longer drawn as a request (`useMessageRequests`).
    if (answersInvitation(o.intent)) {
      tx.emit("conversations_changed", { conversationId: o.conversationId });
    }
  }

  async overlay(outboxId: string, tx: Tx): Promise<OverlayRow | null> {
    const r = await tx.get<{
      outbox_id: string;
      conversation_id: string;
      intent_id: string;
      intent: string;
      built: string | null;
      base_rev: number | null;
      base_hash: string | null;
      rounds: number;
      never_parks: number;
    }>(`SELECT * FROM group_log_overlay WHERE outbox_id = ?`, [outboxId]);
    return r
      ? {
          outboxId: r.outbox_id,
          conversationId: r.conversation_id,
          intentId: r.intent_id,
          intent: r.intent,
          built: r.built,
          baseRev: r.base_rev,
          baseHash: r.base_hash,
          rounds: r.rounds,
          neverParks: r.never_parks === 1,
        }
      : null;
  }

  async overlaysOf(conversationId: string, tx: Tx): Promise<OverlayRow[]> {
    const rows = await tx.getAll<{ outbox_id: string }>(
      `SELECT outbox_id FROM group_log_overlay WHERE conversation_id = ? ORDER BY rowid`,
      [conversationId],
    );
    const out: OverlayRow[] = [];
    for (const r of rows) {
      const o = await this.overlay(r.outbox_id, tx);
      if (o) out.push(o);
    }
    return out;
  }

  async deleteOverlay(outboxId: string, tx: Tx): Promise<void> {
    const r = await tx.get<{ conversation_id: string; intent: string }>(
      `SELECT conversation_id, intent FROM group_log_overlay WHERE outbox_id = ?`,
      [outboxId],
    );
    if (!r) return;
    await tx.execute(`DELETE FROM group_log_overlay WHERE outbox_id = ?`, [outboxId]);
    tx.emit(`group_log_changed:${r.conversation_id}`);
    // A refused answer draws the invitation again; a landed one is the projection's.
    if (answersInvitation(r.intent)) {
      tx.emit("conversations_changed", { conversationId: r.conversation_id });
    }
  }
}

/** An `accept` or `decline` change: what a pending invitation's card is hidden by while in flight. */
function answersInvitation(intent: string): boolean {
  const kind = (JSON.parse(intent) as { kind?: unknown }).kind;
  return kind === "accept" || kind === "decline";
}

export interface PeerRow {
  accountId: string;
  slotSeq: { keysRev: number; n: number } | null;
  slotSetGen: number | null;
  slotPutCount: number | null;
  slotReceipt: Uint8Array | null;
  rosterHead: RosterHead | null;
  verifiedMs: number | null;
  keysRevoked: boolean;
  recoveryPub: Uint8Array | null;
  inviteRev: number | null;
  /**
   * The rev this device anchored at, for an account the anchored head listed whose invite this
   * device never applied: it was invited at or before it. A bound on the floor, never the floor.
   */
  inviteRevAtMost: number | null;
  /** The roster head the invite recorded for the account: its accept's links start there. */
  inviteRosterHead: RosterHead | null;
}

interface PeerDbRow {
  account_id: string;
  slot_keys_rev: number | null;
  slot_n: number | null;
  slot_set_gen: number | null;
  slot_put_count: number | null;
  slot_receipt: string | null;
  roster_version: number | null;
  roster_hash: string | null;
  verified_ms: number | null;
  keys_revoked: number;
  recovery_pub: string | null;
  invite_rev: number | null;
  invite_rev_at_most: number | null;
  invite_roster_version: number | null;
  invite_roster_hash: string | null;
}

function peerOf(r: PeerDbRow): PeerRow {
  return {
    accountId: r.account_id,
    slotSeq: r.slot_keys_rev !== null ? { keysRev: r.slot_keys_rev, n: r.slot_n ?? 0 } : null,
    slotSetGen: r.slot_set_gen,
    slotPutCount: r.slot_put_count,
    slotReceipt: ub64(r.slot_receipt),
    rosterHead:
      r.roster_version !== null
        ? { version: r.roster_version, hash: bytesOfHex(r.roster_hash ?? "") }
        : null,
    verifiedMs: r.verified_ms,
    keysRevoked: r.keys_revoked === 1,
    recoveryPub: ub64(r.recovery_pub),
    inviteRev: r.invite_rev,
    inviteRevAtMost: r.invite_rev_at_most,
    inviteRosterHead:
      r.invite_roster_version !== null && r.invite_roster_hash !== null
        ? { version: r.invite_roster_version, hash: bytesOfHex(r.invite_roster_hash) }
        : null,
  };
}

/**
 * The key a log followed on a re-announce is kept under until the log proves its conversation:
 * of the log, never of a conversation, so no announce can squat one.
 */
export function provisionalKeyOf(logId: Uint8Array): string {
  return `glog-provisional:${hexOf(logId)}`;
}

/** Every table that holds a log's rows by conversation (`forget`, `rekeyConversation`). */
const LOG_TABLES = [
  "group_log_entries",
  "group_log_keys",
  "group_log_member_keys",
  "group_log_tokens",
  "group_log_membership",
  "group_log_receipts_held",
  "group_log_member_secrets",
  "group_log_admin_layer",
  "group_log_facts",
  "group_log_overlay",
  "group_log_peers",
  "group_log_my_slot",
  "group_log_boxes",
  "group_log_offers",
  "group_log_draws",
  "group_log_watch",
  "group_log_invitations_out",
  "group_log_secret_wants",
  "group_logs",
] as const;

/**
 * What one READING of a log is: what its pages wrote, gone when the
 * reading starts over (`rewindReading`). Not this account's secrets, the receipts held as
 * evidence, its queued changes, its draws, its watch, its invitations or its asks.
 */
const READING_TABLES = [
  "group_log_entries",
  "group_log_keys",
  "group_log_member_keys",
  "group_log_tokens",
  "group_log_membership",
  "group_log_admin_layer",
  "group_log_facts",
  "group_log_peers",
  "group_log_my_slot",
  "group_log_boxes",
  "group_log_offers",
  "group_logs",
] as const;

export const emptyPeer = (accountId: string): PeerRow => ({
  accountId,
  slotSeq: null,
  slotSetGen: null,
  slotPutCount: null,
  slotReceipt: null,
  rosterHead: null,
  verifiedMs: null,
  keysRevoked: false,
  recoveryPub: null,
  inviteRev: null,
  inviteRevAtMost: null,
  inviteRosterHead: null,
});

/** An invitation that arrived and whose log has not been started yet. */
export interface InvitationIn {
  conversationId: string;
  logId: Uint8Array;
  inviter: string;
  inviteRev: number;
  entryHash: Uint8Array;
  receipt: Uint8Array;
  inviteSecret: Uint8Array;
  /** The genesis owner key the inviter's log records: the served genesis is checked against it. */
  genesisOwnerPub: Uint8Array;
  door: { doorId: string; token: string; expiresMin: number; issuerDevice: string };
  receivedMs: number;
  tries: number;
  /**
   * Kept untold: it arrived while this device's log, live and listing this account
   * ACCEPTED, stood behind its rev. Told once the read that catches the log up judges it real;
   * dropped without a word when that read shows it a duplicate (migration 0303).
   */
  tellOwed: boolean;
}

export interface MySlotRow {
  setGen: number;
  putCount: number;
  slotSeq: { keysRev: number; n: number };
  receipt: Uint8Array | null;
  writtenMs: number;
  /**
   * What the profile this slot carries is, by name (tier and epoch, never the key:
   * `ProfileDistribution.slotProfile`). Null: written before it was recorded.
   */
  profileStamp: string | null;
}

export interface BoxRow {
  accountId: string;
  kind: "door" | "rejoin";
  setGen: number;
  boxId: Uint8Array;
  doorId: string;
  mintedMs: number;
}

export interface DrawRow {
  cause: "periodic" | "revocation" | "recovery" | "forget";
  dueMs: number;
  drawerDevice: string | null;
}

/** A stored member's keys from a full record. */
export function storedFromRecord(r: MemberKeyRecord): StoredMemberKeys {
  return {
    accountId: r.accountId,
    keyCounter: r.keyCounter,
    record: r,
    keyHash: memberKeyHash(r),
    boxPub: r.boxPub,
    rosterHead: r.rosterHead,
    keysRev: r.keysRev,
  };
}
