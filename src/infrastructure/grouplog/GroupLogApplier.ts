/**
 * The reader of a private group's log, and the ONLY writer of its projection.
 *
 * WHAT IT DOES WITH A PAGE OF ENTRIES, in one transaction (the caller's):
 *
 *   1. contiguity: an entry is applied only at `(rev, prev_hash)` after the tail this
 *      device applied; a gap stops the page and the caller reads again;
 *   2. the receipt under a pinned receipt key, and the receipts deposits handed this
 *      device: a different hash at a rev it holds a receipt for is
 *      `GROUP_LOG_EQUIVOCATED` and freezes the log;
 *   3. the clear half's ops, under the key each needs (sig_admin / sig_owner over the
 *      clear body): the admin and owner key chains, and a new set's key material,
 *      applied WHATEVER members judge the link. An op the server let through
 *      without its key is `GROUP_LOG_FORGED`, the server's fault, and freezes;
 *   4. the sealed half, under `state_key[g']`: the link is judged by `judgeLink`
 *      (never with `isBanned`), a managerial link only in an entry whose `set`
 *      the admin or owner key signed, an accept only with its keys claim; a valid
 *      link moves the head, an invalid one changes nothing and is named;
 *   5. every rekey's checkpoint is a restatement, checked by whoever can: a prefix
 *      holder refuses a false one by name (`GROUP_CHECKPOINT_FALSE`), nothing freezes;
 *      an anchor reader adopts a contradicting one until it is confirmed;
 *   6. an owner-signed restate is applied as the new head whatever came before;
 *   7. a removal this device cannot read past is judged from `removal_sealed`;
 *   8. the membership hash is recorded per rev, and the projection
 *      (`conversations`, `conversation_participants`, `group_rooms`) is written from
 *      the head the page ends on, once.
 *
 * WHAT IT DOES NOT DO: send anything. What the page asks of this device (a rekey an
 * admin owes, a sender key to rotate, a change of its own that landed) is in the
 * report, for the caller to queue AFTER the commit.
 */

import type { Tx } from "@/infrastructure/db";
import { glogMemberKeys, glogTokenPublic, openWithKey, sealToKey } from "@/data/crypto/core";
import { constantTimeEqual } from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import {
  ADMIN_LAYER_LABEL,
  adminSigMessage,
  clearAuthorityNeeded,
  decodeBody,
  decodeClearBody,
  decodeClearWire,
  entryHash,
  entryHashFromHashes,
  entryKey,
  hexOf,
  layerKey,
  openLayer,
  openRemoval,
  openSealed,
  ownerSigMessage,
  receiptMessage,
  sealRemoval,
  u64be,
  ZERO_HASH,
  type GlogBody,
  type GlogClear,
  type GlogClearWire,
} from "@/data/crypto/v2/glogWire";
import {
  adminsCommit,
  decodeAdminLayer,
  decodeCheckpoint,
  decodeInviteHeads,
  decodeKeysClaim,
  decodeWrapPlain,
  encodeOwnerWrapPlain,
  encodeWrapPlain,
  memberKeyHash,
  membershipHash,
  OWNER_WRAP_LABEL,
  sameKeyRecord,
  verifyKeysClaimSignature,
  WRAP_CLASS_BYTES,
  WRAP_LABEL,
  type Checkpoint,
  type KeysClaim,
  type MemberKeyRecord,
  type RekeyCause,
  type RosterHead,
} from "@/data/crypto/v2/glogState";
import {
  groupStateOf,
  judgeRestate,
  verifyGroupLinkExtension,
  type GroupState,
  type RuleContext,
} from "@/data/crypto/v2/groupRules";
import {
  decodeSignedGroupStateLinkV4,
  encodeSignedGroupStateLinkV4,
  verifyGroupStateLinkV4Signature,
  GroupLinkDecodeError,
  type GroupStateLinkV4Fields,
  type SignedGroupStateLinkV4,
} from "@/data/crypto/v2/groupStateV4";
import {
  decodeOwnerOffer,
  decodeRejoinRequest,
  ownerOfferHash,
  rejoinPubMessage,
  verifyOwnerOffer,
  verifyRejoinRequestSignature,
  type RejoinRequest,
} from "@/data/crypto/v2/glogMember";
import { canonicalBytes, parseCanonical } from "@/data/crypto/v2/canonical";
import { logger } from "@/infrastructure/logger";
import {
  adminRotationOwed,
  emptyPeer,
  FREEZING_STATUSES,
  storedFromRecord,
  type PeerRow,
  type EntryVerdict,
  type GenKeys,
  type GroupLogStore,
  type LogState,
  type LogStatus,
  type StoredMemberKeys,
} from "./GroupLogStore";
import type { SenderKeyRepository } from "@/data/repositories/SenderKeyRepository";
import { markGroupSenderKeysForRotation } from "@/core/use-cases/groups/senderKeyRotationOwed";
import { eraseForLog, projectBans, projectPrivateGroupHead, projectRooms } from "./projection";
import type { KeysClaimRosterVerifier, VerifiedRoster } from "./ports";
import { dropOwnerKeys, ownerKeysAmong } from "./ownerKeys";
import type { GlogKeptClear, GlogServedEntry } from "./transport";
import { decodeGoneFinal, GlogAnswerMalformedError } from "./rpcWireShapes";

export type { KeysClaimRosterVerifier } from "./ports";

/** The reason a page's departures, revocations, corrections and restates mark. */
export const SENDER_KEY_ROTATION_REASON = "glog.membership_or_keys";

/** The managerial kinds: valid only in an entry whose `set` the admin or owner key signed. */
export const MANAGERIAL_KINDS: ReadonlySet<string> = new Set([
  "invite",
  "remove",
  "cancel",
  "role",
  "owner",
  "rejoin",
]);

/** A topic emitted after the commit that moved a private group's log head. */
export const GROUP_LOG_HEAD_MOVED = "group_log_head_moved";
/**
 * A topic emitted after the commit of a page that applied entries WITHOUT moving the head:
 * an entry judged invalid, one this device could not open, or junk advances the tail and moves
 * no head. A sender key is bound at its author's TAIL rev (`groupStateRev`), so a key parked for
 * a rev this device had not reached may be judgeable after such a page. A page that moved the
 * head says `GROUP_LOG_HEAD_MOVED` instead, which makes the same parks due.
 */
export const GROUP_LOG_TAIL_MOVED = "group_log_tail_moved";
/**
 * A topic emitted after the commit that froze a private group's log (equivocated, withheld,
 * forged...). A frozen log never moves again, so it is never "behind on departures": a deposit a
 * listed sender's message parked on while it was (`group-member-pending`) is judged now.
 */
export const GROUP_LOG_FROZEN = "group_log_frozen";

export interface GroupLogApplierDeps {
  store: GroupLogStore;
  selfUserId: string;
  selfAccountPublicKey: Uint8Array;
  /** The receipt keys this build pins (`pinnedGlogReceiptKeys`); throws its named error when none. */
  receiptKeys: () => Uint8Array[];
  /** The rules' outside facts. `isBanned` is dropped here: a reader never judges by a ban. */
  ruleContext: () => RuleContext;
  claims: KeysClaimRosterVerifier;
  nowMs: () => number;
  /** Where a page marks the rotation its departures owe, in the page's transaction. */
  senderKeys: Pick<SenderKeyRepository, "markRotationOwed">;
  /** This account's rejoin key and `Sign_R`: part of its own record's hash. */
  ownRejoinKey?: () => MemberKeyRecord["rejoin"];
}

/** A member who left the membership at an entry, and how (what this device cuts). */
export interface GroupLogDeparture {
  userId: string;
  rev: number;
  how: "removed" | "cancelled" | "left" | "declined" | "restated";
  /** The signed link of a removal or a cancellation: what the notice to the member carries. */
  link: Uint8Array | null;
  /**
   * When the member left, as this device holds it: the link's `createdAt`, never later than the
   * moment this device applied it. The author chooses `createdAt`; a leave dated in the future
   * would otherwise keep the leaver's messages inside the in-flight window for as long as it
   * liked (`groupDeposit.membershipVerdict`). Bounded, not refused: the rules stay clock-free.
   */
  atMs: number;
  /** The role it held as an ACCEPTED member when it left; null: it was only invited. */
  memberRole: GroupStateLinkV4Fields["members"][number]["role"] | null;
}

export interface GroupLogFact {
  rev: number | null;
  code: string;
  detail?: string;
}

export interface GroupLogApplyReport {
  entriesApplied: number;
  tailRev: number | null;
  stopped: null | { rev: number; reason: "gap" | "not-followed" | LogStatus };
  facts: GroupLogFact[];
  headMoved: boolean;
  addedUserIds: string[];
  removedUserIds: string[];
  selfRemoved: boolean;
  deleted: boolean;
  /**
   * Rekeys this device owes as an admin, by cause, each after the rev that caused it.
   * `first`: this device goes first, at once, instead of waiting U(1, 5 min) for another
   * admin's — the inviter of an accept's joiner (the joiner reaches its
   * co-members only once a rekey blinds its token from its own base).
   */
  rekeyOwed: Array<{
    cause: RekeyCause;
    afterRev: number;
    setGen: number | null;
    first?: boolean;
  }>;
  /** A departure, a correction or a restate: this device's sender key rotates. */
  senderKeyRotate: boolean;
  /** Changes (by intent id) whose entries this page judged. */
  intents: Array<{ intentId: string; rev: number; verdict: EntryVerdict; reason: string | null }>;
  /** Members who left at a valid link: the cut, and for a removal its notice. */
  departures: GroupLogDeparture[];
  /** Members who became ACCEPTED: a box each where the pair has no live door. */
  joined: string[];
  /** A member's keys were re-recorded (`keys` or `rejoin`): its box is re-sealed; `shrank` is a revocation. */
  /**
   * A member's `keys` or `rejoin`: the roster head and devices its walked roster names, so a
   * revocation (`shrank`) closes what a device it no longer lists held (`rehandAfterRevocation`).
   */
  keysChanged: Array<{
    userId: string;
    rev: number;
    shrank: boolean;
    rosterVersion: number;
    deviceIds: string[];
  }>;
  /** The set moved to a generation this device holds: its slot is written for it. */
  setMovedTo: number | null;
  /** The log records a key counter for this account above every secret it holds. */
  secretWant: number | null;
  /** This account's member secret of this counter is now the recorded one; drawn ones below it may go. */
  ownKeysCurrent: number | null;
  /** Members a restate re-listed after removing them in the span it discarded. */
  restateRelisted: string[];
  /** The log's owner key moved (a rotation, a transfer, the owner's rejoin). */
  ownerKeyChanged: boolean;
  /**
   * The server answered the read `GLOG_GONE` (`applyGoneFinal`): the log ended, and whether
   * its final entry was verified and applied here (`applied`) or left as is, said by name.
   */
  gone: null | { state: "deleted" | "moved"; applied: boolean };
}

/** A page's report that says nothing happened (exported for the specs that drive a duty). */
export function emptyReport(): GroupLogApplyReport {
  return {
    entriesApplied: 0,
    tailRev: null,
    stopped: null,
    facts: [],
    headMoved: false,
    addedUserIds: [],
    removedUserIds: [],
    selfRemoved: false,
    deleted: false,
    rekeyOwed: [],
    senderKeyRotate: false,
    intents: [],
    departures: [],
    joined: [],
    keysChanged: [],
    setMovedTo: null,
    secretWant: null,
    ownKeysCurrent: null,
    restateRelisted: [],
    ownerKeyChanged: false,
    gone: null,
  };
}

/** An invitation, as the invitee holds it before reading. */
export interface GlogInvitationKeys {
  /** The 32-byte invite secret: its `glogMemberKeys` are the invite wrap key and the invite base. */
  inviteSecret: Uint8Array;
  inviteRev: number;
  inviteEntryHash: Uint8Array;
  inviteReceipt: Uint8Array;
}

interface Working {
  peers: Map<string, PeerRow> | null;
  peersDirty: Set<string>;
  s: LogState;
  keys: Map<number, GenKeys>;
  members: Map<string, StoredMemberKeys>;
  membersDirty: boolean;
  secrets: Array<{ kind: "member" | "invite"; keyCounter: number; secret: Uint8Array }>;
  /** The owner roots this device holds: tried on `owner_wrap` when no member wrap opens. */
  ownerRoots: Uint8Array[];
  admin: { setGen: number; layer: ReturnType<typeof decodeAdminLayer> } | null;
  adminDirty: boolean;
  adminDropped: boolean;
  tokenMaps: Map<number, Array<{ accountId: string; tokenPub: Uint8Array }>>;
  newKeys: Map<number, GenKeys>;
  pageStartHead: GroupState | null;
  lastMembershipHash: Uint8Array | null;
  report: GroupLogApplyReport;
  kept: GlogKeptClear[] | null;
  /** An anchor this page made after a missed departure: since when it was missed (`unreadDepartureMs`). */
  missedSinceMs: number | null;
}

const eq = (a: Uint8Array | null | undefined, b: Uint8Array | null | undefined): boolean =>
  !!a && !!b && constantTimeEqual(a, b);

/**
 * An account that was an ACCEPTED owner or admin before the entry is none after it (it left,
 * was removed, demoted, or restated out): it held the admin signing seed. A transfer leaves both
 * accounts managers (the old owner an admin) and is no loss; a promotion is none either.
 * MUTATION: a role change read as a departure — every transfer owes an extra rotation.
 */
export function managerLost(
  before: GroupStateLinkV4Fields | null,
  after: GroupStateLinkV4Fields,
): boolean {
  return (before?.members ?? []).some(
    m =>
      m.status === "ACCEPTED" &&
      (m.role === "ADMIN" || m.role === "OWNER") &&
      !isManager(after, m.userId),
  );
}

/** `accountId` is an ACCEPTED owner or admin of the state `link` states. */
function isManager(link: GroupStateLinkV4Fields, accountId: string): boolean {
  const m = link.members.find(x => x.userId === accountId);
  return !!m && m.status === "ACCEPTED" && (m.role === "ADMIN" || m.role === "OWNER");
}

/** The entry makes an account a manager it was not (a promotion, a transfer). */
export function makesManager(
  before: GroupStateLinkV4Fields,
  after: SignedGroupStateLinkV4,
): boolean {
  const was = new Map(before.members.map(m => [m.userId, m.role]));
  return after.members.some(
    m =>
      (m.role === "ADMIN" || m.role === "OWNER") &&
      was.get(m.userId) !== m.role &&
      was.get(m.userId) !== "OWNER",
  );
}

function utcDay(ms: number): number {
  return Math.floor(ms / 86_400_000);
}

const SEVEN_DAYS_MS = 7 * 86_400_000;

const ROOT_EXT_LABEL = "anchat-glog-root-ext-v1";

/** A root entry's extension (`rootExtension`): its link and that link's own attachment. */
export function encodeRootExtension(link: Uint8Array, attached: Uint8Array | null): Uint8Array {
  return canonicalBytes([
    ROOT_EXT_LABEL,
    link,
    attached ? "1" : "0",
    attached ?? new Uint8Array(0),
  ]);
}

function decodeRootExtension(b: Uint8Array): {
  link: SignedGroupStateLinkV4;
  attached: Uint8Array | null;
} {
  const f = parseCanonical(b);
  if (f.length !== 4 || new TextDecoder().decode(f[0]) !== ROOT_EXT_LABEL) {
    throw new Error("root extension label");
  }
  const flag = new TextDecoder().decode(f[2]);
  if (flag !== "0" && flag !== "1") throw new Error("root extension flag");
  if (flag === "0" && f[3].length) throw new Error("root extension trailing");
  return { link: decodeSignedGroupStateLinkV4(f[1]), attached: flag === "1" ? f[3] : null };
}

type Verdict =
  | {
      ok: true;
      claim?: KeysClaim;
      roster?: VerifiedRoster;
      request?: RejoinRequest;
      offer?: Uint8Array;
      /** A transfer's: the heir's offer it carries whole. */
      transferOffer?: Uint8Array | null;
      /** An invite's attested roster heads, by invitee. */
      inviteHeads?: Map<string, RosterHead>;
    }
  | { ok: false; reason: string };

class Stop {
  constructor(
    readonly reason: "gap" | "not-followed" | LogStatus,
    readonly detail?: string,
  ) {}
}

export class GroupLogApplier {
  constructor(private readonly deps: GroupLogApplierDeps) {}

  private ruleCtx(): RuleContext {
    const { isBanned: _ignored, ...rest } = this.deps.ruleContext();
    void _ignored;
    return { ...rest, groupLog: true };
  }

  // ── starting to follow a log ──────────────────────────────────────────────

  /**
   * The creator, before its genesis lands: nothing applied, its member secret held, and the
   * genesis link it signed projected (the group shows at once, as the only member's; the
   * landed genesis projects the same head again). A create the server refuses is erased by the
   * write loop's refusal (`GroupLogWriter`).
   */
  async beginAsCreator(
    conversationId: string,
    logId: Uint8Array,
    memberSecret: Uint8Array,
    genesis: SignedGroupStateLinkV4,
    tx: Tx,
  ): Promise<void> {
    if (genesis.kind !== "genesis" || genesis.conversationId !== conversationId) {
      throw new Error("beginAsCreator: the creator's own genesis link of this conversation");
    }
    await this.deps.store.save(emptyState(conversationId, logId, "prefix"), tx);
    await this.deps.store.putSecret(conversationId, "member", 0, memberSecret, tx);
    await projectPrivateGroupHead(conversationId, genesis, null, this.deps.selfUserId, tx, {
      atMs: new Map(),
      formerMembers: new Map(),
      nowMs: this.deps.nowMs(),
      missedSinceMs: null,
    });
  }

  /**
   * An invitee, from its invitation: it will read from the invite's entry as an anchor
   * reader. The invitation's receipt is held, so a server that serves
   * another entry at that rev is caught. The genesis and kept clears seed the
   * admin and owner key chains, checked under each other from genesis.
   */
  async beginAsInvitee(
    conversationId: string,
    logId: Uint8Array,
    inv: GlogInvitationKeys,
    genesis: GlogKeptClear,
    kept: ReadonlyArray<GlogKeptClear>,
    tx: Tx,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const s = emptyState(conversationId, logId, "awaiting");
    const chains = this.chainsFromKept(logId, [genesis, ...kept], inv.inviteRev);
    if (!chains.ok) return chains;
    s.adminGen = chains.adminGen;
    s.adminPub = chains.adminPub;
    s.ownerGen = chains.ownerGen;
    s.ownerPub = chains.ownerPub;
    s.ownerKemPub = chains.ownerKem;
    s.adminChain = chains.adminChain;
    s.ownerChain = chains.ownerChain;
    s.lastRoot = chains.lastRoot;
    s.tailRev = inv.inviteRev - 1;
    s.tailHash = null;
    await this.deps.store.save(s, tx);
    await this.deps.store.putSecret(conversationId, "invite", 0, inv.inviteSecret, tx);
    // This account's join floor is its invite's rev, known from the invitation itself.
    await this.deps.store.putPeer(
      conversationId,
      { ...emptyPeer(this.deps.selfUserId), inviteRev: inv.inviteRev },
      tx,
    );
    await this.deps.store.putHeldReceipt(
      conversationId,
      inv.inviteRev,
      inv.inviteEntryHash,
      inv.inviteReceipt,
      tx,
    );
    return { ok: true };
  }

  /**
   * A member back from a full loss: it knows the log id (its group index), holds
   * the fresh member secret its rejoin request carries, and reads from the log's oldest
   * kept entry as an anchor reader, opening nothing until the `rejoin`'s rekey wraps it.
   */
  async beginAfterLoss(
    conversationId: string,
    logId: Uint8Array,
    oldestRev: number,
    genesis: GlogKeptClear,
    kept: ReadonlyArray<GlogKeptClear>,
    tx: Tx,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const s = emptyState(conversationId, logId, "awaiting");
    if (oldestRev === 0) {
      // Nothing pruned: read from genesis, its key chains with it.
      await this.deps.store.save(s, tx);
      return { ok: true };
    }
    const chains = this.chainsFromKept(logId, [genesis, ...kept], oldestRev);
    if (!chains.ok) return chains;
    s.adminGen = chains.adminGen;
    s.adminPub = chains.adminPub;
    s.ownerGen = chains.ownerGen;
    s.ownerPub = chains.ownerPub;
    s.ownerKemPub = chains.ownerKem;
    s.adminChain = chains.adminChain;
    s.ownerChain = chains.ownerChain;
    s.lastRoot = chains.lastRoot;
    s.tailRev = oldestRev - 1;
    await this.deps.store.save(s, tx);
    return { ok: true };
  }

  /**
   * A provisional log's first VERIFIED link: the id it names confirms the
   * announcer's (the mark is cleared) or contradicts it (thrown out of the page, which is rolled
   * back; the reader re-keys the log to the proven id and reads again).
   * MUTATION: thrown before the link is judged — an opened entry nobody signed re-keys the group.
   */
  private async provenOrContradicted(
    conv: string,
    link: SignedGroupStateLinkV4,
    tx: Tx,
  ): Promise<void> {
    if (link.conversationId !== conv) {
      throw new ProvisionalGroupContradicted(conv, link.conversationId);
    }
    // MUTATION: never cleared — an honest announce leaves the group provisional for ever.
    await this.deps.store.clearProvisional(conv, tx);
  }

  /** A receipt a deposit carried: held as evidence; a contradiction freezes at once. */
  async noteReceipt(
    conversationId: string,
    rev: number,
    hash: Uint8Array,
    receipt: Uint8Array,
    tx: Tx,
  ): Promise<"held" | "equivocated" | "invalid"> {
    const s = await this.deps.store.load(conversationId, tx);
    if (!s) return "invalid";
    if (!this.receiptValid(s.logId, rev, hash, receipt)) return "invalid";
    const held = await this.deps.store.heldReceipt(conversationId, rev, tx);
    if (held && !eq(held.entryHash, hash)) {
      await this.freeze(s, rev, "GROUP_LOG_EQUIVOCATED", tx);
      return "equivocated";
    }
    const applied = (await this.deps.store.entries(conversationId, tx)).find(e => e.rev === rev);
    if (applied && !eq(applied.entryHash, hash)) {
      await this.freeze(s, rev, "GROUP_LOG_EQUIVOCATED", tx);
      return "equivocated";
    }
    await this.deps.store.putHeldReceipt(conversationId, rev, hash, receipt, tx);
    return "held";
  }

  /**
   * A leader-consistent read that ended at `servedTailRev`: below a rev this device
   * holds a receipt for, twice a minute apart, is `GROUP_LOG_WITHHELD`.
   */
  async noteServedTail(conversationId: string, servedTailRev: number, tx: Tx): Promise<boolean> {
    const s = await this.deps.store.load(conversationId, tx);
    if (!s) return false;
    const top = await this.deps.store.highestHeldReceiptRev(conversationId, tx);
    if (top === null || servedTailRev >= top) {
      await this.deps.store.clearShortReads(conversationId, servedTailRev, tx);
      return false;
    }
    const held = await this.deps.store.heldReceipt(conversationId, top, tx);
    const now = this.deps.nowMs();
    if (!held || held.shortReadMs === null) {
      await this.deps.store.markShortRead(conversationId, top, now, tx);
      return false;
    }
    if (now - held.shortReadMs >= 60_000) {
      await this.freeze(s, top, "GROUP_LOG_WITHHELD", tx);
      return true;
    }
    return false;
  }

  // ── a log that ended (deleted or moved) ───────────────────────────────────

  /**
   * A read answered `GLOG_GONE`: the server pruned the log to its final entry and hands it in
   * `details.final` (the members of a deleted group kept it open for ever,
   * the answer was never read). The final entry is verified like any entry and applied through
   * the same path:
   *
   *   - the entry right after this device's tail, whole: applied as a page of one (contiguity,
   *     receipt, the owner key's signature, the link), so the erase is the owner's own path;
   *   - past a gap the server pruned: its receipt under a pinned receipt key, its own hash
   *     against any receipt a notice handed this device (another is `GROUP_LOG_EQUIVOCATED`),
   *     its clear header, `clear.final`, and `sig_owner` under the owner key that signed it.
   *     That key is reached from the one this device holds by walking the owner chain the
   *     answer carries (`ownerChain`, the clears the server keeps of every owner-key change):
   *     each change after this device's tail, in rev order, checked as the final is (receipt,
   *     held receipt, clear header) and signed by the owner key before it, hands on its
   *     `ownerPubNext` (the owner left, the group passed to an admin, the
   *     admin deleted it, and a member behind the transfer kept the group). The server is never
   *     trusted for the chain: a change it withholds leaves the final unverified
   *     (`GLOG_GONE_FINAL_NOT_OWNER`), one it forges fails its signature.
   *     A delete erases the group and its rooms (`eraseForLog`, as `persist` does for a delete
   *     that moves no head); a move marks the log moved, as an applied move does.
   *
   * A gone answer with no final entry, or one that does not verify (a malformed one, a forged
   * receipt, a final not signed by the owner key the chain reaches, one at or below its tail,
   * a chain link that does not verify: `GLOG_GONE_CHAIN_*` at its rev), is said by name
   * (`glog.gone_final_unverified`) and leaves the group as it is: never a wipe on an
   * unverified claim.
   */
  async applyGoneFinal(
    conversationId: string,
    state: "deleted" | "moved",
    final: Readonly<Record<string, unknown>> | null,
    ownerChain: ReadonlyArray<unknown> | null,
    tx: Tx,
  ): Promise<GroupLogApplyReport> {
    const unverified = (report: GroupLogApplyReport, reason: string, rev: number | null) => {
      logger.warn("glog.gone_final_unverified", {
        conversation_id: conversationId,
        state,
        reason,
        rev,
      });
      report.gone = { state, applied: false };
      return report;
    };
    const s = await this.deps.store.load(conversationId, tx);
    const report = emptyReport();
    if (!s) {
      report.stopped = { rev: -1, reason: "not-followed" };
      return report;
    }
    report.tailRev = s.tailRev;
    if (s.state !== "live") {
      // Already ended here: nothing to apply.
      report.gone = { state, applied: false };
      return report;
    }
    if (final === null) return unverified(report, "GLOG_GONE_FINAL_MISSING", null);
    if (ownerChain === null) return unverified(report, "GLOG_GONE_FINAL_MALFORMED", null);
    let decoded: ReturnType<typeof decodeGoneFinal>;
    try {
      decoded = decodeGoneFinal(final, ownerChain, s.logId);
    } catch (err) {
      if (!(err instanceof GlogAnswerMalformedError)) throw err;
      return unverified(report, "GLOG_GONE_FINAL_MALFORMED", null);
    }
    const { kept, entry, chain } = decoded;
    const nextRev = s.tailRev === null ? 0 : s.tailRev + 1;
    if (entry && entry.rev === nextRev && s.tailHash && eq(entry.prevHash, s.tailHash)) {
      // Contiguous: the entry goes through every check a page's entry does.
      const page = await this.applyPage(conversationId, [entry], tx);
      const after = await this.deps.store.load(conversationId, tx);
      const ended = after?.state === "deleted" || after?.state === "moved";
      if (!ended) {
        return unverified(page, page.stopped?.reason ?? "GLOG_GONE_FINAL_NOT_APPLIED", entry.rev);
      }
      page.gone = { state, applied: true };
      logger.info("glog.gone_final_applied", {
        conversation_id: conversationId,
        state: after!.state,
        rev: entry.rev,
        contiguous: true,
      });
      return page;
    }
    if (kept.rev < nextRev) return unverified(report, "GLOG_GONE_FINAL_BEHIND_TAIL", kept.rev);
    const hash = entryHashFromHashes(
      s.logId,
      kept.rev,
      kept.prevHash,
      kept.clear,
      kept.sealedHash,
      kept.removalHash,
    );
    if (!this.receiptValid(s.logId, kept.rev, hash, kept.receipt)) {
      return unverified(report, "GLOG_RECEIPT_INVALID", kept.rev);
    }
    const held = await this.deps.store.heldReceipt(conversationId, kept.rev, tx);
    if (held && !eq(held.entryHash, hash)) {
      await this.freeze(s, kept.rev, "GROUP_LOG_EQUIVOCATED", tx);
      return unverified(report, "GROUP_LOG_EQUIVOCATED", kept.rev);
    }
    let wire: GlogClearWire;
    let clear: GlogClear;
    try {
      wire = decodeClearWire(kept.clear);
      clear = decodeClearBody(wire.body);
    } catch {
      return unverified(report, "GROUP_LOG_MALFORMED", kept.rev);
    }
    if (!eq(clear.logId, s.logId) || clear.rev !== kept.rev || !eq(clear.prevHash, kept.prevHash)) {
      return unverified(report, "GROUP_LOG_MALFORMED", kept.rev);
    }
    const ends = clear.final === "delete" ? "deleted" : clear.final === "move" ? "moved" : null;
    if (ends === null || ends !== state) {
      return unverified(report, "GLOG_GONE_FINAL_NOT_FINAL", kept.rev);
    }
    // The owner key that signed the final: from the one this device holds, through every
    // owner-key change after its tail the server kept (the span it pruned holds the rest of
    // the log, never these). A change withheld leaves the key behind, and the final does not
    // verify under it.
    let ownerKey = s.ownerPub;
    const walked: Array<{ rev: number; owner: NonNullable<GlogClear["owner"]> }> = [];
    for (const link of chain) {
      if (link.rev < nextRev) continue;
      const linkHash = entryHashFromHashes(
        s.logId,
        link.rev,
        link.prevHash,
        link.clear,
        link.sealedHash,
        link.removalHash,
      );
      if (!this.receiptValid(s.logId, link.rev, linkHash, link.receipt)) {
        return unverified(report, "GLOG_GONE_CHAIN_RECEIPT_INVALID", link.rev);
      }
      const heldLink = await this.deps.store.heldReceipt(conversationId, link.rev, tx);
      if (heldLink && !eq(heldLink.entryHash, linkHash)) {
        await this.freeze(s, link.rev, "GROUP_LOG_EQUIVOCATED", tx);
        return unverified(report, "GROUP_LOG_EQUIVOCATED", link.rev);
      }
      let linkWire: GlogClearWire;
      let linkClear: GlogClear;
      try {
        linkWire = decodeClearWire(link.clear);
        linkClear = decodeClearBody(linkWire.body);
      } catch {
        return unverified(report, "GLOG_GONE_CHAIN_MALFORMED", link.rev);
      }
      if (
        !eq(linkClear.logId, s.logId) ||
        linkClear.rev !== link.rev ||
        !eq(linkClear.prevHash, link.prevHash)
      ) {
        return unverified(report, "GLOG_GONE_CHAIN_MALFORMED", link.rev);
      }
      if (!linkClear.owner) return unverified(report, "GLOG_GONE_CHAIN_NOT_OWNER_CHANGE", link.rev);
      const linkOk =
        !!linkWire.sigOwner &&
        !!ownerKey &&
        verifyEd25519Strict(linkWire.sigOwner, ownerSigMessage(linkWire.body), ownerKey);
      if (!linkOk) return unverified(report, "GLOG_GONE_CHAIN_FORGED", link.rev);
      ownerKey = linkClear.owner.ownerPubNext;
      walked.push({ rev: link.rev, owner: linkClear.owner });
    }
    const ownerOk =
      !!wire.sigOwner &&
      !!ownerKey &&
      verifyEd25519Strict(wire.sigOwner, ownerSigMessage(wire.body), ownerKey);
    if (!ownerOk) return unverified(report, "GLOG_GONE_FINAL_NOT_OWNER", kept.rev);

    // The owner key chain as this device verified it, up to the key that signed the final.
    for (const { rev, owner } of walked) {
      s.ownerGen = owner.ownerGen;
      s.ownerPub = owner.ownerPubNext;
      s.ownerKemPub = owner.ownerKemNext;
      s.ownerChain = [...s.ownerChain, { gen: owner.ownerGen, pub: owner.ownerPubNext, rev }];
    }
    s.state = ends;
    await this.deps.store.save(s, tx);
    report.gone = { state, applied: true };
    if (ends === "deleted") {
      report.deleted = true;
      // As `persist` erases a delete that moves no head.
      if (s.head) {
        await eraseForLog(
          conversationId,
          s.head.link,
          s.head.link,
          this.deps.selfUserId,
          "deleted",
          tx,
        );
      }
    }
    logger.info("glog.gone_final_applied", {
      conversation_id: conversationId,
      state: ends,
      rev: kept.rev,
      contiguous: false,
      owner_changes_walked: walked.length,
    });
    tx.emit(`group_log_changed:${conversationId}`);
    return report;
  }

  private async freeze(s: LogState, rev: number, status: LogStatus, tx: Tx): Promise<void> {
    if (s.status && FREEZING_STATUSES.has(s.status)) return;
    s.status = status;
    s.statusRev = rev;
    await this.deps.store.save(s, tx);
    await this.deps.store.putFact(s.conversationId, rev, status, null, tx);
    logger.warn("glog.frozen", { conversation_id: s.conversationId, rev, status });
    // MUTATION: not emitted — what a listed sender's message waited on stays parked to expiry.
    tx.emit(GROUP_LOG_FROZEN, { conversationId: s.conversationId });
  }

  // ── a page ────────────────────────────────────────────────────────────────

  async applyPage(
    conversationId: string,
    entries: ReadonlyArray<GlogServedEntry>,
    tx: Tx,
    kept: GlogKeptClear[] | null = null,
  ): Promise<GroupLogApplyReport> {
    const report = emptyReport();
    const s = await this.deps.store.load(conversationId, tx);
    if (!s) {
      report.stopped = { rev: entries[0]?.rev ?? -1, reason: "not-followed" };
      return report;
    }
    report.tailRev = s.tailRev;
    if (s.status && FREEZING_STATUSES.has(s.status)) {
      report.stopped = { rev: entries[0]?.rev ?? -1, reason: s.status };
      return report;
    }
    const w: Working = {
      // Loaded whole: a checkpoint's invitees' heads are read and adopted beside its members.
      peers: await this.deps.store.peers(conversationId, tx),
      peersDirty: new Set(),
      s,
      keys: await this.deps.store.genKeys(conversationId, tx),
      members: await this.deps.store.memberKeys(conversationId, tx),
      membersDirty: false,
      secrets: await this.deps.store.secrets(conversationId, tx),
      ownerRoots: await this.deps.store.ownerRoots(conversationId, tx),
      admin: await this.deps.store.adminLayer(conversationId, tx),
      adminDirty: false,
      adminDropped: false,
      tokenMaps: new Map(),
      newKeys: new Map(),
      pageStartHead: s.head,
      lastMembershipHash:
        s.tailRev === null
          ? null
          : await this.deps.store.membershipHashAt(conversationId, s.tailRev, tx),
      report,
      kept,
      missedSinceMs: null,
    };
    for (const e of entries) {
      if (s.state !== "live") break;
      try {
        await this.applyEntry(w, e, tx);
        report.entriesApplied++;
      } catch (err) {
        if (!(err instanceof Stop)) throw err;
        report.stopped = { rev: e.rev, reason: err.reason };
        if (FREEZING_STATUSES.has(err.reason as LogStatus)) {
          s.status = err.reason as LogStatus;
          s.statusRev = e.rev;
          report.facts.push({ rev: e.rev, code: err.reason, detail: err.detail });
          await this.deps.store.putFact(conversationId, e.rev, err.reason, err.detail ?? null, tx);
          tx.emit(GROUP_LOG_FROZEN, { conversationId });
          logger.warn("glog.frozen", {
            conversation_id: conversationId,
            rev: e.rev,
            status: err.reason,
            // Which check refused it (a key, a generation): the fact keeps it, the log says it.
            detail: err.detail ?? null,
          });
        }
        break;
      }
    }
    await this.persist(w, tx);
    // An applied entry changes what a look at the slots and boxes reads (the members, the set,
    // the generation): a look that ran before it keeps no mark, in this page's transaction.
    // MUTATION: not raised — a look that read the old set before the page keeps its mark, and
    //   the new member's slot and box wait for the next write in the group.
    if (report.entriesApplied > 0) await this.deps.store.reachInputChanged(conversationId, tx);
    report.tailRev = s.tailRev;
    return report;
  }

  private receiptValid(
    logId: Uint8Array,
    rev: number,
    hash: Uint8Array,
    receipt: Uint8Array,
  ): boolean {
    const msg = receiptMessage(logId, rev, hash);
    return this.deps.receiptKeys().some(k => verifyEd25519Strict(receipt, msg, k));
  }

  private fact(w: Working, rev: number | null, code: string, detail?: string): void {
    w.report.facts.push({ rev, code, detail });
  }

  private async applyEntry(w: Working, e: GlogServedEntry, tx: Tx): Promise<void> {
    const s = w.s;
    const conv = s.conversationId;
    // 1. Contiguity.
    const nextRev = s.tailRev === null ? 0 : s.tailRev + 1;
    if (e.rev !== nextRev) throw new Stop("gap");
    if (s.tailHash ? !eq(e.prevHash, s.tailHash) : e.rev === 0 && !eq(e.prevHash, ZERO_HASH)) {
      // A different parent at the rev after a tail this device holds the receipt of.
      throw new Stop("GROUP_LOG_EQUIVOCATED", "prev_hash");
    }
    // 2. The receipt, and the receipts this device was handed.
    const parts = { clear: e.clear, sealed: e.sealed, removalSealed: e.removalSealed };
    const hash = entryHash(s.logId, e.rev, e.prevHash, parts);
    if (!this.receiptValid(s.logId, e.rev, hash, e.receipt)) throw new Stop("GLOG_RECEIPT_INVALID");
    const held = await this.deps.store.heldReceipt(conv, e.rev, tx);
    if (held && !eq(held.entryHash, hash)) throw new Stop("GROUP_LOG_EQUIVOCATED", "held receipt");
    // 3. The clear half.
    let wire: GlogClearWire;
    let clear: GlogClear;
    try {
      wire = decodeClearWire(e.clear);
      clear = decodeClearBody(wire.body);
    } catch (err) {
      throw new Stop("GROUP_LOG_MALFORMED", (err as Error).message);
    }
    if (!eq(clear.logId, s.logId) || clear.rev !== e.rev || !eq(clear.prevHash, e.prevHash)) {
      throw new Stop("GROUP_LOG_MALFORMED", "clear header");
    }
    const auth = this.authority(s, clear, wire, e.rev);
    if (!auth.ok) throw new Stop("GROUP_LOG_FORGED", auth.detail);
    const { adminOk, ownerOk } = auth;

    const priorGen = s.setGen;
    this.applyKeyChains(s, clear, e.rev);
    if (clear.owner && e.rev > 0) w.report.ownerKeyChanged = true;

    // The key material of a new set, from clear, whatever the link.
    let gPrime = s.setGen;
    let openedNow: GenKeys | null = null;
    if (clear.set) {
      if (s.setGen !== null && s.mode !== "awaiting" && clear.set.setGen !== s.setGen + 1) {
        throw new Stop("GROUP_LOG_FORGED", "set_gen does not follow");
      }
      gPrime = clear.set.setGen;
      openedNow = this.openOwnWrap(w, clear);
      if (openedNow) {
        w.keys.set(gPrime, openedNow);
        w.newKeys.set(gPrime, openedNow);
      }
      s.setGen = gPrime;
    }
    const record = (
      verdict: EntryVerdict,
      reason: string | null,
      body: GlogBody | null,
      link: SignedGroupStateLinkV4 | null,
    ) => this.recordEntry(w, e, hash, clear, verdict, reason, body, link, tx);

    const stateKey = gPrime === null ? null : (w.keys.get(gPrime)?.stateKey ?? null);
    if (stateKey === null) {
      // No key to the generation this entry is under. A set this device was left out of
      // is judged from the removal copy, under the generation it holds.
      if (clear.set && s.mode !== "awaiting") {
        await this.leftOut(w, e, clear, wire, priorGen, hash, tx);
        return;
      }
      await record("unread", "NO_KEY", null, null);
      this.advance(s, e.rev, hash);
      return;
    }

    // 4. The sealed half.
    const opened = openSealed(
      entryKey(stateKey, s.logId, e.rev, e.prevHash, wire.body),
      clear.nonce,
      e.sealed,
    );
    let body: GlogBody | null = null;
    let link: SignedGroupStateLinkV4 | null = null;
    let unreadable: string | null = null;
    if (opened === null) unreadable = "GROUP_ENTRY_UNREADABLE";
    else {
      try {
        body = decodeBody(opened);
        link = decodeSignedGroupStateLinkV4(body.link);
      } catch (err) {
        unreadable = err instanceof GroupLinkDecodeError ? err.reason : "GROUP_ENTRY_MALFORMED";
      }
    }
    if (!body || !link) {
      // Junk: the writer's tokens paid for it, it changes nothing; its key material stood.
      await record("invalid", unreadable ?? "GROUP_ENTRY_MALFORMED", null, null);
      this.fact(w, e.rev, unreadable ?? "GROUP_ENTRY_MALFORMED");
      this.advance(s, e.rev, hash);
      return;
    }
    // A log followed on a co-member's re-announce holds the announcer's word for its
    // conversation: the first entry this device opens AND VERIFIES proves it.
    // Its id is judged after the link is (below, `provenOrContradicted`): an opened entry that
    // does not verify proves nothing, and a verified one that confirms the id clears the mark.
    const provisional = await this.deps.store.isProvisional(conv, tx);
    if (link.conversationId !== conv && !provisional) {
      await record("invalid", "GROUP_LOG_WRONG_GROUP", body, link);
      this.advance(s, e.rev, hash);
      return;
    }

    // The checkpoint, when the entry is a rekey.
    let cp: Checkpoint | null = null;
    if (clear.set) {
      if (!body.checkpoint) this.fact(w, e.rev, "GROUP_CHECKPOINT_MISSING");
      else {
        try {
          cp = decodeCheckpoint(body.checkpoint);
        } catch (err) {
          this.fact(w, e.rev, "GROUP_CHECKPOINT_MALFORMED", (err as Error).message);
        }
      }
    }

    // An invitee, or a member left out of a generation and wrapped again: anchor here.
    if (s.mode === "awaiting" || s.head === null) {
      if (!cp) {
        await record("unread", "NO_BASE", body, link);
        this.advance(s, e.rev, hash);
        return;
      }
      const anchored = await this.anchorOn(w, e.rev, hash, clear, link, cp, ownerOk, tx);
      if (!anchored) {
        await record("unread", "GROUP_CHECKPOINT_FALSE", body, link);
        this.advance(s, e.rev, hash);
        return;
      }
      if (provisional) await this.provenOrContradicted(conv, link, tx);
      if (clear.set) this.openAdminLayer(w, e.rev, clear, wire.body, body);
      this.afterLink(w, e.rev, clear, wire.body, body, link, true, adminOk, ownerOk);
      await record("applied", null, body, link);
      this.advance(s, e.rev, hash);
      return;
    }

    // 5. The link.
    const verdict = await this.judge(w, e.rev, clear, body, link, adminOk, ownerOk, tx);
    const before = s.head;
    let finalLink = link;
    let valid = verdict.ok;
    const reason = verdict.ok ? null : verdict.reason;
    if (verdict.ok && provisional) await this.provenOrContradicted(conv, link, tx);
    if (!verdict.ok && link.conversationId !== conv) {
      // A provisional log's entry that names another conversation and does not verify: junk.
      await record("invalid", "GROUP_LOG_WRONG_GROUP", body, link);
      this.advance(s, e.rev, hash);
      return;
    }
    if (verdict.ok) {
      s.head = groupStateOf(link);
      s.headLink = link;
      await this.onValidLink(w, e.rev, before, link, verdict, tx);
      // A root entry's own link extends its restate at the next seq.
      if (link.kind === "restate" && body.attached) {
        const ext = this.rootExtension(w, e.rev, clear, body.attached, link, adminOk, ownerOk, tx);
        const x = await ext;
        if (x.ok) {
          finalLink = x.link;
          s.head = groupStateOf(x.link);
          s.headLink = x.link;
          await this.onValidLink(w, e.rev, groupStateOf(link), x.link, x.verdict, tx);
        } else {
          // The restate stands (it applies whatever came before); its extension does not.
          this.fact(w, e.rev, "GROUP_ROOT_EXTENSION_INVALID", x.reason);
        }
      }
      await record("applied", null, body, finalLink);
      // A new manager needs every member's publics; a full checkpoint in this entry (applied
      // below) clears the debt at once, a light one leaves it to the next rekey.
      if (before && makesManager(before.link, finalLink)) s.fullOwed = true;
    } else {
      valid = false;
      await record("invalid", reason, body, link);
      this.fact(w, e.rev, "GROUP_LINK_INVALID", reason ?? undefined);
      if (clear.endsSelf && link.kind === "leave") this.fact(w, e.rev, "GROUP_LEAVE_INVALID");
    }
    void reason;

    // The admin layer of the generation this entry installs, before the set is judged by it.
    if (clear.set) this.openAdminLayer(w, e.rev, clear, wire.body, body);

    // 6. The checkpoint as a restatement.
    if (clear.set && clear.restate && ownerOk && valid && cp) {
      this.adoptCheckpointMembers(w, cp);
      w.tokenMaps.set(s.setGen!, cp.tokenMap);
      if (cp.full) this.noteFull(s, e.rev, false);
      this.fact(w, e.rev, "GROUP_RESTATED", diffDetail(before, s.head));
      w.report.senderKeyRotate = true;
      if (s.mode === "anchor") this.confirm(s);
      const keys = w.keys.get(s.setGen!);
      if (keys?.adminSecret) {
        const bad = this.setMismatch(w, e, clear, wire.body, finalLink, body);
        if (bad) {
          this.fact(w, e.rev, "GROUP_SET_MISMATCH", bad);
          w.report.rekeyOwed.push({ cause: "rewrap", afterRev: e.rev, setGen: w.s.setGen });
        }
      }
    } else if (clear.set) {
      await this.checkCheckpoint(
        w,
        e,
        hash,
        clear,
        wire.body,
        finalLink,
        body,
        cp,
        valid,
        ownerOk,
        tx,
      );
    }
    if (clear.root && ownerOk && cp) this.onRoot(w, e.rev, hash, clear, cp);
    if (clear.set && w.keys.get(s.setGen!)) w.report.setMovedTo = s.setGen;

    // A revocation's `keys` entry is followed by a rekey from every admin.
    const keysAdmin = s.setGen !== null && !!w.keys.get(s.setGen)?.adminSecret;
    if (valid && keysAdmin && s.state === "live" && !clear.set) {
      for (const k of w.report.keysChanged) {
        if (k.rev === e.rev && k.shrank)
          w.report.rekeyOwed.push({ cause: "keys", afterRev: e.rev, setGen: w.s.setGen });
      }
    }

    this.afterLink(w, e.rev, clear, wire.body, body, finalLink, valid, adminOk, ownerOk);
    this.rotationStillOwed(w, e.rev, clear, valid);
    this.advance(s, e.rev, hash);
  }

  /**
   * An admin device owes ONE rekey that rotates the admin key when a valid entry leaves the
   * rotation owed: a set that did not rotate (an older build's rekey, or one built before its
   * author knew) or the entry that marked it when nothing else this entry owes is a rekey.
   * The rekey rotates (the builder reads the same condition); once one lands the condition is
   * false on every device, so it never asks again.
   */
  private rotationStillOwed(w: Working, rev: number, clear: GlogClear, valid: boolean): void {
    const s = w.s;
    const isAdmin = s.setGen !== null && !!w.keys.get(s.setGen)?.adminSecret;
    if (!valid || !isAdmin || s.state !== "live" || !adminRotationOwed(s)) return;
    if (!clear.set && s.adminStaleRev !== rev) return;
    if (w.report.rekeyOwed.some(r => r.afterRev === rev)) return;
    // MUTATION: not owed — after an older build's rekey that did not rotate, the departed
    //   admin's key stands until some unrelated rekey.
    w.report.rekeyOwed.push({ cause: "membership", afterRev: rev, setGen: s.setGen });
  }

  /**
   * The link a root entry carries after its restate (transfer, rejoin, delete), judged as an
   * extension of the restated state under the owner key. Encoded in `attached` as
   * `["anchat-glog-root-ext-v1", link, its own attachment]` (decided here: the body has one
   * link field).
   */
  private async rootExtension(
    w: Working,
    rev: number,
    clear: GlogClear,
    attached: Uint8Array,
    restate: SignedGroupStateLinkV4,
    adminOk: boolean,
    ownerOk: boolean,
    tx: Tx,
  ): Promise<
    | { ok: true; link: SignedGroupStateLinkV4; verdict: Verdict & { ok: true } }
    | { ok: false; reason: string }
  > {
    let ext: { link: SignedGroupStateLinkV4; attached: Uint8Array | null };
    try {
      ext = decodeRootExtension(attached);
    } catch {
      return { ok: false, reason: "GROUP_ROOT_EXTENSION_MALFORMED" };
    }
    if (!["owner", "rejoin", "delete"].includes(ext.link.kind)) {
      return { ok: false, reason: "GROUP_ROOT_EXTENSION_KIND" };
    }
    const v = this.judgeExtension(
      w,
      rev,
      groupStateOf(restate),
      clear,
      null,
      ext.attached,
      ext.link,
      adminOk,
      ownerOk,
      // A root extension is never an accept.
      null,
    );
    if (!v.ok) return v;
    if (ext.link.kind === "owner") {
      // The transfer carries the heir's offer whole: judged from the entry alone, by
      // the heir's I_acct the head records, so a member that started reading after the offer's
      // own entry (a later joiner) judges it as every other reader does. The new owner key is
      // the offer's.
      // MUTATION: judged against the offers this reader recorded — a member that joined after
      // the offer refuses the hand-over and keeps the old owner.
      if (!v.transferOffer) return { ok: false, reason: "GROUP_TRANSFER_WITHOUT_OFFER" };
      let offer;
      try {
        offer = decodeOwnerOffer(v.transferOffer);
      } catch {
        return { ok: false, reason: "GROUP_OFFER_MALFORMED" };
      }
      const heir = ext.link.members.find(m => m.role === "OWNER");
      if (!heir || heir.userId !== offer.accountId || !eq(offer.logId, w.s.logId))
        return { ok: false, reason: "GROUP_TRANSFER_NOT_OFFERER" };
      if (!verifyOwnerOffer(offer, heir.accountPublicKey)) {
        return { ok: false, reason: "GROUP_OFFER_SIGNATURE" };
      }
      if (
        !clear.owner ||
        !eq(clear.owner.ownerPubNext, offer.ownerPubNext) ||
        !eq(clear.owner.ownerKemNext.x25519, offer.ownerKemNext.x25519) ||
        !eq(clear.owner.ownerKemNext.mlkem, offer.ownerKemNext.mlkem)
      ) {
        return { ok: false, reason: "GROUP_TRANSFER_KEY_NOT_OFFERED" };
      }
    }
    return { ok: true, link: ext.link, verdict: v };
  }

  private advance(s: LogState, rev: number, hash: Uint8Array): void {
    s.tailRev = rev;
    s.tailHash = hash;
  }

  /** Who signed the clear's ops, and whether that is enough for what they do. */
  private authority(
    s: LogState,
    clear: GlogClear,
    wire: GlogClearWire,
    rev: number,
  ): { ok: true; adminOk: boolean; ownerOk: boolean } | { ok: false; detail: string } {
    let adminKey = s.adminPub;
    let ownerKey = s.ownerPub;
    if (rev === 0) {
      if (!clear.set || !clear.admin || !clear.owner || !clear.root) {
        return { ok: false, detail: "genesis carries set, admin, owner and root" };
      }
      if (clear.admin.adminGen !== 0 || clear.owner.ownerGen !== 0 || clear.root.rootSeq !== 0) {
        return { ok: false, detail: "genesis generations" };
      }
      adminKey = clear.admin.adminPubNext;
      ownerKey = clear.owner.ownerPubNext;
    }
    const adminOk =
      !!wire.sigAdmin &&
      !!adminKey &&
      verifyEd25519Strict(wire.sigAdmin, adminSigMessage(wire.body), adminKey);
    const ownerOk =
      !!wire.sigOwner &&
      !!ownerKey &&
      verifyEd25519Strict(wire.sigOwner, ownerSigMessage(wire.body), ownerKey);
    const need = clearAuthorityNeeded(clear);
    if (rev === 0 && !(adminOk && ownerOk)) return { ok: false, detail: "genesis signatures" };
    if (need.ownerOnly && !ownerOk)
      return { ok: false, detail: "an owner op without the owner key" };
    if (need.adminOrOwner && !(adminOk || ownerOk)) {
      return { ok: false, detail: "an admin op without the admin key" };
    }
    return { ok: true, adminOk, ownerOk };
  }

  private applyKeyChains(s: LogState, clear: GlogClear, rev: number): void {
    if (clear.admin) {
      s.adminGen = clear.admin.adminGen;
      s.adminPub = clear.admin.adminPubNext;
      s.adminChain = [
        ...s.adminChain,
        { gen: clear.admin.adminGen, pub: clear.admin.adminPubNext, rev },
      ];
    }
    if (clear.owner) {
      s.ownerGen = clear.owner.ownerGen;
      s.ownerPub = clear.owner.ownerPubNext;
      s.ownerKemPub = clear.owner.ownerKemNext;
      s.ownerChain = [
        ...s.ownerChain,
        { gen: clear.owner.ownerGen, pub: clear.owner.ownerPubNext, rev },
      ];
    }
  }

  /** Try this account's member secrets and invite keys on every wrap of the set. */
  private openOwnWrap(w: Working, clear: GlogClear): GenKeys | null {
    const set = clear.set!;
    const context = new Uint8Array(32 + 8);
    context.set(w.s.logId, 0);
    context.set(u64be(set.setGen), 32);
    for (const sec of [...w.secrets].reverse()) {
      const k = glogMemberKeys(sec.secret);
      for (const wrap of set.wraps) {
        const o = openWithKey({
          label: WRAP_LABEL,
          context,
          key: {
            form: "hybrid",
            x25519Secret: k.wrapKem.x25519Secret,
            mlkemSeed: k.wrapKem.mlkemSeed,
          },
          sealed: wrap,
        });
        if (!o.mine) continue;
        const p = decodeWrapPlain(o.plaintext);
        return {
          setGen: set.setGen,
          stateKey: p.stateKey,
          adminSecret: p.adminSecret,
          rM: p.rM,
          tokenBase: sec.kind,
          keyCounter: sec.keyCounter,
          tokenPub: glogTokenPublic(k.tokenBase.public, w.s.logId, set.setGen, p.rM),
        };
      }
    }
    // A held owner root opens `owner_wrap` (a lost owner phone, back with its root from
    // the group index): the state and the admin secret, and no token (an owner append needs
    // none). The root whose owner key the log names after this entry (applyKeyChains ran).
    const owner = w.s.ownerPub ? ownerKeysAmong(w.ownerRoots, w.s.logId, w.s.ownerPub) : null;
    if (owner && set.ownerWrap.length) {
      const o = openWithKey({
        label: OWNER_WRAP_LABEL,
        context,
        key: {
          form: "hybrid",
          x25519Secret: owner.kem.x25519Secret,
          mlkemSeed: owner.kem.mlkemSeed,
        },
        sealed: set.ownerWrap,
      });
      dropOwnerKeys(owner);
      if (o.mine && o.plaintext.length === 64) {
        return {
          setGen: set.setGen,
          stateKey: o.plaintext.slice(0, 32),
          adminSecret: o.plaintext.slice(32, 64),
          rM: null,
          tokenBase: null,
          keyCounter: null,
          tokenPub: null,
        };
      }
    }
    return null;
  }

  /**
   * A set this device holds no wrap in: the removal copy, under the
   * generation it holds, says whether it was removed (validly or not); otherwise it was
   * left out, or its invitation lapsed. It reads no further until a later set wraps it.
   */
  private async leftOut(
    w: Working,
    e: GlogServedEntry,
    clear: GlogClear,
    wire: GlogClearWire,
    priorGen: number | null,
    hash: Uint8Array,
    tx: Tx,
  ): Promise<void> {
    const s = w.s;
    const self = this.deps.selfUserId;
    const oldKey = priorGen === null ? null : (w.keys.get(priorGen)?.stateKey ?? null);
    let status: LogStatus;
    let link: SignedGroupStateLinkV4 | null = null;
    const removal =
      oldKey && e.removalSealed
        ? openRemoval(oldKey, s.logId, e.rev, e.prevHash, wire.body, e.removalSealed)
        : null;
    if (removal) {
      try {
        link = decodeSignedGroupStateLinkV4(removal);
      } catch {
        link = null;
      }
    }
    if (link && s.head && !link.members.some(m => m.userId === self)) {
      const v = verifyGroupLinkExtension(s.head, link, {
        ctx: this.ruleCtx(),
        self: { userId: self, accountPublicKey: this.deps.selfAccountPublicKey },
      });
      const managerialOk =
        !MANAGERIAL_KINDS.has(link.kind) || this.managerialAuthorised(clear, true);
      if (v.kind === "verified" && managerialOk) {
        const before = s.head;
        s.head = v.state;
        s.headLink = link;
        await this.onValidLink(w, e.rev, before, link, { ok: true }, tx);
        status = "GROUP_REMOVED";
        s.state = "left";
      } else {
        status = "GROUP_EVICTED_INVALID";
      }
    } else {
      const listed = s.head?.link.members.find(m => m.userId === self);
      status =
        listed?.status === "INVITED"
          ? "GROUP_INVITE_LAPSED"
          : listed
            ? "GROUP_REKEY_MISSED"
            : "GROUP_REMOVED_UNSEEN";
    }
    s.status = status;
    s.statusRev = e.rev;
    if (s.state === "live") s.mode = "awaiting";
    if (s.mode !== "anchor") s.anchor = null;
    this.fact(w, e.rev, status);
    await this.recordEntry(w, e, hash, clear, "unread", status, null, link, tx);
    this.advance(s, e.rev, hash);
  }

  private managerialAuthorised(clear: GlogClear, signed: boolean): boolean {
    return !!clear.set && signed;
  }

  /** The rules, the managerial binding, a member's claim, a change landing twice. */
  private async judge(
    w: Working,
    rev: number,
    clear: GlogClear,
    body: GlogBody,
    link: SignedGroupStateLinkV4,
    adminOk: boolean,
    ownerOk: boolean,
    tx: Tx,
  ): Promise<Verdict> {
    const s = w.s;
    const earlier = await this.deps.store.entriesOfIntent(s.conversationId, body.intentId, tx);
    if (body.intentId !== "" && earlier.length > 0)
      return { ok: false, reason: "GROUP_ENTRY_DUPLICATE" };
    if (link.kind === "restate") {
      if (!clear.restate) return { ok: false, reason: "GROUP_RESTATE_NOT_ROOT" };
      const v = judgeRestate(link, this.ruleCtx(), ownerOk);
      if (!v.ok) return { ok: false, reason: v.reason };
      const author = link.members.find(m => m.userId === link.authorUserId)!;
      const known = s.head?.link.members.find(m => m.userId === author.userId);
      if (known && !constantTimeEqual(known.accountPublicKey, author.accountPublicKey)) {
        return { ok: false, reason: "GROUP_KEY_MISMATCH" };
      }
      if (!verifyGroupStateLinkV4Signature(link, author.accountPublicKey)) {
        return { ok: false, reason: "GROUP_BAD_SIGNATURE" };
      }
      return { ok: true };
    }
    if (clear.restate) return { ok: false, reason: "GROUP_RESTATE_WITHOUT_LINK" };
    if (!!clear.keys !== (link.kind === "keys")) {
      return { ok: false, reason: "GROUP_KEYS_FLAG_MISMATCH" };
    }
    const acceptFrom =
      link.kind === "accept"
        ? (await this.peerOf(w, link.authorUserId, tx)).inviteRosterHead
        : null;
    return this.judgeExtension(
      w,
      rev,
      s.head,
      clear,
      body.memberKeys,
      body.attached,
      link,
      adminOk,
      ownerOk,
      acceptFrom,
    );
  }

  /** A link as an extension of `prev`, with what its kind carries beside it. */
  private judgeExtension(
    w: Working,
    rev: number,
    prev: GroupState | null,
    clear: GlogClear,
    memberKeys: Uint8Array | null,
    attached: Uint8Array | null,
    link: SignedGroupStateLinkV4,
    adminOk: boolean,
    ownerOk: boolean,
    acceptFrom: RosterHead | null,
  ): Verdict {
    void rev;
    const v = verifyGroupLinkExtension(prev, link, {
      ctx: this.ruleCtx(),
      self: { userId: this.deps.selfUserId, accountPublicKey: this.deps.selfAccountPublicKey },
    });
    if (v.kind === "rule-refused") return { ok: false, reason: v.reason };
    if (v.kind === "key-mismatch") return { ok: false, reason: "GROUP_KEY_MISMATCH" };
    if (v.kind === "bad-signature") return { ok: false, reason: "GROUP_BAD_SIGNATURE" };
    if (v.kind === "broken") return { ok: false, reason: "GROUP_NOT_AN_EXTENSION" };
    if (MANAGERIAL_KINDS.has(link.kind) && !this.managerialAuthorised(clear, adminOk || ownerOk)) {
      return { ok: false, reason: "GROUP_MANAGERIAL_WITHOUT_ADMIN_KEY" };
    }
    if (link.kind === "delete" && !(clear.final === "delete" && ownerOk)) {
      // A delete is the owner key's alone (`clear.final`, as on main); a link alone closes nothing.
      return { ok: false, reason: "GROUP_DELETE_WITHOUT_KEY" };
    }
    const author =
      link.members.find(m => m.userId === link.authorUserId) ??
      prev?.link.members.find(m => m.userId === link.authorUserId);
    switch (link.kind) {
      case "invite": {
        // Every invitee's roster head as its inviter verified it, required.
        if (!attached) return { ok: false, reason: "GROUP_INVITE_HEADS_MISSING" };
        let heads: Map<string, RosterHead>;
        try {
          heads = decodeInviteHeads(attached);
        } catch {
          return { ok: false, reason: "GROUP_INVITE_HEADS_MALFORMED" };
        }
        const was = new Set((prev?.link.members ?? []).map(m => m.userId));
        const added = link.members.filter(m => !was.has(m.userId)).map(m => m.userId);
        if (heads.size !== added.length || added.some(id => !heads.has(id))) {
          return { ok: false, reason: "GROUP_INVITE_HEADS_MISMATCH" };
        }
        return { ok: true, inviteHeads: heads };
      }
      case "accept": {
        const c = this.readClaim(w, memberKeys, link, false, acceptFrom);
        if (!c.ok) return c;
        return { ok: true, claim: c.claim, roster: c.roster };
      }
      case "keys": {
        const c = this.readClaim(w, memberKeys, link, true);
        if (!c.ok) return c;
        const prevKeys = w.members.get(link.authorUserId) ?? null;
        const bound = this.keysBound(prevKeys, c.claim, c.roster, link, "GROUP_KEYS");
        if (bound) return { ok: false, reason: bound };
        return { ok: true, claim: c.claim, roster: c.roster };
      }
      case "rejoin": {
        const r = this.readRejoin(w, prev, attached, ownerOk, link);
        if (!r.ok) return r;
        return { ok: true, claim: r.request.claim, roster: r.roster, request: r.request };
      }
      case "owner-offer": {
        if (!attached || !author) return { ok: false, reason: "GROUP_OFFER_MISSING" };
        let offer;
        try {
          offer = decodeOwnerOffer(attached);
        } catch {
          return { ok: false, reason: "GROUP_OFFER_MALFORMED" };
        }
        if (offer.accountId !== author.userId || !eq(offer.logId, w.s.logId)) {
          return { ok: false, reason: "GROUP_OFFER_NOT_AUTHORS" };
        }
        // The offer is the admin's account key's, under the `I_acct` the log
        // records for it, and its roster links walk under the same key.
        if (!verifyOwnerOffer(offer, author.accountPublicKey)) {
          return { ok: false, reason: "GROUP_OFFER_SIGNATURE" };
        }
        const roster = this.deps.claims.verifyRoster({
          accountId: author.userId,
          accountPublicKey: author.accountPublicKey,
          rosterLinks: offer.rosterLinks,
          rosterHead: offer.rosterHead,
          previous: w.members.get(author.userId)?.rosterHead ?? null,
        });
        if (!roster.ok) return { ok: false, reason: roster.reason };
        return { ok: true, offer: attached };
      }
      case "owner": {
        // A transfer is the owner's root: signed by the owner key, carrying the heir's
        // offer, its new owner key the offer's.
        if (!ownerOk || !clear.owner) return { ok: false, reason: "GROUP_TRANSFER_WITHOUT_ROOT" };
        return { ok: true, transferOffer: attached };
      }
      default:
        return { ok: true };
    }
  }

  /** The 7-day bound and "a newer roster wins" of a `keys` entry or a `rejoin`. */
  private keysBound(
    prev: StoredMemberKeys | null,
    claim: KeysClaim,
    roster: VerifiedRoster,
    link: SignedGroupStateLinkV4,
    prefix: "GROUP_KEYS" | "GROUP_REJOIN",
  ): string | null {
    if (!prev) return `${prefix}_UNKNOWN_MEMBER`;
    if (claim.record.rosterHead.version < prev.rosterHead.version) return `${prefix}_ROSTER_OLDER`;
    if (roster.head.version < prev.rosterHead.version) return `${prefix}_ROSTER_OLDER`;
    if (
      prefix === "GROUP_KEYS" &&
      prev.keyCounter !== null &&
      claim.record.keyCounter <= prev.keyCounter
    ) {
      return "GROUP_KEYS_COUNTER";
    }
    const at = Date.parse(link.createdAt);
    if (
      prev.keysAtMs !== null &&
      prev.keysAtMs !== undefined &&
      at - prev.keysAtMs < SEVEN_DAYS_MS &&
      !roster.shrank
    ) {
      return `${prefix}_TOO_SOON`;
    }
    return null;
  }

  /** A `rejoin`'s embedded request: the member's own, current, not a replay. */
  private readRejoin(
    w: Working,
    prev: GroupState | null,
    attached: Uint8Array | null,
    ownerOk: boolean,
    link: SignedGroupStateLinkV4,
  ): { ok: true; request: RejoinRequest; roster: VerifiedRoster } | { ok: false; reason: string } {
    if (!attached) return { ok: false, reason: "GROUP_REJOIN_REQUEST_MISSING" };
    let req: RejoinRequest;
    try {
      req = decodeRejoinRequest(attached);
    } catch {
      return { ok: false, reason: "GROUP_REJOIN_REQUEST_MALFORMED" };
    }
    if (!eq(req.logId, w.s.logId)) return { ok: false, reason: "GROUP_REJOIN_WRONG_LOG" };
    const target = prev?.link.members.find(m => m.userId === req.claim.record.accountId);
    if (!target || target.status !== "ACCEPTED")
      return { ok: false, reason: "GROUP_REJOIN_NOT_MEMBER" };
    // Never for the owner without its root.
    if (target.role === "OWNER" && !ownerOk)
      return { ok: false, reason: "GROUP_REJOIN_OWNER_WITHOUT_ROOT" };
    if (
      !verifyRejoinRequestSignature(req, target.accountPublicKey) ||
      !verifyKeysClaimSignature(req.claim, target.accountPublicKey)
    ) {
      return { ok: false, reason: "GROUP_REJOIN_SIGNATURE" };
    }
    const prevKeys = w.members.get(target.userId) ?? null;
    const roster = this.deps.claims.verify(req.claim, {
      accountPublicKey: target.accountPublicKey,
      previousHead: prevKeys?.rosterHead ?? null,
      requireDevice: true,
    });
    if (!roster.ok) return { ok: false, reason: roster.reason };
    // No replay: a request bound to a tail below the member's last `keys` or `rejoin`.
    if (prevKeys && req.tail.rev < prevKeys.keysRev)
      return { ok: false, reason: "GROUP_REJOIN_REPLAY" };
    const bound = this.keysBound(prevKeys, req.claim, roster, link, "GROUP_REJOIN");
    // A member whose keys this device never held (anchored on a light checkpoint) is rejoined
    // all the same: the request is the member's own, checked above.
    if (bound && bound !== "GROUP_REJOIN_UNKNOWN_MEMBER") return { ok: false, reason: bound };
    const rj = this.rejoinKeyOk(req.claim, roster);
    if (rj) return { ok: false, reason: rj };
    return { ok: true, request: req, roster };
  }

  /** `rejoin_kem_pub` is signed with `R`, checked under the roster's `recovery_pub`. */
  private rejoinKeyOk(claim: KeysClaim, roster: VerifiedRoster): string | null {
    const rj = claim.record.rejoin;
    if (!rj) return null;
    if (!roster.recoveryPub) return "GROUP_REJOIN_KEY_WITHOUT_RECOVERY";
    return verifyEd25519Strict(rj.sig, rejoinPubMessage(rj.pub), roster.recoveryPub)
      ? null
      : "GROUP_REJOIN_KEY_MISMATCH";
  }

  /** A member's keys claim: the author's, under its `I_acct`, for this log; its roster half by the verifier. */
  private readClaim(
    w: Working,
    memberKeys: Uint8Array | null,
    link: SignedGroupStateLinkV4,
    requireDevice: boolean,
    /** An accept's: the head its invite recorded; else the recorded keys' head. */
    acceptFrom: RosterHead | null = null,
  ): { ok: true; claim: KeysClaim; roster: VerifiedRoster } | { ok: false; reason: string } {
    if (!memberKeys) return { ok: false, reason: "GROUP_KEYS_CLAIM_MISSING" };
    let claim: KeysClaim;
    try {
      claim = decodeKeysClaim(memberKeys);
    } catch {
      return { ok: false, reason: "GROUP_KEYS_CLAIM_MALFORMED" };
    }
    const author = link.members.find(m => m.userId === link.authorUserId);
    if (!author || claim.record.accountId !== author.userId || !eq(claim.logId, w.s.logId)) {
      return { ok: false, reason: "GROUP_KEYS_CLAIM_NOT_AUTHORS" };
    }
    if (!verifyKeysClaimSignature(claim, author.accountPublicKey)) {
      return { ok: false, reason: "GROUP_KEYS_CLAIM_SIGNATURE" };
    }
    if (requireDevice && !claim.deviceProof)
      return { ok: false, reason: "GROUP_KEYS_DEVICE_PROOF_MISSING" };
    if (link.kind === "accept" && !acceptFrom) {
      // An accept's links start at the head its invite recorded; a reader that
      // holds none cannot judge it (required, never a walk from genesis instead).
      return { ok: false, reason: "GROUP_ACCEPT_INVITE_HEAD_UNKNOWN" };
    }
    const r = this.deps.claims.verify(claim, {
      accountPublicKey: author.accountPublicKey,
      previousHead:
        link.kind === "accept" ? acceptFrom : (w.members.get(author.userId)?.rosterHead ?? null),
      requireDevice,
    });
    if (!r.ok) return { ok: false, reason: r.reason };
    const rj = this.rejoinKeyOk(claim, r);
    if (rj) return { ok: false, reason: rj };
    return { ok: true, claim, roster: r };
  }

  private async peerOf(w: Working, accountId: string, tx: Tx): Promise<PeerRow> {
    if (!w.peers) w.peers = await this.deps.store.peers(w.s.conversationId, tx);
    let p = w.peers.get(accountId);
    if (!p) {
      p = emptyPeer(accountId);
      w.peers.set(accountId, p);
    }
    return p;
  }

  private async touchPeer(
    w: Working,
    accountId: string,
    change: (p: PeerRow) => void,
    tx: Tx,
  ): Promise<void> {
    const p = await this.peerOf(w, accountId, tx);
    change(p);
    w.peersDirty.add(accountId);
  }

  /** A member's keys recorded from its verified claim at `rev` (accept, keys, rejoin). */
  private async recordKeys(
    w: Working,
    rev: number,
    claim: KeysClaim,
    roster: VerifiedRoster,
    atMs: number | null,
    tx: Tx,
  ): Promise<void> {
    const id = claim.record.accountId;
    w.members.set(id, { ...storedFromRecord({ ...claim.record, keysRev: rev }), keysAtMs: atMs });
    w.membersDirty = true;
    await this.touchPeer(
      w,
      id,
      p => {
        p.keysRevoked = false;
        p.recoveryPub = roster.recoveryPub;
      },
      tx,
    );
    if (id === this.deps.selfUserId) this.noteOwnKeys(w, claim.record.keyCounter);
  }

  /** This account holds `ms[k]` as current only if it derives the publics the log records. */
  private noteOwnKeys(w: Working, recorded: number): void {
    const self = this.deps.selfUserId;
    const rec = w.members.get(self)?.record;
    const match = rec
      ? w.secrets.find(sec => {
          if (sec.kind !== "member" || sec.keyCounter !== recorded) return false;
          const k = glogMemberKeys(sec.secret);
          return (
            eq(k.wrapKem.x25519Public, rec.wrapPub.x25519) &&
            eq(k.boxX.public, rec.boxPub) &&
            eq(k.tokenBase.public, rec.tokenBase)
          );
        })
      : undefined;
    if (match) {
      w.report.ownKeysCurrent = recorded;
      w.report.secretWant = null;
    } else {
      w.report.secretWant = recorded;
      this.fact(w, null, "GROUP_SECRET_PENDING", String(recorded));
    }
  }

  /** What a valid link changes beside the head: recorded keys, departures, self. */
  private async onValidLink(
    w: Working,
    rev: number,
    before: GroupState | null,
    link: SignedGroupStateLinkV4,
    verdict: Verdict & { ok: true },
    tx: Tx,
  ): Promise<void> {
    const s = w.s;
    const self = this.deps.selfUserId;
    const linkMs = Date.parse(link.createdAt);
    if (verdict.claim && verdict.roster) {
      const atMs = link.kind === "accept" ? null : linkMs;
      if (link.kind === "rejoin") {
        await this.recordKeys(w, rev, verdict.claim, verdict.roster, linkMs, tx);
      } else {
        await this.recordKeys(w, rev, verdict.claim, verdict.roster, atMs, tx);
      }
      if (link.kind === "keys" || link.kind === "rejoin") {
        w.report.keysChanged.push({
          userId: verdict.claim.record.accountId,
          rev,
          shrank: verdict.roster.shrank,
          rosterVersion: verdict.roster.head.version,
          deviceIds: [...verdict.roster.deviceIds],
        });
        if (verdict.roster.shrank) w.report.senderKeyRotate = true;
        // A manager's device revoked (or lost, for a `rejoin`): the device it no longer lists
        // held the admin signing seed, so the key must not outlive this entry.
        // MUTATION: not marked — a revoked admin device keeps a key the server still follows.
        if (verdict.roster.shrank && isManager(link, verdict.claim.record.accountId)) {
          s.adminStaleRev = rev;
        }
      }
    }
    if (verdict.offer) {
      const o = decodeOwnerOffer(verdict.offer);
      await this.deps.store.putOffer(
        s.conversationId,
        ownerOfferHash(o),
        o.accountId,
        rev,
        verdict.offer,
        tx,
      );
    }
    const was = new Map((before?.link.members ?? []).map(m => [m.userId, m]));
    const now = new Map(link.members.map(m => [m.userId, m]));
    // An offer counts only while its author stays an accepted admin: one that is
    // demoted, removed or made owner has its offers dropped, as has one whose keys a `rejoin`
    // restored (the root the offer named may be lost with its device). Every reader drops the
    // same at the same entry; the admin's device offers afresh when it is an admin again
    // (`GroupLogRuntime.offerIfOwed`).
    // MUTATION: not dropped — a re-promoted admin's old offer still counts, and a transfer may
    // name a key whose root went with a lost device.
    for (const [id, m] of was) {
      if (m.role !== "ADMIN") continue;
      const after = now.get(id);
      if (!after || after.role !== "ADMIN" || after.status !== "ACCEPTED") {
        await this.deps.store.dropOffersOf(s.conversationId, id, tx);
      }
    }
    if (link.kind === "rejoin" && verdict.claim) {
      await this.deps.store.dropOffersOf(s.conversationId, verdict.claim.record.accountId, tx);
    }
    for (const m of link.members) {
      const old = was.get(m.userId);
      if (m.status === "INVITED" && !old) {
        const head = verdict.inviteHeads?.get(m.userId) ?? null;
        await this.touchPeer(
          w,
          m.userId,
          p => {
            p.inviteRev = rev;
            if (head) p.inviteRosterHead = head;
          },
          tx,
        );
      }
      if (m.status === "ACCEPTED" && old?.status !== "ACCEPTED" && m.userId !== self) {
        w.report.joined.push(m.userId);
      }
    }
    // A manager that is none after this entry held the admin signing seed: the key in force
    // must be one installed at or after this rev.
    if (managerLost(before?.link ?? null, link)) s.adminStaleRev = rev;
    for (const [id, m] of was) {
      if (now.has(id)) continue;
      if (w.members.delete(id)) w.membersDirty = true;
      if (m.status === "ACCEPTED") w.report.senderKeyRotate = true;
      const how: GroupLogDeparture["how"] =
        link.kind === "remove"
          ? "removed"
          : link.kind === "cancel"
            ? "cancelled"
            : link.kind === "leave"
              ? "left"
              : link.kind === "decline"
                ? "declined"
                : "restated";
      w.report.departures.push({
        userId: id,
        rev,
        how,
        link: how === "removed" || how === "cancelled" ? encodeSignedGroupStateLinkV4(link) : null,
        // MUTATION: the link's `createdAt` alone — a leave dated next year keeps the leaver's
        //   messages read until then.
        atMs: Number.isFinite(linkMs) ? Math.min(linkMs, this.deps.nowMs()) : this.deps.nowMs(),
        memberRole: m.status === "ACCEPTED" ? m.role : null,
      });
      if (id === self) {
        w.report.selfRemoved = true;
        s.state = "left";
      }
    }
    if (link.kind === "restate" && before) {
      // A re-listed member the discarded span removed is left a rejoin box and asked.
      for (const m of link.members) {
        if (!was.has(m.userId) && m.status === "ACCEPTED") w.report.restateRelisted.push(m.userId);
      }
    }
    if (link.kind === "delete") {
      w.report.deleted = true;
      s.state = "deleted";
    }
  }

  /** The admin-side duties a page leaves and the admin layer of the generation in force. */
  private afterLink(
    w: Working,
    rev: number,
    clear: GlogClear,
    clearBody: Uint8Array,
    body: GlogBody,
    link: SignedGroupStateLinkV4,
    linkValid: boolean,
    adminOk: boolean,
    ownerOk: boolean,
  ): void {
    const s = w.s;
    if (clear.final === "delete" && ownerOk) {
      w.report.deleted = true;
      s.state = "deleted";
    }
    if (clear.final === "move" && ownerOk) s.state = "moved";
    const gen = s.setGen;
    const keys = gen === null ? null : w.keys.get(gen);
    // What an admin or owner device that applied this entry owes: an accept and a
    // valid leave or decline are followed by a rekey; an invalid leave is not.
    const isAdmin = !!keys?.adminSecret;
    if (isAdmin && s.state === "live" && linkValid && !clear.set) {
      if (link.kind === "accept") {
        // The admin that drew the joiner's invite key rekeys at once; the others coalesce.
        // MUTATION: `first` dropped — the joiner waits up to five minutes before it can write
        // its slot and boxes, and its non-contact co-members cannot reach it until then.
        const invite = w.admin?.layer.setIndex.find(
          r => r.kind === "invite" && r.accountId === link.authorUserId,
        );
        w.report.rekeyOwed.push({
          cause: "accept",
          afterRev: rev,
          setGen: w.s.setGen,
          first: invite?.kind === "invite" && invite.inviter === this.deps.selfUserId,
        });
      }
      // A departure that carries no set leaves the departed account holding the generation's
      // keys (the state key, its token, and for a manager the admin seed) until a rekey: owed
      // whenever the admins' own set index says it holds a wrap of the generation in force,
      // whatever the entry's flags say (the leaver writes those).
      // MUTATION: the duty read from `clear.endsSelf` — a leave written without the flag keeps
      //   the state key and a live token until some other rekey.
      const departed = w.report.departures.filter(d => d.rev === rev).map(d => d.userId);
      if (departed.some(id => this.holdsWrap(w, id))) {
        w.report.rekeyOwed.push({ cause: "leave", afterRev: rev, setGen: w.s.setGen });
      }
    }
  }

  /**
   * Whether `accountId` holds a wrap of the generation in force, as this admin device's set
   * index says: a member row, or an invite row whose invitation has not lapsed. A layer this
   * device does not hold for the generation in force proves nothing, and is read as "holds".
   */
  private holdsWrap(w: Working, accountId: string): boolean {
    // MUTATION: an unreadable layer read as "holds nothing" — an admin device that missed the
    //   layer never rekeys after a departure.
    if (!w.admin || w.admin.setGen !== w.s.setGen) return true;
    const row = w.admin.layer.setIndex.find(r => r.accountId === accountId);
    // MUTATION: owed for every departure — a needless rekey for each leave relayed for a
    //   member the set already left out.
    if (!row) return false;
    return !(row.kind === "invite" && row.lapsed);
  }

  /** The admin layer under `admin_secret[g']`, or its drop when this device is no admin in g'. */
  private openAdminLayer(
    w: Working,
    rev: number,
    clear: GlogClear,
    clearBody: Uint8Array,
    body: GlogBody,
  ): void {
    const s = w.s;
    const gen = s.setGen;
    const keys = gen === null ? null : w.keys.get(gen);
    if (!keys) return;
    if (keys.adminSecret && body.adminLayer) {
      const lk = layerKey(
        keys.adminSecret,
        s.logId,
        ADMIN_LAYER_LABEL,
        rev,
        clear.prevHash,
        clearBody,
      );
      const plain = openLayer(lk, body.adminLayer);
      if (plain) {
        try {
          w.admin = { setGen: gen!, layer: decodeAdminLayer(plain) };
          w.adminDirty = true;
        } catch (err) {
          this.fact(w, rev, "GROUP_ADMIN_LAYER_MALFORMED", (err as Error).message);
        }
      } else {
        this.fact(w, rev, "GROUP_ADMIN_LAYER_UNREADABLE");
      }
    } else if (!keys.adminSecret && w.admin) {
      // No longer an admin in this generation: the layer (bans, the set index) goes.
      w.admin = null;
      w.adminDropped = true;
    }
  }

  /** A prefix holder refuses a false checkpoint; an anchor reader adopts or confirms. */
  private async checkCheckpoint(
    w: Working,
    e: GlogServedEntry,
    hash: Uint8Array,
    clear: GlogClear,
    clearBody: Uint8Array,
    link: SignedGroupStateLinkV4,
    body: GlogBody,
    cp: Checkpoint | null,
    linkValid: boolean,
    ownerSigned: boolean,
    tx: Tx,
  ): Promise<void> {
    void tx;
    void linkValid;
    const rev = e.rev;
    const s = w.s;
    const gen = s.setGen!;
    if (!cp) {
      this.onFalseCheckpoint(w, rev, "absent");
      return;
    }
    const mismatch = this.checkpointMismatch(w, clear, link, cp, false);
    if (s.mode === "anchor") {
      if (mismatch) {
        this.adoptCheckpoint(w, rev, hash, link, cp);
        this.fact(w, rev, "GROUP_ANCHOR_CORRECTED", mismatch);
        w.report.senderKeyRotate = true;
      } else if (this.confirms(w, link, cp)) {
        this.confirm(s);
        this.fact(w, rev, "GROUP_ANCHOR_CONFIRMED");
      }
    } else if (mismatch) {
      this.onFalseCheckpoint(w, rev, mismatch);
    }
    w.tokenMaps.set(gen, cp.tokenMap);
    if (cp.full) {
      this.noteFull(s, rev, !ownerSigned);
      // A full checkpoint that agrees hands this device the publics it held only as hashes
      // (anchored on a light one): what a new admin needs to wrap.
      if (!mismatch) this.fillRecords(w, cp);
    }
    // An admin recomputes the set from its index.
    const keys = w.keys.get(gen);
    if (keys?.adminSecret && !mismatch) {
      const bad = this.setMismatch(w, e, clear, clearBody, link, body);
      if (bad) {
        this.fact(w, rev, "GROUP_SET_MISMATCH", bad);
        w.report.rekeyOwed.push({ cause: "rewrap", afterRev: rev, setGen: w.s.setGen });
      }
    }
  }

  /** This account's record behind a light checkpoint's hash, rebuilt from a member secret it holds. */
  private ownRecordFor(
    w: Working,
    m: Extract<Checkpoint["members"][number], { kind: "light" }>,
  ): StoredMemberKeys["record"] {
    for (const sec of w.secrets) {
      if (sec.kind !== "member") continue;
      const k = glogMemberKeys(sec.secret);
      const candidate = {
        accountId: m.accountId,
        keyCounter: sec.keyCounter,
        wrapPub: { x25519: k.wrapKem.x25519Public, mlkem: k.wrapKem.mlkemPublic },
        boxPub: k.boxX.public,
        tokenBase: k.tokenBase.public,
        rejoin: this.deps.ownRejoinKey?.() ?? null,
        rosterHead: m.rosterHead,
        keysRev: m.keysRev,
      };
      if (eq(memberKeyHash(candidate), m.keyHash) && eq(candidate.boxPub, m.boxPub))
        return candidate;
    }
    return null;
  }

  private fillRecords(w: Working, cp: Checkpoint): void {
    for (const m of cp.members) {
      if (m.kind !== "full") continue;
      const mine = w.members.get(m.record.accountId);
      if (mine && mine.record === null && eq(mine.keyHash, memberKeyHash(m.record))) {
        w.members.set(m.record.accountId, {
          ...storedFromRecord(m.record),
          keysAtMs: m.keysAtMs || null,
        });
        w.membersDirty = true;
      }
    }
  }

  /**
   * A full checkpoint applied: the newest, and, unless the owner key signed it (the server
   * neither refuses nor counts those, `oh.GlogFullCheckpointsPerDay`), one more of the
   * server-clock day (`fullsToday`).
   */
  private noteFull(s: LogState, rev: number, counted: boolean): void {
    const now = this.deps.nowMs();
    const day = utcDay(now);
    s.lastFull = { rev, ms: now };
    s.fullOwed = false;
    if (!counted) return;
    s.fullsToday =
      s.fullsToday?.day === day ? { day, count: s.fullsToday.count + 1 } : { day, count: 1 };
  }

  private onFalseCheckpoint(w: Working, rev: number, detail: string): void {
    const s = w.s;
    this.fact(w, rev, "GROUP_CHECKPOINT_FALSE", detail);
    const keys = s.setGen === null ? null : w.keys.get(s.setGen);
    const today = utcDay(this.deps.nowMs());
    // At most one correcting rekey per log per day.
    if (keys?.adminSecret && s.lastCorrectionDay !== today) {
      s.lastCorrectionDay = today;
      w.report.rekeyOwed.push({ cause: "correction", afterRev: rev, setGen: w.s.setGen });
    }
  }

  /** What a checkpoint says that this device's state does not; null when it agrees. */
  private checkpointMismatch(
    w: Working,
    clear: GlogClear,
    link: SignedGroupStateLinkV4,
    cp: Checkpoint,
    anchoring: boolean,
  ): string | null {
    const s = w.s;
    const head = s.head;
    if (!head) return "no head";
    if (!eq(cp.headHash, head.hash)) return "head";
    if (cp.headLink === null && !eq(groupStateOf(link).hash, cp.headHash)) return "head link";
    const accepted = head.link.members.filter(m => m.status === "ACCEPTED").map(m => m.userId);
    const named = cp.members.map(m => (m.kind === "full" ? m.record.accountId : m.accountId));
    if (accepted.length !== named.length || accepted.some(a => !named.includes(a)))
      return "members";
    if (!anchoring) {
      for (const m of cp.members) {
        const id = m.kind === "full" ? m.record.accountId : m.accountId;
        const mine = w.members.get(id);
        if (!mine) return `keys of ${id} unknown here`;
        if ((mine.keysAtMs ?? 0) !== m.keysAtMs) return `keys time of ${id}`;
        if (m.kind === "full") {
          if (
            mine.record
              ? !sameKeyRecord(mine.record, m.record)
              : !eq(mine.keyHash, memberKeyHash(m.record))
          ) {
            return `keys of ${id}`;
          }
        } else if (
          !eq(mine.keyHash, m.keyHash) ||
          !eq(mine.boxPub, m.boxPub) ||
          mine.keysRev !== m.keysRev ||
          mine.rosterHead.version !== m.rosterHead.version ||
          !eq(mine.rosterHead.hash, m.rosterHead.hash)
        ) {
          return `keys of ${id}`;
        }
      }
      if (s.lastRoot && clear.root === undefined) {
        if (cp.lastRoot.rev !== s.lastRoot.rev || !eq(cp.lastRoot.entryHash, s.lastRoot.hash)) {
          return "last root";
        }
      }
      if (!sameChain(cp.adminChain, s.adminChain) || !sameChain(cp.ownerChain, s.ownerChain)) {
        return "key chains";
      }
      // Exactly the head's invitees, each with the head its invite recorded here.
      const invitees = head.link.members.filter(m => m.status === "INVITED").map(m => m.userId);
      const stated = new Map(cp.invited.map(i => [i.accountId, i.rosterHead]));
      if (stated.size !== invitees.length || invitees.some(id => !stated.has(id))) {
        return "invitees";
      }
      for (const id of invitees) {
        const mine = w.peers?.get(id)?.inviteRosterHead ?? null;
        const theirs = stated.get(id)!;
        if (mine && (mine.version !== theirs.version || !eq(mine.hash, theirs.hash))) {
          return `invite head of ${id}`;
        }
      }
    }
    // The token map names exactly the head's members and invitees, and exactly the set.
    const listed = head.link.members.map(m => m.userId).sort();
    const mapped = cp.tokenMap.map(t => t.accountId).sort();
    if (listed.length !== mapped.length || listed.some((a, i) => a !== mapped[i]))
      return "token map accounts";
    const set = clear.set!.tokens.map(hexOf).sort();
    const tok = cp.tokenMap.map(t => hexOf(t.tokenPub)).sort();
    if (set.length !== tok.length || set.some((t, i) => t !== tok[i])) return "token map tokens";
    return null;
  }

  /**
   * The admin layer indexes the set exactly. Every token is the blinding of the
   * recorded base by the recorded `r_m`, every wrap the derandomised seal of this
   * generation's key to the recorded wrap key under `seed_m`, `owner_wrap` the seal to the
   * owner key chain's `owner_kem` AFTER the entry under `seed_owner`, and `removal_sealed`
   * the seal of the entry's link under the removal nonce the layer records. The set holds
   * exactly those and nothing else. A row whose base this device holds only as a hash
   * (anchored on a light checkpoint) cannot be recomputed: named, not a mismatch.
   */
  private setMismatch(
    w: Working,
    e: GlogServedEntry,
    clear: GlogClear,
    clearBody: Uint8Array,
    link: SignedGroupStateLinkV4,
    body: GlogBody,
  ): string | null {
    const admin = w.admin;
    const set = clear.set!;
    if (!admin || admin.setGen !== set.setGen) return null;
    const keys = w.keys.get(set.setGen);
    if (!keys?.adminSecret) return null;
    const ctx = wrapContextOf(w.s.logId, set.setGen);
    const managers = new Set(
      link.members
        .filter(m => m.status === "ACCEPTED" && (m.role === "OWNER" || m.role === "ADMIN"))
        .map(m => m.userId),
    );
    const listed = new Set(link.members.map(m => m.userId));
    const expTokens: string[] = [];
    const expWraps: string[] = [];
    const unchecked: string[] = [];
    for (const row of admin.layer.setIndex) {
      if (!listed.has(row.accountId)) return `index names ${row.accountId}, the head does not`;
      if (row.kind === "invite" && row.lapsed) continue;
      let base: Uint8Array;
      let wrapPub: { x25519: Uint8Array; mlkem: Uint8Array };
      if (row.kind === "member") {
        const rec = w.members.get(row.accountId)?.record;
        if (!rec) {
          unchecked.push(row.accountId);
          continue;
        }
        if (rec.keyCounter !== row.keyCounter) return `key counter of ${row.accountId}`;
        base = rec.tokenBase;
        wrapPub = rec.wrapPub;
      } else {
        base = row.inviteBasePub;
        wrapPub = row.inviteWrapPub;
      }
      expTokens.push(hexOf(glogTokenPublic(base, w.s.logId, set.setGen, row.rM)));
      expWraps.push(
        hexOf(
          sealToKey({
            label: WRAP_LABEL,
            context: ctx,
            recipient: { form: "hybrid", x25519Public: wrapPub.x25519, mlkemPublic: wrapPub.mlkem },
            plaintext: encodeWrapPlain({
              stateKey: keys.stateKey,
              rM: row.rM,
              adminSecret:
                row.kind === "member" && managers.has(row.accountId) ? keys.adminSecret : null,
            }),
            classBytes: WRAP_CLASS_BYTES,
            seed: row.seedM,
          }),
        ),
      );
    }
    if (unchecked.length) this.fact(w, e.rev, "GROUP_SET_UNCHECKED", unchecked.join(","));
    const sameSet = (want: string[], got: Uint8Array[]): boolean => {
      if (unchecked.length) {
        // Only what can be recomputed is held to the set; the rest is named above.
        const g = new Set(got.map(hexOf));
        return want.every(t => g.has(t)) && got.length === want.length + unchecked.length;
      }
      const a = [...want].sort();
      const b = got.map(hexOf).sort();
      return a.length === b.length && a.every((t, i) => t === b[i]);
    };
    if (!sameSet(expTokens, set.tokens)) return "tokens";
    if (!sameSet(expWraps, set.wraps)) return "wraps";
    // owner_wrap, to the owner key chain AFTER the entry (applyKeyChains ran already).
    if (w.s.ownerKemPub && admin.layer.seedOwner.length) {
      const ow = sealToKey({
        label: OWNER_WRAP_LABEL,
        context: ctx,
        recipient: {
          form: "hybrid",
          x25519Public: w.s.ownerKemPub.x25519,
          mlkemPublic: w.s.ownerKemPub.mlkem,
        },
        plaintext: encodeOwnerWrapPlain(keys.stateKey, keys.adminSecret),
        classBytes: WRAP_CLASS_BYTES,
        seed: admin.layer.seedOwner,
      });
      if (!eq(ow, set.ownerWrap)) return "owner_wrap";
    } else if (set.ownerWrap.length) {
      return "owner_wrap without a seed";
    }
    // removal_sealed, under the generation before (the removed member's).
    if (e.removalSealed) {
      const old = w.keys.get(set.setGen - 1)?.stateKey;
      if (!admin.layer.removalNonce.length) return "removal_sealed without a nonce";
      if (old) {
        const again = sealRemoval(
          old,
          w.s.logId,
          e.rev,
          e.prevHash,
          clearBody,
          body.link,
          admin.layer.removalNonce,
        );
        if (!eq(again, e.removalSealed)) return "removal_sealed";
      }
    }
    return null;
  }

  /** The confirmation rule: a listed admin (or the owner), no `anchored_on`, not the base's chain. */
  private confirms(w: Working, link: SignedGroupStateLinkV4, cp: Checkpoint): boolean {
    const s = w.s;
    if (!s.anchor || !s.lastRoot || cp.anchoredOn !== null) return false;
    const author = link.authorUserId;
    if (author === s.anchor.author || s.anchor.chain.includes(author)) return false;
    const key = s.head?.link.members.find(m => m.userId === author)?.accountPublicKey;
    if (!key) return false;
    return s.lastRoot.admins.some(a => constantTimeEqual(a, key));
  }

  private confirm(s: LogState): void {
    s.mode = "prefix";
    s.anchor = null;
  }

  /** A checkpoint's state as this device's base: the head, the members' keys, the base mark. */
  private adoptCheckpoint(
    w: Working,
    rev: number,
    hash: Uint8Array,
    link: SignedGroupStateLinkV4,
    cp: Checkpoint,
  ): void {
    const s = w.s;
    const headLink = cp.headLink ? decodeSignedGroupStateLinkV4(cp.headLink) : link;
    s.head = groupStateOf(headLink);
    s.headLink = headLink;
    this.adoptCheckpointMembers(w, cp);
    s.mode = "anchor";
    s.anchor = {
      rev,
      hash,
      author: link.authorUserId,
      chain: cp.anchoredOn ? [...cp.anchoredOn.chainAuthors] : [],
    };
    s.adminChain = cp.adminChain;
    s.ownerChain = cp.ownerChain;
  }

  private adoptCheckpointMembers(w: Working, cp: Checkpoint): void {
    const next = new Map<string, StoredMemberKeys>();
    for (const m of cp.members) {
      if (m.kind === "full")
        next.set(m.record.accountId, {
          ...storedFromRecord(m.record),
          keysAtMs: m.keysAtMs || null,
        });
      else {
        const mine = w.members.get(m.accountId);
        // The record this device holds answers for the hash, `box_pub` included: a light member
        // whose `box_pub` disagrees with it is not the same keys (a false checkpoint).
        const same = mine && eq(mine.keyHash, m.keyHash) && eq(mine.boxPub, m.boxPub) ? mine : null;
        // This account's own keys it can always recompute from its own secrets.
        const own = !same && m.accountId === this.deps.selfUserId ? this.ownRecordFor(w, m) : null;
        next.set(m.accountId, {
          accountId: m.accountId,
          keyCounter: same?.keyCounter ?? own?.keyCounter ?? null,
          record: same?.record ?? own ?? null,
          keyHash: m.keyHash,
          boxPub: m.boxPub,
          rosterHead: m.rosterHead,
          keysRev: m.keysRev,
          keysAtMs: m.keysAtMs || null,
        });
      }
    }
    w.members = next;
    w.membersDirty = true;
    // The invitees' attested heads, so this base can judge their accepts.
    for (const i of cp.invited) {
      if (!w.peers) w.peers = new Map();
      const p = w.peers.get(i.accountId) ?? emptyPeer(i.accountId);
      p.inviteRosterHead = i.rosterHead;
      w.peers.set(i.accountId, p);
      w.peersDirty.add(i.accountId);
    }
  }

  /**
   * Anchoring on a checkpoint: the head it states, signed under the key it states
   * for its author; the admins list against the last root's commitment, the root chain
   * served whole. Returns false when this checkpoint cannot be a base.
   */
  private async anchorOn(
    w: Working,
    rev: number,
    hash: Uint8Array,
    clear: GlogClear,
    link: SignedGroupStateLinkV4,
    cp: Checkpoint,
    ownerOk: boolean,
    tx: Tx,
  ): Promise<boolean> {
    const s = w.s;
    const headLink = cp.headLink ? decodeSignedGroupStateLinkV4(cp.headLink) : link;
    if (!eq(groupStateOf(headLink).hash, cp.headHash)) {
      this.fact(w, rev, "GROUP_CHECKPOINT_FALSE", "head hash");
      return false;
    }
    const author = headLink.members.find(m => m.userId === headLink.authorUserId);
    const authorKey =
      author?.accountPublicKey ??
      // A departure states members without its author: the entry's own link lists it.
      link.members.find(m => m.userId === headLink.authorUserId)?.accountPublicKey;
    if (!authorKey || !verifyGroupStateLinkV4Signature(headLink, authorKey)) {
      this.fact(w, rev, "GROUP_CHECKPOINT_FALSE", "head signature");
      return false;
    }
    if (rev === 0) {
      // Genesis: a prefix holder from the root, judged as the first link.
      const v = verifyGroupLinkExtension(null, link, {
        ctx: this.ruleCtx(),
        self: { userId: this.deps.selfUserId, accountPublicKey: this.deps.selfAccountPublicKey },
      });
      if (v.kind !== "verified") {
        this.fact(w, rev, "GROUP_GENESIS_INVALID", v.kind);
        return false;
      }
    }
    const rootCheck = this.rootFor(w, rev, hash, clear, cp, ownerOk);
    if (!rootCheck.ok) {
      this.fact(w, rev, rootCheck.code, rootCheck.detail);
      if (rootCheck.code === "GROUP_ROOT_CHAIN_BROKEN")
        throw new Stop("GROUP_ROOT_CHAIN_BROKEN", rootCheck.detail);
      return false;
    }
    s.head = groupStateOf(headLink);
    s.headLink = headLink;
    // Every account the anchored head lists was invited at or before this entry, and this device
    // applies none of those invites: their floors are known only as this bound. Without it a
    // co-invitee of this device's own invitation has no floor here, and the first message sent
    // before it accepted is owed to nobody (`readdressOwed`).
    // MUTATION: not laid — a co-invitee never receives what this device said before it accepted.
    for (const m of headLink.members) {
      if (m.userId === this.deps.selfUserId) continue;
      await this.touchPeer(
        w,
        m.userId,
        p => {
          if (p.inviteRev === null && p.inviteRevAtMost === null) p.inviteRevAtMost = rev;
        },
        tx,
      );
    }
    this.adoptCheckpointMembers(w, cp);
    w.tokenMaps.set(s.setGen!, cp.tokenMap);
    if (cp.full) this.noteFull(s, rev, !ownerOk);
    s.adminChain = cp.adminChain.length ? cp.adminChain : s.adminChain;
    s.ownerChain = cp.ownerChain.length ? cp.ownerChain : s.ownerChain;
    if (rev === 0 || (clear.root && ownerOk)) {
      // Genesis or a root entry: nothing to confirm.
      s.mode = "prefix";
      s.anchor = null;
      if (clear.root && ownerOk) this.onRoot(w, rev, hash, clear, cp);
    } else {
      s.mode = "anchor";
      s.anchor = {
        rev,
        hash,
        author: link.authorUserId,
        chain: cp.anchoredOn ? [...cp.anchoredOn.chainAuthors] : [],
      };
    }
    if (s.status === "GROUP_REKEY_MISSED" || s.status === "GROUP_EVICTED_INVALID") s.status = null;
    // Anchored on a head that holds whatever it could not read before: nothing missed now. A
    // member it no longer lists left at an entry this device could not read: dated no later than
    // the moment this device first knew someone had (`persist`), never the re-wrap.
    // MUTATION: not carried to the projection — the removed member is dated at the re-wrap, and
    //   every message it sent while this device waited is read.
    w.missedSinceMs = s.unreadDepartureMs;
    // MUTATION: not cleared — every listed sender waits for good after one missed departure.
    s.unreadDepartureMs = null;
    this.fact(w, rev, s.mode === "anchor" ? "GROUP_ANCHORED" : "GROUP_FOLLOWED_FROM_ROOT");
    return true;
  }

  /** The admins list a checkpoint names, against its root entry. */
  private rootFor(
    w: Working,
    rev: number,
    hash: Uint8Array,
    clear: GlogClear,
    cp: Checkpoint,
    ownerOk: boolean,
  ): { ok: true } | { ok: false; code: string; detail: string } {
    void hash;
    // The entry is itself a root entry: its own commitment.
    if (clear.root && ownerOk) {
      return eq(adminsCommit(cp.lastRoot.adminsNonce, cp.lastRoot.admins), clear.root.adminsCommit)
        ? { ok: true }
        : { ok: false, code: "GROUP_CHECKPOINT_FALSE", detail: "admins commit" };
    }
    const roots = this.verifiedRoots(w);
    if (!roots.ok) return { ok: false, code: "GROUP_ROOT_CHAIN_BROKEN", detail: roots.detail };
    const below = roots.roots.filter(r => r.rev < rev);
    const newest = below[below.length - 1];
    if (!newest) return { ok: false, code: "GROUP_ROOT_CHAIN_BROKEN", detail: "no root below" };
    if (cp.lastRoot.rev !== newest.rev || !eq(cp.lastRoot.entryHash, newest.entryHash)) {
      return { ok: false, code: "GROUP_CHECKPOINT_FALSE", detail: "names another root" };
    }
    if (!eq(adminsCommit(cp.lastRoot.adminsNonce, cp.lastRoot.admins), newest.adminsCommit)) {
      return { ok: false, code: "GROUP_CHECKPOINT_FALSE", detail: "admins commit" };
    }
    w.s.lastRoot = {
      rev: newest.rev,
      hash: newest.entryHash,
      rootSeq: newest.rootSeq,
      admins: cp.lastRoot.admins,
      nonce: cp.lastRoot.adminsNonce,
    };
    return { ok: true };
  }

  /** The kept root entries, chained from genesis under the owner key chain. */
  private verifiedRoots(w: Working):
    | {
        ok: true;
        roots: Array<{
          rev: number;
          entryHash: Uint8Array;
          rootSeq: number;
          adminsCommit: Uint8Array;
        }>;
      }
    | { ok: false; detail: string } {
    const kept = w.kept;
    if (!kept) return { ok: false, detail: "no kept clears served" };
    const s = w.s;
    let ownerKey: Uint8Array | null = null;
    let prevRootHash: Uint8Array | null = null;
    let seq = -1;
    const roots: Array<{
      rev: number;
      entryHash: Uint8Array;
      rootSeq: number;
      adminsCommit: Uint8Array;
    }> = [];
    for (const k of [...kept].sort((a, b) => a.rev - b.rev)) {
      const h = entryHashFromHashes(
        s.logId,
        k.rev,
        k.prevHash,
        k.clear,
        k.sealedHash,
        k.removalHash,
      );
      if (!this.receiptValid(s.logId, k.rev, h, k.receipt))
        return { ok: false, detail: `receipt at ${k.rev}` };
      let wire: GlogClearWire;
      let c: GlogClear;
      try {
        wire = decodeClearWire(k.clear);
        c = decodeClearBody(wire.body);
      } catch {
        return { ok: false, detail: `clear at ${k.rev}` };
      }
      const signer = k.rev === 0 ? (c.owner?.ownerPubNext ?? null) : ownerKey;
      const ownerSigned =
        !!wire.sigOwner &&
        !!signer &&
        verifyEd25519Strict(wire.sigOwner, ownerSigMessage(wire.body), signer);
      if (c.root) {
        if (!ownerSigned) return { ok: false, detail: `root at ${k.rev} not owner-signed` };
        if (c.root.rootSeq !== seq + 1) return { ok: false, detail: `root_seq at ${k.rev}` };
        if (seq >= 0 && !eq(c.root.prevRootHash, prevRootHash))
          return { ok: false, detail: `prev_root_hash at ${k.rev}` };
        if (seq < 0 && !eq(c.root.prevRootHash, ZERO_HASH))
          return { ok: false, detail: "genesis prev_root_hash" };
        seq = c.root.rootSeq;
        prevRootHash = h;
        roots.push({ rev: k.rev, entryHash: h, rootSeq: seq, adminsCommit: c.root.adminsCommit });
      }
      if (c.owner) {
        if (k.rev !== 0 && !ownerSigned) return { ok: false, detail: `owner change at ${k.rev}` };
        ownerKey = c.owner.ownerPubNext;
      }
    }
    if (roots.length === 0) return { ok: false, detail: "no genesis" };
    return { ok: true, roots };
  }

  /** A root entry applied by a prefix holder or anchor reader: the newest root. */
  private onRoot(
    w: Working,
    rev: number,
    hash: Uint8Array,
    clear: GlogClear,
    cp: Checkpoint,
  ): void {
    const s = w.s;
    const root = clear.root!;
    if (rev !== 0 && s.lastRoot) {
      if (root.rootSeq !== s.lastRoot.rootSeq + 1 || !eq(root.prevRootHash, s.lastRoot.hash)) {
        this.fact(w, rev, "GROUP_ROOT_CHAIN_BROKEN", "root does not follow");
      }
    }
    if (!eq(adminsCommit(cp.lastRoot.adminsNonce, cp.lastRoot.admins), root.adminsCommit)) {
      this.fact(w, rev, "GROUP_ROOT_ADMINS_MISMATCH");
    }
    s.lastRoot = {
      rev,
      hash,
      rootSeq: root.rootSeq,
      admins: cp.lastRoot.admins,
      nonce: cp.lastRoot.adminsNonce,
    };
    if (s.mode === "anchor" && s.anchor && rev >= s.anchor.rev) this.confirm(s);
  }

  /** The admin and owner key chains as genesis and the kept clears state them, up to `belowRev`. */
  private chainsFromKept(
    logId: Uint8Array,
    kept: ReadonlyArray<GlogKeptClear>,
    belowRev: number,
  ):
    | {
        ok: true;
        adminGen: number;
        adminPub: Uint8Array;
        ownerGen: number;
        ownerPub: Uint8Array;
        ownerKem: LogState["ownerKemPub"];
        adminChain: LogState["adminChain"];
        ownerChain: LogState["ownerChain"];
        lastRoot: LogState["lastRoot"];
      }
    | { ok: false; reason: string } {
    let adminPub: Uint8Array | null = null;
    let ownerPub: Uint8Array | null = null;
    let adminGen = 0;
    let ownerGen = 0;
    let ownerKem: LogState["ownerKemPub"] = null;
    const adminChain: LogState["adminChain"] = [];
    const ownerChain: LogState["ownerChain"] = [];
    let lastRoot: LogState["lastRoot"] = null;
    for (const k of [...kept].sort((a, b) => a.rev - b.rev)) {
      if (k.rev >= belowRev) break;
      const h = entryHashFromHashes(logId, k.rev, k.prevHash, k.clear, k.sealedHash, k.removalHash);
      if (!this.receiptValid(logId, k.rev, h, k.receipt))
        return { ok: false, reason: `GLOG_RECEIPT_INVALID at ${k.rev}` };
      let wire: GlogClearWire;
      let c: GlogClear;
      try {
        wire = decodeClearWire(k.clear);
        c = decodeClearBody(wire.body);
      } catch {
        return { ok: false, reason: `GROUP_LOG_MALFORMED at ${k.rev}` };
      }
      const aKey: Uint8Array | null = k.rev === 0 ? (c.admin?.adminPubNext ?? null) : adminPub;
      const oKey: Uint8Array | null = k.rev === 0 ? (c.owner?.ownerPubNext ?? null) : ownerPub;
      const aOk =
        !!wire.sigAdmin &&
        !!aKey &&
        verifyEd25519Strict(wire.sigAdmin, adminSigMessage(wire.body), aKey);
      const oOk =
        !!wire.sigOwner &&
        !!oKey &&
        verifyEd25519Strict(wire.sigOwner, ownerSigMessage(wire.body), oKey);
      if (c.admin) {
        if (!(aOk || oOk)) return { ok: false, reason: `GROUP_LOG_FORGED admin key at ${k.rev}` };
        adminPub = c.admin.adminPubNext;
        adminGen = c.admin.adminGen;
        adminChain.push({ gen: adminGen, pub: adminPub, rev: k.rev });
      }
      if (c.owner) {
        if (!oOk) return { ok: false, reason: `GROUP_LOG_FORGED owner key at ${k.rev}` };
        ownerPub = c.owner.ownerPubNext;
        ownerGen = c.owner.ownerGen;
        ownerKem = c.owner.ownerKemNext;
        ownerChain.push({ gen: ownerGen, pub: ownerPub, rev: k.rev });
      }
      if (c.root && oOk)
        lastRoot = { rev: k.rev, hash: h, rootSeq: c.root.rootSeq, admins: [], nonce: null };
    }
    if (!adminPub || !ownerPub) return { ok: false, reason: "GROUP_LOG_MALFORMED no genesis" };
    return {
      ok: true,
      adminGen,
      adminPub,
      ownerGen,
      ownerPub,
      ownerKem,
      adminChain,
      ownerChain,
      lastRoot,
    };
  }

  private async recordEntry(
    w: Working,
    e: GlogServedEntry,
    hash: Uint8Array,
    clear: GlogClear,
    verdict: EntryVerdict,
    reason: string | null,
    body: GlogBody | null,
    link: SignedGroupStateLinkV4 | null,
    tx: Tx,
  ): Promise<void> {
    // A device that waits to be wrapped again reads only the clear half of what it records
    // unread: a removal copy, a self-ending leave or a restate says someone may have left.
    // MUTATION: not marked — a member removed while this device was left out is read on its
    //   old head until the device is wrapped again.
    if (
      verdict === "unread" &&
      w.s.mode === "awaiting" &&
      (e.removalSealed !== null || clear.endsSelf || clear.restate)
    ) {
      // The FIRST such moment: what this device could first know of a departure it cannot read.
      w.s.unreadDepartureMs ??= this.deps.nowMs();
    }
    await this.deps.store.putEntry(
      w.s.conversationId,
      {
        rev: e.rev,
        entryHash: hash,
        verdict,
        reason: verdict === "applied" ? null : (reason ?? "UNKNOWN"),
        authorUserId: link?.authorUserId ?? null,
        intentId: body?.intentId || null,
        linkKind: link?.kind ?? null,
        hasSet: !!clear.set,
        receipt: e.receipt,
      },
      tx,
    );
    if (body?.intentId) {
      w.report.intents.push({
        intentId: body.intentId,
        rev: e.rev,
        verdict,
        reason: verdict === "applied" ? null : reason,
      });
    }
    // The membership hash in force from this rev.
    const head = w.s.head;
    if (head) {
      const accepted = head.link.members.filter(m => m.status === "ACCEPTED");
      const h = membershipHash(w.s.logId, accepted);
      if (!eq(h, w.lastMembershipHash)) {
        await this.deps.store.putMembershipHash(
          w.s.conversationId,
          e.rev,
          h,
          tx,
          accepted.map(m => m.userId),
        );
        w.lastMembershipHash = h;
      }
    }
  }

  private async persist(w: Working, tx: Tx): Promise<void> {
    const s = w.s;
    const conv = s.conversationId;
    for (const k of w.newKeys.values()) await this.deps.store.putGenKeys(conv, k, tx);
    if (s.setGen !== null) await this.deps.store.pruneGenKeys(conv, s.setGen - 1, tx);
    for (const [gen, map] of w.tokenMaps) await this.deps.store.putTokenMap(conv, gen, map, tx);
    if (w.membersDirty) await this.deps.store.replaceMemberKeys(conv, w.members, tx);
    if (w.adminDropped) {
      await this.deps.store.dropAdminLayer(conv, tx);
      await projectBans(conv, null, tx);
    }
    if (w.adminDirty && w.admin) {
      await this.deps.store.putAdminLayer(conv, w.admin.setGen, w.admin.layer, tx);
      await projectBans(conv, w.admin.layer.bans, tx);
    }
    if (w.peers) {
      for (const id of w.peersDirty) {
        const p = w.peers.get(id);
        if (p) await this.deps.store.putPeer(conv, p, tx);
      }
    }
    // Forward secrecy: once a rekey wraps this account under `ms[k]`, the secrets
    // before it go. Drawn secrets above the recorded counter stay (a draw in flight).
    const cur = s.setGen === null ? null : w.keys.get(s.setGen);
    if (cur?.tokenBase === "member" && cur.keyCounter !== null) {
      await this.deps.store.pruneMemberSecrets(conv, cur.keyCounter, tx);
    }
    for (const f of w.report.facts)
      await this.deps.store.putFact(conv, f.rev, f.code, f.detail ?? null, tx);
    await this.deps.store.save(s, tx);

    const before = w.pageStartHead;
    const after = s.head;
    const headMoved = after !== null && (!before || !eq(before.hash, after.hash));
    if (w.report.entriesApplied > 0 && !headMoved) {
      // MUTATION: not emitted — a key bound at a tail rev an invalid entry reached waits out
      //   the ten-minute round.
      tx.emit(GROUP_LOG_TAIL_MOVED, { conversationId: conv });
    }
    if (after && headMoved) {
      const facts = await projectPrivateGroupHead(
        conv,
        after.link,
        before?.link ?? null,
        this.deps.selfUserId,
        tx,
        // Each departure dated by the link that took the member out, as this device applied it:
        // never by the page's last head (a rename after a removal is not the removal).
        // MUTATION: an empty map — every member who left in the page is dated by its last link.
        {
          atMs: new Map(w.report.departures.map(d => [d.userId, d.atMs])),
          formerMembers: new Map(
            w.report.departures.flatMap(d => (d.memberRole ? [[d.userId, d.memberRole]] : [])),
          ),
          nowMs: this.deps.nowMs(),
          missedSinceMs: w.missedSinceMs,
        },
      );
      await projectRooms(after.link, this.deps.selfUserId, tx);
      await eraseForLog(
        conv,
        after.link,
        before?.link ?? null,
        this.deps.selfUserId,
        w.report.deleted ? "deleted" : w.report.selfRemoved ? "removed" : null,
        tx,
      );
      w.report.headMoved = true;
      w.report.addedUserIds = facts.addedUserIds;
      w.report.removedUserIds = facts.removedUserIds;
      tx.emit(GROUP_LOG_HEAD_MOVED, { conversationId: conv });
    } else if (after && (w.report.deleted || w.report.selfRemoved)) {
      // A delete by the owner key alone (`clear.final`) moves no head: erased all the same.
      await eraseForLog(
        conv,
        after.link,
        after.link,
        this.deps.selfUserId,
        w.report.deleted ? "deleted" : "removed",
        tx,
      );
    }
    // A departure, a co-member's revoked device, a correction or a restate makes this
    // device's own chains in the group and its rooms rotate at their next send. Marked HERE, in
    // the page's own transaction: a mark queued after the commit is lost to a crash between
    // the two, and the next send seals under a key the departed may hold. A group this page
    // erases from the device owes no rotation.
    if (w.report.senderKeyRotate && !w.report.deleted && !w.report.selfRemoved) {
      await markGroupSenderKeysForRotation(
        tx,
        this.deps.senderKeys,
        conv,
        SENDER_KEY_ROTATION_REASON,
        this.deps.nowMs(),
      );
    }
    // State the page leaves for the screens' reads of the log itself.
    tx.emit(`group_log_changed:${conv}`);
  }
}

function wrapContextOf(logId: Uint8Array, setGen: number): Uint8Array {
  const c = new Uint8Array(40);
  c.set(logId, 0);
  c.set(u64be(setGen), 32);
  return c;
}

function emptyState(conversationId: string, logId: Uint8Array, mode: LogState["mode"]): LogState {
  return {
    conversationId,
    logId,
    tailRev: null,
    tailHash: null,
    setGen: null,
    adminGen: null,
    adminPub: null,
    ownerGen: null,
    ownerPub: null,
    ownerKemPub: null,
    head: null,
    headLink: null,
    mode,
    anchor: null,
    lastRoot: null,
    lastFull: null,
    fullsToday: null,
    fullOwed: false,
    adminChain: [],
    ownerChain: [],
    state: "live",
    status: null,
    statusRev: null,
    lastCorrectionDay: null,
    adminStaleRev: null,
    unreadDepartureMs: null,
    ownerRotationFrom: null,
  };
}

function sameChain(
  a: ReadonlyArray<{ gen: number; pub: Uint8Array; rev: number }>,
  b: typeof a,
): boolean {
  return (
    a.length === b.length &&
    a.every(
      (l, i) => l.gen === b[i].gen && l.rev === b[i].rev && constantTimeEqual(l.pub, b[i].pub),
    )
  );
}

function diffDetail(before: GroupState | null, after: GroupState | null): string {
  const b = new Set((before?.link.members ?? []).map(m => m.userId));
  const a = new Set((after?.link.members ?? []).map(m => m.userId));
  const added = [...a].filter(x => !b.has(x));
  const removed = [...b].filter(x => !a.has(x));
  return JSON.stringify({ added, removed });
}

export type { GroupStateLinkV4Fields };

/**
 * An entry this device opened names another conversation than the one a provisional
 * follow (a re-announce) put the log under. Thrown out of the page's transaction (rolled back);
 * `GroupLogReader.catchUp` re-keys the log to `proven` and reads again.
 */
export class ProvisionalGroupContradicted extends Error {
  constructor(
    readonly held: string,
    readonly proven: string,
  ) {
    super("GROUP_LOG_PROVISIONAL_CONTRADICTED");
    this.name = "ProvisionalGroupContradicted";
  }
}

/**
 * A `glog.notice` held while the group log is not attached (`GroupLogControlInbox`), in a run
 * whose attach follows: its receipt is noted now, in the deposit's transaction, so the group is
 * known to be behind from this moment (a listed sender's message waits for the log's read, which
 * the attach makes first). Local only, and only a receipt the namespace's pinned keys signed,
 * above the applied tail, for a live log this device follows, at a rev it holds no receipt for.
 * Everything else is left to the attach, where the held control is judged whole (`noteReceipt`:
 * an equivocation freezes the log).
 * MUTATION: not noted — until the attach, the group is not known to be behind.
 */
export async function noteHeldNoticeReceipt(
  deps: {
    store: Pick<GroupLogStore, "conversationOfLog" | "load" | "heldReceipt" | "putHeldReceipt">;
    receiptKeys: () => Uint8Array[];
  },
  c: { logId: Uint8Array; rev: number; entryHash: Uint8Array; receipt: Uint8Array },
  tx: Tx,
): Promise<boolean> {
  const conv = await deps.store.conversationOfLog(c.logId, tx);
  if (!conv) return false;
  const s = await deps.store.load(conv, tx);
  if (!s || s.state !== "live") return false;
  if (s.tailRev !== null && c.rev <= s.tailRev) return false;
  const msg = receiptMessage(s.logId, c.rev, c.entryHash);
  if (!deps.receiptKeys().some(k => verifyEd25519Strict(c.receipt, msg, k))) return false;
  if (await deps.store.heldReceipt(conv, c.rev, tx)) return false;
  await deps.store.putHeldReceipt(conv, c.rev, c.entryHash, c.receipt, tx);
  return true;
}
