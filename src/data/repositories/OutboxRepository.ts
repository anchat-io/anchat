/**
 * OutboxRepository — read/write the outbox table.
 *
 * Used by:
 *   - Use cases (enqueue inside a transaction)
 *   - OutboxFlusher (peekDue / mark transitions)
 *   - Debug UI ("Outbox Inspector")
 *
 * Idempotency: enqueue uses INSERT (not UPSERT); the UNIQUE index on
 * (op, idempotency_key) makes duplicate enqueues fail with SQLITE_CONSTRAINT.
 * Callers may catch this and treat as "already queued, no-op".
 */

import { GATED_WHILE_SUSPENDED, HELD_BY_SUSPENSION } from "@/shared/suspensionOps";
import { generateUUID } from "@/shared/uuid";
import { forgetSendCapsulesOnRow, sendCapsulesHeld } from "@/shared/sendCapsules";
import type { SqlArg, Tx, TxOptions } from "@/infrastructure/db";
import { OUTBOX_SETTLED_TOPIC } from "@/infrastructure/db/changeEmitter";
import {
  PROFILE_MAIL_NO_SHARED_CONVERSATION,
  RECIPIENT_MAILBOX_FULL,
  type OutboxRow,
  type OutboxOpInput,
  type OutboxStatus,
} from "@/infrastructure/sync/types";
import { PAIR_CODE_ORDER_KEY, orderKeyOf } from "@/infrastructure/sync/outboxOrder";
import { LANE_SQL } from "@/infrastructure/sync/outboxLanes";
import { DELIVERY_OPS, GRP_OPS } from "@/infrastructure/delivery/interfaces";
import { AWAITING_DOOR_PARK_MS } from "@/config/deliveryTiming";
import { OWN_COPIES_ENDED, OWN_COPY_APART } from "@/data/repositories/DepositJobRepository";
import { baseSeqOf } from "@/infrastructure/sync/outboxVersion";
import { logger } from "@/infrastructure/logger";

/** The rotation of the account's pair code (user-settings-rotate-stealth-code). */
const PAIR_CODE_ROTATE_OP = "user-settings.rotate-stealth-code";

/** Which waiting rows a released fact reaches (see `releaseWaiting`). */
export interface WaitingRelease {
  /**
   * The `failed_reason`(s) the rows wait under: required, so no other cause is
   * released. A fact that resolves several causes names them all.
   */
  reason: string | readonly string[];
  op?: string;
  conversationId?: string;
  /** A JSON path of the payload and the value it must name (both, or neither). */
  payloadPath?: string;
  value?: string;
  /**
   * With `payloadPath`, in place of `value`: the payload must name an account that holds a
   * participant row (in any state) of this conversation, or that the server named an admin of
   * this account's join request to it (`profile_join_admins`: a requester holds no row of
   * them) — a fact about that conversation's people reaches only the rows sent to them.
   */
  participantOf?: string;
}

/**
 * What a claim for a start answered. Five facts, five names:
 * a row settled since the select and a row whose parent is not SYNCED now were one
 * `null`, and the lane walked past the second as if it were the first — sending the
 * rows behind it ahead of it.
 *  - `claimed`: ours to start, the row read back in the claim's transaction;
 *  - `settled`: SYNCED or FAILED since the select — nothing to do, the lane goes on;
 *  - `not-pending`: INFLIGHT, another start holds it — the lane goes on;
 *  - `parent-unsettled`: still PENDING, its parent not SYNCED now (`parent_status`
 *    null when the parent row is gone) — a wall, judged as the selector judges it;
 *  - `gone`: the row no longer exists (taken back) — the lane goes on.
 */
export type StartClaim =
  | { kind: "claimed"; row: OutboxRow }
  | { kind: "settled"; status: "SYNCED" | "FAILED" }
  | { kind: "not-pending"; status: "INFLIGHT" }
  | { kind: "parent-unsettled"; parent_status: OutboxStatus | null }
  | { kind: "gone" };

export interface IOutboxRepository {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
  /**
   * The due rows, in the order they go, leaving out the rows of `runningLanes` (`LANE_SQL`): a
   * lane running now is not fed again until it ends, and its rows must not fill the batch that
   * feeds every other lane.
   */
  peekDue(limit: number, runningLanes?: readonly string[]): Promise<OutboxRow[]>;
  /**
   * peekDue of these ops only: what can be sent while the namespace refuses
   * this build — selected, so held rows ahead of them in the
   * GLOBAL lane can never keep a device removal or a vanish out of a batch.
   */
  peekDueOfOps(
    ops: readonly string[],
    limit: number,
    runningLanes?: readonly string[],
  ): Promise<OutboxRow[]>;
  /**
   * Claim a row for sending and read it back: `claimed` with the row
   * as it stands now, INFLIGHT and owned by this caller, or the named reason it
   * must NOT be started (`StartClaim`). Every start path hands on the row this
   * returns, never the one it selected, and treats `parent-unsettled` as the
   * wall the selector makes of a parent that is not SYNCED.
   */
  claimForStart(outboxId: string): Promise<StartClaim>;
  /**
   * Whether `row` reaches someone this account unblocked BEFORE queueing it,
   * with that unblock not yet landed — and how far it got. The server refuses
   * the blocker's own contact, and the lanes do not put a
   * person's unblock ahead of a message, a message-request accept or a new
   * chat to them, so these wait for it. null: nothing to wait for.
   */
  markSynced(outboxId: string, tx?: Tx, opts?: TxOptions): Promise<void>;
  /**
   * Mark a row FAILED for good: a non-retryable business rejection or a
   * dead-parent cascade. It will NEVER succeed, so rehydrateInflightOnBoot does
   * not revive it. Two states, two methods: a boolean here once made
   * "refused" and "out of attempts" differ by one argument at the call site.
   */
  /** With `tx`, in the caller's transaction: what settles the row commits with it. */
  markFailed(outboxId: string, reason: string, tx?: Tx): Promise<number>;
  /**
   * Mark a row PARKED: it was tried `maxAttempts` times on errors that were each
   * transient, so a fresh boot may still send it (`isParkedRow`,
   * rehydrateInflightOnBoot). Nothing sends it before then.
   */
  markParked(outboxId: string, reason: string, tx?: Tx): Promise<number>;
  /** Outbox resurrection diagnostic. Cheap — the connection peekDue selects on. */
  readStatusOnReadConnection(outboxId: string): Promise<string | null>;
  /** Outbox resurrection diagnostic. Takes the write mutex — see the impl. */
  readStatusOnWriteConnection(outboxId: string): Promise<string | null>;
  scheduleRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void>;
  /**
   * Re-schedule a retry WITHOUT bumping attempts — for client-side deferrals
   * where the call never reached the server (e.g. the circuit breaker is open).
   * Counting these against maxAttempts would drop a write during a long cold
   * spell even though the server never saw a single real attempt.
   */
  deferRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void>;
  /** Reset to PENDING WITHOUT bumping attempts (used for AUTH_REQUIRED). */
  resetToPending(outboxId: string, reason: string): Promise<void>;
  /**
   * Replace what a row will send — for a row the flusher completes as it sends
   * it (a departure signed then), so a retry sends the same thing again.
   * Returns the rows it changed: 0 means the row is gone (a wipe removed it), and
   * a caller that has done work on the strength of the row says so.
   */
  updatePayload(outboxId: string, payload: Record<string, unknown>, tx?: Tx): Promise<number>;
  /**
   * Remove a row that turned out to owe nothing — an archive key hand-over to a
   * member who has since left. Not SYNCED: the server never had
   * it, and a row that says it did would be the lie. The caller logs why.
   */
  discard(outboxId: string, tx?: Tx): Promise<void>;
  /**
   * `discard`, for the row AND every row that hangs off it, at any depth (its
   * parent chain's descendants): a message that will never be sent takes its
   * edits, reactions, pins and attachment with it.
   */
  discardTree(outboxId: string, tx?: Tx): Promise<void>;
  /**
   * Remove the job of `(op, idempotencyKey)` and its descendants IF `accept`
   * says it can still be taken back. The row is read in the caller's
   * transaction, so a claim — its own transaction — cannot slip in between the
   * decision and the removal. The predicate is the caller's, because what
   * "taken back" means for an op is not this repository's to know; a predicate
   * that throws aborts the transaction. Returns whether it removed anything.
   */
  discardIf(
    op: string,
    idempotencyKey: string,
    tx: Tx,
    accept: (job: OutboxRow) => boolean,
  ): Promise<boolean>;
  /**
   * Make due now the waiting rows of the current user held back for `reason`
   * (their `failed_reason`) — the fact a named wait was for has come. ONLY rows
   * waiting for that reason: a row backing off for another cause keeps its
   * schedule. `op`, `conversationId` and `payloadPath` + `value` (the JSON path
   * of the row's payload and what it must name) narrow it further. Attempts are
   * not reset.
   */
  releaseWaiting(filter: WaitingRelease): Promise<{ updated: number }>;
  /**
   * Rows of the current user being sent, or due to be — not those waiting on a
   * backoff. What a drain before the app is suspended waits for: a row backing
   * off for minutes will not land in the next few seconds however long they are.
   */
  countDueOrInflight(): Promise<number>;
  /**
   * The messages (`message.create`, still PENDING) that cannot be sent before
   * `row` has been: its descendants through the parent link, and — when `row`
   * creates a conversation — every message written into that conversation behind
   * it. What a row that was just PARKED takes with it: the
   * message of a job that waits for the next boot is drawn parked too, not as a
   * clock.
   */
  messageIdsWaitingOn(row: OutboxRow): Promise<string[]>;
  /**
   * The conversations whose creation is PARKED: the create row ran out
   * of attempts and waits for the next boot. The one place that says it, read by
   * the chat list for the mark a group with no message has nowhere else to show
   * — a message carries its own (`PARKED`), a conversation with none does not.
   * On the write connection: asked right after the park, to redraw.
   */
  conversationsWithParkedCreation(): Promise<string[]>;
  /**
   * Replace a row's payload and put it back to send, WITHOUT bumping attempts:
   * the server applied nothing and the row is resent changed (a departure whose
   * link lost its position, signed again on the new head).
   */
  requeueWithPayload(
    outboxId: string,
    payload: Record<string, unknown>,
    reason: string,
  ): Promise<void>;
  /**
   * Clear `next_attempt_at` on every PENDING row for the current user. Called
   * by the flusher when the WS transitions back to `connected` after an
   * offline gap — the queued backoff schedule was designed for *transient
   * server errors*, not an offline period. When the connection returns, every
   * deferred row deserves an immediate attempt. The attempts counter is NOT
   * reset, so MAX_ATTEMPTS_EXCEEDED still protects against a permanently
   * broken op. A profile mail waiting for a shared conversation is left at its
   * floor: only its fact releases it.
   */
  clearBackoffForCurrentUser(): Promise<{ updated: number }>;
  /**
   * Clear `next_attempt_at` on exactly these PENDING rows of the current user,
   * whatever attempts they hold: rows the flusher observed waiting for the
   * connection, released when it is back.
   */
  clearBackoffForRows(outboxIds: readonly string[]): Promise<{ updated: number }>;
  findById(outboxId: string): Promise<OutboxRow | null>;
  /** `findById` in the caller's transaction: the row as that transaction sees it. */
  findByIdIn(outboxId: string, tx: Tx): Promise<OutboxRow | null>;
  findByOpAndKey(op: string, idempotencyKey: string): Promise<OutboxRow | null>;
  /** This account's row of `(op, idempotencyKey)`, in the caller's transaction. */
  findByOpAndKeyIn(op: string, idempotencyKey: string, tx: Tx): Promise<OutboxRow | null>;
  /**
   * A job that may have spoken to the server, told to end itself: its
   * payload replaced (it carries the cancel) and the row made due now — out of a
   * backoff, or out of a park (FAILED, terminal = 0) back to PENDING; a row in
   * flight keeps its status and sees the cancel at its next step. A row settled
   * (SYNCED) or refused for good is not touched. Returns the rows it changed.
   */
  markCancelled(outboxId: string, payload: Record<string, unknown>, tx: Tx): Promise<number>;
  /** The newest row of `op` in `conversationId` (fresh): a relation row followed by its conversation. */
  findLatestOfOpIn(op: string, conversationId: string): Promise<OutboxRow | null>;
  /**
   * Whether a chain link of this account's for the group is still on its way —
   * a `group-state.publish`, or an admission carrying its link
   * (admissionSigning), neither synced nor failed. Fresh.
   */
  hasOwnChainLinkInFlight(conversationId: string): Promise<boolean>;
  /**
   * The devices a removal signed on this device has not taken off yet — a
   * `device.revoke` row neither synced nor failed — and how far it got.
   */
  queuedDeviceRemovals(userId: string): Promise<Map<string, "sending" | "stalled">>;
  /**
   * Whether `userId` has a row of `op` still on its way — PENDING or INFLIGHT,
   * neither synced nor failed. Fresh: the caller re-reads on the very write
   * that settled a row. What a screen asks to say "queued, not done yet" about
   * a write whose effect the server reports later (the storage clearing).
   */
  hasUnsettledOp(op: string, userId: string): Promise<boolean>;
  /**
   * Whether row `outboxId` waits for its account's suspension to end (`HELD_BY_SUSPENSION`): PENDING, a write the suspension holds, and the local
   * suspension row holds now. Fresh: read on the change that may have freed it.
   */
  isHeldBySuspension(outboxId: string): Promise<boolean>;
  /**
   * How many PENDING rows of `userId` among `ops` the account's suspension holds
   * now (`HELD_BY_SUSPENSION`): what a screen asks to say that a change of the
   * account's waits for the lift. Fresh.
   */
  countHeldBySuspension(ops: readonly string[], userId: string): Promise<number>;
  /**
   * The one-time prekeys this device has drawn and queued but the server has not
   * acknowledged, per pool: the `prekeys.publish` rows of `userId` still on their
   * way — PENDING, INFLIGHT, or FAILED only for want of attempts (terminal = 0,
   * sent again at the next boot). Fresh. What the server's own count cannot know
   * yet, and so what a replenishment adds to it: without it, a device
   * that queued a batch offline would draw another at every connect until the
   * first one landed.
   */
  unsettledOneTimePrekeys(userId: string): Promise<{ msg: number; call: number }>;
  countByStatus(status: OutboxStatus): Promise<number>;
  /**
   * Rows not yet settled — PENDING or INFLIGHT — read fresh. What "the outbox has
   * drained" actually means: a row in flight is not sent until its ack is back.
   */
  countUnsettled(): Promise<number>;
  rehydrateInflightOnBoot(): Promise<{ rehydrated: number }>;
  /**
   * "Send now": the boot revive of PARKED rows and their
   * messages, on the user's word. Names the conversations whose messages were
   * drawn parked.
   */
  sendParkedNow(): Promise<{ revived: number; conversationIds: string[] }>;
  /**
   * Delete this account's SYNCED rows settled before `olderThanIso`, except one
   * an unsettled row still hangs off. The flusher calls it at boot.
   */
  pruneSynced(olderThanIso: string): Promise<{ deleted: number }>;
  /**
   * Cascade-delete pending/inflight/failed rows for a conversation that's
   * being torn down. Excludes the conversation.delete op itself so a fresh
   * delete enqueue in the same tx survives. Scoped to currentUserId.
   */
  deleteByConversationId(conversationId: string, tx: Tx): Promise<{ deleted: number }>;
  /**
   * The newest promotion of `targetUserId` in this conversation that has not
   * landed yet (PENDING or INFLIGHT), or null. Read in the caller's
   * transaction, so a promotion enqueued in it is seen.
   */
  findUnsettledPromotion(
    conversationId: string,
    targetUserId: string,
    tx: Tx,
  ): Promise<OutboxRow | null>;
}

/** How far an unblock this account still carries got. */
export type UnblockInFlight = "sending" | "parked";

/** `u` is an unblock this account still carries: the put of its `block` record
 *  (a person's block is the account's own record) on its way, or
 *  parked for want of attempts until the next boot sends it again (terminal = 0). */
const UNBLOCK_CARRIED = (u: string) =>
  // Status as one IN list, so the (user_id, status) index serves it; the OR
  // that keeps terminal failures out stays outside it.
  `${u}.op = 'account-record.put'
   AND ${u}.status IN ('PENDING', 'INFLIGHT', 'FAILED')
   AND (${u}.status <> 'FAILED' OR ${u}.terminal = 0)`;

/** The record `u` puts. CASE, not AND: json_extract never sees a payload that is
 *  not JSON. The record id names no peer: the peer is the record's local key. */
const RECORD_PUT_ID = (u: string) =>
  `CASE WHEN json_valid(${u}.payload) THEN json_extract(${u}.payload, '$.record_id') END`;

/**
 * Join condition: row `o` waits behind an OLDER row `h` of the same thing — same account, same `order_key`, queued before it (insertion
 * order, rowid, as the unblock rule above: a device clock set back must not
 * put a newer write ahead), and not settled: waiting in backoff, in flight, or
 * parked until the next boot (FAILED, terminal = 0). A refused row (terminal =
 * 1) is answered and holds nothing. The ONE statement of the rule: the
 * selector and the drain's count both read it, so a held row is never selected
 * and never counted as due.
 */
const BEHIND_OLDER_OF_KEY = (o: string, h: string) =>
  `${o}.order_key IS NOT NULL AND ${h}.user_id = ${o}.user_id
   AND ${h}.order_key = ${o}.order_key
   AND ${h}.status IN ('PENDING', 'INFLIGHT', 'FAILED')
   AND (${h}.status <> 'FAILED' OR ${h}.terminal = 0)
   AND ${h}.rowid < ${o}.rowid
   -- A write a suspended account may still make is never held behind one the
   -- suspension holds: the gated one waits for the lift, the open
   -- one goes (the settings' clear of a pair code behind a held rotation).
   AND NOT (${HELD_BY_SUSPENSION(h)} AND NOT ${GATED_WHILE_SUSPENDED(o)})`;

/**
 * The ops that create a conversation on the server. A group's alone: a DM has
 * no server conversation — its creation is a request deposited to
 * the peer (`dm.request`), and nothing on the server waits for it.
 */
export const CONVERSATION_CREATE_OPS: readonly string[] = ["conversation.create-group"];
const CREATE_OPS_SQL = CONVERSATION_CREATE_OPS.map(op => `'${op}'`).join(", ");

/** Row `r` waits in backoff, is in flight, or is parked until the next boot (FAILED, terminal = 0). */
export const ROW_UNSETTLED = (r: string) =>
  `${r}.status IN ('PENDING', 'INFLIGHT', 'FAILED')
   AND (${r}.status <> 'FAILED' OR ${r}.terminal = 0)`;

/**
 * Row `c` is a conversation's creation this account has not settled: the
 * creation itself, OR its FIRST ADMISSION (the `participant.add` that
 * is its child, inviting the members chosen with a new group), waiting in
 * backoff, in flight, or parked until the next boot (FAILED, terminal = 0). A
 * refused creation or admission (terminal = 1) is answered and is not this —
 * a refused admission leaves a group of its creator alone, and what waited goes
 * to it.
 *
 * Why the admission counts. A group is born with its creator alone; the members
 * chosen with it are admitted after it. A message written into the new group
 * and sent before that admission lands sits below the invitees' join floor, so
 * they never see the group's first messages — which they saw when the genesis
 * named them. Held here, everything written into the conversation goes once
 * the creation AND its members have landed. The ONE statement of "unsettled",
 * read by `AWAITS_CREATE` (what must wait for it) and by `creationUnsettled`
 * (what the server cannot yet know).
 */
const CREATE_UNSETTLED = (c: string) =>
  `${c}.op IN (${CREATE_OPS_SQL})
   AND ((${ROW_UNSETTLED(c)})
        OR EXISTS (SELECT 1 FROM outbox fa
                    WHERE fa.parent_outbox_id = ${c}.outbox_id AND fa.op = 'participant.add'
                      AND ${ROW_UNSETTLED("fa")}))`;

/**
 * Join condition: row `o` is written INTO a conversation whose creation `c`
 * this account has not settled — queued before it (insertion order,
 * rowid), same account and conversation, and `c` waiting in backoff, in flight,
 * or parked until the next boot (FAILED, terminal = 0). The server knows a
 * conversation's messages, members and settings only through the conversation:
 * sent ahead of its creation each is refused for good ("not a participant"),
 * and the refusal of a message is the device's cue to LEAVE the conversation
 * (handleNotAParticipant) — a conversation that only waited for the network.
 * A refused creation (terminal = 1) holds nothing: its rollback takes the rows
 * with it. A new group's first admission unsettled holds them too (`CREATE_UNSETTLED`). The ONE statement of the rule, read by the selector and
 * by the drain's count, as the two above.
 */
/**
 * Row `o` is a Settings vanish that did not confirm, or one of the notices queued with it, while
 * the start that settles it has not succeeded (`vanish_unconfirmed.held`): sent,
 * it would erase the account nobody asked again to erase.
 */
const HELD_BY_UNCONFIRMED_VANISH = (o: string) => `EXISTS (
  SELECT 1 FROM vanish_unconfirmed vu
    JOIN outbox ov ON ov.op = 'account.vanish' AND ov.idempotency_key = vu.vanish_key
   WHERE vu.held = 1 AND vu.user_id = ${o}.user_id
     AND (ov.outbox_id = ${o}.outbox_id
          OR EXISTS (SELECT 1 FROM outbox_deadline_parents vp
                      WHERE vp.outbox_id = ov.outbox_id AND vp.parent_outbox_id = ${o}.outbox_id)))`;

const AWAITS_CREATE = (o: string, c: string) =>
  `${o}.conversation_id IS NOT NULL AND ${o}.op NOT IN (${CREATE_OPS_SQL})
   AND ${c}.user_id = ${o}.user_id AND ${c}.conversation_id = ${o}.conversation_id
   AND ${CREATE_UNSETTLED(c)}
   AND ${c}.rowid < ${o}.rowid
   -- The first admission waits for its creation alone (its parent link), never
   -- for itself.
   AND NOT (${o}.op = 'participant.add' AND ${o}.parent_outbox_id = ${c}.outbox_id)`;

const DM_OPS_SQL = DELIVERY_OPS.map(op => `'${op}'`).join(", ");

/**
 * THE ONE WAY AN OUTBOX ROW IS DELETED: with the deposit jobs it owns, in the same transaction.
 *
 * A delivery-plane row owns its `deposit_jobs`. The conversation wipe deleted the
 * rows by its own statement and left their jobs behind: nothing runs a job
 * whose row is gone, so a copy waiting for a door stayed in the table for good, woken by every
 * door that came (`wakeAwaiting`) for a row nobody selects. `where` names the rows once, over
 * `outbox` unaliased; `withClause` is a `WITH …` both statements are read under (a row's tree).
 * `tests/specs/outbox-row-delete.test.ts` holds every `DELETE FROM outbox` in `src/` to this.
 * MUTATION: the jobs' statement dropped — a wiped chat's copies outlive their rows.
 */
export async function deleteOutboxRows(
  tx: Pick<Tx, "execute">,
  where: string,
  args: readonly SqlArg[],
  withClause = "",
): Promise<number> {
  const prefix = withClause ? `${withClause}\n` : "";
  await tx.execute(
    `${prefix}DELETE FROM deposit_jobs
      WHERE outbox_id IN (SELECT outbox_id FROM outbox WHERE ${where})`,
    args,
  );
  const res = await tx.execute(`${prefix}DELETE FROM outbox WHERE ${where}`, args);
  return res.rowsAffected;
}

/** The `failed_reason` prefix of a relation row closed with the relation it was for. */
export const RELATION_SUPERSEDED = "RELATION_SUPERSEDED";

/** A relation row this account closed unsent: its id, op and control type (null for a `dm.*`). */
export interface ClosedRelation {
  outbox_id: string;
  op: string;
  type: string | null;
}

/**
 * Close, inside `tx`, the rows of `userId` still to send for a relation that ended or was
 * replaced on this device: its `dm.request` / `dm.accept` / `dm.close` rows of
 * `conversationId` to `peerUserId`, and — `handovers` — every `door.handover` to that peer,
 * whose doors the end revokes. Unsent is waiting (PENDING) or parked (FAILED, terminal = 0): a
 * row the scheduler is running (INFLIGHT) is its own to settle. Each is closed terminal and named
 * (`RELATION_SUPERSEDED: <why>`), its copies' jobs deleted with it, as a refusal leaves a row.
 * Nothing is said to anyone: the relation they were for is gone on this device, and a row of it
 * left PENDING held the next relation's rows of the same order key behind it for good (a stuck
 * hand-over is `control:door.handover:<peer>`, an accept `dm:<peer>`). Their children follow the
 * parent rule (`PARENT_FAILED`, the flusher's cascade, which compensates profile mail).
 * The op and type names are spelled here because a repository does not import a use case.
 * MUTATION: not called — a request scanned again while the shown side's accept sat behind a held
 *   hand-over left every later hand-over and accept to that peer held behind it.
 */
export async function closeUnsentRelationRows(
  tx: Pick<Tx, "execute" | "getAll" | "emit">,
  input: {
    userId: string;
    peerUserId: string;
    conversationId: string;
    handovers: boolean;
    why: string;
  },
): Promise<{ closed: ClosedRelation[]; marked: ClosedRelation[] }> {
  const rows = await tx.getAll<ClosedRelation & { status: string }>(
    `SELECT outbox_id, op, status,
            CASE WHEN json_valid(payload) THEN json_extract(payload, '$.type') END AS type
       FROM outbox
      WHERE user_id = ?
        AND ${ROW_UNSETTLED("outbox")}
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.peer_user_id') END = ?
        AND ((op IN ('dm.request', 'dm.accept', 'dm.close') AND conversation_id = ?)
             OR (? = 1 AND op = 'dm.control'
                 AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.type') END
                     = 'door.handover'))
      ORDER BY rowid`,
    [input.userId, input.peerUserId, input.conversationId, input.handovers ? 1 : 0],
  );
  const reason = `${RELATION_SUPERSEDED}: ${input.why}`;
  const strip = ({ status: _s, ...r }: ClosedRelation & { status: string }) => r;
  const closed = rows.filter(r => r.status !== "INFLIGHT").map(strip);
  // A row the scheduler is running is its own to settle: it is MARKED (`failed_reason`), and the
  // hand-back that would put it back to PENDING — waiting for a door, a retry, a deferral, a park,
  // a boot's revival — closes it instead (`closeIfSupersededInflight`), as `markCancelled` tells an
  // upload job to end itself. A row the run delivers settles SYNCED as delivered: it was sent.
  // MUTATION: INFLIGHT rows left alone — a hand-over being run at a quick re-scan is handed back
  //   PENDING and holds the next relation's key again.
  const marked = rows.filter(r => r.status === "INFLIGHT").map(strip);
  if (marked.length > 0) {
    await tx.execute(
      `UPDATE outbox SET failed_reason = ?
        WHERE status = 'INFLIGHT' AND outbox_id IN (SELECT value FROM json_each(?))`,
      [reason, JSON.stringify(marked.map(r => r.outbox_id))],
    );
  }
  if (closed.length === 0) return { closed, marked };
  await forgetSendCapsulesOf(
    tx,
    closed.map(r => r.outbox_id),
  );
  const ids = JSON.stringify(closed.map(r => r.outbox_id));
  await tx.execute(`DELETE FROM deposit_jobs WHERE outbox_id IN (SELECT value FROM json_each(?))`, [
    ids,
  ]);
  await tx.execute(
    `UPDATE outbox SET status = 'FAILED', failed_reason = ?, terminal = 1,
                       next_attempt_at = NULL, payload = ${SETTLED_PAYLOAD_SQL}
      WHERE outbox_id IN (SELECT value FROM json_each(?))`,
    [reason, ids],
  );
  // Settled, as every close of a row is (`settle`): a screen that follows a row hears it.
  tx.emit(OUTBOX_SETTLED_TOPIC, { changedRows: closed.length });
  return { closed, marked };
}

/** Row `r` is in flight and its relation ended meanwhile (`closeUnsentRelationRows`). */
const SUPERSEDED_INFLIGHT = (r: string) =>
  `${r}.status = 'INFLIGHT' AND ${r}.failed_reason LIKE '${RELATION_SUPERSEDED}:%'`;

/**
 * Close `outboxId` for good if it is in flight with its relation superseded: the one
 * end of such a row's hand-back, whichever hand-back it is. True when it closed it.
 */
async function closeIfSupersededInflight(
  t: Pick<Tx, "execute" | "getAll">,
  outboxId: string,
): Promise<boolean> {
  await forgetSendCapsulesOf(t, [outboxId], SUPERSEDED_INFLIGHT("outbox"));
  const res = await t.execute(
    `UPDATE outbox SET status = 'FAILED', terminal = 1, next_attempt_at = NULL,
                       payload = ${SETTLED_PAYLOAD_SQL}
      WHERE outbox_id = ? AND ${SUPERSEDED_INFLIGHT("outbox")}`,
    [outboxId],
  );
  if (res.rowsAffected === 0) return false;
  await t.execute(`DELETE FROM deposit_jobs WHERE outbox_id = ?`, [outboxId]);
  return true;
}

/** Row `outbox` has no job still to be sealed or sent (a `forgetSendCapsulesOf` condition). */
const OPEN_TO_SEND_NONE = `NOT EXISTS (SELECT 1 FROM deposit_jobs j
    WHERE j.outbox_id = outbox.outbox_id AND j.state IN ('PLANNED', 'SEALED'))`;

/**
 * Rows settle (sent, or refused for good): what the sends on their way kept in memory of what
 * they carry goes with them (`sendCapsules.ts`), read from their payloads before the settle
 * erases a body. Nothing is read while nothing is kept.
 */
async function forgetSendCapsulesOf(
  t: Pick<Tx, "getAll">,
  outboxIds: readonly string[],
  /** Only the rows this settles (a conditional close). */
  where = "1",
): Promise<void> {
  if (sendCapsulesHeld() === 0 || outboxIds.length === 0) return;
  const rows = await t.getAll<{ payload: string | null }>(
    `SELECT payload FROM outbox
      WHERE outbox_id IN (SELECT value FROM json_each(?)) AND ${where}`,
    [JSON.stringify(outboxIds)],
  );
  for (const row of rows) if (row.payload) forgetSendCapsulesOnRow(row.payload);
}

/**
 * Whether THIS device asked the peer in `conversationId`: its own `dm.request` row of
 * that conversation, in any state, is still in its outbox. A relation row lives on the device that
 * queued it, so this is the device that made the request — and so the one that superseded it by
 * a later scan (or cancelled it), never a sibling and never a relation the peer started. Kept as
 * long as the outbox keeps the row (SYNCED rows: `SYNCED_RETENTION_MS`, the events-log horizon).
 */
/**
 * The relation row (`dm.accept`, `dm.close`, …) of `conversationId` to `peerUserId` this account
 * has queued and not settled (waiting, in flight, waiting for a door, or parked until the next
 * boot), or null. A re-sent accept or cancel is queued only when none is: one
 * already queued goes when the peer's next door wakes it, and a second would only arrive twice.
 */
export async function unsentRelationRow(
  tx: Pick<Tx, "get">,
  input: { userId: string; peerUserId: string; conversationId: string; op: string },
): Promise<string | null> {
  const row = await tx.get<{ outbox_id: string }>(
    `SELECT outbox_id FROM outbox
      WHERE user_id = ? AND op = ? AND conversation_id = ?
        AND ${ROW_UNSETTLED("outbox")}
        AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.peer_user_id') END = ?
      ORDER BY rowid LIMIT 1`,
    [input.userId, input.op, input.conversationId, input.peerUserId],
  );
  return row?.outbox_id ?? null;
}

export async function askedConversation(
  tx: Pick<Tx, "get">,
  userId: string,
  conversationId: string,
): Promise<boolean> {
  const row = await tx.get<{ one: number }>(
    `SELECT 1 AS one FROM outbox
      WHERE user_id = ? AND op = 'dm.request' AND conversation_id = ? LIMIT 1`,
    [userId, conversationId],
  );
  return row !== null;
}

/**
 * Row `r` is an attachment's upload job told to end itself (`markCancelled`): it may
 * have claimed files, its payload is the only log of which, and only its own next run releases
 * them. A removal of a conversation's queued rows leaves it (`deleteByConversationId`, the
 * erase). The op and key are `QUEUED_UPLOAD_OP` and `cancelled` in `queuedUploadJob.ts`, spelled
 * here because a repository does not import a use case.
 */
export const CANCELLED_UPLOAD_JOB = (r: string) =>
  `${r}.op = 'attachment.upload'
   AND CASE WHEN json_valid(${r}.payload) THEN json_extract(${r}.payload, '$.cancelled') END IS 1`;

/**
 * The emitter topic said after a row of this account settles:
 * SYNCED, refused, parked or discarded. It fires after the write commits (`tx.emit`). The
 * header's waiting count re-reads on it. It is NOT `outbox_changed`: the flusher kicks on that
 * one, and a settle is no new work for it. `outbox-settled-signal.test.ts` holds that the
 * flusher never listens to this topic. Defined in the emitter, which keeps it out of the
 * "Updating…" count.
 */
export { OUTBOX_SETTLED_TOPIC };

/**
 * The writes a person made and would miss (ST-1): messages, edits, deletes, reactions, pins,
 * message requests, the profile, and group actions. Named one by one, never "everything but":
 * hand-overs, uploads, deposit jobs, receipts, cursors, keys and the rest of the plumbing never
 * count, and a new op counts only once it is named here. `outbox-settled-signal.test.ts` holds
 * the plumbing out.
 */
export const WAITING_TO_SEND_OPS: readonly string[] = [
  "message.create",
  "dm.send",
  "grp.send",
  "message.edit",
  "dm.edit",
  "grp.edit",
  "message.delete",
  "message.delete-bulk",
  "dm.delete",
  "grp.delete",
  "reaction.add",
  "reaction.remove",
  "dm.react",
  "grp.react",
  "message.pin",
  "message.unpin",
  "dm.pin",
  "grp.pin",
  "dm.request",
  "dm.accept",
  "profile.publish",
  "conversation.create-group",
  "conversation.update",
  "conversation.delete",
  "conversation.transfer-owner",
  "participant.add",
  "participant.remove",
  "participant.promote",
  "participant.demote",
  "room.create",
  "room.update",
  "room.delete",
  "group.ban",
  "group.unban",
  "join-request.create",
  "join-request.approve",
  "join-request.reject",
  "grp.log-append",
];
const WAITING_TO_SEND_OPS_SQL = WAITING_TO_SEND_OPS.map(op => `'${op}'`).join(", ");

/** The ops that send a message whose files its upload job uploads and claims. */
const MESSAGE_SEND_OPS_SQL = `'message.create', 'dm.send', 'grp.send'`;

/**
 * Row `r` carries a message's BODY in its payload: a send or an
 * edit holds the own copy (`self_sealed`, a queued seal's `seal.self_sealed`, a sealed edit's
 * `own_copy`), once sealed the ciphertext the server is sent (`encrypted_content`) and the
 * message's metadata, and once planned the event sealed under this device's key
 * (`planned.body_sealed`); a contact's resend holds the bound body (`body.self_sealed`).
 * Spelled here because a repository does not import a use case; `outbox-body-erase.test.ts`
 * holds it to the op constants.
 */
export const BODY_ROW = (r: string) =>
  `(${r}.op IN ('message.create', 'message.edit', 'dm.send', 'dm.edit', 'grp.send', 'grp.edit')
    OR (${r}.op = 'dm.control'
        AND CASE WHEN json_valid(${r}.payload) THEN json_extract(${r}.payload, '$.type') END = 'retry.resend'))`;

/**
 * The payload of a body-bearing row with the body gone: every place a body can rest
 * (`BODY_ROW`) removed, and `body_erased` set, so a reader that finds no body is told it was
 * erased, never that the row is malformed. Ids, versions, times, positions and the plan's
 * peers stay: a settled row is read for those (its children, its order, the prune).
 */
const BODY_ERASED_PAYLOAD = (r: string) =>
  `json_set(json_remove(${r}.payload, '$.seal', '$.encrypted_content', '$.own_copy',
                        '$.metadata', '$.self_sealed', '$.planned.body_sealed', '$.body.self_sealed'),
            '$.body_erased', json('true'))`;

/**
 * Row `r` may lose its body: a body row with valid JSON none of whose jobs is still open. A
 * group row SYNCED with jobs waiting for a door is revived when the door arrives
 * (`reviveSynced`) and seals from its plan again, and a pairwise row is SYNCED on its recipient's
 * copies while its own copies are still to be sealed and sent (`OWN_COPY_APART`); each keeps its
 * body until its last job ends (`forgetSettledBody`).
 * MUTATION: `AWAITING_DOOR` alone — an own copy still to be sealed finds its planned event gone.
 */
const BODY_ERASABLE = (r: string) =>
  `${BODY_ROW(r)} AND json_valid(${r}.payload)
   AND NOT EXISTS (SELECT 1 FROM deposit_jobs j
                    WHERE j.outbox_id = ${r}.outbox_id
                      AND j.state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR'))`;

/** A settled row's payload: without its body when it may lose it (`BODY_ERASABLE`). */
const SETTLED_PAYLOAD_SQL = `CASE WHEN ${BODY_ERASABLE("outbox")} THEN ${BODY_ERASED_PAYLOAD("outbox")} ELSE payload END`;

/**
 * Erase the body every SETTLED outbox row of `messageId` still holds (a deleted message's erase,
 * `eraseDeletedMessage`, in its transaction). Settled: SYNCED, or refused for good. A SYNCED
 * group row whose jobs still wait for a door would deliver a deleted message when the door
 * arrives: those jobs go first, the message is deleted for everyone. A row still on its way
 * (PENDING, INFLIGHT, parked) is not touched here: its planner finds the message deleted, the
 * row settles moot, and its settle erases its body (`markSynced`).
 *
 * The rows are found by their keys (the UNIQUE (op, idempotency_key) index): a send is keyed by
 * the message id, an edit by `<id>:edit:<version>` (`editIdempotencyKey`), a private group's
 * re-address by `readdress:<id>:…` (`readdressKeyPrefix`); a contact's resend by its body's
 * message id. Returns the rows erased.
 */
export async function eraseSettledBodiesOfMessage(tx: Tx, messageId: string): Promise<number> {
  const editFrom = `${messageId}:edit:`;
  const editTo = `${messageId}:edit;`;
  const readdressFrom = `readdress:${messageId}:`;
  const readdressTo = `readdress:${messageId};`;
  const owned = `(
      (outbox.op IN ('message.create', 'dm.send', 'grp.send') AND outbox.idempotency_key = ?)
   OR (outbox.op IN ('message.edit', 'dm.edit', 'grp.edit')
       AND outbox.idempotency_key >= ? AND outbox.idempotency_key < ?)
   OR (outbox.op = 'grp.send' AND outbox.idempotency_key >= ? AND outbox.idempotency_key < ?)
   OR (outbox.op = 'dm.control'
       AND CASE WHEN json_valid(outbox.payload) THEN json_extract(outbox.payload, '$.type') END = 'retry.resend'
       AND CASE WHEN json_valid(outbox.payload) THEN json_extract(outbox.payload, '$.body.message_id') END = ?))
   AND (outbox.status = 'SYNCED' OR (outbox.status = 'FAILED' AND outbox.terminal = 1))`;
  const ownedArgs = [messageId, editFrom, editTo, readdressFrom, readdressTo, messageId];
  // A SYNCED row keeps jobs only while one is open (`DepositScheduler`: a group's copy waiting
  // for a door, a pairwise act's own copies); all of them go, or the row would never be pruned,
  // and an own copy still to go would deliver a deleted message.
  const ended = await tx.execute(
    `DELETE FROM deposit_jobs
      WHERE outbox_id IN (SELECT outbox_id FROM outbox WHERE outbox.status = 'SYNCED' AND ${owned})`,
    ownedArgs,
  );
  // A later act's own copy may have waited behind these (`OWN_COPY_BEHIND_OLDER`): looked at again.
  // MUTATION: not said — an edit's own copy behind the erased send waits for an unrelated wake.
  if (ended.rowsAffected > 0) tx.emit(OWN_COPIES_ENDED);
  // What the sends kept in memory of the bodies erased below goes with them, in this transaction.
  // MUTATION: not forgotten — a deleted message's text stays in memory until the background ends.
  if (sendCapsulesHeld() > 0) {
    const erased = await tx.getAll<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox WHERE ${owned} AND ${BODY_ERASABLE("outbox")}`,
      ownedArgs,
    );
    await forgetSendCapsulesOf(
      tx,
      erased.map(r => r.outbox_id),
    );
  }
  const res = await tx.execute(
    `UPDATE outbox SET payload = ${BODY_ERASED_PAYLOAD("outbox")}
      WHERE ${owned} AND ${BODY_ERASABLE("outbox")}
        AND CASE WHEN json_valid(outbox.payload) THEN json_extract(outbox.payload, '$.body_erased') END IS NOT 1`,
    ownedArgs,
  );
  return res.rowsAffected;
}

/**
 * Row `o` waits for its PARENTS (`parent_ids`): one of them is
 * still unsettled — waiting in backoff, in flight, or parked until the next boot
 * (FAILED, terminal = 0) — and the row's deadline has not passed (`?` is now).
 * A parent refused for good (terminal = 1), SYNCED, or gone is settled: the row
 * does not take its parents' fate, it only waits for them, and never past its
 * deadline. The ONE statement of the rule: the selectors and the drain's count
 * read it.
 *
 * A parent handed back to PENDING with nothing to do but wait for a door
 * (`WAITS_ONLY_FOR_DOOR`) is settled too, for this wait. Its
 * copies go only when a door arrives — a hand-over or an unblock, from the peer,
 * on no clock of ours — so waiting for it is waiting out the deadline for nothing.
 * Its children: `account.vanish` (its contacts' `account.vanishing`, its groups'
 * departures; 120 s): a contact with no door yet held a duress vanish its whole
 * 120 s, and the account it ends can never deliver that copy once it has ended;
 * a `door.revoke` behind a close (no deadline) or behind a rotation's hand-over
 * (`DoorKeeper.handOverThenRevokeAll`, deadline `HANDOVER_SEAL_WAIT_MS`): a
 * hand-over that waits for a door of the peer's carries nothing until the peer
 * hands one, and the revoke goes. A parent still being sealed or sent (a job PLANNED or
 * SEALED, or the row INFLIGHT) still holds it, to the deadline: a contact that
 * has a door is told before the account goes, which is what the parents are for.
 * A door that arrives before the deadline wakes the parent's jobs
 * (`DepositJobRepository.wakeAwaiting`) and it holds the child again.
 */
const AWAITS_DEADLINE_PARENTS = (o: string) =>
  `(${o}.parent_deadline_at IS NULL OR ${o}.parent_deadline_at > ?)
   AND EXISTS (SELECT 1 FROM outbox_deadline_parents dp JOIN outbox dpp
                 ON dpp.outbox_id = dp.parent_outbox_id
                WHERE dp.outbox_id = ${o}.outbox_id
                  AND dpp.status IN ('PENDING', 'INFLIGHT', 'FAILED')
                  AND (dpp.status <> 'FAILED' OR dpp.terminal = 0)
                  -- MUTATION: dropped — a contact with no door holds the vanish to its deadline.
                  AND NOT (dpp.status = 'PENDING' AND ${WAITS_ONLY_FOR_DOOR("dpp")}))`;

/**
 * A rotation's `door.revoke` rows to `peerUserId` (`DoorKeeper.handOverThenRevokeAll`): unsettled revokes whose deadline parent
 * is a `door.handover` to that peer, and whether each is still held by
 * `AWAITS_DEADLINE_PARENTS` (`nowIso` its `?`), with the door that hand-over hands
 * (what ties a row to the record's mark). Read by the door keeper's one transition
 * (`releaseDeferredRevoke`) and its pass, never by the selectors.
 * The op and type names are spelled here because a repository does not import a use case.
 */
export async function rotationRevokesTo(
  tx: Pick<Tx, "getAll">,
  userId: string,
  peerUserId: string,
  nowIso: string,
): Promise<Array<{ outbox_id: string; waits: boolean; handover_door_id: string | null }>> {
  const rows = await tx.getAll<{
    outbox_id: string;
    waits: number;
    handover_door_id: string | null;
  }>(
    `SELECT o.outbox_id, CASE WHEN ${AWAITS_DEADLINE_PARENTS("o")} THEN 1 ELSE 0 END AS waits,
            CASE WHEN json_valid(rh.payload)
                 THEN json_extract(rh.payload, '$.body.doors[0].door_id') END AS handover_door_id
       FROM outbox o
       JOIN outbox_deadline_parents rp ON rp.outbox_id = o.outbox_id
       JOIN outbox rh ON rh.outbox_id = rp.parent_outbox_id
      WHERE o.op = 'door.revoke' AND o.user_id IS ? AND ${ROW_UNSETTLED("o")}
        AND rh.op = 'dm.control'
        AND CASE WHEN json_valid(rh.payload)
                 THEN json_extract(rh.payload, '$.type') END = 'door.handover'
        AND CASE WHEN json_valid(rh.payload)
                 THEN json_extract(rh.payload, '$.peer_user_id') END = ?
      ORDER BY o.rowid`,
    [nowIso, userId, peerUserId],
  );
  return rows.map(r => ({
    outbox_id: r.outbox_id,
    waits: r.waits === 1,
    handover_door_id: r.handover_door_id,
  }));
}

/**
 * `outboxIds` wait for their deadline parents no more: the links and the deadline gone, in
 * `tx`, so a parent that would hold them again (a door arriving for a hand-over that only
 * waited for one) holds nothing. The release of a rotation's revoke (`releaseDeferredRevoke`).
 */
export async function releaseDeadlineWait(
  tx: Pick<Tx, "execute" | "emit">,
  outboxIds: readonly string[],
): Promise<void> {
  for (const id of outboxIds) {
    await tx.execute(`DELETE FROM outbox_deadline_parents WHERE outbox_id = ?`, [id]);
    await tx.execute(`UPDATE outbox SET parent_deadline_at = NULL WHERE outbox_id = ?`, [id]);
  }
  if (outboxIds.length > 0) tx.emit("outbox_changed", { changedRows: outboxIds.length });
}

/**
 * Row `o` is a delivery-plane row whose jobs include copies waiting for a door
 * (AWAITING_DOOR) and none still to be sealed or sent. Read by `AWAITS_DOOR` (the
 * selector's wait) and `AWAITS_DEADLINE_PARENTS` (a parent that holds nothing).
 */
const WAITS_ONLY_FOR_DOOR = (o: string) =>
  `${o}.op IN (${DM_OPS_SQL})
   AND EXISTS (SELECT 1 FROM deposit_jobs dj
                WHERE dj.outbox_id = ${o}.outbox_id AND dj.state = 'AWAITING_DOOR'
                  AND NOT ${OWN_COPY_APART("dj", o)})
   -- An own copy apart from its row (stepped by the own-copy runner) is not the row's to do:
   -- counted, a row whose recipient copy waits for a door is selected, finds nothing to do
   -- and is handed back, again and again.
   -- MUTATION: counted — the row spins between the selector and the scheduler.
   AND NOT EXISTS (SELECT 1 FROM deposit_jobs dj
                    WHERE dj.outbox_id = ${o}.outbox_id AND dj.state IN ('PLANNED', 'SEALED')
                      AND NOT ${OWN_COPY_APART("dj", o)})`;

/**
 * Row `o` is a delivery-plane row with nothing to do but wait for a door: its
 * jobs include copies waiting for one (AWAITING_DOOR) and none still to be
 * sealed or sent. The scheduler handed it back to PENDING for this; it is
 * selected again when a door arrives and wakes its jobs
 * (`DepositJobRepository.wakeAwaiting`). Waiting for a door is a named wait,
 * not an attempt. The ONE statement of the rule: the selectors and the
 * drain's count read it.
 *
 * Not for ever: a copy that has waited `AWAITING_DOOR_PARK_MS` releases the row,
 * which is selected so that the scheduler's settle PARKS it (parked,
 * never refused — a refusal would compensate what the user wrote). Its one `?`
 * is the cutoff, `awaitsDoorCutoff()`.
 */
const AWAITS_DOOR = (o: string) =>
  `${WAITS_ONLY_FOR_DOOR(o)}
   -- MUTATION: dropped — a pairwise row waiting a month is never selected, so never parked.
   AND NOT EXISTS (SELECT 1 FROM deposit_jobs dj
                    WHERE dj.outbox_id = ${o}.outbox_id AND dj.state = 'AWAITING_DOOR'
                      AND dj.awaiting_since_ms <= ?
                      AND NOT ${OWN_COPY_APART("dj", o)})`;

/** The `?` of `AWAITS_DOOR`: a copy waiting since then or earlier has waited long enough. */
const awaitsDoorCutoff = (): number => Date.now() - AWAITING_DOOR_PARK_MS;

/**
 * The op, and the place in its payload, of an archive key's hand-over row
 * (`ARCHIVE_HANDOVER_OP`, `HANDOVER_KEY`, `minted_key_id` in
 * `handOverArchiveKey.ts`): spelled here because a repository does not import a
 * use case. `tests/specs/archive-minted-key-fate.test.ts` fails if they drift.
 */
export const HANDOVER_OP_SQL = "archivekey.distribute";
export const MINTED_KEY_PATH_SQL = "$.archive_handover.minted_key_id";

/**
 * Join condition: row `o` is a GROUP message nothing has sealed yet, queued in a
 * conversation where a key MINTED by another job of this account has not left
 * the device — `h` is that key's hand-over row, still to go, and the
 * job it is a child of (the message or edit that minted the key) has not
 * landed.
 *
 * Why `o` waits: a send that finds a key bound writes under it and queues no
 * hand-over (`mintReason` null — the key is "the group's current one"). While
 * the minting job is unsettled that key is only on this device, and its hand-over
 * dies with the job if the server refuses it (PARENT_FAILED, and the key is
 * taken back, `ArchiveKeyRepository.discardUnsent`). A message sealed under it
 * meanwhile would be shut to the whole group for good. Held, `o` is sealed
 * after the job has landed (the key then stands on its own rows) or after the
 * key was taken back (it mints, and hands over, a key of its own).
 *
 * Gone once the minting job is SYNCED: from then the hand-over rows are
 * durable, independent of any message, and a member that cannot be reached yet
 * holds back that member's row and nothing else. A parked minting job holds
 * `o` with it until the boot sends it again; a refused one holds `o` only until
 * the flusher has closed the hand-over rows (they leave this condition as
 * FAILED, terminal) — the order in which the key is taken back before `o` seals.
 *
 * Only a message NOTHING HAS SEALED (its payload still carries its seal
 * request) waits — a send, or an edit, which is sealed when it is sent too and
 * would be shut to the group the same way. One already sealed has chosen its key; and the job that
 * minted a key, retrying after its seal, is what the key waits for — its own
 * hand-over rows must never hold it. The ONE statement of the rule: the
 * selectors and the drain's count read it.
 */
const AWAITS_MINTED_KEY = (o: string, h: string) =>
  `${o}.op IN ('message.create', 'message.edit') AND ${o}.conversation_id IS NOT NULL
   AND CASE WHEN json_valid(${o}.payload) THEN json_extract(${o}.payload, '$.seal.kind') END = 'group'
   AND ${h}.user_id = ${o}.user_id AND ${h}.conversation_id = ${o}.conversation_id
   AND ${h}.op = '${HANDOVER_OP_SQL}'
   AND ${h}.status IN ('PENDING', 'INFLIGHT', 'FAILED')
   AND (${h}.status <> 'FAILED' OR ${h}.terminal = 0)
   AND CASE WHEN json_valid(${h}.payload) THEN json_extract(${h}.payload, '${MINTED_KEY_PATH_SQL}') END IS NOT NULL
   AND NOT EXISTS (SELECT 1 FROM outbox p WHERE p.outbox_id = ${h}.parent_outbox_id AND p.status = 'SYNCED')`;

/**
 * The selector's one statement (`peekDue`): the rows due now, less every hold. One row's id, bound
 * twice, narrows it to that row (`selectableNow`); null, every row. Bound in order: user, now,
 * the door cutoff, now, the running lanes, the row (twice), the limit. A statement with no
 * fragment spliced in, so the SQL lint reads it as it runs.
 */
function dueRowsSql(): string {
  return `SELECT o.* FROM outbox o
       WHERE o.status = 'PENDING'
         AND o.user_id = ?
         AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
         -- Not behind an older write of the same thing, which is waiting in
         -- backoff and so not selected itself: the row skipped would otherwise
         -- let the next one through ahead of it.
         AND NOT EXISTS (SELECT 1 FROM outbox h WHERE ${BEHIND_OLDER_OF_KEY("o", "h")})
         -- Nor written into a conversation whose creation has not settled:
         -- the creation is selected alone, the rest after it.
         AND NOT EXISTS (SELECT 1 FROM outbox c WHERE ${AWAITS_CREATE("o", "c")})
         -- Nor a group message while a key another job minted is still only on
         -- this device: sealed under it, it would be shut to the group.
         AND NOT EXISTS (SELECT 1 FROM outbox m WHERE ${AWAITS_MINTED_KEY("o", "m")})
         -- Nor a private group's content while this account's accept is on its way: sealed
         -- before it lands, its key is bound to a membership without the sender.
         AND NOT EXISTS (SELECT 1 FROM outbox a WHERE ${AWAITS_OWN_ACCEPT("o", "a")})
         -- Nor a delivery-plane row whose copies wait for a door.
         AND NOT (${AWAITS_DOOR("o")})
         -- Nor a row whose deadline parents are unsettled, before its deadline.
         AND NOT (${AWAITS_DEADLINE_PARENTS("o")})
         -- Nor an unconfirmed vanish (or its notices) the start has not settled yet.
         AND NOT (${HELD_BY_UNCONFIRMED_VANISH("o")})
         -- Nor a write the account's suspension holds: it waits for the lift.
         AND NOT (${HELD_BY_SUSPENSION("o")})
         -- Nor a row of a lane running now: that lane is fed again when it ends.
         -- MUTATION: not left out — the rows of one hung lane fill every batch.
         AND (${LANE_SQL("o")}) NOT IN (SELECT value FROM json_each(?))
         -- Only this row, when one is named.
         AND (? IS NULL OR o.outbox_id = ?)
       -- rowid breaks a tie (one transaction, one millisecond) by insertion
       -- order, which the drain's count reads the same way.
       ORDER BY o.conversation_id, o.enqueued_at, o.rowid
       LIMIT ?`;
}

/**
 * The op of a private group's log change (`GROUP_LOG_APPEND_OP`, `GroupLogWriter.ts`), spelled
 * here because a repository does not import the log's writer. `private-group-e2e.test.ts` fails
 * if they drift.
 */
export const GROUP_LOG_APPEND_OP_SQL = "grp.log-append";

/** A private group's CONTENT ops: what the group's members read under this device's sender key. */
export const GRP_CONTENT_OPS: readonly string[] = GRP_OPS.filter(op => op !== "grp.control");
const GRP_CONTENT_OPS_SQL = GRP_CONTENT_OPS.map(op => `'${op}'`).join(", ");

/**
 * Join condition: row `o` is a private group's content (a message, an edit, a delete, a reaction,
 * a pin, a receipt) of a group whose ACCEPT this account has queued and not landed — `a` is that
 * accept's `grp.log-append` row, waiting in backoff, in flight, or parked until the next boot.
 *
 * Why `o` waits: a member is a member once its accept LANDED. Until then this device's head lists
 * it INVITED, and the membership hash a sender key is bound to leaves it out: sealed there,
 * the key is a non-member's, and the members refuse it. Held, `o` is sealed after the accept
 * landed — the writer applies the accept and settles its row in ONE transaction — so under a key
 * bound to the membership that holds this account. A refused accept (terminal) holds nothing:
 * the sealer then refuses the row by name (`not-a-member`). The ONE statement of the rule: the
 * selectors and the drain's count read it.
 */
const AWAITS_OWN_ACCEPT = (o: string, a: string) =>
  `${o}.op IN (${GRP_CONTENT_OPS_SQL}) AND ${o}.conversation_id IS NOT NULL
   AND ${a}.user_id = ${o}.user_id AND ${a}.conversation_id = ${o}.conversation_id
   AND ${a}.op = '${GROUP_LOG_APPEND_OP_SQL}'
   AND ${ROW_UNSETTLED(a)}
   AND EXISTS (SELECT 1 FROM group_log_overlay ov
                WHERE ov.outbox_id = ${a}.outbox_id
                  AND CASE WHEN json_valid(ov.intent) THEN json_extract(ov.intent, '$.kind') END = 'accept')`;

/** Two facts, told apart: "sending" lands in a moment; "parked" only when
 *  the next boot sends it again. */
function unblockState(rows: { status: string }[]): UnblockInFlight | null {
  if (rows.length === 0) return null;
  return rows.some(r => r.status !== "FAILED") ? "sending" : "parked";
}

export class OutboxRepository implements IOutboxRepository {
  /**
   * `currentUserId` scopes every enqueue + peek to the user this repo
   * was constructed for. CompositionRoot rebuilds the infra (and therefore
   * this repo) when authStore.userId changes, so each user-session gets
   * its own scoped instance. Without this scoping, after a logout/re-login
   * stale rows from the previous user retry under the new user's JWT and
   * the server rejects each one ("user_id must match caller") — see
   * migration 0008_outbox_user_id.sql for the schema half of this fix.
   */
  constructor(
    private readonly db: {
      execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
      get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
      getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
      // Reads through the WRITE connection. Required, not optional: every read
      // in this repository decides what to do about a row whose status this
      // process may have just written, and the read connection lags behind that
      // write. A handle that cannot answer freshly cannot back an
      // outbox.
      getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
      getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
      // The claim and its read-back are one turn on the write lane (`claimForStart`).
      runInTransaction: <T>(fn: (tx: Tx) => Promise<T>, opts?: TxOptions) => Promise<T>;
    },
    private readonly currentUserId: string | null = null,
  ) {}

  /** The hold each held row was last named under (`sayHeld`), by outbox id. */
  private readonly heldSaid = new Map<string, string>();
  /** The unsettled rows' shape at the last hold read (`sayHeld`): unchanged, nothing to read. */
  private heldShape: string | null = null;

  /** The account every enqueue of this repository is written for (null: none). */
  ownerUserId(): string | null {
    return this.currentUserId;
  }

  async enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }> {
    const outboxId = generateUUID();
    // What this write sets: it waits behind an older write of the same thing. Throws when the payload cannot name it.
    const orderKey = orderKeyOf(op.op, op.payload);
    // What this device knew of the write's home topic as the user decided it: read here, in the decision's own transaction, so it is fixed
    // now and never at send time (outboxVersion.ts). A caller never sets it.
    const baseSeq = await baseSeqOf(tx, op);
    if (baseSeq !== null && "base_seq" in op.payload) {
      throw new Error(`OutboxRepository.enqueue: ${op.op} payload already names base_seq`);
    }
    const payload = baseSeq === null ? op.payload : { ...op.payload, base_seq: baseSeq };
    if (op.parent_deadline_at !== undefined && !op.parent_ids?.length) {
      throw new Error(`OutboxRepository.enqueue: ${op.op} has a parent deadline and no parents`);
    }
    // INSERT OR IGNORE on (op, idempotency_key) — when a use case re-fires
    // the same operation (e.g. retry after error, double-tap on a button,
    // updateStatus on every focus), the second enqueue should be a no-op
    // rather than throwing UNIQUE constraint errors. Live SQLite enforces
    // the uniqueness via either an explicit constraint or a partial index;
    // either way IGNORE keeps the call safe.
    const inserted = await tx.execute(
      `INSERT OR IGNORE INTO outbox (
        outbox_id, op, idempotency_key, payload, status, attempts,
        conversation_id, parent_outbox_id, enqueued_at, user_id, order_key
      ) VALUES (?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?)`,
      [
        outboxId,
        op.op,
        op.idempotency_key,
        JSON.stringify(payload),
        op.conversation_id ?? null,
        op.parent_outbox_id ?? null,
        new Date().toISOString(),
        this.currentUserId,
        orderKey,
      ],
    );
    tx.emit("outbox_changed", { changedRows: 1 });
    if (inserted.rowsAffected > 0) {
      if (op.parent_ids?.length) {
        await tx.execute(`UPDATE outbox SET parent_deadline_at = ? WHERE outbox_id = ?`, [
          op.parent_deadline_at ?? null,
          outboxId,
        ]);
        for (const parent of new Set(op.parent_ids)) {
          await tx.execute(
            `INSERT OR IGNORE INTO outbox_deadline_parents (outbox_id, parent_outbox_id)
             VALUES (?, ?)`,
            [outboxId, parent],
          );
        }
      }
      return { outbox_id: outboxId };
    }
    // Ignored: the op is already queued under this key. Its id is the one to
    // hand back — a caller that waits on it (a chain link on its membership op)
    // must never be given an id no row has.
    const existing = await tx.get<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox WHERE op = ? AND idempotency_key = ?`,
      [op.op, op.idempotency_key],
    );
    if (!existing) {
      throw new Error(`OutboxRepository.enqueue: ${op.op} neither inserted nor already queued`);
    }
    return { outbox_id: existing.outbox_id };
  }

  /**
   * The newest row of `op` this account has queued and never attempted — one a
   * later transaction may still add to (`DeliveryAckQueue`). Read in `tx`, on
   * the write connection, so it is the row as it stands.
   */
  async findFreshPending(
    tx: Tx,
    op: string,
  ): Promise<{ outbox_id: string; payload: string } | null> {
    return tx.get<{ outbox_id: string; payload: string }>(
      `SELECT outbox_id, payload FROM outbox
        WHERE op = ? AND user_id IS ? AND status = 'PENDING' AND attempts = 0
        ORDER BY enqueued_at DESC LIMIT 1`,
      [op, this.currentUserId],
    );
  }

  /**
   * Every row of `op` in one conversation not attempted yet, newest first —
   * for a queue that merges into the row of its own key (retry requests).
   */
  async findFreshPendingIn(
    tx: Tx,
    op: string,
    conversationId: string,
  ): Promise<Array<{ outbox_id: string; payload: string }>> {
    return tx.getAll<{ outbox_id: string; payload: string }>(
      `SELECT outbox_id, payload FROM outbox
        WHERE op = ? AND user_id IS ? AND conversation_id = ? AND status = 'PENDING' AND attempts = 0
        ORDER BY enqueued_at DESC`,
      [op, this.currentUserId, conversationId],
    );
  }

  /**
   * Replace the payload of a row still waiting to be sent (`DeliveryAckQueue`).
   * Only a row still PENDING and never attempted: once a flush has claimed a
   * row, what it sends must not change under it — and the flusher reads an
   * ack row's payload again AFTER its claim, so what it sends is all of it.
   * Returns whether the row was still waiting.
   */
  async replacePendingPayload(
    tx: Tx,
    outboxId: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    // One statement, so the check and the write cannot be split by a claim.
    // false: the row was claimed (or settled) since it was read — the caller
    // puts what it meant to add in a row of its own.
    const res = await tx.execute(
      `UPDATE outbox SET payload = ? WHERE outbox_id = ? AND status = 'PENDING' AND attempts = 0`,
      [JSON.stringify(payload), outboxId],
    );
    return res.rowsAffected === 1;
  }

  /**
   * Coalesce a write into the unsent one of the same key (a read
   * receipt replaces the one still waiting for the same conversation). A row of
   * this account, `op` and `order_key` that is PENDING, never attempted and not
   * planned yet (no deposit jobs, no planned event) takes the new payload and
   * key and is not due before `notBeforeIso`; when there is none, the write is
   * queued as a row of its own, not due before then either. The wait is the
   * debounce: a burst of receipts becomes the last of them.
   */
  async replacePending(
    tx: Tx,
    op: OutboxOpInput,
    notBeforeIso: string,
  ): Promise<{ outbox_id: string; replaced: boolean }> {
    const orderKey = orderKeyOf(op.op, op.payload);
    if (orderKey === null) {
      throw new Error(`OutboxRepository.replacePending: ${op.op} sets nothing to coalesce on`);
    }
    const waiting = await tx.get<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox o
        WHERE o.user_id IS ? AND o.op = ? AND o.order_key = ?
          AND o.status = 'PENDING' AND o.attempts = 0
          AND NOT EXISTS (SELECT 1 FROM deposit_jobs dj WHERE dj.outbox_id = o.outbox_id)
          AND CASE WHEN json_valid(o.payload) THEN json_extract(o.payload, '$.planned') END IS NULL
        ORDER BY o.rowid DESC LIMIT 1`,
      [this.currentUserId, op.op, orderKey],
    );
    if (waiting) {
      await tx.execute(
        `UPDATE outbox SET payload = ?, idempotency_key = ?, next_attempt_at = ?
          WHERE outbox_id = ?`,
        [JSON.stringify(op.payload), op.idempotency_key, notBeforeIso, waiting.outbox_id],
      );
      tx.emit("outbox_changed", { changedRows: 1 });
      return { outbox_id: waiting.outbox_id, replaced: true };
    }
    const { outbox_id } = await this.enqueue(tx, op);
    await tx.execute(`UPDATE outbox SET next_attempt_at = ? WHERE outbox_id = ?`, [
      notBeforeIso,
      outbox_id,
    ]);
    return { outbox_id, replaced: false };
  }

  async peekDue(limit: number, runningLanes: readonly string[] = []): Promise<OutboxRow[]> {
    const now = new Date().toISOString();
    // Only return rows the current user owns. Rows with NULL user_id
    // (legacy / pre-migration data) are excluded so they can't infect a
    // freshly-logged-in user. The DELETE FROM outbox in migration 0008
    // already wipes those at upgrade time; this filter is the runtime
    // guarantee that NEW NULL-user_id rows can never appear.
    if (this.currentUserId === null) {
      return [];
    }
    // Fresh, i.e. on the WRITE connection. Selecting what to send is a
    // read-after-write: the rows this pass must skip are the ones the previous
    // pass just marked. The read connection is a separate handle and lags, so
    // it served rows already SYNCED or FAILED — the resurrection we could
    // not explain, measured as a re-send 12ms after `synced`.
    //
    // Between transactions, never inside one: `getAllFresh` takes its turn on the
    // write connection's lane, so a row queued in a transaction still open is
    // not there to send, and a row that transaction rolls back never was.
    const userId = this.currentUserId;
    // What the selector holds back is named before it is passed over.
    await this.sayHeld(userId);
    return this.db.getAllFresh<OutboxRow>(dueRowsSql(), [
      userId,
      now,
      awaitsDoorCutoff(),
      now,
      JSON.stringify(runningLanes),
      null,
      null,
      limit,
    ]);
  }

  /**
   * Whether the selector would take `outboxId` now, by the very rule it selects with: what a
   * tap asks before it seals its own row (`sealQueuedSendAtTap`), so no row is sealed ahead of
   * one the outbox holds it behind (an older write of the same thing, a key another job minted).
   */
  async selectableNow(outboxId: string): Promise<boolean> {
    if (this.currentUserId === null) return false;
    const now = new Date().toISOString();
    const rows = await this.db.getAllFresh<{ outbox_id: string }>(dueRowsSql(), [
      this.currentUserId,
      now,
      awaitsDoorCutoff(),
      now,
      JSON.stringify([]),
      outboxId,
      outboxId,
      1,
    ]);
    return rows.length > 0;
  }

  /**
   * Name every row the selector holds behind another row's order key, or behind a door: `outbox.row_held {outbox_id, op, by, holder_op, holder_status}`, once per row per
   * state of its hold — said again only when the holder or its state changes, or after the row
   * was free. A device whose hand-overs and accepts sat behind an older unsettled row of their
   * key said nothing at all: the hold was invisible, and the proof had to be read
   * out of the table. A parent's hold is the flusher's to name (`OutboxFlusher.sayHeldByParent`).
   * MUTATION: not said — a row held for good by an older row of its key leaves no line.
   */
  private async sayHeld(userId: string): Promise<void> {
    // Read only when a row of the account changed state since the last read:
    // one indexed aggregate over the unsettled rows, never the lane's correlated read every pass.
    // A hold changes only when some row's status, terminal mark or presence does.
    const shape = await this.db.getFresh<{ n: number; s: number }>(
      `SELECT COUNT(*) AS n,
              COALESCE(SUM(rowid * (CASE status WHEN 'PENDING' THEN 1 WHEN 'INFLIGHT' THEN 3
                                     ELSE 5 + terminal END)), 0) AS s
         FROM outbox WHERE user_id = ? AND status IN ('PENDING', 'INFLIGHT', 'FAILED')`,
      [userId],
    );
    const signature = `${shape?.n ?? 0}:${shape?.s ?? 0}`;
    if (signature === this.heldShape) return;
    this.heldShape = signature;
    const rows = await this.db.getAllFresh<{
      outbox_id: string;
      op: string;
      by: "key" | "door";
      holder_id: string | null;
      holder_op: string | null;
      holder_status: string | null;
      holder_terminal: number | null;
    }>(
      `SELECT o.outbox_id, o.op, 'key' AS by, h.outbox_id AS holder_id, h.op AS holder_op,
              h.status AS holder_status, h.terminal AS holder_terminal
         FROM outbox o
         JOIN outbox h ON h.rowid =
              (SELECT MIN(h2.rowid) FROM outbox h2 WHERE ${BEHIND_OLDER_OF_KEY("o", "h2")})
        WHERE o.status = 'PENDING' AND o.user_id = ?
       UNION ALL
       SELECT o.outbox_id, o.op, 'door' AS by, NULL, NULL, 'AWAITING_DOOR', NULL
         FROM outbox o
        WHERE o.status = 'PENDING' AND o.user_id = ?
          AND ${AWAITS_DOOR("o")}`,
      [userId, userId, awaitsDoorCutoff()],
    );
    const held = new Set<string>();
    for (const r of rows) {
      if (held.has(r.outbox_id)) continue;
      held.add(r.outbox_id);
      const holderStatus =
        r.holder_status === "FAILED" && Number(r.holder_terminal) === 0
          ? "PARKED"
          : r.holder_status;
      const state = `${r.by}:${r.holder_id ?? ""}:${holderStatus ?? ""}`;
      if (this.heldSaid.get(r.outbox_id) === state) continue;
      this.heldSaid.set(r.outbox_id, state);
      logger.info("outbox.row_held", {
        outbox_id: r.outbox_id,
        op: r.op,
        by: r.by,
        holder_op: r.holder_op,
        holder_status: holderStatus,
      });
    }
    // A row free now (or gone) is forgotten: held again later, it is said again.
    for (const id of [...this.heldSaid.keys()]) if (!held.has(id)) this.heldSaid.delete(id);
  }

  async peekDueOfOps(
    ops: readonly string[],
    limit: number,
    runningLanes: readonly string[] = [],
  ): Promise<OutboxRow[]> {
    if (this.currentUserId === null) return [];
    const userId = this.currentUserId;
    const now = new Date().toISOString();
    // Same connection, same order as peekDue; the ops as one JSON array.
    return this.db.getAllFresh<OutboxRow>(
      `SELECT o.* FROM outbox o
       WHERE o.status = 'PENDING'
         AND o.user_id = ?
         AND (o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
         AND o.op IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM outbox h WHERE ${BEHIND_OLDER_OF_KEY("o", "h")})
         AND NOT EXISTS (SELECT 1 FROM outbox c WHERE ${AWAITS_CREATE("o", "c")})
         AND NOT EXISTS (SELECT 1 FROM outbox m WHERE ${AWAITS_MINTED_KEY("o", "m")})
         AND NOT EXISTS (SELECT 1 FROM outbox a WHERE ${AWAITS_OWN_ACCEPT("o", "a")})
         AND NOT (${AWAITS_DOOR("o")})
         AND NOT (${AWAITS_DEADLINE_PARENTS("o")})
         AND NOT (${HELD_BY_UNCONFIRMED_VANISH("o")})
         AND NOT (${HELD_BY_SUSPENSION("o")})
         AND (${LANE_SQL("o")}) NOT IN (SELECT value FROM json_each(?))
       ORDER BY o.conversation_id, o.enqueued_at, o.rowid
       LIMIT ?`,
      [
        userId,
        now,
        JSON.stringify(ops),
        awaitsDoorCutoff(),
        now,
        JSON.stringify(runningLanes),
        limit,
      ],
    );
  }

  /**
   * The claim is the invariant, not the read above it. One
   * compare-and-set on what a start requires:
   *  - `status = 'PENDING'`: whatever any reader believed, a row is claimed only
   *    out of PENDING, so a settled row is never sent a second time;
   *  - its parent, if it has one, SYNCED: the flusher judged the parent from the
   *    row it selected at the start of the pass, and a commit since (an upload's
   *    completion) may have changed what the row waits for or carries. A row
   *    whose parent is not SYNCED NOW is not started; the next pass judges it
   *    from fresh state (its parent branches: missing, parked, refused).
   * and then the row read back in the same transaction, which is what the
   * caller hands on: the batch's copy may predate a payload written since (the
   * fetch caps an upload's completion puts into its send), and a planner that
   * sealed from it would send the message without them.
   *
   * A turn of its own on the write connection (its own transaction): never
   * folded into another caller's, which could roll it back after the flusher
   * has already sent the row. Never called inside a transaction
   * (`local-db-write-lane` holds it).
   */
  async claimForStart(outboxId: string): Promise<StartClaim> {
    return this.db.runInTransaction(async (tx): Promise<StartClaim> => {
      const res = await tx.execute(
        `UPDATE outbox SET status = 'INFLIGHT', last_attempt_at = ?
          WHERE outbox_id = ? AND status = 'PENDING'
            AND (parent_outbox_id IS NULL
                 OR EXISTS (SELECT 1 FROM outbox p
                             WHERE p.outbox_id = outbox.parent_outbox_id AND p.status = 'SYNCED'))`,
        [new Date().toISOString(), outboxId],
      );
      if (res.rowsAffected === 0) {
        // Why not, read in the same transaction as the refused compare-and-set: the
        // answer is the state the claim saw, never a later one.
        const now = await tx.get<{ status: OutboxStatus; parent_status: OutboxStatus | null }>(
          `SELECT o.status, p.status AS parent_status
             FROM outbox o LEFT JOIN outbox p ON p.outbox_id = o.parent_outbox_id
            WHERE o.outbox_id = ?`,
          [outboxId],
        );
        if (!now) return { kind: "gone" };
        if (now.status === "SYNCED" || now.status === "FAILED") {
          return { kind: "settled", status: now.status };
        }
        if (now.status === "INFLIGHT") return { kind: "not-pending", status: now.status };
        // PENDING and refused: only the parent clause refuses a PENDING row.
        return { kind: "parent-unsettled", parent_status: now.parent_status ?? null };
      }
      const row = await tx.get<OutboxRow>(`SELECT * FROM outbox WHERE outbox_id = ?`, [outboxId]);
      if (!row) throw new Error(`OutboxRepository.claimForStart: ${outboxId} claimed and not read`);
      return { kind: "claimed", row };
    });
  }

  /**
   * A group row is SYNCED while jobs of it still wait for a door (one
   * lapsed member must not hold the message or the chat's outbox). When a door
   * arrives those rows go back to PENDING so the flusher hands them to the
   * scheduler again. Only a SYNCED row is touched.
   */
  async reviveSynced(outboxIds: readonly string[]): Promise<number> {
    let revived = 0;
    for (const id of outboxIds) {
      // Its parent link goes: it waited for its parent once, before it was first sent.
      // That parent may since have been pruned (`pruneSynced` keeps a parent only while a child
      // is unsettled), and a revived row still naming it would be closed PARENT_MISSING — never
      // claimed, now that a claim requires the parent SYNCED (`claimForStart`).
      const res = await this.db.execute(
        `UPDATE outbox SET status = 'PENDING', synced_at = NULL, next_attempt_at = NULL,
                           parent_outbox_id = NULL
          WHERE outbox_id = ? AND status = 'SYNCED'`,
        [id],
      );
      revived += res.rowsAffected;
    }
    return revived;
  }

  /**
   * The row settled. A row that carried a message's body keeps nothing of it from now on: a SYNCED row lives `SYNCED_RETENTION_MS` for what reads its
   * ids, and a body resting there outlived the message's own delete by up to a week. Every
   * reader of the body runs before this (the planner's "sent", the edit's ack, which reads the
   * payload it sent), in this transaction or an earlier one; a group row whose jobs wait for a
   * door keeps it until it settles again (`BODY_ERASABLE`).
   */
  async markSynced(outboxId: string, tx?: Tx, opts?: TxOptions): Promise<void> {
    await this.settle(tx, opts, async t => {
      // An own copy still to be sealed or sent is a send on its way: what it opens stays in
      // memory until its last job ends (`forgetSettledBody`), as it did while the row waited.
      // MUTATION: forgotten here — a phone locked right after the tick holds its own copies to
      //   the unlock.
      await forgetSendCapsulesOf(t, [outboxId], OPEN_TO_SEND_NONE);
      return t.execute(
        `UPDATE outbox SET status = 'SYNCED', synced_at = ?, payload = ${SETTLED_PAYLOAD_SQL}
          WHERE outbox_id = ?`,
        [new Date().toISOString(), outboxId],
      );
    });
  }

  /**
   * A SYNCED row whose last job ended (an own copy that outlived the row's settle): what the
   * jobs needed of it goes now — its body, as `markSynced` would have taken it then, and what
   * its send kept in memory. Nothing for a row that is not SYNCED, or one with a job still open.
   */
  async forgetSettledBody(outboxId: string, tx: Tx): Promise<void> {
    await forgetSendCapsulesOf(tx, [outboxId], `status = 'SYNCED' AND ${OPEN_TO_SEND_NONE}`);
    await tx.execute(
      `UPDATE outbox SET payload = ${SETTLED_PAYLOAD_SQL}
        WHERE outbox_id = ? AND status = 'SYNCED'`,
      [outboxId],
    );
  }

  /**
   * Runs a settling write and says `OUTBOX_SETTLED_TOPIC` after it commits, when it changed a
   * row. Under the caller's `tx` the emit waits for the caller's commit (and a rollback drops
   * it); without one, the write is its own transaction on the write lane, so the emit has a
   * commit to follow too.
   */
  private async settle(
    tx: Tx | undefined,
    opts: TxOptions | undefined,
    write: (t: Tx) => Promise<{ rowsAffected: number }>,
  ): Promise<number> {
    const run = async (t: Tx) => {
      const res = await write(t);
      if (res.rowsAffected > 0) t.emit(OUTBOX_SETTLED_TOPIC, { changedRows: res.rowsAffected });
      return res.rowsAffected;
    };
    // `opts` only labels the turn for `db.lane_waited`; under the caller's
    // `tx` the caller's transaction is the turn, and its label is the caller's.
    return tx ? run(tx) : this.db.runInTransaction(run, opts);
  }

  /**
   * Returns the number of rows the UPDATE actually matched.
   *
   * The resurrection: a row marked terminally FAILED kept coming back from
   * peekDue, and the mechanism was never established because this discarded the
   * one fact that separates the candidates. An UPDATE that matched NOTHING and an
   * UPDATE that matched and committed are the same `void` to a caller, so
   * "the row was never written" could not be told apart from "it was written and
   * something undid it" or "it was written and the reader cannot see it".
   */
  async markFailed(outboxId: string, reason: string, tx?: Tx): Promise<number> {
    // Refused for good: never sent again, so its body goes with the settle. The
    // compensations that follow read the message's row and the payload's ids, never the body.
    return this.settle(tx, undefined, async t => {
      await forgetSendCapsulesOf(t, [outboxId]);
      return t.execute(
        `UPDATE outbox SET status = 'FAILED', failed_reason = ?, terminal = 1,
                           payload = ${SETTLED_PAYLOAD_SQL}
          WHERE outbox_id = ?`,
        [reason, outboxId],
      );
    });
  }

  /** Same contract as `markFailed`, for a row that ran out of attempts (`isParkedRow`). */
  async markParked(outboxId: string, reason: string, tx?: Tx): Promise<number> {
    return this.settle(tx, undefined, async t =>
      (await closeIfSupersededInflight(t, outboxId))
        ? { rowsAffected: 1 }
        : t.execute(
            `UPDATE outbox SET status = 'FAILED', failed_reason = ?, terminal = 0 WHERE outbox_id = ?`,
            [reason, outboxId],
          ),
    );
  }

  /**
   * Read one row's status through the READ connection — the same connection
   * peekDue selects on. Cheap: no mutex, no BEGIN, and it is the connection
   * built for reads.
   */
  async readStatusOnReadConnection(outboxId: string): Promise<string | null> {
    const row = await this.db.get<{ status: string }>(
      `SELECT status FROM outbox WHERE outbox_id = ?`,
      [outboxId],
    );
    return row?.status ?? null;
  }

  /**
   * Read the same row through the WRITE connection, where every mark is applied.
   *
   * `getFresh` reads the WRITE handle, and that is the whole point: peekDue
   * reads through a genuinely separate SQLite connection (LocalDb opens it with
   * `useNewConnection` + `query_only`), and that split is not among the
   * candidates already eliminated. It is the only one left that fits every
   * observation, including that the UPDATE demonstrably runs and commits. A
   * disagreement between the two answers IS the finding.
   *
   * NOT FREE, and deliberately not on the default path. The read takes its turn
   * on the write connection's lane, so it queues behind the sync write stream —
   * the exact contention the read connection exists to avoid. Failure A is a
   * LOOP of terminal failures, so a probe that ran on every one of them would
   * hold that lane over and over and degrade the very thing it is measuring.
   * Call it only once the cheap read has already said something is wrong.
   */
  async readStatusOnWriteConnection(outboxId: string): Promise<string | null> {
    const row = await this.db.getFresh<{ status: string }>(
      `SELECT status FROM outbox WHERE outbox_id = ?`,
      [outboxId],
    );
    return row?.status ?? null;
  }

  /**
   * A hand-back of a row whose relation ended while it ran (`closeUnsentRelationRows`):
   * closed for good instead of PENDING again, in one turn. True when it was.
   */
  private async closedAsSuperseded(outboxId: string): Promise<boolean> {
    return this.db.runInTransaction(async tx => {
      const closed = await closeIfSupersededInflight(tx, outboxId);
      if (closed) tx.emit(OUTBOX_SETTLED_TOPIC, { changedRows: 1 });
      return closed;
    });
  }

  async scheduleRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void> {
    if (await this.closedAsSuperseded(outboxId)) return;
    await this.db.execute(
      `UPDATE outbox
       SET status = 'PENDING',
           attempts = attempts + 1,
           next_attempt_at = ?,
           failed_reason = ?
       WHERE outbox_id = ?`,
      [nextAttemptAt, reason, outboxId],
    );
  }

  async deferRetry(outboxId: string, nextAttemptAt: string, reason: string): Promise<void> {
    // Same as scheduleRetry but does NOT bump attempts — the call never reached
    // the server (client-side deferral, e.g. circuit breaker open).
    if (await this.closedAsSuperseded(outboxId)) return;
    await this.db.execute(
      `UPDATE outbox
       SET status = 'PENDING',
           next_attempt_at = ?,
           failed_reason = ?
       WHERE outbox_id = ?`,
      [nextAttemptAt, reason, outboxId],
    );
  }

  async updatePayload(
    outboxId: string,
    payload: Record<string, unknown>,
    tx?: Tx,
  ): Promise<number> {
    const res = await (tx ?? this.db).execute(`UPDATE outbox SET payload = ? WHERE outbox_id = ?`, [
      JSON.stringify(payload),
      outboxId,
    ]);
    return res.rowsAffected;
  }

  async discard(outboxId: string, tx?: Tx): Promise<void> {
    const userId = this.currentUserId;
    if (userId === null) return;
    await this.settle(tx, undefined, async t => ({
      rowsAffected: await deleteOutboxRows(t, `outbox_id = ? AND user_id = ?`, [outboxId, userId]),
    }));
  }

  async discardTree(outboxId: string, tx?: Tx): Promise<void> {
    const userId = this.currentUserId;
    if (userId === null) return;
    await this.settle(tx, undefined, async t => ({
      rowsAffected: await deleteOutboxRows(
        t,
        `outbox_id IN (SELECT id FROM tree)`,
        [outboxId, userId],
        `WITH RECURSIVE tree(id) AS (
           SELECT outbox_id FROM outbox WHERE outbox_id = ? AND user_id = ?
           UNION
           SELECT o.outbox_id FROM outbox o JOIN tree t ON o.parent_outbox_id = t.id
         )`,
      ),
    }));
  }

  async discardIf(
    op: string,
    idempotencyKey: string,
    tx: Tx,
    accept: (job: OutboxRow) => boolean,
  ): Promise<boolean> {
    if (this.currentUserId === null) return false;
    const job = await tx.get<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND idempotency_key = ? AND user_id = ?`,
      [op, idempotencyKey, this.currentUserId],
    );
    if (!job || !accept(job)) return false;
    await this.discardTree(job.outbox_id, tx);
    return true;
  }

  async releaseWaiting(filter: WaitingRelease): Promise<{ updated: number }> {
    if (this.currentUserId === null) return { updated: 0 };
    const reasons = typeof filter.reason === "string" ? [filter.reason] : [...filter.reason];
    if (reasons.length === 0) return { updated: 0 };
    const where = [
      `failed_reason IN (${reasons.map(() => "?").join(", ")})`,
      `user_id = ?`,
      `status = 'PENDING'`,
    ];
    const args: (string | null)[] = [...reasons, this.currentUserId];
    if (filter.op !== undefined) {
      where.push(`op = ?`);
      args.push(filter.op);
    }
    if (filter.conversationId !== undefined) {
      where.push(`conversation_id = ?`);
      args.push(filter.conversationId);
    }
    if (filter.payloadPath !== undefined && filter.participantOf !== undefined) {
      where.push(
        `CASE WHEN json_valid(payload) THEN json_extract(payload, ?) END IN
           (SELECT user_id FROM conversation_participants WHERE conversation_id = ?
            UNION SELECT admin_user_id FROM profile_join_admins WHERE conversation_id = ?)`,
      );
      args.push(filter.payloadPath, filter.participantOf, filter.participantOf);
    } else if (filter.payloadPath !== undefined) {
      // CASE, not AND: only it guarantees json_extract never sees a payload that
      // is not JSON (the same guard the conversation erase uses).
      where.push(`CASE WHEN json_valid(payload) THEN json_extract(payload, ?) END = ?`);
      args.push(filter.payloadPath, filter.value ?? null);
    }
    const res = await this.db.execute(
      `UPDATE outbox SET next_attempt_at = NULL WHERE ${where.join(" AND ")}`,
      args,
    );
    return { updated: res.rowsAffected };
  }

  /**
   * The key hand-over rows of one conversation that are still to go: on their
   * way, being sent, or parked for the next boot (FAILED, not terminal) — the
   * same set `AWAITS_MINTED_KEY` holds a send behind. The reconcile reads it to
   * leave a want alone that a queued row already answers. Read on
   * the write connection: a row queued in a transaction a moment ago is the one
   * that matters, and the read connection lags.
   */
  async queuedHandOvers(conversationId: string): Promise<{ outbox_id: string; payload: string }[]> {
    return this.db.getAllFresh<{ outbox_id: string; payload: string }>(
      `SELECT outbox_id, payload FROM outbox
        WHERE op = '${HANDOVER_OP_SQL}' AND conversation_id = ? AND user_id IS ?
          AND status IN ('PENDING', 'INFLIGHT', 'FAILED')
          AND (status <> 'FAILED' OR terminal = 0)`,
      [conversationId, this.currentUserId],
    );
  }

  /**
   * Make these hand-over rows due NOW: a want the reconcile leaves to
   * a queued row (`handOverCovering`) is someone waiting for that row, so its
   * backoff is cleared, and a row parked until the next boot (FAILED, not
   * terminal) is put back to PENDING. Its attempts are kept: a parked row that
   * fails again parks again after one try. A row in flight, sent, or refused is
   * not touched. Returns the rows it changed.
   */
  async makeHandOversDue(outboxIds: readonly string[]): Promise<{ updated: number }> {
    if (this.currentUserId === null || outboxIds.length === 0) return { updated: 0 };
    const res = await this.db.execute(
      `UPDATE outbox
       SET status = 'PENDING', next_attempt_at = NULL
       WHERE op = '${HANDOVER_OP_SQL}' AND user_id = ?
         AND outbox_id IN (SELECT value FROM json_each(?))
         AND ((status = 'PENDING' AND next_attempt_at IS NOT NULL)
              OR (status = 'FAILED' AND terminal = 0))`,
      [this.currentUserId, JSON.stringify(outboxIds)],
    );
    return { updated: res.rowsAffected };
  }

  async requeueWithPayload(
    outboxId: string,
    payload: Record<string, unknown>,
    reason: string,
  ): Promise<void> {
    await this.db.execute(
      `UPDATE outbox
       SET status = 'PENDING',
           payload = ?,
           next_attempt_at = NULL,
           failed_reason = ?
       WHERE outbox_id = ?`,
      [JSON.stringify(payload), reason, outboxId],
    );
  }

  async resetToPending(outboxId: string, reason: string): Promise<void> {
    if (await this.closedAsSuperseded(outboxId)) return;
    await this.db.execute(
      `UPDATE outbox
       SET status = 'PENDING',
           failed_reason = ?
       WHERE outbox_id = ?`,
      [reason, outboxId],
    );
  }

  async clearBackoffForCurrentUser(): Promise<{ updated: number }> {
    if (this.currentUserId === null) return { updated: 0 };
    // Clear the queued backoff so reconnect retries immediately — BUT only for
    // rows that haven't already failed repeatedly. A row with attempts >= 3 is a
    // *chronic* failure (e.g. a cold-WASM op that hangs the gateway ~15s), not a victim of the offline gap this reset is meant for.
    // Re-firing it immediately on every reconnect would hammer the wedged pipe;
    // leave its long backoff schedule intact so it retries sparsely.
    // Nor a profile mail waiting for a shared conversation: the connection is no part of that
    // answer, and its fact releases it (`releaseWaiting`).
    // MUTATION: released too — every reconnect sends each such row to be refused again.
    // Nor a mail waiting for a full recipient mailbox: the reconnect says nothing of the
    // recipient's mailbox, and the wait spends no attempt, so every return to the app sent each
    // such row again.
    // MUTATION: released too — every reconnect sends each such row to be refused again.
    const res = await this.db.execute(
      `UPDATE outbox
       SET next_attempt_at = NULL
       WHERE status = 'PENDING'
         AND user_id = ?
         AND next_attempt_at IS NOT NULL
         AND attempts < 3
         AND (failed_reason IS NULL OR failed_reason NOT IN (?, ?))`,
      [this.currentUserId, PROFILE_MAIL_NO_SHARED_CONVERSATION, RECIPIENT_MAILBOX_FULL],
    );
    return { updated: res.rowsAffected };
  }

  async clearBackoffForRows(outboxIds: readonly string[]): Promise<{ updated: number }> {
    if (this.currentUserId === null || outboxIds.length === 0) return { updated: 0 };
    // Exactly these rows, whatever their attempts: the flusher names the ones
    // that waited for the connection.
    const res = await this.db.execute(
      `UPDATE outbox
       SET next_attempt_at = NULL
       WHERE status = 'PENDING'
         AND user_id = ?
         AND next_attempt_at IS NOT NULL
         AND outbox_id IN (SELECT value FROM json_each(?))`,
      [this.currentUserId, JSON.stringify(outboxIds)],
    );
    return { updated: res.rowsAffected };
  }

  async deleteByConversationId(conversationId: string, tx: Tx): Promise<{ deleted: number }> {
    // Scope to the current user (mirrors peekDue) so cross-user cleanup is
    // impossible. Filter out conversation.delete so a delete enqueued in the
    // same transaction survives. SYNCED rows are kept for debug retention.
    // An upload job told to end itself is kept: it holds the log of the claims it
    // sent, and its own next run releases them and removes itself
    // (`releaseUnsentFilesOfConversation`, called before this).
    if (this.currentUserId === null) return { deleted: 0 };
    const deleted = await deleteOutboxRows(
      tx,
      `conversation_id = ?
         AND user_id = ?
         AND status IN ('PENDING', 'INFLIGHT', 'FAILED')
         AND op != 'conversation.delete'
         AND NOT (${CANCELLED_UPLOAD_JOB("outbox")})`,
      [conversationId, this.currentUserId],
    );
    if (deleted > 0) {
      tx.emit("outbox_changed", { changedRows: deleted });
    }
    return { deleted };
  }

  async findUnsettledPromotion(
    conversationId: string,
    targetUserId: string,
    tx: Tx,
  ): Promise<OutboxRow | null> {
    if (this.currentUserId === null) return null;
    // CASE, not AND: json_extract must never see a payload that is not JSON
    // (the guard releaseWaitingByPayload uses).
    return tx.get<OutboxRow>(
      `SELECT * FROM outbox
        WHERE op = 'participant.promote' AND conversation_id = ? AND user_id = ?
          AND status IN ('PENDING', 'INFLIGHT')
          AND CASE WHEN json_valid(payload) THEN json_extract(payload, '$.target_user_id') END = ?
        ORDER BY enqueued_at DESC LIMIT 1`,
      [conversationId, this.currentUserId, targetUserId],
    );
  }

  /**
   * Clear the way for an op the user asks for again after the server refused
   * it for good: the refused row (FAILED, terminal) holds the (op, key) the new
   * one needs, and enqueue's INSERT OR IGNORE would otherwise drop the new
   * request without a word. Only a terminal row — one still
   * on its way, or parked until the next boot, is the same request.
   */
  async clearRefused(tx: Tx, op: string, idempotencyKey: string): Promise<void> {
    await deleteOutboxRows(
      tx,
      `op = ? AND idempotency_key = ? AND status = 'FAILED' AND terminal = 1`,
      [op, idempotencyKey],
    );
  }

  async findById(outboxId: string): Promise<OutboxRow | null> {
    // Fresh for the same reason as `peekDue`: every caller reads a row whose
    // status this process may have just written — the flusher resolving a
    // parent it settled moments ago, and the compensation handler reading the
    // row it was told had failed.
    // Between transactions, as peekDue: the row as committed, never as a
    // transaction still open has it.
    return this.db.getFresh<OutboxRow>(`SELECT * FROM outbox WHERE outbox_id = ?`, [outboxId]);
  }

  /**
   * Fresh, like `findById`: every caller asks whether an op it is waiting on
   * has landed — a teardown polling for its vanish, a re-key waiting for its
   * revocation, a key request waiting for this device's registration — and the
   * read connection lags the very write that answers it.
   */
  /**
   * Fresh, like `findById`: the friend QR's screen asks, on the emit of the
   * commit that settled it, how the request of a conversation it follows went.
   */
  async isHeldBySuspension(outboxId: string): Promise<boolean> {
    const row = await this.db.getFresh<{ held: number }>(
      `SELECT 1 AS held FROM outbox o
        WHERE o.outbox_id = ? AND o.status = 'PENDING' AND ${HELD_BY_SUSPENSION("o")}`,
      [outboxId],
    );
    return row !== null;
  }

  async countHeldBySuspension(ops: readonly string[], userId: string): Promise<number> {
    const row = await this.db.getFresh<{ c: number }>(
      `SELECT COUNT(*) AS c FROM outbox o
        WHERE o.user_id = ? AND o.status = 'PENDING'
          AND o.op IN (SELECT value FROM json_each(?))
          AND ${HELD_BY_SUSPENSION("o")}`,
      [userId, JSON.stringify(ops)],
    );
    return row?.c ?? 0;
  }

  async findLatestOfOpIn(op: string, conversationId: string): Promise<OutboxRow | null> {
    return this.db.getFresh<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND conversation_id = ?
         ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
      [op, conversationId],
    );
  }

  async findByOpAndKey(op: string, idempotencyKey: string): Promise<OutboxRow | null> {
    return this.db.getFresh<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND idempotency_key = ?`,
      [op, idempotencyKey],
    );
  }

  /**
   * Every row of `op` whose key starts with `keyPrefix`, oldest first (fresh, like
   * `findByOpAndKey`). The prefix is matched with LIKE's wildcards escaped, so an id holding
   * `%` or `_` cannot match another's rows.
   */
  async findByOpAndKeyPrefix(op: string, keyPrefix: string): Promise<OutboxRow[]> {
    const escaped = keyPrefix.replace(/[\\%_]/g, c => `\\${c}`);
    return this.db.getAllFresh<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND idempotency_key LIKE ? ESCAPE '\\'
         ORDER BY enqueued_at, rowid`,
      [op, `${escaped}%`],
    );
  }

  async findByIdIn(outboxId: string, tx: Tx): Promise<OutboxRow | null> {
    return tx.get<OutboxRow>(`SELECT * FROM outbox WHERE outbox_id = ?`, [outboxId]);
  }

  async findByOpAndKeyIn(op: string, idempotencyKey: string, tx: Tx): Promise<OutboxRow | null> {
    if (this.currentUserId === null) return null;
    return tx.get<OutboxRow>(
      `SELECT * FROM outbox WHERE op = ? AND idempotency_key = ? AND user_id = ?`,
      [op, idempotencyKey, this.currentUserId],
    );
  }

  /**
   * Tell an upload job to end itself (`releaseUnsentFilesOf`): `payload` carries
   * `cancelled: true`, and the job is made due now. A parked job (FAILED, not terminal) and a
   * SETTLED one (SYNCED: its message's send never left) are put back to PENDING, so the job runs
   * once more and its end deletes the stored files it created and releases what it claimed. A
   * job refused for good is not touched (0): its refusal did both already.
   */
  async markCancelled(outboxId: string, payload: Record<string, unknown>, tx: Tx): Promise<number> {
    const res = await tx.execute(
      `UPDATE outbox
          SET payload = ?, next_attempt_at = NULL,
              status = CASE WHEN status IN ('FAILED', 'SYNCED') THEN 'PENDING' ELSE status END,
              synced_at = CASE WHEN status = 'SYNCED' THEN NULL ELSE synced_at END,
              failed_reason = CASE WHEN status = 'FAILED' THEN NULL ELSE failed_reason END
        WHERE outbox_id = ?
          AND (status IN ('PENDING', 'INFLIGHT', 'SYNCED') OR (status = 'FAILED' AND terminal = 0))`,
      [JSON.stringify(payload), outboxId],
    );
    if (res.rowsAffected > 0) tx.emit("outbox_changed", { changedRows: res.rowsAffected });
    return res.rowsAffected;
  }

  /** How far this account's unblock of `peer` got, if it has not landed. */
  async unblockInFlightFor(peer: string): Promise<UnblockInFlight | null> {
    return this.unblockInFlight(peer);
  }

  /**
   * An unblock of `peer` this account is still carrying — whenever it was
   * queued: a call is now, and waits for any. Fresh: asked the moment it may
   * have landed.
   */
  private async unblockInFlight(peer: string): Promise<UnblockInFlight | null> {
    if (this.currentUserId === null) return null;
    // The `block` record of `peer` as this device holds it says "not blocked"
    // (or is a tombstone), and its put has not landed.
    const rows = await this.db.getAllFresh<{ status: string }>(
      `SELECT u.status FROM outbox u
         JOIN account_records_local r ON r.record_id = ${RECORD_PUT_ID("u")}
        WHERE u.user_id = ? AND ${UNBLOCK_CARRIED("u")}
          AND r.kind = 'block' AND r.key = ?
          AND (r.deleted = 1 OR json_extract(r.body, '$.blocked') = 0)`,
      [this.currentUserId, peer],
    );
    return unblockState(rows);
  }

  async hasOwnChainLinkInFlight(conversationId: string): Promise<boolean> {
    // A publish's key is its position (groupStateIdempotencyKey):
    // `<conv>:group-state:<seq>`, matched by prefix with LIKE's wildcards
    // escaped, so an id holding `%` or `_` cannot match another group's links.
    // An admission carries its link inside it (admissionSigning) and is found by
    // its conversation; one into a group with no chain counts too, which costs a
    // wait and never a race.
    const prefix = `${conversationId}:group-state:`.replace(/[\\%_]/g, c => `\\${c}`);
    const rows = await this.db.getAllFresh<{ one: number }>(
      `SELECT 1 AS one FROM outbox
        WHERE status IN ('PENDING', 'INFLIGHT')
          AND ((op = 'group-state.publish' AND idempotency_key LIKE ? ESCAPE '\\')
               OR (op IN ('participant.add', 'join-request.approve') AND conversation_id = ?))
        LIMIT 1`,
      [`${prefix}%`, conversationId],
    );
    return rows.length > 0;
  }

  /**
   * A removal queued is not a removal done. "Was this
   * you?" is answered only when the removing link LANDS, and is shown until
   * then; this says how far each removal got. "stalled" once any attempt came
   * back with a reason (`failed_reason` — refused, deferred, or retried): a
   * server holding the removal back forever is told apart from one about to
   * take it. Fresh: the caller re-reads on the very write that settled a row.
   */
  async queuedDeviceRemovals(userId: string): Promise<Map<string, "sending" | "stalled">> {
    const rows = await this.db.getAllFresh<{
      outbox_id: string;
      payload: string;
      failed_reason: string | null;
    }>(
      `SELECT outbox_id, payload, failed_reason FROM outbox
        WHERE op = 'device.revoke' AND user_id = ? AND status IN ('PENDING', 'INFLIGHT')`,
      [userId],
    );
    const out = new Map<string, "sending" | "stalled">();
    for (const row of rows) {
      const ids = (JSON.parse(row.payload) as { device_ids?: unknown }).device_ids;
      if (!Array.isArray(ids) || ids.some(id => typeof id !== "string")) {
        throw new Error(
          `OutboxRepository.queuedDeviceRemovals: ${row.outbox_id} carries no device_ids`,
        );
      }
      // The same test the flusher's held-back signal uses: a reason recorded
      // at all, an empty one included.
      const progress = row.failed_reason !== null ? "stalled" : "sending";
      for (const id of ids as string[]) {
        if (out.get(id) !== "stalled") out.set(id, progress);
      }
    }
    return out;
  }

  async unsettledOneTimePrekeys(userId: string): Promise<{ msg: number; call: number }> {
    const rows = await this.db.getAllFresh<{ outbox_id: string; payload: string }>(
      `SELECT outbox_id, payload FROM outbox
        WHERE op = 'prekeys.publish' AND user_id = ?
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))`,
      [userId],
    );
    const out = { msg: 0, call: 0 };
    for (const row of rows) {
      const opks = (JSON.parse(row.payload) as { one_time_prekeys?: unknown }).one_time_prekeys;
      // A rotation carries the signed prekey alone: no batch, nothing owed.
      if (opks === undefined) continue;
      if (!Array.isArray(opks)) {
        throw new Error(
          `OutboxRepository.unsettledOneTimePrekeys: ${row.outbox_id} carries a malformed batch`,
        );
      }
      for (const o of opks as Array<{ pool?: unknown }>) {
        if (o.pool !== "msg" && o.pool !== "call") {
          throw new Error(
            `OutboxRepository.unsettledOneTimePrekeys: ${row.outbox_id} names pool ${String(o.pool)}`,
          );
        }
        out[o.pool] += 1;
      }
    }
    return out;
  }

  /**
   * The OLDEST row of `op` this account has not settled — PENDING, INFLIGHT or parked (FAILED,
   * not terminal) — or null. In the caller's transaction: a rename queued now asks
   * which name the server holds BEFORE the first rename still on its way (`held_username`).
   */
  /**
   * At most ONE pending rotation of the pair code per device: a new draw
   * REPLACES the code in this device's rotation that has not reached the server yet — never sent
   * (no attempt, no failure), or held only by a wait that commits nothing at the server (`waits`,
   * the pair-code budget's) — in the same row: the same key and order key, the new code, and the
   * version this device knows now (`base_seq`, as an enqueue reads it). No second row, no budget
   * spent. `in-flight`: a rotation of this device is on its way or its answer may have been lost
   * (the server may hold it), and is not replaced; `none`: no rotation of this device waits.
   * One statement: a claim between the read and the write leaves it `in-flight`.
   */
  async replacePendingPairCodeDraw(
    tx: Tx,
    userId: string,
    code: string,
    waits: readonly string[],
  ): Promise<"replaced" | "in-flight" | "none"> {
    const row = await tx.get<{
      outbox_id: string;
      op: string;
      payload: string;
      status: string;
      attempts: number;
      failed_reason: string | null;
    }>(
      `SELECT outbox_id, op, payload, status, attempts, failed_reason FROM outbox
        WHERE order_key = ? AND user_id = ?
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
        ORDER BY rowid DESC LIMIT 1`,
      [PAIR_CODE_ORDER_KEY, userId],
    );
    // The newest write of the code decides: a clear queued after a rotation (Invite Only off, then
    // on again) is not overtaken — the new draw is a rotation of its own, behind the clear.
    // MUTATION (the newest rotation replaced whatever follows it): the clear lands last, and the
    // account is Invite Only with no code.
    if (!row || row.op !== PAIR_CODE_ROTATE_OP) return "none";
    const notSent = row.attempts === 0 && row.failed_reason === null;
    const waiting = row.failed_reason !== null && waits.includes(row.failed_reason);
    if (row.status !== "PENDING" || !(notSent || waiting)) return "in-flight";
    const { base_seq: _old, ...rest } = JSON.parse(row.payload) as Record<string, unknown>;
    const fresh = { ...rest, invite_code: code, pair_code_attempt: 1 };
    const baseSeq = await baseSeqOf(tx, {
      op: PAIR_CODE_ROTATE_OP,
      idempotency_key: "",
      payload: fresh,
    });
    const payload = baseSeq === null ? fresh : { ...fresh, base_seq: baseSeq };
    const res = await tx.execute(
      `UPDATE outbox SET payload = ?
        WHERE outbox_id = ? AND status = 'PENDING'
          AND ((attempts = 0 AND failed_reason IS NULL) OR failed_reason IS ?)`,
      [JSON.stringify(payload), row.outbox_id, waiting ? row.failed_reason : null],
    );
    if (res.rowsAffected !== 1) return "in-flight";
    tx.emit("outbox_changed", { changedRows: 1 });
    return "replaced";
  }

  /**
   * The newest unsettled row of `op` of `userId` (the mirror of `oldestUnsettledOfOp`), or null.
   * Two rows enqueued in the same millisecond are told apart by insertion (`rowid`), never by
   * their random ids (a reconcile queued behind an in-flight one was read as older).
   */
  async newestUnsettledOfOp(op: string, userId: string, tx: Tx): Promise<OutboxRow | null> {
    return tx.get<OutboxRow>(
      `SELECT * FROM outbox
        WHERE op = ? AND user_id = ?
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
        ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
      [op, userId],
    );
  }

  async oldestUnsettledOfOp(op: string, userId: string, tx: Tx): Promise<OutboxRow | null> {
    return tx.get<OutboxRow>(
      `SELECT * FROM outbox
        WHERE op = ? AND user_id = ?
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
        ORDER BY enqueued_at ASC, outbox_id ASC LIMIT 1`,
      [op, userId],
    );
  }

  /**
   * Whether a `device-mail.send` of `kind` to `recipientDeviceId` is queued and NOT
   * SEALED yet: waiting (PENDING, no envelope in the row) or parked until the next boot.
   * Such a row is sealed at send with what holds then, so it already says whatever a
   * second row would (a profile change notice). An INFLIGHT row is
   * not one: its sealing may already have read the state. In the caller's transaction.
   */
  async hasUnsealedDeviceMail(kind: string, recipientDeviceId: string, tx: Tx): Promise<boolean> {
    const row = await tx.get<{ queued: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox
                       WHERE op = 'device-mail.send' AND user_id IS ?
                         AND json_extract(payload, '$.kind') = ?
                         AND json_extract(payload, '$.recipient_device_id') = ?
                         AND json_extract(payload, '$.envelope') IS NULL
                         AND (status = 'PENDING' OR (status = 'FAILED' AND terminal = 0))) AS queued`,
      [this.currentUserId, kind, recipientDeviceId],
    );
    return row?.queued === 1;
  }

  /**
   * Where this account's row of key `idempotencyKey`, on any op, stands if nothing is sending it
   * now: `pending` (waiting) or `parked` (out of attempts, until the next boot) — the states
   * `unsentGrantMailTo` reads. Null when it is in flight, landed (SYNCED), was refused for
   * good, or there is no row at all. In the caller's transaction.
   */
  async unsentStateOfKey(idempotencyKey: string, tx: Tx): Promise<"pending" | "parked" | null> {
    const row = await tx.get<{ status: string }>(
      `SELECT status FROM outbox
        WHERE user_id IS ? AND idempotency_key = ?
          AND (status = 'PENDING' OR (status = 'FAILED' AND terminal = 0))
        LIMIT 1`,
      [this.currentUserId, idempotencyKey],
    );
    if (!row) return null;
    return row.status === "PENDING" ? "pending" : "parked";
  }

  /**
   * This account's `device-mail.send` grants to `recipientDeviceId` that nothing is sending now:
   * waiting (PENDING) or parked until the next boot, sealed or not. Not an INFLIGHT one: its
   * send has begun. Oldest first. In the caller's transaction.
   */
  async unsentGrantMailTo(
    recipientDeviceId: string,
    tx: Tx,
  ): Promise<Array<{ outbox_id: string; idempotency_key: string }>> {
    return tx.getAll<{ outbox_id: string; idempotency_key: string }>(
      `SELECT outbox_id, idempotency_key FROM outbox
        WHERE op = 'device-mail.send' AND user_id IS ?
          AND json_extract(payload, '$.kind') = 'profile.grant'
          AND json_extract(payload, '$.recipient_device_id') = ?
          AND (status = 'PENDING' OR (status = 'FAILED' AND terminal = 0))
        ORDER BY rowid`,
      [this.currentUserId, recipientDeviceId],
    );
  }

  /**
   * This account's newest `dm.control` row of `type` bound to `toDeviceId` that nothing has
   * taken yet: PENDING, never attempted and not planned (a planned row's event is
   * fixed). What a profile change notice coalesces into, as `hasUnsealedDeviceMail` is for the
   * device mail. In the caller's transaction.
   */
  /**
   * This account's newest `dm.control` row whose idempotency key starts with `keyPrefix` and
   * that nothing has taken yet (PENDING, never attempted, not planned), or null — the pair-code
   * mail still waiting for a device, found by its own key prefix so a hand-over's root
   * mail is never matched.
   */
  async waitingDmControlByKeyPrefix(
    keyPrefix: string,
    tx: Tx,
  ): Promise<{ outbox_id: string; idempotency_key: string } | null> {
    return tx.get<{ outbox_id: string; idempotency_key: string }>(
      `SELECT outbox_id, idempotency_key FROM outbox
        WHERE op = 'dm.control' AND user_id IS ?
          AND status = 'PENDING' AND attempts = 0
          AND substr(idempotency_key, 1, ?) = ?
          AND json_extract(payload, '$.planned') IS NULL
        ORDER BY rowid DESC LIMIT 1`,
      [this.currentUserId, keyPrefix.length, keyPrefix],
    );
  }

  /**
   * Replace a row's payload AND key while it is still PENDING and never attempted (one
   * statement, so a claim cannot split it); false once claimed, or when a row of the same op
   * already holds that key (it carries that state already: the caller's enqueue then joins it).
   * The key names what the payload now carries, so the same state queued again is still one row.
   */
  async replacePendingPayloadAndKey(
    tx: Tx,
    outboxId: string,
    idempotencyKey: string,
    payload: Record<string, unknown>,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE outbox SET payload = ?, idempotency_key = ?
        WHERE outbox_id = ? AND status = 'PENDING' AND attempts = 0
          AND NOT EXISTS (SELECT 1 FROM outbox k WHERE k.op = outbox.op AND k.idempotency_key = ?)`,
      [JSON.stringify(payload), idempotencyKey, outboxId, idempotencyKey],
    );
    return res.rowsAffected === 1;
  }

  /**
   * Whether a device-bound control of `type` to `toDeviceId` is still to be sent (waiting or in
   * flight), read on the write connection: what the archive reconcile asks before it answers a
   * want an own device's key package is about to carry.
   */
  async hasUnsentDmControlTo(type: string, toDeviceId: string): Promise<boolean> {
    const row = await this.db.getFresh<{ n: number }>(
      `SELECT 1 AS n FROM outbox
        WHERE op = 'dm.control' AND user_id IS ?
          AND status IN ('PENDING', 'INFLIGHT')
          AND json_extract(payload, '$.type') = ?
          AND json_extract(payload, '$.to_device_id') = ?
        LIMIT 1`,
      [this.currentUserId, type, toDeviceId],
    );
    return row !== null;
  }

  async waitingDmControlTo(type: string, toDeviceId: string, tx: Tx): Promise<string | null> {
    const row = await tx.get<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox
        WHERE op = 'dm.control' AND user_id IS ?
          AND status = 'PENDING' AND attempts = 0
          AND json_extract(payload, '$.type') = ?
          AND json_extract(payload, '$.to_device_id') = ?
          AND json_extract(payload, '$.planned') IS NULL
        ORDER BY rowid DESC LIMIT 1`,
      [this.currentUserId, type, toDeviceId],
    );
    return row?.outbox_id ?? null;
  }

  /**
   * The rows of `op` that hang off `parentOutboxId` and were never delivered (not SYNCED: still
   * waiting, or closed PARENT_FAILED), in the caller's transaction — what a refused parent's
   * restore must not leave local-only (a refused rename's other fields).
   */
  async undeliveredChildrenOf(
    parentOutboxId: string,
    op: string,
    tx: Tx,
  ): Promise<Array<{ outbox_id: string; payload: string }>> {
    return tx.getAll<{ outbox_id: string; payload: string }>(
      `SELECT outbox_id, payload FROM outbox
        WHERE parent_outbox_id = ? AND op = ? AND status != 'SYNCED'`,
      [parentOutboxId, op],
    );
  }

  /**
   * The payloads of `userId`'s rows of `op` that will still be sent — PENDING, INFLIGHT, or
   * parked until the next boot (FAILED, terminal = 0) — in the caller's transaction. A parked
   * publish carries a value the person typed and boot sends again, so it is as much "on its
   * way" as a pending one: what the publisher lays from the server must leave its fields alone
   * (the own row after a recovery).
   */
  async unsettledOrParkedPayloads(
    op: string,
    userId: string,
    tx: Tx,
  ): Promise<Array<{ outbox_id: string; payload: string }>> {
    return tx.getAll<{ outbox_id: string; payload: string }>(
      `SELECT o.outbox_id, o.payload FROM outbox o
        WHERE o.op = ? AND o.user_id = ? AND ${ROW_UNSETTLED("o")}`,
      [op, userId],
    );
  }

  /**
   * The id of `userId`'s LATEST row of `op` that will still be sent (pending, in flight or parked
   * until the next boot, as `unsettledOrParkedPayloads` reads them), or null: in the caller's
   * transaction, the row a write that must follow every one of them waits behind (the rows of
   * one order key go in the order they were queued).
   */
  async latestUnsettledOrParkedOf(op: string, userId: string, tx: Tx): Promise<string | null> {
    const row = await tx.get<{ outbox_id: string }>(
      `SELECT o.outbox_id FROM outbox o
        WHERE o.op = ? AND o.user_id = ? AND ${ROW_UNSETTLED("o")}
        ORDER BY o.enqueued_at DESC, o.rowid DESC LIMIT 1`,
      [op, userId],
    );
    return row?.outbox_id ?? null;
  }

  /**
   * Every row still waiting on `fromOutboxId` (pending, in flight or parked) waits on
   * `toOutboxId` instead, in the caller's transaction — the transaction that closes the first and
   * queues the second, so no pass of the flusher ever sees them waiting on a closed row. Answers
   * how many moved.
   */
  async reparentWaiting(fromOutboxId: string, toOutboxId: string, tx: Tx): Promise<number> {
    const res = await tx.execute(
      `UPDATE outbox SET parent_outbox_id = ?
        WHERE parent_outbox_id = ? AND ${ROW_UNSETTLED("outbox")}`,
      [toOutboxId, fromOutboxId],
    );
    return res.rowsAffected;
  }

  /**
   * The id of `userId`'s latest row of `op` that is being sent or due (PENDING or INFLIGHT),
   * never a parked one: a write that waited behind a parked row would wait for the next boot.
   */
  async latestPendingOf(op: string, userId: string, tx: Tx): Promise<string | null> {
    const row = await tx.get<{ outbox_id: string }>(
      `SELECT outbox_id FROM outbox
        WHERE op = ? AND user_id = ? AND status IN ('PENDING', 'INFLIGHT')
        ORDER BY enqueued_at DESC, rowid DESC LIMIT 1`,
      [op, userId],
    );
    return row?.outbox_id ?? null;
  }

  /**
   * The payloads of `userId`'s rows of `op` still on their way (PENDING or INFLIGHT), in the
   * caller's transaction: what a restore after a refusal must leave to the rows that still
   * carry a newer value.
   */
  async unsettledPayloads(
    op: string,
    userId: string,
    tx: Tx,
  ): Promise<Array<{ outbox_id: string; payload: string }>> {
    return tx.getAll<{ outbox_id: string; payload: string }>(
      `SELECT outbox_id, payload FROM outbox
        WHERE op = ? AND user_id = ? AND status IN ('PENDING', 'INFLIGHT')`,
      [op, userId],
    );
  }

  /**
   * Is a row of `op` of this account being sent, or due to be — PENDING with no
   * wait left, or INFLIGHT? A row backing off is not: nothing sends it now. The
   * owed drain waits on this for the acknowledgements it would otherwise be
   * served again. Fresh: it is asked right after the flusher was
   * kicked, and the read connection may answer from before the row settled.
   */
  async hasDueOrInflightOfOp(op: string): Promise<boolean> {
    if (this.currentUserId === null) return false;
    const row = await this.db.getFresh<{ due: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox
                       WHERE op = ? AND user_id = ?
                         AND (status = 'INFLIGHT'
                              OR (status = 'PENDING'
                                  AND (next_attempt_at IS NULL OR next_attempt_at <= ?)))) AS due`,
      [op, this.currentUserId, new Date().toISOString()],
    );
    return row?.due === 1;
  }

  async hasUnsettledOp(op: string, userId: string): Promise<boolean> {
    const row = await this.db.getFresh<{ queued: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox
                       WHERE op = ? AND user_id = ? AND status IN ('PENDING', 'INFLIGHT')) AS queued`,
      [op, userId],
    );
    return row?.queued === 1;
  }

  /**
   * The oldest unsettled write of `orderKey` for `userId` — the one every later write
   * of that thing waits behind (BEHIND_OLDER_OF_KEY) — or null: waiting in backoff, in
   * flight, or parked until the next boot. Fresh: a screen re-reads it on the very
   * write that moved the row. What Settings asks to say when a pair code becomes
   * active.
   */
  async oldestUnsettledOfKey(
    orderKey: string,
    userId: string,
  ): Promise<Pick<OutboxRow, "status" | "next_attempt_at" | "failed_reason"> | null> {
    return this.db.getFresh<Pick<OutboxRow, "status" | "next_attempt_at" | "failed_reason">>(
      `SELECT o.status, o.next_attempt_at, o.failed_reason FROM outbox o
        WHERE o.user_id = ? AND o.order_key = ? AND ${ROW_UNSETTLED("o")}
        ORDER BY o.rowid LIMIT 1`,
      [userId, orderKey],
    );
  }

  /**
   * The newest row of `op` that publishes roster version `rosterVersion`.
   *
   * A roster op's idempotency key is derived from the link itself (a rebuilt
   * link is a new row), so a caller that knows only the VERSION it is
   * waiting on — a re-key waiting for its revocation — finds the row by the
   * version the payload carries. Fresh, for the reason `findByOpAndKey` is.
   */
  async findLatestRosterOp(op: string, rosterVersion: number): Promise<OutboxRow | null> {
    return this.db.getFresh<OutboxRow>(
      `SELECT * FROM outbox
        WHERE op = ? AND json_extract(payload, '$.roster_version') = ? AND user_id = ?
        ORDER BY enqueued_at DESC LIMIT 1`,
      [op, rosterVersion, this.currentUserId],
    );
  }

  /**
   * Is a change of this account's own roster still on its way to the server? PENDING, INFLIGHT, or FAILED only for want of attempts (the
   * next boot sends it again). A link built beside one would be built on a
   * head about to move. In the caller's transaction, so the answer holds for
   * the enqueue that follows it.
   */
  async rosterOpInFlight(userId: string, tx: Tx): Promise<boolean> {
    const rows = await tx.getAll<{ one: number }>(
      `SELECT 1 AS one FROM outbox
        WHERE user_id = ?
          AND op IN ('roster.publish', 'device.revoke', 'device.approve')
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
        LIMIT 1`,
      [userId],
    );
    return rows.length > 0;
  }

  async countByStatus(status: OutboxStatus): Promise<number> {
    const row = await this.db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM outbox WHERE status = ?`,
      [status],
    );
    return row?.c ?? 0;
  }

  async countDueOrInflight(): Promise<number> {
    if (this.currentUserId === null) return 0;
    const now = new Date().toISOString();
    const row = await this.db.getFresh<{ c: number }>(
      // A row waiting on a parent that has not landed cannot be sent however
      // long the drain waits; counted, it kept the drain busy to its deadline.
      // The parent itself still counts when it is due or in flight. A parent
      // parked FAILED without being terminal waits for the next boot, and its
      // child with it (the flusher passes it over): not due either.
      `SELECT COUNT(*) AS c FROM outbox o
        WHERE o.user_id = ?
          AND o.status IN ('PENDING', 'INFLIGHT')
          AND (o.status = 'INFLIGHT' OR o.next_attempt_at IS NULL OR o.next_attempt_at <= ?)
          AND (o.parent_outbox_id IS NULL OR NOT EXISTS (
                SELECT 1 FROM outbox p
                 WHERE p.outbox_id = o.parent_outbox_id
                   AND (p.status IN ('PENDING', 'INFLIGHT')
                        OR (p.status = 'FAILED' AND p.terminal = 0))))
          -- Nor one behind an older write of the same thing: the
          -- selector does not send it, so counting it kept the drain busy to its
          -- deadline sending nothing. The older one counts when it is due.
          AND NOT EXISTS (SELECT 1 FROM outbox k WHERE ${BEHIND_OLDER_OF_KEY("o", "k")})
          -- Nor one written into a conversation whose creation has not settled:
          -- the selector does not send it either.
          AND NOT EXISTS (SELECT 1 FROM outbox c WHERE ${AWAITS_CREATE("o", "c")})
          -- Nor a group message held for a key another job minted.
          AND NOT EXISTS (SELECT 1 FROM outbox m WHERE ${AWAITS_MINTED_KEY("o", "m")})
          -- Nor a private group's content waiting for this account's accept.
          AND NOT EXISTS (SELECT 1 FROM outbox a WHERE ${AWAITS_OWN_ACCEPT("o", "a")})
          -- Nor a delivery-plane row whose copies wait for a door:
          -- the selector does not send it, and no drain deadline brings a door.
          AND NOT (${AWAITS_DOOR("o")})
          -- Nor one waiting for its deadline parents (it goes at the deadline at the latest).
          AND NOT (${AWAITS_DEADLINE_PARENTS("o")})
          -- Nor an unconfirmed vanish (or its notices) the start has not settled yet.
          AND NOT (${HELD_BY_UNCONFIRMED_VANISH("o")})
          -- Nor a write the account's suspension holds.
          AND NOT (${HELD_BY_SUSPENSION("o")})`,
      [this.currentUserId, now, awaitsDoorCutoff(), now],
    );
    return row?.c ?? 0;
  }

  async messageIdsWaitingOn(row: OutboxRow): Promise<string[]> {
    if (this.currentUserId === null) return [];
    // Three reasons a message cannot be sent before `row`: it hangs off it (an
    // attachment's upload is its message's parent, at any depth — the message's
    // send is a group's `message.create`, a DM's `dm.send` or a private group's
    // `grp.send`, each naming its message), it is written
    // into the conversation `row` creates — or whose first members `row` admits
    // (the creation's own row is then `row`'s parent) — or it is held
    // for a key that `row` (or a job under it) minted. CASE, not AND:
    // json_extract never sees a payload that is not JSON.
    const rows = await this.db.getAllFresh<{ message_id: string | null }>(
      `WITH RECURSIVE tree(id) AS (
         SELECT outbox_id FROM outbox WHERE outbox_id = ? AND user_id = ?
         UNION
         SELECT o.outbox_id FROM outbox o JOIN tree t ON o.parent_outbox_id = t.id
       )
       SELECT DISTINCT CASE WHEN json_valid(o.payload)
                            THEN json_extract(o.payload, '$.message_id') END AS message_id
         FROM outbox o
        WHERE o.user_id = ? AND o.status = 'PENDING'
          AND ((o.op IN (${MESSAGE_SEND_OPS_SQL}) AND o.outbox_id IN (SELECT id FROM tree))
               OR (o.op = 'message.create' AND EXISTS (SELECT 1 FROM outbox c
                           WHERE (c.outbox_id = ?
                                  OR c.outbox_id = (SELECT a.parent_outbox_id FROM outbox a
                                                     WHERE a.outbox_id = ? AND a.op = 'participant.add'))
                             AND ${AWAITS_CREATE("o", "c")}))
               OR (o.op = 'message.create' AND EXISTS (SELECT 1 FROM outbox m
                           WHERE m.parent_outbox_id IN (SELECT id FROM tree)
                             AND ${AWAITS_MINTED_KEY("o", "m")})))`,
      [row.outbox_id, this.currentUserId, this.currentUserId, row.outbox_id, row.outbox_id],
    );
    const ids: string[] = [];
    for (const r of rows) {
      if (typeof r.message_id !== "string" || r.message_id === "") {
        throw new Error(
          `OutboxRepository.messageIdsWaitingOn: a message's send under ${row.outbox_id} names no message`,
        );
      }
      ids.push(r.message_id);
    }
    return ids;
  }

  /**
   * Whether this account's creation of `conversationId` has not settled with the
   * server: the same "unsettled" `AWAITS_CREATE` waits on. Until it
   * settles the server holds nothing of the conversation, so there is no history
   * to ask it for; "the server has not answered yet" and "the conversation exists
   * only here" are different facts, and this is the one that tells them apart.
   * Fresh: the caller asks right after the write that queued or settled the row. An account-less repository holds no rows (as `peekDue`).
   */
  async creationUnsettled(conversationId: string): Promise<boolean> {
    if (this.currentUserId === null) return false;
    const row = await this.db.getFresh<{ unsettled: number }>(
      `SELECT EXISTS (SELECT 1 FROM outbox c
                       WHERE c.user_id = ? AND c.conversation_id = ?
                         AND ${CREATE_UNSETTLED("c")}) AS unsettled`,
      [this.currentUserId, conversationId],
    );
    return row?.unsettled === 1;
  }

  async conversationsWithParkedCreation(): Promise<string[]> {
    if (this.currentUserId === null) return [];
    const rows = await this.db.getAllFresh<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM outbox
        WHERE user_id = ? AND op IN (${CREATE_OPS_SQL}) AND conversation_id IS NOT NULL
          AND status = 'FAILED' AND terminal = 0`,
      [this.currentUserId],
    );
    return rows.map(r => r.conversation_id);
  }

  /**
   * How many of this account's own writes wait to reach the server (ST-1, the header's waiting
   * count): `WAITING_TO_SEND_OPS` that are pending, in flight or parked until the next boot (a
   * parked write is still the person's, still unsent). A refused one is not waiting any more.
   * On the read connection: the header re-reads after `outbox_changed` / `OUTBOX_SETTLED_TOPIC`,
   * both said after their commit, which that connection then sees.
   */
  async countWaitingToSend(): Promise<number> {
    if (this.currentUserId === null) return 0;
    const row = await this.db.get<{ c: number }>(
      `SELECT COUNT(*) AS c FROM outbox
        WHERE user_id = ? AND op IN (${WAITING_TO_SEND_OPS_SQL})
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))`,
      [this.currentUserId],
    );
    if (!row) throw new Error("OutboxRepository.countWaitingToSend: COUNT returned no row");
    return row.c;
  }

  async countUnsettled(): Promise<number> {
    // Fresh, because the caller decides whether it is safe to tear down on the
    // strength of this answer, about rows this process wrote moments ago
    // (the read connection lags behind those writes).
    const row = await this.db.getFresh<{ c: number }>(
      `SELECT COUNT(*) AS c FROM outbox WHERE status IN ('PENDING', 'INFLIGHT')`,
      [],
    );
    return row?.c ?? 0;
  }

  /**
   * On app boot, any rows stuck in INFLIGHT (we crashed mid-send) need to
   * return to PENDING so the flusher can retry them. Idempotency at the
   * server side makes this safe.
   *
   * Scoped to `currentUserId` so a re-login on the same device doesn't
   * revive the previous user's stuck rows.
   */
  async rehydrateInflightOnBoot(): Promise<{ rehydrated: number }> {
    if (this.currentUserId === null) return { rehydrated: 0 };
    // In flight when its relation ended: closed with its jobs, never revived.
    await this.db.execute(
      `DELETE FROM deposit_jobs WHERE outbox_id IN
         (SELECT outbox_id FROM outbox WHERE user_id = ? AND ${SUPERSEDED_INFLIGHT("outbox")})`,
      [this.currentUserId],
    );
    await this.db.execute(
      `UPDATE outbox SET status = 'FAILED', terminal = 1, next_attempt_at = NULL
        WHERE user_id = ? AND ${SUPERSEDED_INFLIGHT("outbox")}`,
      [this.currentUserId],
    );
    // Stuck INFLIGHT (process killed mid-flush) → retry.
    const inflight = await this.db.execute(
      `UPDATE outbox SET status = 'PENDING' WHERE status = 'INFLIGHT' AND user_id = ?`,
      [this.currentUserId],
    );
    const failed = await this.reviveParked(this.currentUserId);
    // An attachment that was UPLOADING when the process died. The
    // rows above are the jobs that were running; this is the same fact on the
    // table the bubble reads. Only a kill can leave it: a stop or a failure
    // releases it itself (`runQueuedUpload`). At boot nothing uploads yet, and
    // the job that will (just made PENDING) sets it UPLOADING again when it
    // starts — until then a bubble would spin for an upload nobody runs.
    await this.db.execute(
      `UPDATE message_attachments
       SET client_upload_status = 'PENDING', client_upload_progress = NULL
       WHERE client_upload_status = 'UPLOADING'
         AND message_id IN (SELECT message_id FROM messages WHERE sender_id = ?)`,
      [this.currentUserId],
    );
    return { rehydrated: inflight.rowsAffected + failed };
  }

  /**
   * PARKED rows back to PENDING, and the messages drawn PARKED with them. The one
   * revive: boot runs it (`rehydrateInflightOnBoot`) and so does "Send now"
   * (`sendParkedNow`), so the two cannot mean different things by "parked".
   * Returns the outbox rows put back.
   */
  private async reviveParked(userId: string): Promise<number> {
    // FAILED rows on boot: reset to PENDING ONLY if the failure was NON-terminal
    // — i.e. it merely exhausted retries on a TRANSIENT error (server/circuit
    // outage) that a fresh boot might resolve. A `terminal=1` row is a permanent
    // business rejection (CONFLICT, TIER_GATE, VALIDATION_FAILED, NOT_FOUND,
    // AUTH_FORBIDDEN, …) or a dead-parent cascade — it can NEVER succeed, so it is
    // left FAILED forever and never re-invoked. The permanence is
    // decided once, at markFailed time (where err.retryable is known), and
    // persisted here — no fragile re-derivation from failed_reason strings.
    // Server-side idempotency keeps double-apply safe for the recovered rows.
    const failed = await this.db.execute(
      `UPDATE outbox SET status = 'PENDING', attempts = 0, failed_reason = NULL,
                          next_attempt_at = NULL
       WHERE status = 'FAILED'
         AND user_id = ?
         AND terminal = 0`,
      [userId],
    );
    // A message drawn PARKED is one whose send row, or the
    // job it waits for (its upload, its conversation's creation), was parked. The
    // revive above is why it no longer is: this account has no parked row left,
    // so a PARKED message of its own is a message on its way again, and a clock
    // is what it shows. Asked of the account's messages rather than of "the rows
    // just revived", so a kill between the two writes of a park heals here as
    // well; another account's message, whose rows are still parked, is not this
    // account's to put back. Nothing is emitted: this runs before anything reads,
    // like the attachment rows below.
    await this.db.execute(
      `UPDATE messages SET client_status = 'PENDING'
       WHERE client_status = 'PARKED' AND sender_id = ?`,
      [userId],
    );
    // The same for an edit drawn PARKED: its row is on its way again.
    await this.db.execute(
      `UPDATE messages SET edit_state = 'PENDING'
       WHERE edit_state = 'PARKED' AND sender_id = ?`,
      [userId],
    );
    return failed.rowsAffected;
  }

  /**
   * "Send now": what boot does for a parked row, done on the
   * user's word. Clears the attempts and the backoff of every PARKED row of this
   * account and draws their messages as sent again. Returns the conversations
   * whose messages were drawn parked, so the caller can tell the chats; the
   * caller kicks the flusher.
   */
  async sendParkedNow(): Promise<{ revived: number; conversationIds: string[] }> {
    if (this.currentUserId === null) return { revived: 0, conversationIds: [] };
    const parked = await this.db.getAllFresh<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM messages
       WHERE (client_status = 'PARKED' OR edit_state = 'PARKED') AND sender_id = ?`,
      [this.currentUserId],
    );
    const revived = await this.reviveParked(this.currentUserId);
    return { revived, conversationIds: parked.map(r => r.conversation_id) };
  }

  /**
   * Delete this account's SYNCED rows settled before `olderThanIso`.
   *
   * What reads a SYNCED row, and so what this must not take:
   *  - a CHILD's parent link: the flusher fails a child whose parent row is gone
   *    (PARENT_MISSING), so a SYNCED row an unsettled child still names (waiting,
   *    in flight, or parked until the next boot) stays. A refused or synced
   *    child reads its parent no more.
   *  - the blocks reconcile (`BlockRepository.carriesSet`: a reconcile that would
   *    drop an intent absent from the server asks whether the write still
   *    travels; SYNCED counts as carried until its effect has reached this
   *    device), `findByOpAndKey` /
   *    `findLatestRosterOp` callers (a vanish waiting for its row, a re-key for
   *    its revocation): the caller's window covers those, it is the age here.
   *  - the account's genesis `roster.publish` while its admission still reads
   *    "publishing" (`advanceGenesis`): that status is a claim about THIS row,
   *    and the reader answers "on its way", "refused" or "send again" from the
   *    row's state, "send again" being what an absent row says. A SYNCED
   *    genesis is "landed, waiting to be seen": it ends when the roster lists
   *    the device and the admission is cleared (`ensureDeviceIdentity`), an
   *    observed fact and not an age. Pruned before, a device that had not yet
   *    seen its own roster by the retention window read its landed genesis as
   *    "never sent" and published version 1 again.
   *  - a signed prekey's publish needs nothing from here: the ack settles the
   *    pair's mark in the transaction that marks the row SYNCED
   *    (`settlePrekeysPublished`), so a SYNCED row never has a pending pair
   *    behind it, and a publish still waiting or parked is not SYNCED.
   * Everything else the table keeps for debugging only.
   */
  async pruneSynced(olderThanIso: string): Promise<{ deleted: number }> {
    const userId = this.currentUserId;
    if (userId === null) return { deleted: 0 };
    // Through the one deleter, though a row with jobs is never pruned: the rule has no exception.
    const deleted = await this.db.runInTransaction(tx =>
      deleteOutboxRows(
        tx,
        `status = 'SYNCED' AND synced_at IS NOT NULL AND synced_at < ? AND user_id = ?
          -- A group row whose jobs still wait for a door keeps them to its end.
          AND outbox_id NOT IN (SELECT outbox_id FROM deposit_jobs)
          AND outbox_id NOT IN (
            SELECT parent_outbox_id FROM outbox
             WHERE parent_outbox_id IS NOT NULL
               AND status IN ('PENDING', 'INFLIGHT', 'FAILED')
               AND (status <> 'FAILED' OR terminal = 0))
          AND NOT (op = 'roster.publish' AND EXISTS (
            SELECT 1 FROM own_device_admission a
             WHERE a.user_id = outbox.user_id AND a.path = 'genesis' AND a.status = 'publishing'))`,
        [olderThanIso, userId],
      ),
    );
    // The deadline links of rows that are gone: a gone parent is a settled one,
    // and a gone child waits for nothing.
    await this.db.execute(
      `DELETE FROM outbox_deadline_parents
        WHERE outbox_id NOT IN (SELECT outbox_id FROM outbox)`,
    );
    return { deleted };
  }
}
