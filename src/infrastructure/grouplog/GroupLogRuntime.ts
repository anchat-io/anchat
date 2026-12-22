/**
 * What a device does around a private group's log: the duties an applied page leaves, the
 * controls that arrive, the daily read, and the member's ways back. The ONE place those are
 * turned into queued work.
 *
 * - A page's report (after its commit): the rekeys an admin owes (one per cause and set
 *   generation; the device that goes first at once — the inviter of an accept's joiner —
 *   every other admin U(1, 5 min) behind, dropped when one landed), the removal cut and
 *   its notice, the re-hand after a co-member's revocation, the reach pass (the
 *   slot after a new generation, the boxes after a join), the secret a sibling holds, the re-listed members of a restate, the watch of a group this account left,
 *   and the owner offer an admin owes (`offerIfOwed`: nobody taps for it).
 * - An own entry's receipt: `glog.notice` to every member, at once.
 * - The controls (`control.ts`), in the deposit's transaction; network work after its commit.
 *   `glog.slot` runs the reach pass.
 * - The reach pass on facts (`reachNow`, one per group at a time), and a send's trust ask for a
 *   co-member this device holds no door from (`trustThroughLog`).
 * - The daily read: the log, the slots and boxes, due draws, the invitations owed.
 * - Invitations: once an invite entry of this device lands, each invitee is sent
 *   `glog.invite` through its 1:1 door (at once), with the invite secret and this
 *   device's door for it; an invitation that arrives is kept (`group_log_invitations_in`) and
 *   its log is started after the deposit's commit (`followInvitation`): read from the invite's
 *   entry as an anchor reader, checked against the invitation, the erase of an earlier
 *   membership lifted.
 */

import { HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { REOPEN_JOBS, armReopenJob } from "@/infrastructure/db/historyReopenWork";
import { ed25519PublicKey, ed25519Sign, randomBytes, sha256 } from "@/data/crypto/core";
import {
  concat,
  constantTimeEqual,
  fromBase64,
  stringToBytes,
  toBase64,
} from "@/data/crypto/utils/encoding";
import { verifyEd25519Strict } from "@/data/crypto/v2/ed25519Strict";
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import { generateUUID } from "@/shared/uuid";
import { hexOf } from "@/data/crypto/v2/glogWire";
import type { AccountIdentityKeyPair } from "@/data/crypto/v2/accountIdentity";
import {
  AccountIdentityLockedError,
  type AccountSigner,
} from "@/data/crypto/v2/accountIdentityStore";
import {
  decodeDeviceProof,
  decodeRejoinRequest,
  encodeDeviceProof,
  encodeRejoinRequest,
  signRejoinRequest,
  verifyRejoinRequestSignature,
} from "@/data/crypto/v2/glogMember";
import {
  keysClaimDeviceMessage,
  signKeysClaim,
  verifyKeysClaimSignature,
} from "@/data/crypto/v2/glogState";
import type { GroupLogApplier, GroupLogApplyReport } from "./GroupLogApplier";
import { recordFromSecret } from "./GroupLogBuilder";
import type { GroupLogMemberKeys } from "./GroupLogMemberKeys";
import type { GroupLogReach, ReachReport } from "./GroupLogReach";
import type { GroupLogReader } from "./GroupLogReader";
import {
  adminRotationOwed,
  FREEZING_STATUSES,
  provisionalKeyOf,
  type GroupLogFreshReader,
  type GroupLogStore,
  type InvitationIn,
} from "./GroupLogStore";
import {
  enqueueGroupLogChange,
  GROUP_LOG_APPEND_OP,
  type GroupLogOutboxPort,
} from "./GroupLogWriter";
import { liftCarriedOutWipes } from "@/data/repositories/conversationWipes";
import { refuseJobsToFormerMember } from "@/data/repositories/DepositJobRepository";
import type { AfterCommit } from "@/infrastructure/delivery/deliveryPorts";
import type { OwnSeal } from "@/infrastructure/delivery/interfaces";
import { GROUP_INVITATION_LAID_IN } from "@/infrastructure/delivery/openedTeller";
import { RpcError } from "@/infrastructure/sync/types";
import {
  GlogGoneError,
  GlogRateLimitedError,
  GlogTransportError,
  GlogUnknownError,
  type GlogTokenSource,
  type GroupLogTransport,
} from "./transport";
import { GLOG_RATE_LIMIT_WAIT_CAP_MS } from "./rateLimit";
import {
  groupLogControlFields,
  readGroupLogControl,
  type RecoveryAnnounce,
  OWNER_ROOTS_MAX,
  type GroupLogControl,
  type GroupLogControlHandler,
  type GroupSecret,
  GROUP_SECRETS_MAX,
} from "./control";
import { ownerPubOfRoot } from "./GroupLogMemberKeys";
import { ownerRootAmong } from "./ownerKeys";
import { RECOVERY_ANNOUNCE_WINDOW_MS } from "@/data/repositories/recoveryAnnounces";
import { drawOwnerRoot, recoveryAnnounceMessage } from "@/data/crypto/v2/glogMember";
import type { GroupLogIntent } from "./GroupLogBuilder";
import type {
  DeviceSigner,
  GroupPeerPort,
  KeysClaimRosterVerifier,
  OwnRosterSource,
  RejoinKeySource,
} from "./ports";
import { rejoinForClaim } from "./ports";

/**
 * A notice or an invitation goes at once (no delay on
 * requests and messages; it was U(0, 10 min), then U(0, 1 min)).
 */
export const NOTICE_JITTER_MAX_MS = 0;
/** An admin that did not write the cause waits U(1, 5 min) and drops its rekey if one landed. */
export const REKEY_WAIT_MIN_MS = 60_000;
export const REKEY_WAIT_MAX_MS = 5 * 60_000;
/** A removed group is watched for a restate this long. */
export const WATCH_MS = 30 * 86_400_000;
/**
 * The box race: a co-member's copy waits for a door and the reach found none — the
 * co-member may not have put the box that replaces a revoked one yet, and it cannot wake this
 * device (it holds no door to it). The group's reach is run again after each of these waits,
 * then left to the normal triggers (its wake, a notice, the daily read, the boot).
 */
export const AWAITING_DOOR_FOLLOW_UP_MS: readonly number[] = [5_000, 20_000, 60_000];
/**
 * A sibling's member secret (`group.secret`) whose follow failed for a reason that says nothing
 * about the group (offline, a timeout, the gateway starting): followed again after each of these
 * waits, on the stack's lifetime timers. The secret is kept by conversation past the series, so
 * a key that asks for the group's state (`readForKey`) starts the follow again (a linked phone's follow was lost with its first failure, and the key that came next
 * found no log to read).
 */
export const SIBLING_FOLLOW_RETRY_MS: readonly number[] = [10_000, 60_000, 5 * 60_000, 30 * 60_000];
/**
 * A group's read or reach rate-limited with no wait named by the server (`retryAfterMs` null):
 * run again after the longest wait one call sits through (`GLOG_RATE_LIMIT_WAIT_CAP_MS`). The
 * server named nothing, so the client's own bound on a wait is the fact the re-run waits for.
 */
export const RATE_LIMIT_UNNAMED_WAIT_MS = GLOG_RATE_LIMIT_WAIT_CAP_MS;
/**
 * The shortest re-run of a rate-limited group's work. A limit is handed back only once the call's
 * own in-place waits are spent (`honouringRetryAfter` already sat through the sub-second ones), so
 * a server that keeps naming a few milliseconds would otherwise pace a near-hot loop of refused
 * calls against the same shared bucket; one second keeps every re-run well apart.
 */
export const RATE_LIMIT_MIN_WAIT_MS = 1_000;
/**
 * The longest re-run wait: a day. The longest wait a server names is a function's day budget
 * (`rateLimit.ts`), and a day stays far below what a timer can hold (2^31 - 1 ms, about 24.8
 * days, past which `setTimeout` fires at once).
 */
export const RATE_LIMIT_MAX_WAIT_MS = 86_400_000;
/**
 * A sibling's secret is kept (`group_log_sibling_follows`) until its log is followed;
 * one kept longer than this is dropped by name (`glog.sibling_follow_dropped {why: expired}`).
 */
export const SIBLING_FOLLOW_KEEP_MS = 30 * 86_400_000;

/**
 * The secrets of a kept sibling row (`keepSiblingSecret`), read as the control reads them: 1 to
 * `GROUP_SECRETS_MAX` of `{kind, k, ms}`. Null when they do not read (a row this build did not
 * write: dropped by name, `unsealable`).
 */
function keptSecrets(v: unknown): GroupSecret[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > GROUP_SECRETS_MAX) return null;
  const out: GroupSecret[] = [];
  for (const e of v) {
    if (typeof e !== "object" || e === null) return null;
    const { kind, k, ms } = e as Record<string, unknown>;
    if (kind !== "member" && kind !== "invite") return null;
    if (typeof k !== "number" || !Number.isSafeInteger(k) || k < 0 || typeof ms !== "string") {
      return null;
    }
    out.push({ kind, k, ms: fromBase64(ms) });
  }
  return out;
}

/** A log read again from its start whose oldest kept entries do not verify (`beginAfterLoss`). */
class SecretRereadRefused extends Error {
  constructor(readonly reason: string) {
    super(`GLOG_SECRET_REREAD_REFUSED: ${reason}`);
    this.name = "SecretRereadRefused";
  }
}

export interface GroupLogRuntimeDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> } & GroupLogFreshReader;
  store: GroupLogStore;
  outbox: GroupLogOutboxPort;
  applier: GroupLogApplier;
  reader: GroupLogReader;
  reach: GroupLogReach;
  memberKeys: GroupLogMemberKeys;
  peers: GroupPeerPort;
  /** The log's reads an invitation starts with. */
  transport: Pick<GroupLogTransport, "read">;
  tokens: GlogTokenSource;
  claims: KeysClaimRosterVerifier;
  roster: OwnRosterSource;
  device: DeviceSigner;
  rejoinKey: RejoinKeySource;
  /**
   * The account identity: a rejoin request is signed with its secret, unsealed for the
   * request and zeroed after it. Locked, the request is owed in
   * `group_log_rejoin_owed` (migration 0322), across a restart, and asked at the unlock
   * (`afterUnlock`, `rejoinsOwed`).
   */
  identity: AccountSigner;
  selfUserId: string;
  nowMs: () => number;
  random: () => number;
  /** Work that needs the network, run after the transaction that asked for it commits, named. */
  afterCommit: AfterCommit;
  /**
   * This device's own seal: a sibling's secret is kept under it until its log is
   * followed, never in the clear.
   */
  ownSeal: Pick<OwnSeal, "seal" | "open">;
  /** Members became ACCEPTED: own messages sealed between their invite and accept are owed. */
  readdress: (conversationId: string, joined: string[]) => Promise<void>;
  /**
   * Something new arrived for the way back (a co-member's re-announce): the way back
   * reads its index again (`GroupLogDuties.wayBackNews`). Absent: nothing to tell.
   */
  onWayBackNews?: () => void;
  /**
   * A page moved the log's owner key (a rotation, a transfer to this account, the owner's
   * rejoin), whichever path read it (the writer's own entry, a notice, the daily read): the
   * index owes the entry carrying the root at once (owned groups immediate).
   */
  onOwnerKeyChanged?: (conversationId: string) => Promise<void>;
  /**
   * An invitation kept untold (it arrived ahead of the log this device held) was judged
   * real: the person is told now, by the deposit teller's own post (`OpenedTeller`). Rejects when
   * the post failed; the invitation keeps its debt and the next pass tells it.
   */
  tellInvitation: (conversationId: string, inviterUserId: string) => Promise<void>;
  /**
   * A job of the stack (`lifetime.run`, its failure said by `logStepFailure`): what the runtime
   * starts beside the work that asked for it (a timer's attempt, an own entry's reach) is owned
   * by the stack, so its shutdown waits for it and a stop under it is said as a stop, never run
   * into the closed database.
   */
  run: (label: string, work: () => Promise<unknown>) => void;
  /**
   * Timers: the awaiting-door follow-up's. The stack passes its lifetime's (`lifetime.after`), so a timer dies with the stack even if `stop()` were never reached; tests pass a
   * fake. setTimeout when absent (specs that never fire one).
   */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

/**
 * A sibling's secrets for a group (`group.secret`): every one its control carries — the
 * counter the log records for this account and the one that opened the current generation among
 * them.
 */
export interface SiblingSecret {
  logId: Uint8Array;
  secrets: GroupSecret[];
  ownerRoots: Uint8Array[];
}

/**
 * The row a sibling's secret is kept in until its follow settles (`group_log_sibling_follows`): which sibling sent it, the fields sealed whole, and when.
 */
export interface SiblingFollowKept {
  fromDeviceId: string;
  sealed: string;
  receivedMs: number;
}

/**
 * What a sibling's follow did. `followed`: the log is started and OPENED — a head after its read,
 * so the group is projected. `followed_unopened`: the log is started and
 * read, and none of the secrets handed opened it — no head, no group on this device; said as a
 * warning with what stayed unread (`glog.sibling_follow_unopened`). Two facts, never one word.
 * `settled`: the kept row it was started for is gone or replaced (a run before it followed it, a
 * newer secret took its place, an erase took it): nothing done. `waiting`: an erase of the
 * conversation is owed; the row is kept.
 */
export type SiblingFollowOutcome =
  "followed" | "followed_unopened" | "held" | "dropped" | "waiting" | "settled";

/**
 * How an owed secret want ended (`settleSecretWant`, migration 0327): `opened` the log has a head
 * (no ask); `asked` still unopened, the ask queued in the transaction that took the row;
 * `not_live` / `refused` the log could not be read again (the row taken, said by name); `none`
 * nothing was owed.
 */
export type SecretWantOutcome = "opened" | "asked" | "not_live" | "refused" | "none";

/** A sibling's secret whose log this device follows once its read succeeds (`followSibling`). */
interface SiblingFollow extends SiblingSecret, SiblingFollowKept {
  running: Promise<void> | null;
  timer: unknown;
  attempt: number;
}

/** One attempt of an awaiting-door follow-up series, as scheduled (`scheduleFollowUp`). */
interface FollowUp {
  timer: unknown;
  attempt: number;
}

/** A group's log read to its tail, and the change mark of its last answer (`catchUpMarked`). */
interface MarkedRead {
  reports: GroupLogApplyReport[];
  changeMark: Uint8Array | null;
}

/**
 * One run of `readOnce`: the reads' reports, and how its last read again ended when it failed
 * (after a first read that landed). That read again is the joiners' own read: they get its
 * failure; the runner gets the reports.
 */
interface ReadRun extends MarkedRead {
  againFailed: { err: unknown } | null;
}

/**
 * The version of what a reach pass reads and judges. A kept mark is stored behind it
 * (`lookMark`): a build that changes the pass raises it, and every group is looked at once.
 */
export const REACH_LOOK_VERSION = 1;

/** What a settled look keeps, and a start compares the log read's mark against. */
export function lookMark(mark: Uint8Array): string {
  return `${REACH_LOOK_VERSION}:${hexOf(mark)}`;
}

/** A group's work waiting out the server's rate limit (`waitOutRateLimit`): what runs, and when. */
interface RateLimitWait {
  timer: unknown;
  dueMs: number;
  /** The log is read to its tail (a read was limited). */
  read: boolean;
  /** The reach pass runs (a reach was limited), with the slot written if one asked for it. */
  reach: boolean;
  writeSlot: boolean;
  /** The owed secret want is settled (`settleSecretWant`: a limited `glog.secret_reread`). */
  secretWant: boolean;
}

/** A notice of an own entry owed to a member this device held no door from at the receipt. */
interface OwedNotice {
  rev: number;
  entryHash: Uint8Array;
  receipt: Uint8Array;
}

export { RECOVERY_ANNOUNCE_WINDOW_MS };

/** A sender's re-announces taken here, at most (a co-member shares this many groups). */
export const ANNOUNCES_PER_SENDER = 32;

/**
 * Which account re-announces a group to a member back from a full recovery — exactly
 * one, so the recovered device is told once: among the group's ACCEPTED owner and admins other
 * than the recovered account, the owner first, then the admins by account id (ascending). Its
 * PRIMARY device (the roster head's, the device that keeps the account's periodic duties) sends
 * it; no other device does. Null: no admin is left to ask (the recovered account was the only
 * one), and nobody announces.
 */
export function recoveryAnnouncerOf(
  members: ReadonlyArray<{ userId: string; role: string; status: string }>,
  recovered: string,
): string | null {
  const ranked = members
    .filter(
      m =>
        m.userId !== recovered &&
        m.status === "ACCEPTED" &&
        (m.role === "OWNER" || m.role === "ADMIN"),
    )
    .sort((a, b) =>
      a.role !== b.role
        ? a.role === "OWNER"
          ? -1
          : 1
        : a.userId < b.userId
          ? -1
          : a.userId > b.userId
            ? 1
            : 0,
    );
  return ranked[0]?.userId ?? null;
}

export class GroupLogRuntime implements GroupLogControlHandler {
  /** Rekeys queued per cause and generation (one per cause and `set_gen`). */
  private readonly rekeysQueued = new Set<string>();
  /**
   * Own entries' notices owed to members held no door from (`afterOwnEntry`), by group and
   * account: the latest rev only (a notice makes the member read the log to its tail, so the
   * newest entry stands for the ones before it). Paid by the reach pass that finds a door.
   */
  private readonly noticesOwed = new Map<string, Map<string, OwedNotice>>();
  /** The awaiting-door follow-ups (`reachForAwaitingCopy`), by group and account. */
  private readonly followUps = new Map<string, FollowUp>();
  /** Roster advances already read for (`readOnRosterAdvance`): one read per advance per group. */
  private readonly rosterAdvancesRead = new Set<string>();
  /** Sibling follows not finished yet, by conversation (`followSibling`). */
  private readonly siblingFollows = new Map<string, SiblingFollow>();
  /** The owed secret wants being settled, by group (`settleSecretWant`'s single flight). */
  private readonly secretWantRuns = new Map<string, Promise<SecretWantOutcome>>();
  /** Groups whose read or reach waits for the server's `retry_after` (`waitOutRateLimit`). */
  private readonly rateLimitWaits = new Map<string, RateLimitWait>();
  private stopped = false;

  constructor(private readonly deps: GroupLogRuntimeDeps) {}

  /** The runtime's timers end with it: nothing it scheduled outlives the stack. */
  stop(): void {
    this.stopped = true;
    for (const f of this.followUps.values()) this.clearTimer(f.timer);
    this.followUps.clear();
    for (const f of this.siblingFollows.values()) {
      if (f.timer !== undefined) this.clearTimer(f.timer);
    }
    this.siblingFollows.clear();
    for (const w of this.rateLimitWaits.values()) this.clearTimer(w.timer);
    this.rateLimitWaits.clear();
  }

  private setTimer(fn: () => void, ms: number): unknown {
    return this.deps.setTimer ? this.deps.setTimer(fn, ms) : setTimeout(fn, ms);
  }

  private clearTimer(t: unknown): void {
    if (this.deps.clearTimer) this.deps.clearTimer(t);
    else clearTimeout(t as ReturnType<typeof setTimeout>);
  }

  private jitter(maxMs: number, minMs = 0): number {
    return minMs + Math.floor(this.deps.random() * (maxMs - minMs));
  }

  // ── after a page ──────────────────────────────────────────────────────────

  /** The duties a committed page leaves. */
  async afterReport(conv: string, r: GroupLogApplyReport): Promise<void> {
    // The key rotation was marked in the page's own transaction (`GroupLogApplier.persist`).
    const work: Array<() => Promise<unknown>> = [];
    // The rekeys marked queued by this report's transaction: unmarked if it rolls back, as a rejoin's are (`onRejoinRequest`), so the next report queues them.
    // MUTATION: kept — a report rolled back marks its rekey queued for the process's life,
    //   and the rekey is never queued.
    const marked: string[] = [];
    try {
      await this.deps.db.runInTransaction(async tx => {
        const s = await this.deps.store.load(conv, tx);
        if (!s) return;
        for (const owed of r.rekeyOwed) {
          // One per cause and the generation in force at the cause.
          const key = `${conv}:${owed.cause}:${owed.setGen ?? s.setGen}`;
          if (this.rekeysQueued.has(key)) continue;
          this.rekeysQueued.add(key);
          marked.push(key);
          const { outboxId } = await enqueueGroupLogChange(
            tx,
            { outbox: this.deps.outbox, store: this.deps.store },
            {
              conversationId: conv,
              intent: { kind: "rekey", cause: owed.cause, afterRev: owed.afterRev },
            },
          );
          // The device that goes first rekeys at once (the inviter of an accept's joiner); every other admin waits U(1, 5 min) and drops its rekey if one landed.
          if (!owed.first) {
            await this.deps.store.delayOutboxRow(
              outboxId,
              this.deps.nowMs() + this.jitter(REKEY_WAIT_MAX_MS, REKEY_WAIT_MIN_MS),
              tx,
            );
          }
          logger.info("glog.rekey_queued", {
            conversation_id: conv,
            cause: owed.cause,
            first: owed.first === true,
          });
        }
        for (const d of r.departures) {
          if (d.userId === this.deps.selfUserId) continue;
          // Back in the head since (re-invited at a later entry this page or a later one applied
          // before this report ran): its row is the new invitation's, never the departure's.
          // MUTATION: dropped all the same — a re-invitee's recorded invite head is lost and every
          // rekey that lists it is blocked (`GROUP_INVITE_HEAD_UNKNOWN`).
          if (s.head?.link.members.some(m => m.userId === d.userId)) continue;
          // The content and sender keys still queued to X in this group and its
          // rooms are refused `not-a-member` in this transaction — never the notice below (a
          // membership control, owed to X by nature). Not reached for a member back in the head.
          // MUTATION: not called — a copy to X is retried until the floor at its next step.
          const refused = await refuseJobsToFormerMember(tx, [conv], d.userId);
          if (refused > 0) {
            logger.info("delivery.copy_refused_not_member", { count: refused, how: d.how });
          }
          // The removal notice, X's door pinned. A reference to the removal's entry:
          // X reads it from the log by `log_id` and judges it from `removal_sealed`, under
          // the generation it holds — the notice never carries the link.
          let noticeId: string | null = null;
          if (d.link && (await this.deps.peers.hasLiveDoorFrom(d.userId, tx))) {
            const e = (await this.deps.store.entries(conv, tx)).find(x => x.rev === d.rev);
            if (e) {
              noticeId = await this.deps.peers.sendControl(
                tx,
                d.userId,
                "glog.notice",
                groupLogControlFields({
                  type: "glog.notice",
                  logId: s.logId,
                  rev: d.rev,
                  entryHash: e.entryHash,
                  receipt: e.receipt,
                }),
                { conversationId: conv, delayMs: this.jitter(NOTICE_JITTER_MAX_MS) },
              );
            }
          }
          // The removal cut: the group leaves X's `via_groups`; doors revoked only if nothing remains.
          await this.deps.peers.removalCut(tx, conv, d.userId, noticeId);
          await this.deps.store.dropPeer(conv, d.userId, tx);
        }
        for (const k of r.keysChanged) {
          // A co-member's revocation: revoke the door handed to it and hand a fresh one, once
          // per roster head however many groups the pair shares (the port keeps the head).
          if (k.shrank && k.userId !== this.deps.selfUserId) {
            await this.deps.peers.rehandAfterRevocation(tx, k.userId, {
              version: k.rosterVersion,
              deviceIds: k.deviceIds,
            });
          }
        }
        if (r.secretWant !== null) await this.deps.memberKeys.want(conv, r.secretWant, tx);
        // The owner key moved; the roots it superseded go.
        if (r.ownerKeyChanged) await this.deps.memberKeys.pruneOwnerRoots(conv, tx);
        if (r.ownKeysCurrent !== null)
          await this.deps.memberKeys.onOwnKeysCurrent(conv, r.ownKeysCurrent, tx);
        for (const m of r.restateRelisted) {
          // A re-listed member the discarded span removed is asked over any relation.
          if (await this.deps.peers.hasLiveDoorFrom(m, tx)) {
            await this.deps.peers.sendControl(
              tx,
              m,
              "group.rejoin-ask",
              groupLogControlFields({ type: "group.rejoin-ask", logId: s.logId, announce: null }),
              { conversationId: conv, delayMs: this.jitter(NOTICE_JITTER_MAX_MS) },
            );
          }
        }
        if (r.selfRemoved) {
          // The removal cut from the departed side: this account is out of the group, so the group leaves each
          // co-member's `via_groups`, and a pair nothing else relates is cut here as the members cut
          // it there (they drop this account's door and revoke theirs). Without it the pair still
          // read as connected on this device after a re-admission to the same group (a door it
          // handed, which the co-member had dropped): it wrote no box for that co-member, which
          // could then never reach it again.
          // MUTATION: not cut — a stranger co-member never reaches the re-admitted member.
          for (const m of s.head?.link.members ?? []) {
            if (m.userId === this.deps.selfUserId) continue;
            await this.deps.peers.removalCut(tx, conv, m.userId, null);
          }
          await this.deps.store.putWatch(
            s.logId,
            conv,
            "removed",
            r.tailRev ?? 0,
            this.deps.nowMs() + WATCH_MS,
            tx,
          );
        }
        if (
          r.setMovedTo !== null ||
          r.joined.length ||
          r.keysChanged.length ||
          r.restateRelisted.length
        ) {
          const writeSlot = r.setMovedTo !== null;
          work.push(() => this.reachNow(conv, writeSlot ? "set-moved" : "page", writeSlot));
        }
        await this.offerIfOwed(conv, tx);
      });
    } catch (err) {
      for (const key of marked) this.rekeysQueued.delete(key);
      throw err;
    }
    // A member left out of a rekey is told GROUP_REKEY_MISSED and asks to be rejoined.
    if (r.facts.some(f => f.code === "GROUP_REKEY_MISSED"))
      work.push(() => this.requestRejoin(conv));
    // What this device sealed between a joiner's invite and its accept is owed to it.
    if (r.joined.length > 0) work.push(() => this.deps.readdress(conv, r.joined));
    // MUTATION: only from the writer's report — a transfer read through a notice is never indexed.
    const ownerKeyChanged = this.deps.onOwnerKeyChanged;
    if (r.ownerKeyChanged && ownerKeyChanged) work.push(() => ownerKeyChanged(conv));
    for (const w of work) await w();
  }

  /**
   * An admin's offer to take the group (as on main, nobody taps
   * anything). When this device reads that its account is an accepted ADMIN of a live group and
   * the log records no offer of the account (never made, or dropped by a demotion, a removal or
   * a `rejoin`: `GroupLogApplier.onValidLink`) and none is queued here, it draws the owner root
   * it would hold, keeps it, and queues the offer: an ordinary change, sent and retried by the
   * write loop, signed with the account key when built, and handed to the siblings once it lands
   * (`tellSiblingsOfOwnJoin`). A sibling's offer that landed first makes this one moot
   * (`GROUP_OFFER_RECORDED`). Run after every page and by the daily read. True when queued.
   */
  async offerIfOwed(conv: string, tx: Tx): Promise<boolean> {
    const st = this.deps.store;
    const s = await st.load(conv, tx);
    if (!s?.head || s.state !== "live") return false;
    const self = this.deps.selfUserId;
    const me = s.head.link.members.find(m => m.userId === self);
    if (!me || me.role !== "ADMIN" || me.status !== "ACCEPTED") return false;
    if (await st.offerOf(conv, self, tx)) return false;
    for (const o of await st.overlaysOf(conv, tx)) {
      if ((JSON.parse(o.intent) as GroupLogIntent).kind === "owner-offer") return false;
    }
    const root = drawOwnerRoot();
    try {
      await st.putOwnerRoot(conv, root, tx);
      await enqueueGroupLogChange(
        tx,
        { outbox: this.deps.outbox, store: st },
        {
          conversationId: conv,
          intent: { kind: "owner-offer", ownerPubNext: ownerPubOfRoot(root, s.logId) },
        },
      );
    } finally {
      root.fill(0);
    }
    logger.info("glog.owner_offer_queued", { log: hexOf(s.logId).slice(0, 8) });
    return true;
  }

  /**
   * THE ADMIN KEY OWES A ROTATION THAT NO REKEY OF THIS DEVICE IS QUEUED FOR: one rekey, which
   * rotates it (the builder reads the same condition). Two cases reach here: a log live at the
   * update that closed the admin key's past (migration 0355), which an OWNER's device marks at
   * its tail once (whoever held the key before this build may have left with it), and a duty a
   * page owed that was lost before it was queued.
   *
   * ONCE PER MARK: the outbox key is the mark's (`admin-rotation:<conv>:<rev>:<n>`), so a pass that
   * finds one still on its way queues nothing; a row that ended while the rotation is still owed
   * (refused, or settled on an entry that did not rotate) is no answer, and the next pass queues
   * the next. The INTENT ID is random: a writer settles its row on any entry carrying its intent
   * id, so a guessable one would let any member land a set-less entry under it and cancel the
   * rotation. A rotation that lands anywhere makes the condition false on every device, so
   * nothing asks again; a second device marked the same way (another owner device) builds after
   * it landed and drops its rekey as not needed (`GROUP_REKEY_NOT_NEEDED`). Waits U(1, 5 min) as
   * any admin's rekey. Run by the daily read. True when queued.
   */
  async rotationIfOwed(conv: string, tx: Tx): Promise<boolean> {
    const st = this.deps.store;
    const s = await st.load(conv, tx);
    if (!s?.head || s.state !== "live" || s.tailRev === null || s.setGen === null) return false;
    if (s.status !== null && FREEZING_STATUSES.has(s.status)) return false;
    if (s.ownerRotationFrom !== null) {
      const me = s.head.link.members.find(m => m.userId === this.deps.selfUserId);
      // Asked of the head, never of a held owner root: every admin holds one for its offer.
      // MUTATION: marked whatever the role — every admin device of every group rekeys on update.
      if (me?.role === "OWNER" && me.status === "ACCEPTED") {
        // At the rev the update found, never the tail now: a rotation that landed since (another
        // owner device's) already closed that past, and owes nothing more.
        // MUTATION: marked at the tail now — each owner device rotates once more.
        const from = s.ownerRotationFrom;
        s.adminStaleRev = s.adminStaleRev === null ? from : Math.max(s.adminStaleRev, from);
      }
      s.ownerRotationFrom = null;
      await st.save(s, tx);
    }
    // MUTATION: the owed check dropped — every admin device rekeys every group on every pass.
    if (!adminRotationOwed(s)) return false;
    if (!(await st.genKeys(conv, tx)).get(s.setGen)?.adminSecret) return false;
    const keyPrefix = `admin-rotation:${conv}:${s.adminStaleRev}:`;
    const rows = await tx.getAll<{ status: string; terminal: number }>(
      `SELECT status, terminal FROM outbox WHERE op = ? AND substr(idempotency_key, 1, ?) = ?`,
      [GROUP_LOG_APPEND_OP, keyPrefix.length, keyPrefix],
    );
    // MUTATION: the queued rekey not looked for — each pass (each app start) queues another.
    // MUTATION: an ended row counted as an answer — a refused or cancelled rotation is never
    //   asked again while the key is still owed.
    const onItsWay = rows.some(
      r =>
        r.status === "PENDING" || r.status === "INFLIGHT" || (r.status === "FAILED" && !r.terminal),
    );
    if (onItsWay) return false;
    const { outboxId } = await enqueueGroupLogChange(
      tx,
      { outbox: this.deps.outbox, store: st },
      {
        conversationId: conv,
        // MUTATION: the intent id derived from the mark — any member settles the rotation away
        //   by landing an entry under it.
        intentId: generateUUID(),
        idempotencyKey: `${keyPrefix}${rows.length}`,
        intent: { kind: "rekey", cause: "membership", afterRev: s.tailRev },
      },
    );
    await st.delayOutboxRow(
      outboxId,
      this.deps.nowMs() + this.jitter(REKEY_WAIT_MAX_MS, REKEY_WAIT_MIN_MS),
      tx,
    );
    logger.info("glog.admin_rotation_queued", { log: hexOf(s.logId).slice(0, 8) });
    return true;
  }

  /**
   * An own entry's receipt: `glog.notice` to every member account. A member this device
   * holds no live door from cannot be sent one now (a door rotation mid-way, a co-member never
   * reached): it is OWED the notice (`noticesOwed`), and the group's reach pass runs at once — it
   * adopts the door the member's box carries, or puts this device's box for the member, whose
   * own pass then adopts it and wakes this device back (`glog.slot`) — and the pass that finds the
   * door pays the notice (`payOwedNotices`). Seen on phones: an iPhone re-linked to A, A's
   * `keys` entry for it told nobody whose door was mid-rotation, and B parked the new device's
   * sender key behind an entry it was never told of.
   * MUTATION: skipped in silence — the member reads the entry only at its daily read.
   */
  async afterOwnEntry(
    conv: string,
    rev: number,
    entryHash: Uint8Array,
    receipt: Uint8Array,
  ): Promise<number> {
    await this.sendLandedInvitations(conv);
    const told = await this.deps.db.runInTransaction(async tx => {
      const s = await this.deps.store.load(conv, tx);
      if (!s?.head) return null;
      await this.tellSiblingsOfOwnJoin(conv, rev, tx);
      const kind = (await this.deps.store.entries(conv, tx)).find(x => x.rev === rev)?.linkKind;
      let sent = 0;
      const doorless: string[] = [];
      for (const m of s.head.link.members) {
        if (m.userId === this.deps.selfUserId) continue;
        if (!(await this.deps.peers.hasLiveDoorFrom(m.userId, tx))) {
          doorless.push(m.userId);
          continue;
        }
        await this.sendNotice(tx, conv, s.logId, m.userId, { rev, entryHash, receipt });
        sent++;
      }
      return { sent, doorless, kind: kind ?? null };
    });
    if (!told) return 0;
    if (told.doorless.length > 0) {
      const owed = this.noticesOwed.get(conv) ?? new Map<string, OwedNotice>();
      for (const u of told.doorless) {
        const held = owed.get(u);
        if (!held || held.rev < rev) owed.set(u, { rev, entryHash, receipt });
      }
      this.noticesOwed.set(conv, owed);
    }
    logger.info("glog.own_entry_landed", {
      conversation_id: conv,
      kind: told.kind,
      rev,
      notices_sent: told.sent,
      skipped_no_door: told.doorless.length,
    });
    if (told.doorless.length > 0) {
      // Not waited for: the entry's other duties (an owned group's index entry, put at once) never
      // wait on a network pass. A failure leaves the notices owed — the next reach pass of the
      // group (a wake, a notice, the daily read) pays them — and is said by name.
      // MUTATION: awaited — an owned group's index put waits out a reach pass that may hang.
      // A job of the stack: the shutdown waits for it, as for the work that started it.
      this.deps.run("glog.own_entry_reach", () => this.reachNow(conv, "own-entry-no-door", false));
    }
    return told.sent;
  }

  /** `glog.notice` of an own entry to `userId`, through its door, in `tx`. */
  private async sendNotice(
    tx: Tx,
    conv: string,
    logId: Uint8Array,
    userId: string,
    n: OwedNotice,
  ): Promise<void> {
    await this.deps.peers.sendControl(
      tx,
      userId,
      "glog.notice",
      groupLogControlFields({
        type: "glog.notice",
        logId,
        rev: n.rev,
        entryHash: n.entryHash,
        receipt: n.receipt,
      }),
      { conversationId: conv, delayMs: this.jitter(NOTICE_JITTER_MAX_MS) },
    );
  }

  /**
   * The notices owed to the group's members (`afterOwnEntry`), paid to each one this device now
   * holds a live door from; a member no longer in the head is owed nothing. Run after every reach
   * pass of the group.
   */
  private async payOwedNotices(conv: string): Promise<void> {
    const owed = this.noticesOwed.get(conv);
    if (!owed || owed.size === 0) return;
    const paid = await this.deps.db.runInTransaction(async tx => {
      const s = await this.deps.store.load(conv, tx);
      const out: string[] = [];
      for (const [u, n] of owed) {
        if (!s?.head || !s.head.link.members.some(m => m.userId === u)) {
          out.push(u);
          continue;
        }
        if (!(await this.deps.peers.hasLiveDoorFrom(u, tx))) continue;
        await this.sendNotice(tx, conv, s.logId, u, n);
        out.push(u);
      }
      return out;
    });
    for (const u of paid) owed.delete(u);
    if (owed.size === 0) this.noticesOwed.delete(conv);
    if (paid.length > 0) {
      logger.info("glog.owed_notices_paid", {
        conversation_id: conv,
        paid: paid.length,
        still_owed: owed.size,
      });
    }
  }

  /**
   * A new reading for a sibling: when this account's own genesis or accept lands, its
   * other devices are handed the member secret it carried (own-door deposit), with the
   * group's conversation and the owner roots held, so a sibling that does not follow the log
   * yet starts it (`followAsSibling`) and opens what the secret wraps. Any later draw rides the
   * same control; an own owner offer that lands hands its root the same way.
   */
  private async tellSiblingsOfOwnJoin(conv: string, rev: number, tx: Tx): Promise<void> {
    const e = (await this.deps.store.entries(conv, tx)).find(x => x.rev === rev);
    if (!e || e.verdict !== "applied" || e.authorUserId !== this.deps.selfUserId) return;
    // The root an own offer names goes to the siblings once the log holds the offer.
    if (e.linkKind === "owner-offer") {
      await this.deps.memberKeys.shareOwnerRoots(conv, tx);
      return;
    }
    if (e.linkKind !== "genesis" && e.linkKind !== "accept") return;
    if (e.linkKind === "accept") logger.info("glog.accept_landed", { conversation_id: conv, rev });
    const s = await this.deps.store.load(conv, tx);
    const sec = (await this.deps.store.secrets(conv, tx)).find(
      x => x.kind === "member" && x.keyCounter === 0,
    );
    if (!s || !sec) return;
    await this.deps.peers.sendToOwnDevices(
      tx,
      "group.secret",
      groupLogControlFields({
        type: "group.secret",
        logId: s.logId,
        // With what opens the current generation: an accept's set is still wrapped to the invite
        // key until an admin's rekey lands.
        secrets: await this.deps.memberKeys.secretsToHand(
          conv,
          { kind: "member", k: 0, ms: sec.secret },
          tx,
        ),
        ownerRoots: (await this.deps.store.ownerRoots(conv, tx)).slice(-OWNER_ROOTS_MAX),
        conversationId: conv,
      }),
      { conversationId: conv },
    );
  }

  /**
   * Keep a sibling's secret in the transaction that applied it: every field sealed
   * whole under this device's own seal, with the sibling that sent it and when. A later secret for
   * the conversation replaces the row. Answers what a follow settles it by.
   */
  async keepSiblingSecret(
    conv: string,
    fromDeviceId: string,
    secret: SiblingSecret,
    tx: Tx,
  ): Promise<SiblingFollowKept> {
    const blob = JSON.stringify({
      conversation_id: conv,
      log_id: toBase64(secret.logId),
      secrets: secret.secrets.map(s => ({ kind: s.kind, k: s.k, ms: toBase64(s.ms) })),
      owner_roots: secret.ownerRoots.map(r => toBase64(r)),
    });
    const kept: SiblingFollowKept = {
      fromDeviceId,
      sealed: await this.deps.ownSeal.seal(stringToBytes(blob)),
      receivedMs: this.deps.nowMs(),
    };
    await this.deps.store.putSiblingFollow({ conversationId: conv, ...kept }, tx);
    return kept;
  }

  /**
   * A kept row opened: the secret it seals, or null when it does not open or
   * does not read as one — dropped by name then (`unsealable`), only while it is still the row.
   */
  private async openKeptSibling(
    conv: string,
    kept: SiblingFollowKept,
  ): Promise<(SiblingSecret & SiblingFollowKept) | null> {
    try {
      const f = JSON.parse(new TextDecoder().decode(await this.deps.ownSeal.open(kept.sealed))) as {
        conversation_id?: unknown;
        log_id?: unknown;
        secrets?: unknown;
        owner_roots?: unknown;
      };
      const secrets = keptSecrets(f.secrets);
      if (
        f.conversation_id !== conv ||
        typeof f.log_id !== "string" ||
        !secrets ||
        !Array.isArray(f.owner_roots) ||
        !f.owner_roots.every(r => typeof r === "string")
      ) {
        throw new Error("the kept sibling secret does not read as one");
      }
      return {
        logId: fromBase64(f.log_id),
        secrets,
        ownerRoots: (f.owner_roots as string[]).map(r => fromBase64(r)),
        ...kept,
      };
    } catch (err) {
      // Kept in the account's history: while the device is locked it
      // cannot be opened, which is not "unsealable". It waits for the unlock, kept.
      if (err instanceof HistoryLockedError) throw err;
      await this.deps.db.runInTransaction(tx =>
        this.deps.store.deleteSiblingFollow({ conversationId: conv, ...kept }, tx),
      );
      logger.warn("glog.sibling_follow_dropped", {
        conversation_id: conv,
        why: "unsealable",
        error: errorText(err),
      });
      return null;
    }
  }

  /**
   * What stands before a kept sibling secret is followed, read in `tx`:
   * the row must still be the one this follow was started for; the sibling that sent it must
   * still be on this account's recorded roster; no erase of the conversation may be owed; a log
   * held for it must be this one, live, with a head that lists this account. Null: go on. A drop
   * deletes the row (only while it is the one named) and says why.
   */
  private async siblingFollowBar(
    conv: string,
    f: SiblingSecret & SiblingFollowKept,
    tx: Tx,
  ): Promise<SiblingFollowOutcome | null> {
    const row = await this.deps.store.siblingFollow(conv, tx);
    // MUTATION: not compared — a boot pass that read the row before the job followed it follows twice.
    if (!row || row.receivedMs !== f.receivedMs || row.sealed !== f.sealed) return "settled";
    const listed = await this.deps.store.ownRosterDeviceIds(this.deps.selfUserId, tx);
    if (!listed) {
      // No head recorded yet (the own roster review has not run on this device): who the sibling
      // is cannot be judged, which is not "revoked". The row is kept for the next pass.
      logger.info("glog.sibling_follow_waiting", {
        conversation_id: conv,
        why: "own_roster_unseen",
      });
      return "waiting";
    }
    // MUTATION: not read — a secret sent by a device removed since is followed all the same.
    if (!listed.includes(f.fromDeviceId)) {
      return this.dropKeptSibling(conv, f, "sibling_revoked", tx);
    }
    if (await this.eraseOwed(conv, tx)) {
      logger.info("glog.sibling_follow_waiting", { conversation_id: conv, why: "erase_owed" });
      return "waiting";
    }
    const held = await this.deps.store.load(conv, tx);
    if (held) {
      if (!constantTimeEqual(held.logId, f.logId)) {
        return this.dropKeptSibling(conv, f, "other_log", tx);
      }
      if (held.state !== "live") return this.dropKeptSibling(conv, f, "log_not_live", tx);
      if (held.head && !held.head.link.members.some(m => m.userId === this.deps.selfUserId)) {
        return this.dropKeptSibling(conv, f, "not_listed", tx);
      }
    }
    return null;
  }

  private async dropKeptSibling(
    conv: string,
    f: SiblingFollowKept,
    why: string,
    tx: Tx,
  ): Promise<"dropped"> {
    await this.deps.store.deleteSiblingFollow({ conversationId: conv, ...f }, tx);
    logger.info("glog.sibling_follow_dropped", { conversation_id: conv, why });
    return "dropped";
  }

  /**
   * A sibling's member secret for a log this device does not follow yet (an own create or
   * accept on another device): the log is started under the conversation the control names,
   * read from its oldest kept entry (`beginAfterLoss`'s reading, from genesis when nothing is
   * pruned), the secret held, then read on: what the secret's wraps open is projected.
   *
   * The kept row is deleted in the follow's own transaction, only while it is still
   * the row followed, after the bar (`siblingFollowBar`) is passed in that transaction.
   */
  async followAsSibling(
    conv: string,
    f: SiblingSecret & SiblingFollowKept,
  ): Promise<SiblingFollowOutcome> {
    const barred = await this.deps.db.runInTransaction(tx => this.siblingFollowBar(conv, f, tx));
    if (barred) return barred;
    const ans = await this.deps.transport.read({
      logId: f.logId,
      sinceRev: 0,
      readToken: await this.deps.tokens.readToken(),
      wantKept: true,
      morePages: { readToken: () => this.deps.tokens.readToken() },
    });
    const outcome = await this.deps.db.runInTransaction(async tx => {
      const again = await this.siblingFollowBar(conv, f, tx);
      if (again) return again;
      if (ans.state !== "live") return this.dropKeptSibling(conv, f, "log_not_live", tx);
      const held = await this.deps.store.load(conv, tx);
      if (!held) {
        const r = await this.deps.applier.beginAfterLoss(
          conv,
          f.logId,
          ans.oldestRev,
          ans.genesis,
          (ans.kept ?? []).filter(x => x.rev !== 0),
          tx,
        );
        if (!r.ok) {
          logger.warn("glog.sibling_follow_refused", { reason: r.reason });
          return this.dropKeptSibling(conv, f, "refused", tx);
        }
      }
      // Every secret handed, before the read: the one that opened the sibling's current
      // generation among them.
      // MUTATION: the first alone — the recorded counter opens nothing a rekey has not wrapped.
      const fresh = await this.deps.memberKeys.holdSecrets(conv, f.secrets, tx);
      for (const root of f.ownerRoots) await this.deps.store.putOwnerRoot(conv, root, tx);
      // MUTATION: deleted unconditionally afterwards — a newer secret kept meanwhile is lost.
      await this.deps.store.deleteSiblingFollow({ conversationId: conv, ...f }, tx);
      // The state this follow makes is owed its judgement in this transaction — a
      // new log (read on below), or a held log with no head whose secrets grew (read again).
      // MUTATION: not owed — a restart between the read and the ask asks nothing, ever.
      if (!held) await this.oweSecretWant(conv, false, tx);
      else if (fresh > 0 && (await this.oweSecretWant(conv, true, tx))) return "held_grew" as const;
      return held ? ("held" as const) : ("followed" as const);
    });
    if (outcome === "held_grew") {
      await this.settleSecretWant(conv);
      return "held";
    }
    if (outcome !== "followed") return outcome;
    for (const r of await this.deps.reader.catchUp(conv)) await this.afterReport(conv, r);
    return this.openedOrNot(conv, f);
  }

  /**
   * A sibling's log after its first read: opened when it has a head (the
   * group is projected); otherwise none of the secrets handed opened it, which is its own outcome,
   * said as a warning with what stayed unread — never "followed". The log stays held, in its
   * awaiting mode: a later set wrapped to a secret held here anchors it.
   * MUTATION: "followed" regardless — a phone that shows no group says it followed the group.
   */
  private async openedOrNot(
    conv: string,
    f: SiblingSecret,
  ): Promise<"followed" | "followed_unopened"> {
    const seen = await this.deps.db.runInTransaction(async tx => ({
      s: await this.deps.store.load(conv, tx),
      entries: await this.deps.store.entries(conv, tx),
      judged: await this.judgeSecretWant(conv, tx),
    }));
    // Secrets that grew meanwhile owe the log a read from its start: run now, never waited for.
    if (seen.judged === "reread") await this.settleSecretWant(conv);
    if (seen.s?.head) return "followed";
    const unread = (reason: string) =>
      seen.entries.filter(e => e.verdict === "unread" && e.reason === reason).length;
    logger.warn("glog.sibling_follow_unopened", {
      conversation_id: conv,
      no_key: unread("NO_KEY"),
      no_base: unread("NO_BASE"),
      entries: seen.entries.length,
      secrets: f.secrets.map(s => `${s.kind}:${s.k}`),
    });
    return "followed_unopened";
  }

  /**
   * A sibling's secret followed, and followed again until it is. The secret
   * is kept by conversation while the follow has not finished: a failure that says nothing about
   * the group schedules the next attempt (`SIBLING_FOLLOW_RETRY_MS`, lifetime timers); any other
   * failure, and the end of the series, keep it for `readForKey` to start again. A newer secret
   * of the same conversation replaces what is kept (an older one never replaces a newer). One
   * attempt at a time per conversation: the boot pass and the after-commit job share it.
   * MUTATION: dropped on its first failure — a key that came before the follow finds no log.
   */
  followSibling(conv: string, secret: SiblingSecret & SiblingFollowKept): Promise<void> {
    const held = this.siblingFollows.get(conv);
    // MUTATION: replaced whatever its age — a boot pass's older row undoes a newer secret.
    if (held && held.receivedMs > secret.receivedMs) return this.runSiblingFollow(conv, held);
    const entry: SiblingFollow = held
      ? Object.assign(held, secret)
      : { ...secret, running: null, timer: undefined, attempt: 0 };
    this.siblingFollows.set(conv, entry);
    return this.runSiblingFollow(conv, entry);
  }

  /** Whether a sibling's secret for `conv` waits for its follow (`followSibling`). */
  holdsSiblingFollow(conv: string): boolean {
    return this.siblingFollows.has(conv);
  }

  /**
   * Every kept sibling secret is followed, on the group log duties' start and daily
   * read (a process killed before the after-commit follow finished). Older than
   * `SIBLING_FOLLOW_KEEP_MS`: dropped by name. Through `followSibling`, so a follow the job runs
   * at the same time is joined, never run twice. Answers how many rows ran without a failure.
   */
  /**
   * The device was unlocked (the account's vault opened): what waited for the history key
   * or the account identity runs now — the kept sibling secrets, and the rejoin requests
   * that met the lock. Answers how many of each ran without a failure.
   */
  async afterUnlock(): Promise<{ siblings: number; rejoins: number }> {
    const siblings = await this.followKeptSiblings();
    const rejoins = await this.rejoinsOwed();
    return { siblings, rejoins };
  }

  /**
   * The rejoin requests that met the lock (`group_log_rejoin_owed`, migration 0322), whatever
   * process owed them: each is taken in the transaction that draws and sends it, so a second
   * run at the same time finds nothing to take, and a request that meets the lock again is
   * owed again. Run at every unlock and, for a stack attached while the device is unlocked, at
   * its attach (the first unlock after the open). A request that fails otherwise is said and its
   * debt ended (the daily read meets the same missed rekey again). Answers how many ran.
   */
  async rejoinsOwed(): Promise<number> {
    const owed = await this.deps.db.runInTransaction(tx => this.deps.store.owedRejoins(tx));
    let rejoins = 0;
    for (const conv of owed) {
      if (this.stopped) break;
      try {
        await this.requestRejoin(conv, undefined, { owed: true });
        rejoins++;
      } catch (err) {
        logger.warn("glog.rejoin_after_unlock_failed", {
          conversation_id: conv,
          error: errorName(err),
        });
        await this.deps.db.runInTransaction(tx => this.deps.store.takeOwedRejoin(conv, tx));
      }
    }
    return rejoins;
  }

  async followKeptSiblings(): Promise<number> {
    const kept = await this.deps.db.runInTransaction(async tx => {
      for (const conv of await this.deps.store.dropSiblingFollowsBefore(
        this.deps.nowMs() - SIBLING_FOLLOW_KEEP_MS,
        tx,
      )) {
        logger.info("glog.sibling_follow_dropped", { conversation_id: conv, why: "expired" });
      }
      return this.deps.store.siblingFollows(tx);
    });
    let done = 0;
    for (const row of kept) {
      if (this.stopped) break;
      let f: (SiblingSecret & SiblingFollowKept) | null;
      try {
        f = await this.openKeptSibling(row.conversationId, row);
      } catch (err) {
        // Locked: every kept row waits the same; the unlock runs the pass again.
        if (err instanceof HistoryLockedError) {
          logger.info("glog.sibling_follows_locked", { kept: kept.length, done });
          armReopenJob(REOPEN_JOBS.groupLog);
          return done;
        }
        throw err;
      }
      if (!f) continue;
      try {
        await this.followSibling(row.conversationId, f);
        done++;
      } catch {
        // Said by name with its attempt (`glog.sibling_follow_failed`); the row stays for the next
        // pass, and one group's failure does not hold the others back.
      }
    }
    if (kept.length > 0) logger.info("glog.sibling_follows_kept_pass", { kept: kept.length, done });
    return done;
  }

  private runSiblingFollow(conv: string, entry: SiblingFollow): Promise<void> {
    if (entry.running) return entry.running;
    if (entry.timer !== undefined) {
      this.clearTimer(entry.timer);
      entry.timer = undefined;
    }
    const run = async (): Promise<void> => {
      try {
        for (;;) {
          const sealed = entry.sealed;
          const outcome = await this.followAsSibling(conv, {
            logId: entry.logId,
            secrets: entry.secrets,
            ownerRoots: entry.ownerRoots,
            fromDeviceId: entry.fromDeviceId,
            sealed: entry.sealed,
            receivedMs: entry.receivedMs,
          });
          const current = this.siblingFollows.get(conv) === entry;
          // A newer secret was handed over while this one ran: it is followed next, never lost.
          if (current && entry.sealed !== sealed && !this.stopped) continue;
          if (current) this.siblingFollows.delete(conv);
          // An unopened follow is a warning (its detail: `glog.sibling_follow_unopened`).
          if (outcome === "followed_unopened") {
            logger.warn("glog.sibling_follow", { conversation_id: conv, outcome });
          } else {
            logger.info("glog.sibling_follow", { conversation_id: conv, outcome });
          }
          return;
        }
      } catch (err) {
        const current = this.siblingFollows.get(conv) === entry;
        const retry =
          current &&
          !this.stopped &&
          isRetryableFailure(err) &&
          entry.attempt < SIBLING_FOLLOW_RETRY_MS.length;
        logger.warn("glog.sibling_follow_failed", {
          conversation_id: conv,
          attempt: entry.attempt + 1,
          retry,
          error: errorText(err),
        });
        if (!retry) throw err;
        const delay = SIBLING_FOLLOW_RETRY_MS[entry.attempt];
        entry.attempt++;
        entry.timer = this.setTimer(() => {
          entry.timer = undefined;
          if (this.stopped || this.siblingFollows.get(conv) !== entry) return;
          this.deps.run("glog.sibling_follow_retry", () => this.runSiblingFollow(conv, entry));
        }, delay);
      } finally {
        entry.running = null;
      }
    };
    entry.running = run();
    return entry.running;
  }

  // ── the reach pass, on facts ────────────────────────────

  /** One reach pass per group at a time; a fact during a run makes it run once more. */
  private readonly reachRuns = new Map<string, Promise<void>>();
  private readonly reachRerun = new Map<string, boolean>();

  /** The group's reach pass running now, settled (its failure is its starter's to say). */
  async reachSettled(conv: string): Promise<void> {
    await this.reachRuns.get(conv)?.catch(() => undefined);
  }

  /**
   * The server rate-limited a read of `conv`'s log, or its reach pass, past the call's own waits
   * (`honouringRetryAfter` handed it back: the gateway's per-IP limit when phones share one
   * address). Nothing landed and nothing is wrong: it is a named wait
   * (`glog.rate_limit_wait`, a warn — never the job's ERROR), and the work is run again once the
   * server's `retry_after` has passed (`RATE_LIMIT_UNNAMED_WAIT_MS` when it named none), on the
   * stack's lifetime timers, as a job of the stack. One wait per group: a limit met while one
   * waits joins it (the union of what it runs; the later due time holds). A re-run limited again
   * waits again — each wait the server's own, no attempt spent, nothing given up.
   * MUTATION: no re-run — the held receipt waits for an unrelated later trigger (a day).
   */
  private waitOutRateLimit(
    conv: string,
    limited: GlogRateLimitedError,
    step: "read" | "reach" | "secret-want",
    cause: string,
    writeSlot = false,
  ): void {
    const fields = {
      conversation_id: conv,
      step,
      cause,
      fn: limited.fn,
      limit: limited.limit,
      retry_after_ms: limited.retryAfterMs,
    };
    if (this.stopped) {
      logger.info("glog.rate_limit_wait_not_started", { ...fields, why: "stopped" });
      return;
    }
    // Bounded both ways (`RATE_LIMIT_MIN_WAIT_MS`, `RATE_LIMIT_MAX_WAIT_MS`).
    // MUTATION: taken as named — 1 ms paces a hot loop; 30 days overflows the timer.
    const waitMs = Math.min(
      RATE_LIMIT_MAX_WAIT_MS,
      Math.max(RATE_LIMIT_MIN_WAIT_MS, limited.retryAfterMs ?? RATE_LIMIT_UNNAMED_WAIT_MS),
    );
    const dueMs = this.deps.nowMs() + waitMs;
    const held = this.rateLimitWaits.get(conv);
    const entry: RateLimitWait = held ?? {
      timer: undefined,
      dueMs: 0,
      read: false,
      reach: false,
      writeSlot: false,
      secretWant: false,
    };
    if (step === "read") entry.read = true;
    else if (step === "reach") entry.reach = true;
    else entry.secretWant = true;
    entry.writeSlot = entry.writeSlot || writeSlot;
    logger.warn("glog.rate_limit_wait", { ...fields, rerun_in_ms: waitMs, joined: !!held });
    // MUTATION: an earlier timer kept — the re-run goes before the server's wait and is limited.
    if (held && held.dueMs >= dueMs) return;
    if (held) this.clearTimer(held.timer);
    entry.dueMs = dueMs;
    entry.timer = this.setTimer(() => {
      if (this.stopped || this.rateLimitWaits.get(conv) !== entry) return;
      this.rateLimitWaits.delete(conv);
      this.deps.run("glog.read_after_rate_limit", () => this.runAfterRateLimit(conv, entry));
    }, waitMs);
    this.rateLimitWaits.set(conv, entry);
  }

  /** Whether `conv` waits for the server's rate limit (`waitOutRateLimit`). */
  waitsOnRateLimit(conv: string): boolean {
    return this.rateLimitWaits.has(conv);
  }

  /**
   * What a group's rate-limit wait held, run now: the read to its tail and the owed secret want,
   * then the reach pass. A read limited again carries everything it held into the new wait. A read
   * (or its duties) that fails for any other reason still runs the secret want and the reach it
   * held — the wait is gone, and nothing else would — and the first failure is then thrown as it
   * came, any later one said by its own name.
   * MUTATION: the reach skipped on a failed read — the reach and its slot wait for a day.
   * MUTATION: the want skipped on a failed read — the owed want waits for the daily read.
   */
  private async runAfterRateLimit(conv: string, w: RateLimitWait): Promise<void> {
    logger.info("glog.read_after_rate_limit", {
      conversation_id: conv,
      read: w.read,
      reach: w.reach,
      secret_want: w.secretWant,
    });
    const carry = (): void => {
      const again = this.rateLimitWaits.get(conv);
      if (!again) return;
      again.read = again.read || w.read;
      again.reach = again.reach || w.reach;
      again.writeSlot = again.writeSlot || w.writeSlot;
      again.secretWant = again.secretWant || w.secretWant;
    };
    // The first failure is thrown at the end; a later step's is said by its own name. Each step
    // runs whatever the one before it did (the wait is gone, and nothing else would run it).
    let failure: { err: unknown } | null = null;
    const failed = (event: string, err: unknown): void => {
      if (!failure) failure = { err };
      else logger.error(event, err, { conversation_id: conv });
    };
    if (w.read) {
      try {
        const reports = await this.readOrWait(conv, "after-rate-limit");
        if (reports === null) {
          carry();
          return;
        }
        for (const r of reports) await this.afterReport(conv, r);
      } catch (err) {
        failed("glog.read_after_rate_limit_failed", err);
      }
    }
    // MUTATION: in the read's try — a read that fails for real skips the want until the daily.
    if (w.secretWant) {
      try {
        const outcome = await this.settleSecretWantOrWait(conv, "after-rate-limit");
        if (outcome === null) {
          carry();
          return;
        }
        logger.info("glog.secret_want_settled", { conversation_id: conv, outcome });
      } catch (err) {
        failed("glog.secret_want_after_rate_limit_failed", err);
      }
    }
    if (w.reach) {
      try {
        await this.reachNow(conv, "after-rate-limit", w.writeSlot);
      } catch (err) {
        failed("glog.reach_after_rate_limit_failed", err);
      }
    }
    if (failure) throw (failure as { err: unknown }).err;
  }

  /**
   * The owed secret want settled (`settleSecretWant`), or null when the server rate-limited it
   * past the call's own waits: its row stays owed and it is settled again at the server's
   * `retry_after` (`waitOutRateLimit`). Any other failure is thrown as it came.
   */
  private async settleSecretWantOrWait(
    conv: string,
    cause: string,
  ): Promise<SecretWantOutcome | null> {
    try {
      return await this.settleSecretWant(conv);
    } catch (err) {
      if (!(err instanceof GlogRateLimitedError)) throw err;
      this.waitOutRateLimit(conv, err, "secret-want", cause);
      return null;
    }
  }

  /**
   * The group's log read to its tail (`reader.catchUp`), or null when the server rate-limited the
   * read past the call's own waits: the read then waits for the server's `retry_after`
   * (`waitOutRateLimit`) and is run again then. Any other failure is thrown as it came.
   */
  private async readOrWait(conv: string, cause: string): Promise<GroupLogApplyReport[] | null> {
    return (await this.readOrWaitMarked(conv, cause))?.reports ?? null;
  }

  /** The log reads running, by group (`readOnce`), and the groups asked again meanwhile. */
  private readonly readRuns = new Map<string, Promise<ReadRun>>();
  private readonly readRerun = new Set<string>();

  /**
   * `readOrWait`, with the change mark of the read's last answer (`catchUpMarked`).
   *
   * ONE READ OF A GROUP'S LOG AT A TIME, plus one more. A read asked while one runs joins it: the
   * running read reads once more when it ends (a page committed meanwhile, a notice that
   * arrived), and the joiner is answered when that read ended, with no reports of its own: the
   * reports are the running read's caller's to act on, once. So the notices, the parked keys and
   * the start of one page never send a burst of reads of one log.
   * MUTATION: no single flight — a page of five notices of one group reads its log five times.
   */
  private async readOrWaitMarked(conv: string, cause: string): Promise<MarkedRead | null> {
    const running = this.readRuns.get(conv);
    let read: Promise<ReadRun>;
    let joined = false;
    if (running) {
      this.readRerun.add(conv);
      read = running;
      joined = true;
    } else {
      read = this.readOnce(conv, cause).finally(() => {
        this.readRuns.delete(conv);
        this.readRerun.delete(conv);
      });
      this.readRuns.set(conv, read);
    }
    let got: ReadRun;
    try {
      got = await read;
    } catch (err) {
      if (!(err instanceof GlogRateLimitedError)) throw err;
      // The runner's caller waits it out (`waitOutRateLimit`); a joiner's read is that read.
      if (!joined) this.waitOutRateLimit(conv, err, "read", cause);
      return null;
    }
    if (!joined) return { reports: got.reports, changeMark: got.changeMark };
    // The read again was the joiner's: its failure is the joiner's, as a first read's would be. A
    // rate limit is already waited out by the runner (`readOnce`): the joiner is only waiting.
    // MUTATION: answered as read — a joiner whose read failed counts its group read, and a roster
    //   advance is never asked again.
    if (got.againFailed) {
      if (got.againFailed.err instanceof GlogRateLimitedError) return null;
      throw got.againFailed.err;
    }
    return { reports: [], changeMark: got.changeMark };
  }

  /**
   * The read itself, run again while a read was asked during it. A failure of the first read is
   * thrown as it came. A later read's rate limit becomes the group's named wait, and any other
   * failure of it is said by name: the reports already read are handed back either way, for
   * their caller to act on (thrown, they would be lost with the pages they came from), with the
   * failure for the joiners (`againFailed`).
   */
  private async readOnce(conv: string, cause: string): Promise<ReadRun> {
    const reports: GroupLogApplyReport[] = [];
    let changeMark: Uint8Array | null = null;
    for (let first = true; ; first = false) {
      this.readRerun.delete(conv);
      try {
        const got = await this.deps.reader.catchUpMarked(conv);
        reports.push(...got.reports);
        changeMark = got.changeMark;
      } catch (err) {
        if (first) throw err;
        if (err instanceof GlogRateLimitedError) {
          this.waitOutRateLimit(conv, err, "read", cause);
        } else {
          logger.warn("glog.read_again_failed", {
            conversation_id: conv,
            cause,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return { reports, changeMark: null, againFailed: { err } };
      }
      if (!this.readRerun.has(conv)) return { reports, changeMark, againFailed: null };
    }
  }

  /**
   * The group's reach pass now (`GroupLogReach.pass`): run on a page that moved the set or
   * changed members, on `glog.slot`, and on a send's trust ask for a co-member this device
   * cannot reach. One at a time per group; a fact that arrives during a run makes it run once
   * more (with the slot written if either asked for it). Said by name with what it did.
   */
  reachNow(conv: string, reason: string, writeSlot: boolean): Promise<void> {
    const running = this.reachRuns.get(conv);
    if (running) {
      this.reachRerun.set(conv, (this.reachRerun.get(conv) ?? false) || writeSlot);
      return running;
    }
    const run = async (): Promise<void> => {
      let slot = writeSlot;
      for (;;) {
        this.reachRerun.delete(conv);
        let r: Awaited<ReturnType<GroupLogReach["pass"]>>;
        try {
          r = await this.deps.reach.pass(conv, { writeSlot: slot });
        } catch (err) {
          // Whatever stopped the pass, the last look no longer stands for what is there.
          await this.deps.db.runInTransaction(tx => this.deps.store.clearReachMark(conv, tx));
          if (!(err instanceof GlogRateLimitedError)) throw err;
          // The server's rate limit (four phones on one address): a named
          // wait, the pass run again at its `retry_after` — never the starter's ERROR, never left
          // to the next notice or the daily read. A run asked for meanwhile joins the wait.
          // MUTATION: rethrown — `after_commit.failed` ERROR, and the reach waits for a day.
          const askedSlot = this.reachRerun.get(conv) ?? false;
          this.waitOutRateLimit(conv, err, "reach", reason, slot || askedSlot);
          return;
        }
        logger.info("glog.reach_pass", {
          conversation_id: conv,
          reason,
          adopted: r.doorsAdopted.length,
          boxes: r.boxesPut,
          slots_accepted: r.slots.filter(x => x.verdict === "accepted").length,
          slots_awaiting_door: r.slots.filter(x => x.verdict === "GROUP_SLOT_AWAITING_DOOR").length,
          slot_written: r.slotWritten,
          woken: r.woken.length,
          refused: r.refused.join(","),
          settled: r.settled,
        });
        await this.keepOrClearLook(conv, r);
        // A door adopted ends that co-member's awaiting-door follow-up; any door held now pays
        // the notices owed.
        for (const u of r.doorsAdopted) this.endFollowUp(conv, u, "door-adopted");
        await this.payOwedNotices(conv);
        const again = this.reachRerun.get(conv);
        if (again === undefined) return;
        slot = again;
      }
    };
    const p = run().finally(() => {
      this.reachRuns.delete(conv);
      this.reachRerun.delete(conv);
    });
    this.reachRuns.set(conv, p);
    return p;
  }

  /**
   * A send owes its sender key to co-members this device holds no roster for (`trustWanted`). In a private group a co-member is reached through the group's own pair
   * doors, never the account plane or a contact's road: one this device holds no live door
   * from (not a contact, no box opened yet) is asked for by the group's reach pass, which
   * opens its box, proves its door (`door.keys` under the pinned `I_acct`) and so records its
   * roster — what re-hands the key (`PEER_ROSTER_ADVANCED`). Returns the users left to the
   * relation road (a contact's live door, a group this device does not follow).
   * MUTATION: every user returned for the relation road — a non-contact co-member is asked of
   * `relationOf`, which answers `none`, and its trust never arrives.
   */
  async trustThroughLog(conversationId: string, userIds: readonly string[]): Promise<string[]> {
    return (await this.reachForUsers(conversationId, userIds, "trust")).rest;
  }

  /**
   * A copy to `userId` waits for a door (`AWAITING_DOOR`, the sender's `DepositScheduler`), of
   * any kind: the co-member this device holds no live door from is reached as a
   * send's trust ask reaches it — the group's reach pass opens the box it put for this account
   * and adopts its door, whose `DOORS_CHANGED` makes the copy due again. Asked once per copy
   * that goes to wait, never in a loop: a pass that adopts nothing leaves the copy waiting for
   * the next fact (the co-member's wake, a notice, the daily read). A user no live group of this
   * device lists as accepted, or one it holds a door from, is not the group's to reach.
   * MUTATION: never asked — the copy waits until this device's next boot reads the box
   * (a new linked iPhone's messages waited three minutes).
   *
   * THE BOX RACE. A pass that ran before the co-member put the box replacing a revoked
   * one finds only the dead box, and the co-member cannot wake this device (no door to it). So
   * while the co-member is still a member this device holds no live door from, the group's reach
   * is run again after 5 s, 20 s and 60 s (`AWAITING_DOOR_FOLLOW_UP_MS`), each attempt said by
   * name, then left to the normal triggers. A door held ends it (`endFollowUp`: a pass adopted
   * it, or `doorArrived` by any road), and so does the stack's stop. One series per co-member and
   * group at a time; a copy that goes to wait again while one runs joins it.
   * MUTATION: no follow-up — the copy waits for the next notice, daily read or boot.
   * MUTATION: no bound — a co-member that never puts its box is reached every minute for ever.
   */
  async reachForAwaitingCopy(userId: string): Promise<void> {
    // Every live group that lists the co-member: the box that holds its door may
    // be in any group the pair shares, not only the one the waiting copy belongs to — and a
    // pairwise copy (a hand-over, a DM-class control) belongs to none.
    // MUTATION: the copy's own group alone — a box put in the pair's other group is never read.
    const groups = await this.groupsReaching(userId);
    if (groups.length === 0) return;
    logger.info("glog.awaiting_copy_via_reach", { groups: groups.length });
    for (const g of groups) await this.reachNow(g, "awaiting-door", false);
    for (const g of groups) await this.followUpIfDoorless(g, userId);
  }

  /** The live groups listing `userId` as an ACCEPTED member while this device holds no door from it. */
  private async groupsReaching(userId: string): Promise<string[]> {
    return this.deps.db.runInTransaction(async tx => {
      if (await this.deps.peers.hasLiveDoorFrom(userId, tx)) return [];
      const out: string[] = [];
      for (const conv of await this.deps.store.liveConversations(tx)) {
        const s = await this.deps.store.load(conv, tx);
        if (!s?.head || s.state !== "live") continue;
        if (s.head.link.members.some(m => m.userId === userId && m.status === "ACCEPTED"))
          out.push(conv);
      }
      return out;
    });
  }

  private followUpKey(group: string, userId: string): string {
    return `${group}\u0000${userId}`;
  }

  /** Start (or keep) the follow-up series while `userId` is a member held no door from. */
  private async followUpIfDoorless(group: string, userId: string): Promise<void> {
    if (this.stopped) return;
    const key = this.followUpKey(group, userId);
    if (this.followUps.has(key)) return;
    const plan = await this.planReach(group, [userId]);
    if (plan.viaLog.length === 0) return;
    // Taken again after the read: two copies that went to wait together start one series.
    if (this.stopped || this.followUps.has(key)) return;
    this.scheduleFollowUp(plan.group, userId, 0);
  }

  private scheduleFollowUp(group: string, userId: string, attempt: number): void {
    const key = this.followUpKey(group, userId);
    const delay = AWAITING_DOOR_FOLLOW_UP_MS[attempt];
    const entry: FollowUp = { timer: undefined, attempt };
    // The attempt is a job of the stack: a logout's quiesce waits for one in flight, and a
    // stop under it is said as a stop.
    // MUTATION: started unowned — the logout closes the database under it (`[LocalDb] not
    //   initialized`, an ERROR).
    // A failure that says nothing about the reach (offline, a timeout, the gateway starting:
    // `isRetryableFailure`) keeps the series: its next attempt is scheduled, within the same
    // bound. Any other failure ends it (this entry, not a newer one started
    // meanwhile) and is said by the job's failure line; the failure is rethrown.
    // MUTATION: every failure ends the series — one offline attempt and the copy waits for boot.
    entry.timer = this.setTimer(() => {
      this.deps.run("glog.awaiting_copy_follow_up", () =>
        this.followUpAttempt(group, userId, entry).catch((err: unknown) => {
          if (this.followUps.get(key) !== entry) throw err;
          if (!this.stopped && isRetryableFailure(err)) {
            logger.info("glog.awaiting_copy_follow_up_retryable", {
              conversation_id: group,
              attempt: attempt + 1,
              error: errorName(err),
            });
            this.nextFollowUp(group, userId, attempt);
            return;
          }
          this.followUps.delete(key);
          throw err;
        }),
      );
    }, delay);
    this.followUps.set(key, entry);
    logger.info("glog.awaiting_copy_follow_up_scheduled", {
      conversation_id: group,
      attempt: attempt + 1,
      delay_ms: delay,
    });
  }

  private async followUpAttempt(group: string, userId: string, entry: FollowUp): Promise<void> {
    const key = this.followUpKey(group, userId);
    const held = this.followUps.get(key);
    const attempt = entry.attempt;
    // Ended meanwhile (a door, the stop), or replaced by another series — a lifetime timer is not
    // cancelled by `endFollowUp`, so the entry itself, not its attempt number, says it is current.
    if (this.stopped || held !== entry) return;
    const before = await this.planReach(group, [userId]);
    if (before.viaLog.length === 0) {
      this.endFollowUp(group, userId, "door-held-or-not-member");
      return;
    }
    logger.info("glog.awaiting_copy_follow_up", { conversation_id: group, attempt: attempt + 1 });
    await this.reachNow(group, "awaiting-door-follow-up", false);
    if (this.stopped || this.followUps.get(key) !== held) return;
    const after = await this.planReach(group, [userId]);
    if (after.viaLog.length === 0) {
      this.endFollowUp(group, userId, "door-held-or-not-member");
      return;
    }
    this.nextFollowUp(group, userId, attempt);
  }

  /** After attempt `attempt`: the next one of the series, or the series is spent. */
  private nextFollowUp(group: string, userId: string, attempt: number): void {
    if (attempt + 1 < AWAITING_DOOR_FOLLOW_UP_MS.length) {
      this.scheduleFollowUp(group, userId, attempt + 1);
      return;
    }
    this.followUps.delete(this.followUpKey(group, userId));
    logger.info("glog.awaiting_copy_follow_up_spent", {
      conversation_id: group,
      attempts: AWAITING_DOOR_FOLLOW_UP_MS.length,
    });
  }

  /** The follow-up of `userId` in `group` ends (a door is held), said with why. */
  private endFollowUp(group: string, userId: string, why: string): void {
    const key = this.followUpKey(group, userId);
    const held = this.followUps.get(key);
    if (!held) return;
    this.clearTimer(held.timer);
    this.followUps.delete(key);
    logger.info("glog.awaiting_copy_follow_up_ended", {
      conversation_id: group,
      attempt: held.attempt + 1,
      why,
    });
  }

  /**
   * A door from `userId` arrived by any road (`DOORS_CHANGED`): its follow-ups end, in every
   * group, and the notices owed it are paid in each group that owes one.
   */
  async doorArrived(userId: string): Promise<void> {
    for (const key of [...this.followUps.keys()]) {
      const [group, u] = key.split("\u0000");
      if (u === userId) this.endFollowUp(group, u, "door-arrived");
    }
    for (const [conv, owed] of [...this.noticesOwed]) {
      if (owed.has(userId)) await this.payOwedNotices(conv);
    }
  }

  /**
   * Who of `userIds` the group of `conversationId` (a room's parent) reaches through its log: an
   * ACCEPTED member of a live group this device holds no live door from (`viaLog`); the rest are
   * left to their own road.
   */
  private async planReach(
    conversationId: string,
    userIds: readonly string[],
  ): Promise<{ group: string; viaLog: string[]; rest: string[] }> {
    return this.deps.db.runInTransaction(async tx => {
      const room = await tx.get<{ parent_group_id: string }>(
        `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
        [conversationId],
      );
      const group = room?.parent_group_id ?? conversationId;
      const s = await this.deps.store.load(group, tx);
      if (!s?.head || s.state !== "live")
        return { group, viaLog: [] as string[], rest: [...userIds] };
      const viaLog: string[] = [];
      const rest: string[] = [];
      for (const u of userIds) {
        const m = s.head.link.members.find(x => x.userId === u);
        if (m && m.status === "ACCEPTED" && !(await this.deps.peers.hasLiveDoorFrom(u, tx))) {
          viaLog.push(u);
        } else {
          rest.push(u);
        }
      }
      return { group, viaLog, rest };
    });
  }

  /** The group of `conversationId` (a room's parent), reached for the users it can reach. */
  private async reachForUsers(
    conversationId: string,
    userIds: readonly string[],
    reason: "trust",
  ): Promise<{ group: string; rest: string[] }> {
    const plan = await this.planReach(conversationId, userIds);
    if (plan.viaLog.length > 0) {
      logger.info("glog.trust_via_reach", {
        conversation_id: plan.group,
        users: plan.viaLog.length,
      });
      await this.reachNow(plan.group, reason, false);
    }
    return { group: plan.group, rest: plan.rest };
  }

  /**
   * A deposit waits for a sender this device holds no roster of (`senderUnknown`). Every live
   * group whose head lists that account as a member this device holds no live door from is
   * reached now: the pass opens the box the sender put for this account and adopts its door,
   * which makes the waiting deposit due again (`DOORS_CHANGED`). A sender no live group lists
   * is not the group's to reach and is left to its own road. Answers whether this device holds a
   * live door from the sender after the reach (false when no group was reached).
   * MUTATION: nothing reached — the wake a stranger co-member sends after putting its box waits
   * for a roster only that box gives, and the member's key never reaches it.
   */
  async reachSender(senderUserId: string): Promise<boolean> {
    const convs = await this.deps.db.runInTransaction(async tx => {
      const out: string[] = [];
      for (const conv of await this.deps.store.liveConversations(tx)) {
        const s = await this.deps.store.load(conv, tx);
        if (!s?.head) continue;
        if (!s.head.link.members.some(m => m.userId === senderUserId)) continue;
        if (await this.deps.peers.hasLiveDoorFrom(senderUserId, tx)) return [];
        out.push(conv);
      }
      return out;
    });
    if (convs.length === 0) return false;
    logger.info("glog.reach_sender", { groups: convs.length });
    for (const conv of convs) await this.reachNow(conv, "sender", false);
    const reached = await this.deps.db.runInTransaction(tx =>
      this.deps.peers.hasLiveDoorFrom(senderUserId, tx),
    );
    logger.info("glog.reach_sender_done", { groups: convs.length, door: reached });
    return reached;
  }

  /**
   * The group's log read to its tail and its duties run, measured: `read_ms` the
   * catch-up (its reads and the pages' commits), `apply_ms` the pages' duties (`afterReport`),
   * `entries` applied, the tail before and after. Said as `event`.
   */
  private async catchUpMeasured(
    conv: string,
    event: string,
    fields: Record<string, unknown> = {},
  ): Promise<"read" | "waiting"> {
    const tailFrom = await this.deps.db.runInTransaction(
      async tx => (await this.deps.store.load(conv, tx))?.tailRev ?? null,
    );
    const readAt = Date.now();
    // A rate-limited read waits for the server's `retry_after` and is run again then, by name.
    const reports = await this.readOrWait(conv, event);
    if (reports === null) return "waiting";
    const readMs = Date.now() - readAt;
    const applyAt = Date.now();
    for (const r of reports) await this.afterReport(conv, r);
    let tailTo = tailFrom;
    for (const r of reports) if (r.tailRev !== null) tailTo = r.tailRev;
    logger.info(event, {
      conversation_id: conv,
      ...fields,
      read_ms: readMs,
      apply_ms: Date.now() - applyAt,
      entries: reports.reduce((n, r) => n + r.entriesApplied, 0),
      tail_from: tailFrom,
      tail_to: tailTo,
    });
    return "read";
  }

  /**
   * A sender key named a log state this device has not read (`askForState`): the group's log
   * read now, said as `glog.read_for_key`. Its head move applies the parked key.
   *
   * With no log row for the group (a key that came before this device followed it) there is nothing to read: the follow that would start the log is started again — a
   * sibling's secret kept from a follow that did not finish (`followSibling`), or the held
   * invitation for the group (`heldInvitationsPass`). With neither, it is said by name
   * (`glog.read_for_key_no_log`): the key stays parked until a follow lands or its bound ends it.
   * MUTATION: read regardless — the catch-up finds no row and the parked key waits in silence.
   */
  async readForKey(conv: string): Promise<void> {
    const held = await this.deps.store.load(conv, this.deps.db);
    if (held) {
      await this.catchUpMeasured(conv, "glog.read_for_key");
      return;
    }
    const follow = this.siblingFollows.get(conv);
    if (follow) {
      logger.info("glog.read_for_key_follow", { conversation_id: conv, via: "sibling" });
      await this.runSiblingFollow(conv, follow);
      return;
    }
    // None in memory (a restart since it was kept): the kept row is followed.
    const kept = await this.deps.db.runInTransaction(tx => this.deps.store.siblingFollow(conv, tx));
    if (kept) {
      logger.info("glog.read_for_key_follow", { conversation_id: conv, via: "sibling_kept" });
      let f: (SiblingSecret & SiblingFollowKept) | null;
      try {
        f = await this.openKeptSibling(conv, kept);
      } catch (err) {
        if (err instanceof HistoryLockedError) {
          // Kept, and followed by the pass the unlock runs (`followKeptSiblings`).
          logger.info("glog.read_for_key_locked", { conversation_id: conv });
          armReopenJob(REOPEN_JOBS.groupLog);
          return;
        }
        throw err;
      }
      if (f) await this.followSibling(conv, f);
      return;
    }
    const invited = (
      await this.deps.db.runInTransaction(tx => this.deps.store.invitationsIn(tx))
    ).some(i => i.conversationId === conv);
    if (invited) {
      logger.info("glog.read_for_key_follow", { conversation_id: conv, via: "invitation" });
      await this.heldInvitationsPass("key");
      return;
    }
    logger.warn("glog.read_for_key_no_log", { conversation_id: conv });
  }

  /**
   * A carried roster proof advanced `userId`'s roster to `rosterVersion`: every live
   * group whose head lists the account reads its log now, once per advance per group. A new
   * device of the account is announced by its account's `keys` entry, and the device's sender key
   * names that entry's rev; the entry's notice reaches this device only over a door, which may be
   * mid-rotation — read here, the key is applied when it arrives, never parked behind a log read.
   * MUTATION: not read — the new device's first key parks, and the read it asks for comes after.
   * MUTATION: read for every proof — one sender's repeated proofs re-read every group each time.
   */
  async readOnRosterAdvance(userId: string, rosterVersion: number): Promise<number> {
    const convs = await this.deps.db.runInTransaction(async tx => {
      const out: string[] = [];
      for (const conv of await this.deps.store.liveConversations(tx)) {
        const s = await this.deps.store.load(conv, tx);
        if (!s?.head || s.state !== "live") continue;
        if (!s.head.link.members.some(m => m.userId === userId)) continue;
        out.push(conv);
      }
      return out;
    });
    let read = 0;
    for (const conv of convs) {
      const key = `${conv}\u0000${userId}\u0000${rosterVersion}`;
      if (this.rosterAdvancesRead.has(key)) continue;
      this.rosterAdvancesRead.add(key);
      try {
        const done = await this.catchUpMeasured(conv, "glog.read_on_roster_advance", {
          roster_version: rosterVersion,
        });
        if (done === "waiting") {
          // Only waiting (rate-limited): not an advance read — the next proof of it asks again.
          // MUTATION: recorded and counted — a re-run that then fails is never asked again.
          this.rosterAdvancesRead.delete(key);
          continue;
        }
      } catch (err) {
        // Not read: the next proof of the same advance may ask again.
        this.rosterAdvancesRead.delete(key);
        throw err;
      }
      read++;
    }
    return read;
  }

  // ── a log never opened asks its siblings (migration 0327) ─────

  /**
   * A log with no head is owed a judgement of its state (in the caller's transaction): one row per
   * log, `reread` when the secrets held grew and the reading must start over. False (nothing
   * owed) when the log has a head or is not held.
   */
  private async oweSecretWant(conv: string, reread: boolean, tx: Tx): Promise<boolean> {
    const s = await this.deps.store.load(conv, tx);
    if (!s || s.head) return false;
    const held = await this.deps.memberKeys.heldState(conv, tx);
    await this.deps.store.oweSecretWant(conv, held, reread, this.deps.nowMs(), tx);
    return true;
  }

  /**
   * The owed row judged in `tx`, after a reading: a head takes it (`opened`); a reading owed again
   * (secrets grew since) leaves it (`reread`); otherwise the siblings are asked and the row is
   * taken in this transaction (`asked`) — the one ask of this state. `none`: nothing owed.
   * MUTATION: the row kept after the ask — every pass asks the same state again.
   */
  private async judgeSecretWant(
    conv: string,
    tx: Tx,
  ): Promise<"opened" | "asked" | "reread" | "none"> {
    const row = await this.deps.store.secretWantOwed(conv, tx);
    if (!row) return "none";
    const s = await this.deps.store.load(conv, tx);
    if (!s || s.head) {
      await this.deps.store.takeSecretWant(conv, tx);
      return "opened";
    }
    if (row.reread) return "reread";
    const k = await this.deps.memberKeys.wantUnopened(conv, tx);
    await this.deps.store.takeSecretWant(conv, tx);
    logger.info("glog.secret_want_sent", { conversation_id: conv, k, held: row.held });
    return "asked";
  }

  /**
   * Every owed secret want (migration 0327), whatever process owed it: run at the stack's attach
   * and daily. A failure is said by name and the row stays for the next pass; one group's failure
   * does not hold the others back. Answers how many settled.
   */
  async secretWantsOwed(): Promise<number> {
    const owed = await this.deps.db.runInTransaction(tx => this.deps.store.secretWantsOwed(tx));
    let done = 0;
    for (const conv of owed) {
      if (this.stopped) break;
      try {
        const outcome = await this.settleSecretWant(conv);
        logger.info("glog.secret_want_settled", { conversation_id: conv, outcome });
        done++;
      } catch (err) {
        logger.warn("glog.secret_want_failed", { conversation_id: conv, error: errorText(err) });
      }
    }
    return done;
  }

  /**
   * One log's owed state settled (single flight per log): read again from its start when owed
   * (`rewindReading` + `beginAfterLoss`, the secrets and the receipts held kept), read on, then
   * judged (`judgeSecretWant`). Runs until no row is owed: a growth during a run is the next turn.
   */
  settleSecretWant(conv: string): Promise<SecretWantOutcome> {
    const running = this.secretWantRuns.get(conv);
    if (running) return running;
    const run = (async (): Promise<SecretWantOutcome> => {
      let last: SecretWantOutcome = "none";
      try {
        while (!this.stopped) {
          const row = await this.deps.db.runInTransaction(tx =>
            this.deps.store.secretWantOwed(conv, tx),
          );
          if (!row) return last;
          if (row.reread) {
            const reread = await this.readAgainFromStart(conv);
            if (reread !== "read") {
              last = reread;
              continue;
            }
          }
          for (const r of await this.deps.reader.catchUp(conv)) await this.afterReport(conv, r);
          const judged = await this.deps.db.runInTransaction(tx => this.judgeSecretWant(conv, tx));
          if (judged === "opened" || judged === "asked") last = judged;
        }
        return last;
      } finally {
        this.secretWantRuns.delete(conv);
      }
    })();
    this.secretWantRuns.set(conv, run);
    return run;
  }

  /**
   * The reading of a log with no head starts over, from the log's oldest kept entry, with every
   * secret held now: entries already passed as NO_KEY are opened by a
   * secret that arrived after them. A log that has a head meanwhile is not touched (`opened`).
   */
  private async readAgainFromStart(
    conv: string,
  ): Promise<"read" | "opened" | "not_live" | "refused" | "none"> {
    const logId = await this.deps.db.runInTransaction(async tx => {
      const s = await this.deps.store.load(conv, tx);
      return s && !s.head ? s.logId : null;
    });
    if (!logId) {
      const taken = await this.deps.db.runInTransaction(tx =>
        this.deps.store.takeSecretWant(conv, tx),
      );
      return taken ? "opened" : "none";
    }
    const ans = await this.deps.transport.read({
      logId,
      sinceRev: 0,
      readToken: await this.deps.tokens.readToken(),
      wantKept: true,
      morePages: { readToken: () => this.deps.tokens.readToken() },
    });
    return this.deps.db
      .runInTransaction(async tx => {
        const row = await this.deps.store.secretWantOwed(conv, tx);
        if (!row) return "none" as const;
        const s = await this.deps.store.load(conv, tx);
        if (!s || s.head) {
          await this.deps.store.takeSecretWant(conv, tx);
          return "opened" as const;
        }
        if (ans.state !== "live") {
          await this.deps.store.takeSecretWant(conv, tx);
          logger.warn("glog.secret_reread_dropped", { conversation_id: conv, why: "log_not_live" });
          return "not_live" as const;
        }
        // A log held as an INVITEE (its own invite's join floor, `beginAsInvitee`) is never
        // rewound: its reading starts at its invite, from the invitation's keys, which a reading
        // from the oldest kept entry would drop. Refused by name, the row taken.
        // MUTATION: not checked — an invitee's anchor reading is replaced by a sibling's.
        if ((await this.deps.store.peer(conv, this.deps.selfUserId, tx))?.inviteRev != null) {
          await this.deps.store.takeSecretWant(conv, tx);
          logger.warn("glog.secret_reread_refused", {
            conversation_id: conv,
            reason: "GROUP_SECRET_REREAD_INVITEE",
          });
          return "refused" as const;
        }
        // MUTATION: read on from the tail — every entry passed as NO_KEY stays unread for good.
        await this.deps.store.rewindReading(conv, tx);
        const r = await this.deps.applier.beginAfterLoss(
          conv,
          s.logId,
          ans.oldestRev,
          ans.genesis,
          (ans.kept ?? []).filter(x => x.rev !== 0),
          tx,
        );
        if (!r.ok) {
          // Rolled back whole (the rewind with it): the log stays as it was, the row is taken.
          throw new SecretRereadRefused(r.reason);
        }
        await this.deps.store.secretWantReread(conv, tx);
        logger.info("glog.secret_reread", { conversation_id: conv, held: row.held });
        return "read" as const;
      })
      .catch(async err => {
        if (!(err instanceof SecretRereadRefused)) throw err;
        await this.deps.db.runInTransaction(tx => this.deps.store.takeSecretWant(conv, tx));
        logger.warn("glog.secret_reread_dropped", { conversation_id: conv, why: err.reason });
        return "refused" as const;
      });
  }

  // ── controls ──────────────────────────────────────────────────────────────

  async onControl(
    from: { userId: string; deviceId: string },
    c: GroupLogControl,
    tx: Tx,
  ): Promise<void> {
    if (c.type === "glog.invite") {
      await this.onInvitation(from, c, tx);
      return;
    }
    const conv = await this.deps.store.conversationOfLog(c.logId, tx);
    if (!conv && c.type === "group.secret" && c.conversationId) {
      // A sibling's create or accept: only this account's own devices are believed.
      if (from.userId !== this.deps.selfUserId) {
        logger.warn("glog.secret_refused", { reason: "GROUP_SECRET_NOT_OWN_ACCOUNT" });
        return;
      }
      const target = c.conversationId;
      const secret: SiblingSecret = {
        logId: c.logId,
        secrets: c.secrets,
        ownerRoots: c.ownerRoots,
      };
      // Kept in this transaction, so a process killed before the follow below ends
      // follows it at the duties' next start (`followKeptSiblings`).
      // MUTATION: held only in the job's closure — the deposit is consumed and the group lost.
      const kept = await this.keepSiblingSecret(target, from.deviceId, secret, tx);
      this.deps.afterCommit(
        tx,
        async () => {
          // Followed again until it is (`followSibling`): a failure here used to lose the
          // secret, and every key that came next waited on a log this device never started.
          await this.followSibling(target, { ...secret, ...kept });
        },
        "glog.follow_as_sibling",
      );
      return;
    }
    if (!conv && c.type === "glog.notice") {
      // A notice for the log of an invitation this device holds and has not followed yet: the
      // log moved, so the follow is tried again now, never dropped as unknown.
      const inv = (await this.deps.store.invitationsIn(tx)).find(i =>
        constantTimeEqual(i.logId, c.logId),
      );
      if (inv) {
        logger.info("glog.notice_for_held_invitation", { conversation_id: inv.conversationId });
        this.deps.afterCommit(
          tx,
          () => this.heldInvitationsPass("notice"),
          "glog.held_invitations",
        );
        return;
      }
    }
    if (c.type === "group.rejoin-ask" && c.announce) {
      // A co-member's re-announce of a group this device lost with every device of
      // its account (an index entry that never landed), whether or not it follows the log yet.
      await this.takeAnnounce(from, c.logId, c.announce, tx);
      return;
    }
    if (!conv) {
      // A notice for a log this device does not follow is dropped by name (a wake).
      logger.info("glog.control_unknown_log", { type: c.type });
      return;
    }
    switch (c.type) {
      case "glog.notice": {
        const held = await this.deps.applier.noteReceipt(conv, c.rev, c.entryHash, c.receipt, tx);
        if (held === "invalid") {
          logger.warn("glog.notice_receipt_invalid", { rev: c.rev });
          return;
        }
        // The notice is a reference: its entry is read from the log. Until a read serves
        // it, the receipt is HELD (`noteReceipt`) — the named wait: the next read (this one
        // again at the server's `retry_after` when it was rate-limited, the group opened, the
        // daily read) applies it, and a read that stops below it
        // twice is `GROUP_LOG_WITHHELD`. Never dropped.
        this.deps.afterCommit(
          tx,
          async () => {
            try {
              // Rate-limited: the receipt stays held and the read is run again at the server's
              // `retry_after` (`waitOutRateLimit`), said by name — never this job's ERROR.
              // MUTATION: `reader.catchUp` straight — the limit is an ERROR and the read waits for
              //   the next notice or the daily read.
              const reports = await this.readOrWait(conv, "notice");
              if (reports === null) return;
              for (const r of reports) await this.afterReport(conv, r);
            } catch (err) {
              logger.warn("glog.notice_entry_unread", {
                conversation_id: conv,
                rev: c.rev,
                error: errorText(err),
              });
              throw err;
            }
          },
          "glog.read_on_notice",
        );
        this.passIfHeld(tx);
        return;
      }
      case "glog.slot":
        // A co-member changed the pair (it adopted this account's door, or put a
        // box for it): the boxes are opened and the slots read now, and this device's own box
        // for it written if the pair still lacks one — the whole reach pass, never the slots
        // alone (a slot is accepted only through a door, and the door comes in a box).
        // MUTATION: `readSlots` alone — the box the wake is about is never opened, the slot
        // waits GROUP_SLOT_AWAITING_DOOR, and neither side holds the other's roster.
        this.deps.afterCommit(
          tx,
          async () => {
            await this.reachNow(conv, "slot", false);
          },
          "glog.reach_on_slot",
        );
        this.passIfHeld(tx);
        return;
      case "group.secret": {
        const got = await this.deps.memberKeys.onSecret(from, conv, c.secrets, c.ownerRoots, tx);
        // A log held with no head is read again from its start, only when the set
        // of secrets held GREW (a duplicate or a refused secret reads nothing again).
        // MUTATION: re-read on every `group.secret` — each replayed answer reads the log again.
        if (got === "new" && (await this.oweSecretWant(conv, true, tx))) {
          this.deps.afterCommit(
            tx,
            async () => {
              // Rate-limited: its row stays owed and it is settled again at the server's
              // `retry_after` (`waitOutRateLimit`), said by name — never this job's ERROR.
              // MUTATION: `settleSecretWant` straight — the limit is an ERROR, settled at the daily.
              const outcome = await this.settleSecretWantOrWait(conv, "secret");
              if (outcome === null) return;
              logger.info("glog.secret_want_settled", { conversation_id: conv, outcome });
            },
            "glog.secret_reread",
          );
        }
        return;
      }
      case "group.secret-want":
        await this.deps.memberKeys.onWant(from, conv, c.k, tx);
        return;
      case "group.rejoin-request":
        this.deps.afterCommit(
          tx,
          () =>
            this.onRejoinRequest(conv, from, c.request, c.door).then(outcome => {
              // Every verdict said by name: a refused rejoin used to vanish.
              logger.info("glog.rejoin_request_judged", { outcome });
            }),
          "glog.rejoin_request",
        );
        return;
      case "group.rejoin-ask": {
        this.deps.afterCommit(
          tx,
          () => this.requestRejoin(conv).then(() => undefined),
          "glog.rejoin_ask",
        );
        return;
      }
      case "group.leave-request":
        this.deps.afterCommit(
          tx,
          () => this.onLeaveRequest(conv, from, c.link, c.deviceProof).then(() => undefined),
          "glog.leave_request",
        );
        return;
    }
  }

  /**
   * An admin's verification of a rejoin request: the requester listed ACCEPTED and not
   * the owner, its request signed under the `I_acct` the log records, its door proved by
   * `door.keys` (that roster's account and key), the claim's device proof under that
   * roster; then a `rejoin` is queued (one per member per cause) and the door adopted.
   */
  async onRejoinRequest(
    conv: string,
    from: { userId: string; deviceId: string },
    requestBytes: Uint8Array,
    door: import("@/data/crypto/v2/glogMember").BoxDoor,
  ): Promise<string> {
    let req;
    try {
      req = decodeRejoinRequest(requestBytes);
    } catch {
      return "GROUP_REJOIN_REQUEST_MALFORMED";
    }
    const pre = await this.deps.db.runInTransaction(async tx => {
      const s = await this.deps.store.load(conv, tx);
      const keys =
        s?.setGen != null ? (await this.deps.store.genKeys(conv, tx)).get(s.setGen) : null;
      const prev = (await this.deps.store.memberKeys(conv, tx)).get(from.userId) ?? null;
      return { s, admin: !!keys?.adminSecret, prev };
    });
    const s = pre.s;
    if (!s?.head || s.state !== "live") return "GROUP_LOG_NOT_LIVE";
    // A non-admin that receives a request drops it by name.
    if (!pre.admin) return "GROUP_REJOIN_NOT_AN_ADMIN";
    const member = s.head.link.members.find(m => m.userId === from.userId);
    if (!member || member.status !== "ACCEPTED") return "GROUP_REJOIN_NOT_MEMBER";
    if (member.role === "OWNER") return "GROUP_REJOIN_OWNER_WITHOUT_ROOT";
    if (req.claim.record.accountId !== from.userId) return "GROUP_REJOIN_NOT_SENDERS";
    if (
      !verifyRejoinRequestSignature(req, member.accountPublicKey) ||
      !verifyKeysClaimSignature(req.claim, member.accountPublicKey)
    ) {
      return "GROUP_REJOIN_SIGNATURE";
    }
    let proof;
    try {
      proof = await this.deps.peers.proveDoor(door, from.userId);
    } catch (err) {
      // The network is not a verdict: thrown, so the job says it failed and the
      // requester's next ask is judged afresh; only what the door's answer proves refuses.
      // MUTATION: every failure named DOOR_UNPROVED — a timeout refuses a member for good.
      if (isRetryableFailure(err)) throw err;
      return "GROUP_REJOIN_DOOR_UNPROVED";
    }
    if (!constantTimeEqual(proof.accountPublicKey, member.accountPublicKey)) {
      return "GROUP_REJOIN_KEY_MISMATCH";
    }
    // The device that deposited the request is one the proved roster lists, as a leave
    // request's is: a revoked device, which still holds `I_acct`, cannot ask in its stead.
    // MUTATION: unchecked — a revoked phone rejoins the account it was removed from.
    if (!proof.devices.has(from.deviceId)) return "GROUP_REJOIN_DEVICE_NOT_LISTED";
    const v = this.deps.claims.verify(req.claim, {
      accountPublicKey: member.accountPublicKey,
      previousHead: pre.prev?.rosterHead ?? null,
      requireDevice: true,
    });
    if (!v.ok) return v.reason;
    if (pre.prev && req.tail.rev < pre.prev.keysRev) return "GROUP_REJOIN_REPLAY";
    const key = `${conv}:rejoin:${from.userId}:${s.setGen}`;
    if (this.rekeysQueued.has(key)) return "coalesced";
    this.rekeysQueued.add(key);
    try {
      await this.deps.db.runInTransaction(async tx => {
        if (!(await this.deps.peers.hasLiveDoorFrom(from.userId, tx))) {
          await this.deps.peers.adoptDoorFrom(tx, from.userId, conv, door);
        }
        await enqueueGroupLogChange(
          tx,
          { outbox: this.deps.outbox, store: this.deps.store },
          { conversationId: conv, intent: { kind: "rejoin", request: toBase64(requestBytes) } },
        );
      });
    } catch (err) {
      // Nothing was queued: the next request is not coalesced into a rejoin that does not exist.
      // MUTATION: kept — every later request of this member is "coalesced" for the process's life.
      this.rekeysQueued.delete(key);
      throw err;
    }
    return "queued";
  }

  /** A member left out of a rekey appends its signed leave through an admin. */
  async onLeaveRequest(
    conv: string,
    from: { userId: string },
    link: Uint8Array,
    deviceProof: Uint8Array,
  ): Promise<string> {
    // The device signature keeps a revoked device, which still holds `I_acct`, from making a
    // member leave: verified under the roster `door.keys` proves, as a slot is verified.
    let proof;
    let dp;
    try {
      dp = decodeDeviceProof(deviceProof);
      proof = await this.deps.peers.proveDoor(null, from.userId);
    } catch {
      return "GROUP_LEAVE_REQUEST_UNPROVED";
    }
    const devKey = proof.devices.get(dp.deviceId);
    if (!devKey || !verifyEd25519Strict(dp.sig, leaveDeviceMessage(link), devKey)) {
      return "GROUP_LEAVE_REQUEST_DEVICE";
    }
    // The leave link itself is judged by every reader. Queued as a relayed link (no
    // `ends_self`, the admin's own token).
    await this.deps.db.runInTransaction(tx =>
      enqueueGroupLogChange(
        tx,
        { outbox: this.deps.outbox, store: this.deps.store },
        {
          conversationId: conv,
          intent: { kind: "relay-leave", link: toBase64(link), from: from.userId },
        },
      ),
    );
    return "queued";
  }

  // ── the member's ways back ───────────────────────────────

  /**
   * A listed member that cannot open the log with the keys it holds asks every admin it can
   * reach: a fresh member secret (held now, so the rejoin's rekey opens under it), its claim
   * with roster links and `sig_Idev`, bound to the tail it read, with a fresh door of its own.
   */
  async requestRejoin(
    conv: string,
    admins?: Array<{
      userId: string;
      viaDoor: import("@/data/crypto/v2/glogMember").BoxDoor | null;
    }>,
    opts: { owed?: boolean } = {},
  ): Promise<number> {
    try {
      return await this.requestRejoinSigned(conv, admins, opts.owed === true);
    } catch (err) {
      // Locked: nothing was drawn or sent (the transaction rolled back). A request to the
      // log's own admins is owed to the unlock, durably (`group_log_rejoin_owed`); one to
      // named admins (a way back, an announce) goes up by name, and its caller keeps it
      // pending.
      if (err instanceof AccountIdentityLockedError && !admins) {
        await this.deps.db.runInTransaction(tx =>
          this.deps.store.oweRejoin(conv, this.deps.nowMs(), tx),
        );
        logger.info("glog.rejoin_request_waits_unlock", { conversation_id: conv });
        armReopenJob(REOPEN_JOBS.groupLog);
        return 0;
      }
      throw err;
    }
  }

  private requestRejoinSigned(
    conv: string,
    admins?: Array<{
      userId: string;
      viaDoor: import("@/data/crypto/v2/glogMember").BoxDoor | null;
    }>,
    owedRun = false,
  ): Promise<number> {
    return this.deps.db.runInTransaction(async tx => {
      const st = this.deps.store;
      // A request to the log's own admins pays a rejoin owed since the lock, in this
      // transaction (rolled back with it, so a request that meets the lock stays owed). A run
      // of the owed requests asks only while the debt is still there: another run took it.
      if (!admins) {
        const wasOwed = await st.takeOwedRejoin(conv, tx);
        if (owedRun && !wasOwed) return 0;
      }
      const s = await st.load(conv, tx);
      if (!s || s.tailRev === null || !s.tailHash) return 0;
      const self = this.deps.selfUserId;
      // After a full loss this device holds no head: it asks the admins whose rejoin
      // boxes it opened, and they judge it from their own head.
      if (!s.head && !admins) return 0;
      const me = s.head?.link.members.find(m => m.userId === self);
      if (s.head && (!me || me.status !== "ACCEPTED" || me.role === "OWNER")) return 0;
      const { k, request } = await this.ownRejoinRequest(conv, tx);
      const targets =
        admins ??
        s
          .head!.link.members.filter(
            m => m.status === "ACCEPTED" && m.role === "ADMIN" && m.userId !== self,
          )
          .map(m => ({ userId: m.userId, viaDoor: null }));
      let sent = 0;
      for (const a of targets) {
        if (a.viaDoor) await this.deps.peers.adoptDoorFrom(tx, a.userId, conv, a.viaDoor);
        else if (!(await this.deps.peers.hasLiveDoorFrom(a.userId, tx))) {
          logger.info("glog.rejoin_request_waiting", { reason: "GROUP_PEER_NO_LIVE_DOOR" });
          continue;
        }
        const handed = await this.deps.peers.handDoorFor(tx, a.userId, conv);
        if ("refused" in handed) {
          logger.info("glog.rejoin_request_waiting", { reason: handed.refused });
          continue;
        }
        const door = handed.door;
        await this.deps.peers.sendControl(
          tx,
          a.userId,
          "group.rejoin-request",
          groupLogControlFields({
            type: "group.rejoin-request",
            logId: s.logId,
            request: encodeRejoinRequest(request),
            door,
          }),
          { conversationId: conv, delayMs: 0 },
        );
        sent++;
      }
      logger.info("glog.rejoin_requested", { log: hexOf(s.logId).slice(0, 8), k, sent });
      return sent;
    });
  }

  /**
   * A log the index (or a re-announce) names that this device does not follow (after a full
   * loss its account records name nothing): started as an anchor reader from the log's oldest
   * kept entry under `conversationId` (`beginAfterLoss`), opening nothing until a `rejoin`'s
   * rekey wraps it. With `provisionalSender` (a re-announce), it is marked provisional in the
   * same transaction.
   *
   * - `followed`: this device follows it now (or already did, under that id);
   * - `not-live`: the server says the log is deleted or moved — a fact about the log;
   * - `refused`: the id holds another log here, or the log's own chain did not verify — a fact
   *   about this device's state, never "the group is gone".
   */
  async followAfterLoss(
    logId: Uint8Array,
    conversationId: string,
    opts: { provisionalSender?: string } = {},
  ): Promise<"followed" | "not-live" | "refused"> {
    const ans = await this.deps.transport.read({
      logId,
      sinceRev: 0,
      readToken: await this.deps.tokens.readToken(),
      wantKept: true,
      morePages: { readToken: () => this.deps.tokens.readToken() },
    });
    if (ans.state !== "live") return "not-live";
    return this.deps.db.runInTransaction(async tx => {
      // Followed already under this id: only if it is THIS log (a conversation that holds
      // another log is not this one, and must never be marked as its follow).
      const held = await this.deps.store.load(conversationId, tx);
      if (held) {
        if (!constantTimeEqual(held.logId, logId)) {
          logger.warn("glog.way_back_follow_refused", { reason: "GROUP_CONVERSATION_HELD" });
          return "refused";
        }
        return "followed";
      }
      const r = await this.deps.applier.beginAfterLoss(
        conversationId,
        logId,
        ans.oldestRev,
        ans.genesis,
        (ans.kept ?? []).filter(k => k.rev !== 0),
        tx,
      );
      if (!r.ok) {
        logger.warn("glog.way_back_follow_refused", { reason: r.reason });
        return "refused";
      }
      if (opts.provisionalSender) {
        // MUTATION: marked in a later transaction — a crash between leaves a follow that looks
        // proven, under whatever key it was started.
        await this.deps.store.markProvisional(
          conversationId,
          logId,
          opts.provisionalSender,
          this.deps.nowMs(),
          tx,
        );
      }
      return "followed";
    });
  }

  /**
   * The announcing side: a co-member account's roster advanced by a RECOVERY link
   * (judged under its pinned key, `judgeServedChain`). For each live group both accounts are
   * ACCEPTED members of, where this account is the announcer (`recoveryAnnouncerOf`) and this
   * device its primary holding the group's CURRENT admin key, the group is re-announced to the
   * recovered account's devices — the log, the conversation and a door into this account, signed
   * with the admin key (`recoveryAnnounceMessage`: what the recovered device
   * checks against the log's own key chain before it believes any of it); never an owner root —
   * once per group and recovery link. The delivery waits for a door from the recovered device
   * like every pairwise control. Returns the groups announced.
   */
  async announceToRecovered(accountId: string, recoveryLink: string): Promise<number> {
    const self = this.deps.selfUserId;
    if (accountId === self || !this.deps.roster.isPrimary()) return 0;
    return this.deps.db.runInTransaction(async tx => {
      const st = this.deps.store;
      let announced = 0;
      for (const conv of await st.liveConversations(tx)) {
        const s = await st.load(conv, tx);
        if (!s?.head || s.state !== "live") continue;
        const target = s.head.link.members.find(m => m.userId === accountId);
        if (!target || target.status !== "ACCEPTED") continue;
        // The owner comes back by the root its index entry carries; without it, the log
        // refuses its rejoin (GROUP_REJOIN_OWNER_WITHOUT_ROOT), so nothing is announced to it.
        if (target.role === "OWNER") continue;
        if (recoveryAnnouncerOf(s.head.link.members, accountId) !== self) continue;
        const admin = await st.adminLayer(conv, tx);
        const seed = admin?.layer.adminSignSeed ?? null;
        if (
          !seed ||
          s.adminGen === null ||
          !s.adminPub ||
          !constantTimeEqual(ed25519PublicKey(seed), s.adminPub)
        ) {
          logger.warn("glog.recovery_announce_skipped", { reason: "GROUP_ANNOUNCER_NOT_ADMIN" });
          continue;
        }
        if (await st.recoveryAnnounced(s.logId, accountId, recoveryLink, tx)) continue;
        const handed = await this.deps.peers.handDoorFor(tx, accountId, conv);
        if ("refused" in handed) {
          logger.info("glog.recovery_announce_skipped", { reason: handed.refused });
          continue;
        }
        const adminSig = ed25519Sign(
          seed,
          recoveryAnnounceMessage({
            logId: s.logId,
            recoveredAccountId: accountId,
            conversationId: conv,
            doorId: handed.door.doorId,
            announcerAccountId: self,
            adminGen: s.adminGen,
          }),
        );
        await this.deps.peers.sendControl(
          tx,
          accountId,
          "group.rejoin-ask",
          groupLogControlFields({
            type: "group.rejoin-ask",
            logId: s.logId,
            announce: { conversationId: conv, door: handed.door, adminGen: s.adminGen, adminSig },
          }),
          { conversationId: conv, delayMs: this.jitter(NOTICE_JITTER_MAX_MS) },
        );
        await st.noteRecoveryAnnounce(s.logId, accountId, recoveryLink, this.deps.nowMs(), tx);
        announced++;
      }
      if (announced > 0) logger.info("glog.recovery_announced", { groups: announced });
      return announced;
    });
  }

  /**
   * The recovered side, in the deposit's transaction: a re-announce is taken only
   * within 30 days of this device's own recovery, at most `ANNOUNCES_PER_SENDER` logs per sender,
   * and kept (`group_log_announces_in`) so a transient failure is tried again on the daily pass;
   * a repeat from the same sender for the same log keeps the freshest door and runs nothing.
   *
   * Nothing it says is believed before the log proves it: the log is
   * followed under a key of its own (`provisionalKeyOf`, never a conversation id), the
   * announce's admin signature is checked against the log's own current admin key, and only
   * then is the conversation id it names claimed (still provisional until the first verified
   * entry confirms it) and a door adopted and handed.
   */
  private async takeAnnounce(
    from: { userId: string },
    logId: Uint8Array,
    announce: RecoveryAnnounce,
    tx: Tx,
  ): Promise<void> {
    if (
      !(await this.deps.store.recoveredSince(this.deps.nowMs() - RECOVERY_ANNOUNCE_WINDOW_MS, tx))
    ) {
      logger.info("glog.recovery_announce_dropped", { reason: "GROUP_ANNOUNCE_NOT_RECOVERING" });
      return;
    }
    const taken = await this.deps.store.putAnnounceIn(
      {
        logId,
        sender: from.userId,
        conversationId: announce.conversationId,
        announce: JSON.stringify(announceFields(logId, announce)),
        atMs: this.deps.nowMs(),
      },
      ANNOUNCES_PER_SENDER,
      tx,
    );
    if (taken === "capped") {
      // MUTATION: no cap — one account with a door makes the phone follow logs without bound.
      logger.warn("glog.recovery_announce_dropped", { reason: "GROUP_ANNOUNCE_SENDER_CAPPED" });
      return;
    }
    // Known already: the freshest copy is kept (`putAnnounceIn`) for the daily pass; a repeat
    // runs nothing now.
    // MUTATION: re-run on every repeat — a sender re-sending one announce drives reads unbounded.
    if (taken === "known") return;
    const sender = from.userId;
    this.deps.afterCommit(
      tx,
      () => this.onRecoveryAnnounce({ userId: sender }, logId, announce).then(() => undefined),
      "glog.recovery_announce",
    );
  }

  /**
   * The re-announces not settled yet — pending (a follow, a read or a send that failed) or
   * requested and not yet a member — worked again on the daily pass and at the stack's start,
   * within 30 days of this device's recovery. Returns the rejoin requests sent.
   */
  async retryAnnounces(): Promise<number> {
    const open = await this.deps.db.runInTransaction(async tx =>
      (await this.deps.store.recoveredSince(this.deps.nowMs() - RECOVERY_ANNOUNCE_WINDOW_MS, tx))
        ? this.deps.store.openAnnouncesIn(tx)
        : [],
    );
    let done = 0;
    for (const a of open) {
      let announce: RecoveryAnnounce | null;
      try {
        const c = readGroupLogControl(
          "group.rejoin-ask",
          JSON.parse(a.announce) as Record<string, unknown>,
        );
        announce = c.type === "group.rejoin-ask" ? c.announce : null;
      } catch {
        announce = null;
      }
      if (!announce) {
        await this.deps.db.runInTransaction(tx =>
          this.deps.store.settleAnnounceIn(
            a.logId,
            a.sender,
            "dropped",
            "GLOG_CONTROL_MALFORMED",
            tx,
          ),
        );
        continue;
      }
      try {
        const out = await this.onRecoveryAnnounce({ userId: a.sender }, a.logId, announce);
        // Asked again on every pass until the device is a member (an admin offline, a rejoin
        // that did not land): the 30 days bound it.
        if (out === "requested") done++;
      } catch (err) {
        logger.warn("glog.recovery_announce_retry_failed", { error: errorName(err) });
      }
    }
    return done;
  }

  /**
   * The recovered side: a re-announce from `from`.
   *
   * 1. The log is followed if it is not — under `provisionalKeyOf(log)`, a key of its own that
   *    claims no conversation (a sender's announce can no longer squat a real
   *    group's id) — and read, so its own key chain stands verified here.
   * 2. The announce's signature is checked against the log's CURRENT admin key: an admin of
   *    THIS log sent it and named THIS conversation. Otherwise it is dropped by name, and a
   *    follow it alone made is forgotten.
   * 3. Only then is the named conversation claimed (a provisional holder of it evicted to its
   *    own key; a proven log there refuses it), still provisional until the first verified
   *    entry confirms it, and the rejoin asked through the announcer's door (no door is
   *    adopted or handed before).
   *
   * Each step's outcome is recorded for the restore cover (`group_log_way_back_logs`, source
   * `announce`, which never writes over an index row). A transient failure leaves the announce
   * pending for `retryAnnounces`; never thrown.
   */
  async onRecoveryAnnounce(
    from: { userId: string },
    logId: Uint8Array,
    announce: RecoveryAnnounce,
  ): Promise<"requested" | "member" | "dropped" | "pending"> {
    const st = this.deps.store;
    const now = () => this.deps.nowMs();
    const settle = (state: "requested" | "member" | "dropped", error: string | null) =>
      this.deps.db.runInTransaction(tx =>
        st.settleAnnounceIn(logId, from.userId, state, error, tx),
      );
    if (announce.door.expiresMin * 60_000 <= now()) {
      await settle("dropped", "GROUP_ANNOUNCE_DOOR_EXPIRED");
      return "dropped";
    }
    const own = provisionalKeyOf(logId);
    let conv = await this.deps.db.runInTransaction(tx => st.conversationOfLog(logId, tx));
    try {
      if (!conv) {
        const followed = await this.followAfterLoss(logId, own, { provisionalSender: from.userId });
        if (followed !== "followed") {
          const reason = followed === "not-live" ? "GLOG_NOT_LIVE" : "GROUP_FOLLOW_REFUSED";
          await settle("dropped", reason);
          return "dropped";
        }
        conv = own;
      }
      await this.deps.reader.catchUp(conv);
    } catch (err) {
      logger.warn("glog.recovery_announce_failed", { error: errorName(err) });
      return "pending";
    }
    // A read of the log may have re-keyed it to the id an opened, verified entry proves.
    const held =
      (await this.deps.db.runInTransaction(tx => st.conversationOfLog(logId, tx))) ?? conv;
    const verdict = await this.deps.db.runInTransaction(async tx => {
      const s = await st.load(held, tx);
      if (!s) return { ok: false as const, reason: "GROUP_LOG_NOT_FOLLOWED" };
      // MUTATION: unchecked — anyone with a door names any log and any conversation id.
      const signedByAdmin =
        s.adminGen === announce.adminGen &&
        !!s.adminPub &&
        verifyEd25519Strict(
          announce.adminSig,
          recoveryAnnounceMessage({
            logId,
            recoveredAccountId: this.deps.selfUserId,
            conversationId: announce.conversationId,
            doorId: announce.door.doorId,
            announcerAccountId: from.userId,
            adminGen: announce.adminGen,
          }),
          s.adminPub,
        );
      if (!signedByAdmin) {
        // A follow this announce alone made goes with it; one the index or a proven read made
        // stays.
        if (held === own && (await st.isProvisional(own, tx))) {
          const others = (await st.openAnnouncesIn(tx)).filter(
            a => constantTimeEqual(a.logId, logId) && a.sender !== from.userId,
          );
          if (others.length === 0) await st.forget(own, tx);
        }
        await st.settleAnnounceIn(logId, from.userId, "dropped", "GROUP_ANNOUNCE_NOT_ADMIN", tx);
        return { ok: false as const, reason: "GROUP_ANNOUNCE_NOT_ADMIN" };
      }
      if (held !== own) return { ok: true as const, conv: held };
      // Claim the conversation the admin named, still provisional: a provisional holder of it
      // goes back to its own key; a log proven under it refuses the claim.
      const there = await st.load(announce.conversationId, tx);
      if (there && !constantTimeEqual(there.logId, logId)) {
        if (!(await st.isProvisional(announce.conversationId, tx))) {
          await st.settleAnnounceIn(
            logId,
            from.userId,
            "dropped",
            "GROUP_ANNOUNCE_CONVERSATION_HELD",
            tx,
          );
          return { ok: false as const, reason: "GROUP_ANNOUNCE_CONVERSATION_HELD" };
        }
        await st.moveProvisional(announce.conversationId, provisionalKeyOf(there.logId), tx);
      }
      await st.moveProvisional(own, announce.conversationId, tx);
      return { ok: true as const, conv: announce.conversationId };
    });
    if (!verdict.ok) {
      logger.warn("glog.recovery_announce_dropped", { reason: verdict.reason });
      return "dropped";
    }
    const target = verdict.conv;
    const s = await this.deps.db.runInTransaction(async tx => {
      await st.putWayBackLog(logId, target, "announce", "read", null, now(), tx);
      await st.rearmWayBack(tx);
      return st.load(target, tx);
    });
    this.deps.onWayBackNews?.();
    if (s?.head && s.mode !== "awaiting") {
      logger.info("glog.recovery_announce_member", { conversation_id: target });
      await settle("member", null);
      return "member";
    }
    let sent: number;
    try {
      sent = await this.requestRejoin(target, [{ userId: from.userId, viaDoor: announce.door }]);
    } catch (err) {
      logger.warn("glog.recovery_announce_failed", { error: errorName(err) });
      return "pending";
    }
    // Asked only when the request left: no pool door, a door refused, sends
    // nothing, and the announce stays pending for the next pass.
    // MUTATION: settled whatever was sent — a rejoin never sent is never asked again.
    if (sent === 0) return "pending";
    await settle("requested", null);
    return "requested";
  }

  /**
   * The announcing side's debt: every co-member account seen back from a recovery in
   * the last 30 days (`group_log_recovery_owed`, written with the roster that showed it) is
   * re-announced its shared groups — on the event, at the stack's start and on the daily pass,
   * so a group skipped once (no pool door, not the primary then, a failure) is announced later.
   */
  async announceOwed(): Promise<number> {
    const owed = await this.deps.db.runInTransaction(tx =>
      this.deps.store.recoveryOwed(this.deps.nowMs() - RECOVERY_ANNOUNCE_WINDOW_MS, tx),
    );
    let announced = 0;
    for (const o of owed) {
      try {
        announced += await this.announceToRecovered(o.accountId, o.recoveryLink);
      } catch (err) {
        logger.warn("glog.recovery_announce_failed", { error: errorName(err) });
      }
    }
    return announced;
  }

  /**
   * The owner's own way back: a device that holds the root of the log's owner
   * key (from the group index, after every device was lost) but no member secret the log
   * records for the account appends the owner's root entry itself: its signed rejoin request,
   * and a fresh owner root whose key becomes the log's (the lost devices held the old one).
   * Once while one is queued; nothing for a device that is not the owner's.
   */
  async queueOwnerRejoin(
    conv: string,
  ): Promise<"queued" | "current" | "not-owner" | "queued-already"> {
    return this.deps.db.runInTransaction(async tx => {
      const st = this.deps.store;
      const s = await st.load(conv, tx);
      if (!s?.head || s.tailRev === null || !s.ownerPub) return "not-owner";
      const me = s.head.link.members.find(m => m.userId === this.deps.selfUserId);
      if (!me || me.role !== "OWNER" || me.status !== "ACCEPTED") return "not-owner";
      if (!ownerRootAmong(await st.ownerRoots(conv, tx), s.logId, s.ownerPub)) return "not-owner";
      const rec = (await st.memberKeys(conv, tx)).get(this.deps.selfUserId);
      const secrets = (await st.secrets(conv, tx)).filter(x => x.kind === "member");
      if (rec?.keyCounter != null && secrets.some(x => x.keyCounter === rec.keyCounter)) {
        return "current";
      }
      for (const o of await st.overlaysOf(conv, tx)) {
        const i = JSON.parse(o.intent) as GroupLogIntent;
        if (i.kind === "root" && i.action === "owner-rejoin") return "queued-already";
      }
      const { request } = await this.ownRejoinRequest(conv, tx);
      const root = drawOwnerRoot();
      await st.putOwnerRoot(conv, root, tx);
      await enqueueGroupLogChange(
        tx,
        { outbox: this.deps.outbox, store: st },
        {
          conversationId: conv,
          intent: {
            kind: "root",
            action: "owner-rejoin",
            request: toBase64(encodeRejoinRequest(request)),
            ownerPubNext: ownerPubOfRoot(root, s.logId),
          },
        },
      );
      root.fill(0);
      logger.info("glog.owner_rejoin_queued", { log: hexOf(s.logId).slice(0, 8) });
      return "queued";
    });
  }

  /**
   * A fresh member secret (held now, so the rejoin's rekey opens under it), its claim with
   * roster links and `sig_Idev`, bound to the tail this device read: the account's signed
   * rejoin request, without its door.
   */
  private async ownRejoinRequest(
    conv: string,
    tx: Tx,
  ): Promise<{ k: number; request: ReturnType<typeof signRejoinRequest> }> {
    const st = this.deps.store;
    const s = (await st.load(conv, tx))!;
    const self = this.deps.selfUserId;
    const secrets = (await st.secrets(conv, tx)).filter(x => x.kind === "member");
    const rec = (await st.memberKeys(conv, tx)).get(self);
    // Read first — a record every admin would refuse throws by name
    // (`GroupKeysRecordUnusableError`) before a secret is drawn, and no request is sent.
    const rejoin = rejoinForClaim(this.deps.rejoinKey);
    // The request is the account's signature: unsealed before a secret is
    // drawn, so a locked device throws `AccountIdentityLockedError` with nothing written.
    const identity: AccountIdentityKeyPair = await this.deps.identity.unseal();
    try {
      const k = Math.max(rec?.keyCounter ?? -1, ...secrets.map(x => x.keyCounter)) + 1;
      const ms = randomBytes(32);
      await st.putSecret(conv, "member", k, ms, tx);
      const record = {
        ...recordFromSecret(self, k, ms, this.deps.roster.head(), 0),
        rejoin,
      };
      const { keysRev: _r, ...withoutRev } = record;
      void _r;
      const base = {
        logId: s.logId,
        record: withoutRev,
        rosterLinks: this.deps.roster.linksSince(rec?.rosterHead ?? null),
      };
      const claim = signKeysClaim(
        {
          ...base,
          deviceProof: encodeDeviceProof({
            deviceId: this.deps.device.deviceId,
            credential: this.deps.device.credential(),
            sig: this.deps.device.sign(keysClaimDeviceMessage(base)),
          }),
        },
        identity,
      );
      const request = signRejoinRequest(
        { logId: s.logId, claim, tail: { rev: s.tailRev!, hash: s.tailHash! } },
        identity,
      );
      return { k, request };
    } finally {
      identity.secretKey.fill(0);
    }
  }

  /**
   * What a reach pass leaves for the next start (`dailyLook`): the log's change mark, kept only
   * when the pass settled everything it found, read both indexes, and every index answer named
   * one and the same mark (each answer's mark is never newer than its own rows, whichever node
   * answered it). Anything else clears what was kept: the next start looks again. Written only
   * while the pass's epoch stands: a secret or an entry that landed during it leaves nothing.
   * MUTATION: the mark kept from the log's read instead of the index answers — a slot put between
   *   the read and the index is judged as seen.
   */
  private async keepOrClearLook(conv: string, r: ReachReport): Promise<void> {
    const { marks, slotIndexRead, boxIndexRead } = r.indexMarks;
    const first = marks[0] ?? null;
    const one =
      r.settled &&
      slotIndexRead &&
      boxIndexRead &&
      first !== null &&
      marks.every(m => m !== null && constantTimeEqual(m, first));
    await this.deps.db.runInTransaction(async tx => {
      if (one) await this.deps.store.putReachMark(conv, lookMark(first), r.epoch, tx);
      else await this.deps.store.clearReachMark(conv, tx);
    });
  }

  // ── the daily read ───────────────────────────────────────────

  /**
   * The once-a-day pass of one group, as an app that stays running makes it: the log read
   * (`dailyRead`), then the rest, the slots and boxes looked at whatever the change mark says
   * (`dailyLook`). `not-ready`: this device's own create is still queued, so the log does not
   * exist on the server yet and nothing of it is read, reached or drawn; the next pass reads it.
   * A log missing for a group whose create landed is still a failure (`GLOG_UNKNOWN`, thrown),
   * said by the caller by its own name. `waiting`: the read waits out the server's rate limit,
   * and the read and the look run at its time.
   */
  async daily(conv: string): Promise<"read" | "not-ready" | "waiting"> {
    const read = await this.dailyRead(conv, "daily");
    if (read === "not-ready" || read === "waiting") return read;
    if (read !== "ended") await this.dailyLook(conv, read, "daily");
    return "read";
  }

  /**
   * A start's (or the daily pass's) read of one group's log: to its tail, the pages' duties run,
   * then the owner's offer and rotation when owed. Answers the change mark of the read's last
   * answer for `dailyLook`. A read the server rate-limits never fails the group: it becomes the
   * group's named wait, which reads the log and runs the look at the server's time (`waiting`).
   * `ended`: the log ended, nothing of it is left to reach, draw or invite through.
   */
  async dailyRead(
    conv: string,
    cause: string,
  ): Promise<"not-ready" | "waiting" | "ended" | { mark: Uint8Array | null }> {
    // MUTATION: not asked — a group created moments ago is read before its log exists and the
    // pass says `glog.daily_group_failed {"error":"no such log"}`.
    if (await this.deps.db.runInTransaction(tx => this.deps.store.awaitsOwnCreate(conv, tx))) {
      return "not-ready";
    }
    // MUTATION: `reader.catchUp` straight — a limited read fails the group, and its log is not
    //   read again until the next launch.
    const read = await this.readOrWaitMarked(conv, `daily-${cause}`);
    if (read === null) {
      // The look follows the read at the server's time, as it follows it here.
      const w = this.rateLimitWaits.get(conv);
      if (w) w.reach = true;
      return "waiting";
    }
    for (const r of read.reports) await this.afterReport(conv, r);
    if (read.reports.some(r => r.gone)) return "ended";
    // An admin whose offer is not on record (made admin before this build, or a page lost).
    await this.deps.db.runInTransaction(tx => this.offerIfOwed(conv, tx));
    // MUTATION: not asked — the owner's groups keep an admin key a departed admin holds.
    await this.deps.db.runInTransaction(tx => this.rotationIfOwed(conv, tx));
    return { mark: read.changeMark };
  }

  /**
   * The rest of one group's check after its log was read (`dailyRead`): the slots and boxes,
   * the member keys due, the landed invitations.
   *
   * A START LOOKS AT THE SLOTS AND BOXES ONLY WHERE SOMETHING MAY BE NEW: the log's change mark
   * moved since the last look that settled (`keepOrClearLook`), none is kept or named, this
   * device's own slot is stale, or a box is owed (both decided from this device's rows alone).
   * The once-a-day pass (`daily`) looks whatever the mark says. The log's read is never skipped
   * by the mark, and a look asked for by a fact (a page that moved the set, a `glog.slot` wake, a
   * waiting copy, a send's trust ask) never asks it.
   * MUTATION: the look at every start — every launch walks every group's slots and boxes again.
   */
  async dailyLook(conv: string, read: { mark: Uint8Array | null }, cause: string): Promise<void> {
    // The slot is written only when the profile it carries moved and the event that said so
    // was lost (the app closed between a rotation and the write).
    const stale = await this.slotStaleForDaily(conv);
    const owed = await this.deps.reach.boxesOwed(conv);
    const kept = await this.deps.db.runInTransaction(tx => this.deps.store.reachMark(conv, tx));
    const due = cause === "daily" || read.mark === null || kept !== lookMark(read.mark);
    if (due || stale || owed) {
      await this.reachNow(conv, "daily", stale);
    } else {
      logger.info("glog.look_unchanged", { conversation_id: conv });
    }
    await this.deps.db.runInTransaction(tx => this.deps.memberKeys.runDue(tx));
    await this.sendLandedInvitations(conv);
  }

  /**
   * THIS ACCOUNT'S PROFILE KEY, OR A BLOCK, MOVED: every live group whose slot no
   * longer carries what it would carry now has it written again, by that group's
   * own reach pass (one at a time per group, the server's rate limit waited out).
   * Run when a rotation of this account's profile lands on this device, when a
   * sibling's new root arrives, and when a block of or by this account changes.
   * A group whose slot already says it costs one local read.
   *
   * EACH DEVICE WRITES ITS OWN. The slot is the account's, one row per generation,
   * and a device knows only what it wrote itself: every device whose own last write
   * carries the old stamp writes again, over the other's (the put count is merged
   * on `GLOG_SLOT_STALE`), with the same key and tier — both derive them from the
   * same root and the same rows. A reader takes a write as it takes any slot write:
   * by its slot_seq (`judgeSlot`).
   *
   * One group's failure is said by name and the others are written all the same;
   * the daily pass asks again (`daily`).
   * MUTATION: not run — the slot keeps the key of the epoch a set move last wrote,
   *   and a member reached only through the slot waits on a profile it cannot open.
   */
  async rewriteStaleSlots(reason: string): Promise<void> {
    const convs = await this.deps.db.runInTransaction(tx => this.deps.store.liveConversations(tx));
    for (const conv of convs) {
      if (this.stopped) return;
      try {
        if (!(await this.deps.reach.slotStale(conv))) continue;
        await this.reachNow(conv, reason, true);
      } catch (err) {
        logger.warn("glog.slot_rewrite_failed", {
          conversation_id: conv,
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * `slotStale` for the daily pass, which must run whatever it answers: the question
   * reads this account's profile root, and a root that cannot be read now (the
   * device locked) is no reason to skip a day's boxes and slots. Said by name and
   * read as "not stale"; the next pass asks again.
   * MUTATION: thrown — a locked phone's daily pass reads no box and no slot.
   */
  private async slotStaleForDaily(conv: string): Promise<boolean> {
    try {
      return await this.deps.reach.slotStale(conv);
    } catch (err) {
      logger.warn("glog.slot_stale_unread", {
        conversation_id: conv,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  /** The invitations this device has not started reading yet, and those it owes, once more. */
  dailyInvitations(): Promise<void> {
    return this.heldInvitationsPass("daily");
  }

  // ── the held-invitation pass ──────────────────────────

  /**
   * The invitations this device owes and those it holds, once more: run on facts — the deposit
   * that brought an invitation committed, the socket connected, the app came back from the
   * background, a control for the account landed while one is held, a notice arrived for a held
   * invitation's log — and by the daily read. A follow lost with its socket (the app went to the
   * background, the answer never came) was otherwise tried again only by the next daily read,
   * 12 to 36 hours later, and the group did not appear.
   *
   * One run at a time: a fact that arrives during a run makes it run once more, never twice in
   * parallel. Each invitation's failure is said by name with its count (`tries`) and the
   * invitation kept; the others are still followed. An invitation has no expiry of its own; what
   * ends one is a fact about its log — the log answers it was never created or is dropped
   * (`GLOG_UNKNOWN`), deleted or moved (`GLOG_GONE`, or a read that says so), or the read shows
   * the invitation refused — each dropped by name (`glog.invitation_dropped`,
   * `glog.invitation_refused`). Short of that it is kept and asked again on the next fact.
   * A log started whose first read failed is read again by the next run.
   */
  heldInvitationsPass(reason: string): Promise<void> {
    if (this.passRun) {
      this.passRerun = true;
      return this.passRun;
    }
    const run = async (): Promise<void> => {
      do {
        this.passRerun = false;
        await this.heldInvitationsOnce(reason);
      } while (this.passRerun);
    };
    this.passRun = run().finally(() => {
      this.passRun = null;
    });
    return this.passRun;
  }

  private passRun: Promise<void> | null = null;
  private passRerun = false;
  /** Logs started from an invitation whose first read did not finish: read by the next pass. */
  private readonly unreadAfterFollow = new Set<string>();

  /** A control landed for this account while an invitation is held: the pass runs after its commit. */
  private passIfHeld(tx: Tx): void {
    this.deps.afterCommit(
      tx,
      async () => {
        const held = await this.deps.db.runInTransaction(t => this.deps.store.invitationsIn(t));
        if (held.length > 0 || this.unreadAfterFollow.size > 0) {
          await this.heldInvitationsPass("control");
        }
      },
      "glog.held_invitations",
    );
  }

  private async heldInvitationsOnce(reason: string): Promise<void> {
    const owed = await this.deps.db.runInTransaction(tx =>
      this.deps.store.conversationsOwingInvitations(tx),
    );
    for (const conv of owed) {
      try {
        await this.sendLandedInvitations(conv);
      } catch (err) {
        logger.warn("glog.invitations_send_failed", {
          conversation_id: conv,
          reason,
          error: errorText(err),
        });
      }
    }
    const held = await this.deps.db.runInTransaction(tx => this.deps.store.invitationsIn(tx));
    for (const inv of held) await this.followHeld(inv.conversationId, reason);
    for (const conv of [...this.unreadAfterFollow]) {
      try {
        await this.readFollowed(conv);
      } catch (err) {
        logger.warn("glog.invitation_read_failed", {
          conversation_id: conv,
          reason,
          error: errorText(err),
        });
      }
    }
  }

  /** One held invitation followed; a failure keeps it, counted and said by name. */
  private async followHeld(conv: string, reason: string): Promise<void> {
    try {
      await this.followInvitation(conv);
    } catch (err) {
      if (err instanceof GlogUnknownError || err instanceof GlogGoneError) {
        await this.deps.db.runInTransaction(tx => this.deps.store.dropInvitationIn(conv, tx));
        logger.warn("glog.invitation_dropped", { conversation_id: conv, reason: err.code });
        return;
      }
      const tries = await this.deps.db.runInTransaction(async tx => {
        const cur = (await this.deps.store.invitationsIn(tx)).find(i => i.conversationId === conv);
        if (!cur) return null;
        await this.deps.store.putInvitationIn({ ...cur, tries: cur.tries + 1 }, tx);
        return cur.tries + 1;
      });
      logger.warn("glog.invitation_follow_failed", {
        conversation_id: conv,
        tries,
        reason,
        error: errorText(err),
      });
    }
  }

  /** A followed log read to its tail, its duties run; it leaves the re-read set once it is. */
  private async readFollowed(conv: string): Promise<void> {
    for (const r of await this.deps.reader.catchUp(conv)) await this.afterReport(conv, r);
    this.unreadAfterFollow.delete(conv);
  }

  // ── invitations ───────────────────────────────────────────────────────────

  /**
   * Each invitation an invite entry of this device owes, once that entry is applied here: the
   * invite secret and this device's door for the invitee, through the invitee's 1:1 door, U(0,
   * 10 min) behind the entry. An entry that was refused or superseded owes nothing; an
   * invitee this device holds no live door from waits for the next pass (`AWAITING_DOOR`).
   */
  async sendLandedInvitations(conv: string): Promise<number> {
    return this.deps.db.runInTransaction(async tx => {
      const owed = await this.deps.store.invitationsOut(conv, tx);
      if (owed.length === 0) return 0;
      const s = await this.deps.store.load(conv, tx);
      const overlays = new Set((await this.deps.store.overlaysOf(conv, tx)).map(o => o.intentId));
      let sent = 0;
      /** An owed invitation ended without being sent: said by name, its row dropped. */
      const drop = async (o: { intentId: string; invitee: string }, reason: string) => {
        await this.deps.store.dropInvitationOut(o.intentId, o.invitee, tx);
        logger.info("glog.invitation_dropped", { conversation_id: conv, reason });
      };
      /** An owed invitation kept for the next pass: said by name. */
      const wait = (reason: string) =>
        logger.info("glog.invitation_waiting", { conversation_id: conv, reason });
      for (const o of owed) {
        const mine = (await this.deps.store.entriesOfIntent(conv, o.intentId, tx))[0];
        if (!mine) {
          // Not landed: still queued (its overlay stands), or gone without an entry.
          if (!overlays.has(o.intentId)) await drop(o, "GROUP_INVITE_NOT_LANDED");
          else wait("GROUP_INVITE_QUEUED");
          continue;
        }
        if (mine.verdict !== "applied") {
          await drop(o, "GROUP_INVITE_REFUSED");
          continue;
        }
        if (!s?.head || s.state !== "live") {
          await drop(o, "GROUP_LOG_NOT_LIVE");
          continue;
        }
        const listed = s.head.link.members.find(m => m.userId === o.invitee);
        if (!listed || listed.status !== "INVITED") {
          // Answered, cancelled or removed since: nothing to tell.
          await drop(o, listed ? "GROUP_INVITE_ANSWERED" : "GROUP_INVITE_ENDED");
          continue;
        }
        if (!(await this.deps.peers.hasLiveDoorFrom(o.invitee, tx))) {
          wait("GROUP_PEER_NO_LIVE_DOOR");
          continue;
        }
        const genesisOwner = s.ownerChain.find(l => l.gen === 0);
        if (!genesisOwner) {
          // A started log always holds its genesis owner key: one that does not is a bug.
          logger.error("glog.invitation_waiting", undefined, {
            conversation_id: conv,
            reason: "GROUP_GENESIS_OWNER_KEY_MISSING",
          });
          continue;
        }
        const handed = await this.deps.peers.handDoorFor(tx, o.invitee, conv);
        if ("refused" in handed) {
          // A blocked invitee is told nothing; an empty pool refills on the door pass.
          if (handed.refused === "GROUP_PEER_BLOCKED") await drop(o, handed.refused);
          else wait(handed.refused);
          continue;
        }
        const door = handed.door;
        await this.deps.peers.sendControl(
          tx,
          o.invitee,
          "glog.invite",
          groupLogControlFields({
            type: "glog.invite",
            conversationId: conv,
            logId: s.logId,
            rev: mine.rev,
            entryHash: mine.entryHash,
            receipt: mine.receipt,
            inviteSecret: o.inviteSecret,
            genesisOwnerPub: genesisOwner.pub,
            door,
          }),
          { conversationId: conv, delayMs: this.jitter(NOTICE_JITTER_MAX_MS) },
        );
        await this.deps.store.dropInvitationOut(o.intentId, o.invitee, tx);
        sent++;
      }
      if (sent) logger.info("glog.invitations_sent", { conversation_id: conv, sent });
      return sent;
    });
  }

  /**
   * An invitation arrived (in the deposit's transaction): kept, and its log started after the
   * commit. A group this account blocked, or an inviter it blocked, is never told anything (an
   * invitation nobody answers). An invitation for a log this device already follows as a
   * member is a duplicate; one for another log under the same conversation id is refused.
   */
  private async onInvitation(
    from: { userId: string },
    c: Extract<GroupLogControl, { type: "glog.invite" }>,
    tx: Tx,
  ): Promise<void> {
    const blockedGroup = await tx.get<{ body: string }>(
      `SELECT body FROM account_records_local WHERE kind = 'group-block' AND key = ? AND deleted = 0`,
      [c.conversationId],
    );
    if (blockedGroup && (JSON.parse(blockedGroup.body) as { blocked?: boolean }).blocked === true) {
      logger.info("glog.invitation_dropped", { reason: "GROUP_BLOCKED" });
      return;
    }
    if (await this.deps.peers.isBlocked(from.userId, tx)) {
      logger.info("glog.invitation_dropped", { reason: "INVITER_BLOCKED" });
      return;
    }
    const held = await this.deps.store.load(c.conversationId, tx);
    /** Kept untold: judged after the read that catches the held log up. */
    let tellOwed = false;
    if (held && held.state === "live") {
      if (!constantTimeEqual(held.logId, c.logId)) {
        logger.warn("glog.invitation_dropped", { reason: "GROUP_INVITE_OTHER_LOG" });
        return;
      }
      const me = held.head?.link.members.find(m => m.userId === this.deps.selfUserId);
      if (held.tailRev !== null && held.tailRev >= c.rev) {
        // The head this device holds is at or past the invitation: it decides.
        if (me?.status === "ACCEPTED") {
          logger.info("glog.invitation_dropped", { reason: "GROUP_ALREADY_MEMBER" });
          return;
        }
      } else {
        // A head BEHIND the invitation never decides — "you are a member" and "I have
        // not read your removal yet" read the same there. The invitation's receipt is checked
        // first: a forged one is dropped at once and the live log is left as it is; a valid
        // one is held like a notice's (`noteReceipt`), so a read that stops below it twice is
        // GROUP_LOG_WITHHELD, and the invitation is kept. Listed ACCEPTED, it is told only once
        // the read shows it real (`followInvitation`).
        // MUTATION: the stale head decides — a removal released after its re-invitation leaves
        // the member removed with no invitation (i13).
        const receipt = await this.deps.applier.noteReceipt(
          c.conversationId,
          c.rev,
          c.entryHash,
          c.receipt,
          tx,
        );
        if (receipt !== "held") {
          logger.warn("glog.invitation_dropped", {
            reason: receipt === "invalid" ? "GLOG_RECEIPT_INVALID" : "GROUP_LOG_EQUIVOCATED",
          });
          return;
        }
        tellOwed = me?.status === "ACCEPTED";
      }
    }
    logger.info("glog.invitation_received", { conversation_id: c.conversationId });
    // The same invitation again (its log, its entry) is the one already held: told once.
    const prior = (await this.deps.store.invitationsIn(tx)).find(
      i =>
        i.conversationId === c.conversationId &&
        i.inviteRev === c.rev &&
        constantTimeEqual(i.logId, c.logId) &&
        constantTimeEqual(i.entryHash, c.entryHash),
    );
    const same = prior !== undefined;
    if (prior) tellOwed = prior.tellOwed;
    // The person is told of it by the deposit teller (`openedTeller.ts`), after this commit:
    // nothing an interval of rows holds says it, since the follow deletes this row.
    // MUTATION: not said — a pulled invitation posts nothing.
    // The inviter rides with it: the notification names who invited.
    // An invitation kept untold says nothing here: the step that judges it real tells it.
    // MUTATION: said at once — a duplicate the read then drops still notifies.
    if (!same && !tellOwed) {
      tx.emit(GROUP_INVITATION_LAID_IN, {
        conversationId: c.conversationId,
        inviterUserId: from.userId,
      });
    }
    await this.deps.store.putInvitationIn(
      {
        conversationId: c.conversationId,
        logId: c.logId,
        inviter: from.userId,
        inviteRev: c.rev,
        entryHash: c.entryHash,
        receipt: c.receipt,
        inviteSecret: c.inviteSecret,
        genesisOwnerPub: c.genesisOwnerPub,
        door: c.door,
        receivedMs: this.deps.nowMs(),
        tries: 0,
        tellOwed,
      },
      tx,
    );
    if (tellOwed) {
      logger.info("glog.invitation_kept_untold", {
        conversation_id: c.conversationId,
        reason: "GROUP_LOG_BEHIND_INVITATION",
      });
    }
    // The pass follows it, and says a failure by name with its count; the invitation is kept.
    this.deps.afterCommit(tx, () => this.heldInvitationsPass("received"), "glog.follow_invitation");
  }

  /**
   * The accept's first step: read the log from the invite's entry as an anchor reader (the genesis and
   * the kept clears seed the key chains), check its genesis owner key against the invitation,
   * forget an earlier reading of the same log (a re-invitation after a departure) and lift its
   * carried-out erase, adopt the inviter's door, then read on. An erase still owed waits (the
   * drain would take what the new reading writes); a log that answers otherwise is dropped by
   * name. What the read applies is projected like any page: the invitation shows.
   *
   * `unread`: the log was started (the invitation is spent) but its read to the tail failed; it
   * is said by name and read again by the next held-invitation pass.
   *
   * Before any of it: an invitation for a log this device holds live, listing this
   * account, at a rev the log has not reached is judged only after that log is read to its tail —
   * a duplicate (still listed ACCEPTED at or past it) is dropped by name and never told; a real
   * one (the read applied the removal) is told now if it was kept untold, once the erase that
   * removal armed is carried out.
   */
  async followInvitation(
    conv: string,
  ): Promise<"followed" | "unread" | "waiting" | "dropped" | "none"> {
    const heldOf = async (tx: Tx) =>
      (await this.deps.store.invitationsIn(tx)).find(i => i.conversationId === conv);
    // A log held live that lists this account and stands behind the invitation is
    // read to its tail first (the read a notice would run); the invitation is judged after it.
    const behind = await this.deps.db.runInTransaction(async tx => {
      const held = await heldOf(tx);
      return held ? (await this.judgeAgainstHeldLog(held, tx)) === "behind" : null;
    });
    if (behind === null) return "none";
    // MUTATION: not read — the invitation waits behind a log nothing else may read (no notice
    // reaches a removed member) until the daily read.
    if (behind) {
      for (const r of await this.deps.reader.catchUp(conv)) await this.afterReport(conv, r);
    }
    const judged = await this.deps.db.runInTransaction(async tx => {
      const held = await heldOf(tx);
      if (!held) return "none" as const;
      const verdict = await this.judgeAgainstHeldLog(held, tx);
      if (verdict === "duplicate") {
        // MUTATION: kept — the duplicate is followed, and the live log forgotten for it.
        await this.deps.store.dropInvitationIn(conv, tx);
        logger.info("glog.invitation_dropped", {
          conversation_id: conv,
          reason: "GROUP_ALREADY_MEMBER",
        });
        return "dropped" as const;
      }
      if (verdict === "behind") {
        logger.info("glog.invitation_waiting", {
          conversation_id: conv,
          reason: "GROUP_LOG_BEHIND_INVITATION",
        });
        return "waiting" as const;
      }
      if (held.tellOwed && (await this.eraseOwed(conv, tx))) {
        // Real, and the erase the read armed is not carried out yet: told once it is (the drain
        // runs this pass, `wipesCarriedOut`), never before — the erase takes the chat's posts.
        logger.info("glog.invitation_waiting", {
          conversation_id: conv,
          reason: "GROUP_ERASE_OWED",
        });
        return "waiting" as const;
      }
      return held;
    });
    if (typeof judged === "string") return judged;
    let inv = judged;
    if (inv.tellOwed) {
      // Judged real: the person is told now, by this step; the debt is cleared only once
      // the post went, so a failure or a restart before it tells it on the next pass.
      // MUTATION: the debt cleared without the post — the re-invitation is never told.
      await this.deps.tellInvitation(conv, inv.inviter);
      await this.deps.db.runInTransaction(async tx => {
        const cur = await heldOf(tx);
        if (cur) await this.deps.store.putInvitationIn({ ...cur, tellOwed: false }, tx);
      });
      logger.info("glog.invitation_told", { conversation_id: conv });
      inv = { ...inv, tellOwed: false };
    }
    const ans = await this.deps.transport.read({
      logId: inv.logId,
      sinceRev: inv.inviteRev,
      readToken: await this.deps.tokens.readToken(),
      wantKept: true,
      morePages: { readToken: () => this.deps.tokens.readToken() },
    });
    const outcome = await this.deps.db.runInTransaction(async tx =>
      this.startInvitedLog(inv, ans, tx),
    );
    logger.info("glog.invitation_followed", { conversation_id: conv, outcome });
    if (outcome !== "followed") return outcome;
    this.unreadAfterFollow.add(conv);
    try {
      await this.readFollowed(conv);
    } catch (err) {
      logger.warn("glog.invitation_read_failed", {
        conversation_id: conv,
        reason: "followed",
        error: errorText(err),
      });
      return "unread";
    }
    return outcome;
  }

  private async startInvitedLog(
    inv: InvitationIn,
    ans: Awaited<ReturnType<GroupLogTransport["read"]>>,
    tx: Tx,
  ): Promise<"followed" | "waiting" | "dropped"> {
    const conv = inv.conversationId;
    if (ans.state !== "live") {
      await this.deps.store.dropInvitationIn(conv, tx);
      return "dropped";
    }
    const wipe = await tx.get<{ wiped_at: string | null }>(
      `SELECT wiped_at FROM conversation_wipes WHERE conversation_id = ?`,
      [conv],
    );
    if (wipe && wipe.wiped_at === null) {
      await this.deps.store.putInvitationIn({ ...inv, tries: inv.tries + 1 }, tx);
      return "waiting";
    }
    // Never forget a live log on an invitation's word. One that lists this account
    // and stands behind the invitation waits for its read; one at or past it listing this account
    // ACCEPTED makes the invitation a duplicate.
    // MUTATION: forgotten regardless — a forged far-ahead invitation erases a live membership.
    const verdict = await this.judgeAgainstHeldLog(inv, tx);
    if (verdict === "behind") return "waiting";
    if (verdict === "duplicate") {
      await this.deps.store.dropInvitationIn(conv, tx);
      logger.info("glog.invitation_dropped", {
        conversation_id: conv,
        reason: "GROUP_ALREADY_MEMBER",
      });
      return "dropped";
    }
    const held = await this.deps.store.load(conv, tx);
    // The rooms the earlier membership held: their carried-out erases are lifted with the group's,
    // or a second removal finds each room's tombstone at the same seq and erases nothing.
    const heldRooms = held?.head?.link.rooms.map(r => r.conversationId) ?? [];
    if (held) await this.deps.store.forget(conv, tx);
    const r = await this.deps.applier.beginAsInvitee(
      conv,
      inv.logId,
      {
        inviteSecret: inv.inviteSecret,
        inviteRev: inv.inviteRev,
        inviteEntryHash: inv.entryHash,
        inviteReceipt: inv.receipt,
      },
      ans.genesis,
      (ans.kept ?? []).filter(k => k.rev !== 0),
      tx,
    );
    const s = r.ok ? await this.deps.store.load(conv, tx) : null;
    const genesisOwner = s?.ownerChain.find(l => l.gen === 0);
    if (!r.ok || !genesisOwner || !constantTimeEqual(genesisOwner.pub, inv.genesisOwnerPub)) {
      logger.warn("glog.invitation_refused", {
        reason: r.ok ? "GROUP_INVITE_GENESIS_MISMATCH" : r.reason,
      });
      await this.deps.store.forget(conv, tx);
      await this.deps.store.dropInvitationIn(conv, tx);
      return "dropped";
    }
    // MUTATION: the group alone — removed, re-invited, accepted, removed again: the rooms stay.
    await liftCarriedOutWipes(tx, {
      userId: this.deps.selfUserId,
      conversationIds: [conv, ...heldRooms],
    });
    await this.deps.peers.adoptDoorFrom(tx, inv.inviter, conv, inv.door);
    await this.deps.store.dropInvitationIn(conv, tx);
    return "followed";
  }

  /**
   * A held invitation against the log this device holds for its group: `behind` — the
   * log is live, lists this account and has not reached the invitation's rev (read it first);
   * `duplicate` — it has, and lists this account ACCEPTED; `real` — anything else (no log, another
   * log, one that ended, or one where this account is not a member).
   */
  private async judgeAgainstHeldLog(
    inv: InvitationIn,
    tx: Tx,
  ): Promise<"behind" | "duplicate" | "real"> {
    const s = await this.deps.store.load(inv.conversationId, tx);
    if (!s || s.state !== "live" || !constantTimeEqual(s.logId, inv.logId)) return "real";
    const me = s.head?.link.members.find(m => m.userId === this.deps.selfUserId);
    if (!me) return "real";
    if (s.tailRev === null || s.tailRev < inv.inviteRev) return "behind";
    return me.status === "ACCEPTED" ? "duplicate" : "real";
  }

  /** An erase of the conversation is armed and not carried out yet (`wiped_at` null). */
  private async eraseOwed(conv: string, tx: Tx): Promise<boolean> {
    const wipe = await tx.get<{ wiped_at: string | null }>(
      `SELECT wiped_at FROM conversation_wipes WHERE conversation_id = ?`,
      [conv],
    );
    return !!wipe && wipe.wiped_at === null;
  }

  /**
   * The wipe drain carried erases out: a held invitation whose conversation's erase
   * is now carried out is followed at once — the follow waited for it (`startInvitedLog`), and
   * its tell with it — not at the next connect, foreground or daily read. True when the pass ran.
   * MUTATION: not run — a re-invitation read behind a removal waits for the next connect.
   */
  async wipesCarriedOut(): Promise<boolean> {
    const owed = await this.deps.db.runInTransaction(async tx => {
      for (const i of await this.deps.store.invitationsIn(tx)) {
        const wipe = await tx.get<{ wiped_at: string | null }>(
          `SELECT wiped_at FROM conversation_wipes WHERE conversation_id = ?`,
          [i.conversationId],
        );
        if (wipe && wipe.wiped_at !== null) return true;
      }
      return false;
    });
    if (owed) await this.heldInvitationsPass("wipe");
    return owed;
  }
}

/** A re-announce as kept (`group_log_announces_in.announce`): the control's own fields. */
function announceFields(logId: Uint8Array, a: RecoveryAnnounce): Record<string, unknown> {
  return groupLogControlFields({ type: "group.rejoin-ask", logId, announce: a });
}

/**
 * A failure that says nothing about the request: the network, a timeout, the
 * gateway starting, a rate limit. Asked again; never turned into a verdict.
 */
export function isRetryableFailure(err: unknown): boolean {
  if (err instanceof RpcError) return err.retryable;
  if (err instanceof GlogTransportError || err instanceof GlogRateLimitedError) return true;
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** An error's name for a recorded fact: its class name, or its message for a plain Error. */
function errorName(err: unknown): string {
  if (err instanceof Error) return err.name && err.name !== "Error" ? err.name : err.message;
  return String(err);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A random time in the next day for the daily read ("once a day, at a random time"). */
export function nextDailyReadAt(nowMs: number, random: () => number): number {
  return nowMs + 12 * 3_600_000 + Math.floor(random() * 24 * 3_600_000);
}

/** What a leave request's `sig_Idev` signs: the signed leave link, under its own label. */
export function leaveDeviceMessage(link: Uint8Array): Uint8Array {
  return concat(stringToBytes("anchat-glog-leave-request-v1"), sha256(link));
}
