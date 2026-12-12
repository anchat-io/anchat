/**
 * The deposit jobs of the outbox's delivery-plane rows (local
 * migration 0207).
 *
 * One row per (outbox row, recipient device): the job of sealing that one copy
 * when its jitter slot comes and leaving it in that device's mailbox. A job's
 * id is also the `deposit_id` the server dedups on, so a retry of the same
 * sealed blob lands once; a copy sealed again (its window passed) is a NEW job
 * with a new id, the old one deleted in the same transaction.
 *
 * The states, each a fact of its own:
 *   PLANNED        to be sealed when `not_before_ms` comes (and any backoff).
 *   SEALED         sealed (`blob`, `sealed_at_ms`), to be deposited.
 *   DEPOSITED      the server holds it (or held it: `deduped`).
 *   REFUSED        answered no for good, for this device (`refusal` names why).
 *   AWAITING_DOOR  no open door to the account: not an attempt, a wait, since
 *                  `awaiting_since_ms`. A blob it held is kept.
 *
 * Every read that decides what to do next is FRESH (the write connection): the
 * scheduler reads a job right after writing it, and the read connection lags.
 */

import { GROUP_CONTENT_EVENT_TYPES } from "@/data/crypto/v2/groupEvent";
import type { ReadVia, Tx } from "@/infrastructure/db";
import { JOB_REFUSAL_NOT_A_MEMBER } from "@/shared/sendFailure";

export type DepositJobState = "PLANNED" | "SEALED" | "DEPOSITED" | "REFUSED" | "AWAITING_DOOR";

export interface DepositJobRow {
  job_id: string;
  outbox_id: string;
  recipient_user_id: string;
  recipient_device: string;
  mailbox_id: string;
  own_copy: number;
  not_before_ms: number;
  state: DepositJobState;
  blob: string | null;
  sealed_at_ms: number | null;
  attempts: number;
  next_attempt_ms: number | null;
  refusal: string | null;
  awaiting_since_ms: number | null;
}

export interface NewDepositJob {
  jobId: string;
  outboxId: string;
  recipientUserId: string;
  recipientDevice: string;
  mailboxId: string;
  ownCopy: boolean;
  notBeforeMs: number;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/** Whether a job is answered: nothing more is done for it. */
export function isTerminalJob(job: Pick<DepositJobRow, "state">): boolean {
  return job.state === "DEPOSITED" || job.state === "REFUSED";
}

/** A copy to an account this device erased under its verified vanish (`erasePeerVanished`). */
export const JOB_REFUSAL_ACCOUNT_VANISHED = "account-vanished";

/**
 * Every copy still owed to `userId` is refused `account-vanished`, inside the
 * erase's transaction: the account is gone, and nothing queued to it can
 * land. Their rows are made due and the flusher told after the commit, so each
 * settles at once through the scheduler's refusal (`settle`: every deciding job
 * refused refuses the row) — never on the backoff it waited on, nor at the next
 * boot for a row parked, and never again through a door's `ACCOUNT_VANISHED`
 * whose roster went with the erase (retried for ever as
 * unverifiable). This account's own copies
 * are not theirs and are untouched. A rollback leaves every job as it was.
 * Answers how many were refused.
 */
export async function refuseJobsToVanished(
  tx: Tx,
  userId: string,
  /**
   * A vanish verified through these groups' own pins alone (`judgeVanishViaGroups`): only the
   * copies queued for them (and their rooms) are refused. Without it, every copy is.
   */
  scope?: { conversationIds: readonly string[] },
): Promise<number> {
  // The rows of the groups in scope, a room by its parent group; every row without a scope.
  // MUTATION: the scope ignored — a group-only verdict refuses the copies of a live DM too.
  const scopeArgs = scope
    ? [JSON.stringify(scope.conversationIds), JSON.stringify(scope.conversationIds)]
    : [];
  const rows = await tx.getAll<{ outbox_id: string }>(
    scope
      ? `SELECT DISTINCT outbox_id FROM deposit_jobs
          WHERE recipient_user_id = ? AND own_copy = 0
            AND state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR')
            AND outbox_id IN (SELECT outbox_id FROM outbox WHERE conversation_id IN
                  (SELECT value FROM json_each(?)
                   UNION SELECT conversation_id FROM group_rooms
                          WHERE parent_group_id IN (SELECT value FROM json_each(?))))`
      : `SELECT DISTINCT outbox_id FROM deposit_jobs
          WHERE recipient_user_id = ? AND own_copy = 0
            AND state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR')`,
    [userId, ...scopeArgs],
  );
  if (rows.length === 0) return 0;
  // Exactly the rows read above, the scope already applied there.
  // MUTATION: `state IN (…)` dropped — a copy that landed (DEPOSITED) is rewritten as refused.
  const res = await tx.execute(
    `UPDATE deposit_jobs
        SET state = 'REFUSED', refusal = ?, blob = NULL, sealed_at_ms = NULL,
            next_attempt_ms = NULL, awaiting_since_ms = NULL
      WHERE recipient_user_id = ? AND own_copy = 0
        AND state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR')
        AND outbox_id IN (SELECT value FROM json_each(?))`,
    [JOB_REFUSAL_ACCOUNT_VANISHED, userId, JSON.stringify(rows.map(r => r.outbox_id))],
  );
  // Due now: a row waiting on its backoff, and a row PARKED (out of attempts, FAILED with
  // terminal = 0) put back as the boot's revive puts it (`reviveParked`), so it settles on its
  // refusal now rather than at the next boot. A refused row (terminal = 1) is over already.
  // MUTATION: not made due — the row settles only when the backoff it waited on runs out.
  // MUTATION: PENDING only — a parked row whose copies were refused stays parked until a boot.
  await tx.execute(
    `UPDATE outbox SET status = 'PENDING', attempts = 0, failed_reason = NULL,
                       next_attempt_at = NULL
      WHERE (status = 'PENDING' OR (status = 'FAILED' AND terminal = 0))
        AND outbox_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(rows.map(r => r.outbox_id))],
  );
  tx.emit("outbox_changed", { changedRows: rows.length });
  return res.rowsAffected;
}

/**
 * The group events whose copies are owed only to a CURRENT member (amendment A1): the
 * content (a message, an edit, a delete, a reaction, a pin, a receipt) and the sender-key
 * controls that open it. Never a membership control — the removal notice to the member who
 * left, a leave or rejoin request, a notice to a declined or cancelled invitee: those are for a
 * former member by nature and must still go.
 */
export const MEMBER_ONLY_EVENT_TYPES: readonly string[] = [
  ...GROUP_CONTENT_EVENT_TYPES,
  "group.sender-key",
  "group.message-keys",
];

/** Whether a copy of an event of `type` is owed only to a current member of its group. */
export function isMemberOnlyEventType(type: string): boolean {
  return MEMBER_ONLY_EVENT_TYPES.includes(type);
}

/**
 * Every member-only copy (`MEMBER_ONLY_EVENT_TYPES`) still owed to `userId` in these groups
 * (and their rooms) is refused `not-a-member`, in the caller's transaction: the
 * page that removed the member from the head, its departure (left, removed, banned, an
 * invitation declined or cancelled). Jobs were planned once, from the head of their plan, and
 * nothing after it asked again: a copy to a member who left was retried for ever. The rows are
 * made due and the flusher told after the commit, as `refuseJobsToVanished`'s are, so each
 * settles now — a refusal of this kind never fails the act for the others (a row whose only
 * peers were refused for it is sent). This account's own copies are untouched. Answers how many
 * were refused.
 */
export async function refuseJobsToFormerMember(
  tx: Tx,
  conversationIds: readonly string[],
  userId: string,
): Promise<number> {
  const groups = JSON.stringify(conversationIds);
  const types = JSON.stringify(MEMBER_ONLY_EVENT_TYPES);
  // MUTATION: the type filter dropped — the removal notice to the departed member is refused too.
  // MUTATION: the rooms dropped — a room's copies to the departed member are retried for ever.
  const rows = await tx.getAll<{ outbox_id: string }>(
    `SELECT DISTINCT j.outbox_id FROM deposit_jobs j JOIN outbox o ON o.outbox_id = j.outbox_id
      WHERE j.recipient_user_id = ? AND j.own_copy = 0
        AND j.state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR')
        AND json_extract(o.payload, '$.planned.type') IN (SELECT value FROM json_each(?))
        AND json_extract(o.payload, '$.planned.conversation_id') IN
              (SELECT value FROM json_each(?)
               UNION SELECT conversation_id FROM group_rooms
                      WHERE parent_group_id IN (SELECT value FROM json_each(?)))`,
    [userId, types, groups, groups],
  );
  if (rows.length === 0) return 0;
  const ids = JSON.stringify(rows.map(r => r.outbox_id));
  const res = await tx.execute(
    `UPDATE deposit_jobs
        SET state = 'REFUSED', refusal = ?, blob = NULL, sealed_at_ms = NULL,
            next_attempt_ms = NULL, awaiting_since_ms = NULL
      WHERE recipient_user_id = ? AND own_copy = 0
        AND state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR')
        AND outbox_id IN (SELECT value FROM json_each(?))`,
    [JOB_REFUSAL_NOT_A_MEMBER, userId, ids],
  );
  // Due now, as `refuseJobsToVanished` makes them: a row on its backoff, and a parked one.
  // MUTATION: not made due — the row settles only when the backoff it waited on runs out.
  await tx.execute(
    `UPDATE outbox SET status = 'PENDING', attempts = 0, failed_reason = NULL,
                       next_attempt_at = NULL
      WHERE (status = 'PENDING' OR (status = 'FAILED' AND terminal = 0))
        AND outbox_id IN (SELECT value FROM json_each(?))`,
    [ids],
  );
  tx.emit("outbox_changed", { changedRows: rows.length });
  return res.rowsAffected;
}

/**
 * The membership a member-only copy is judged by (amendment A4): a current
 * participant row — ACCEPTED, or PENDING (an invitation not yet answered: an invitee is owed the
 * sender keys), not left — of the row's group, a room's by its PARENT group. Args: the job.
 */
const REFUSE_IF_NOT_MEMBER_SQL = `UPDATE deposit_jobs
    SET state = 'REFUSED', refusal = ?, blob = NULL, sealed_at_ms = NULL,
        next_attempt_ms = NULL, awaiting_since_ms = NULL
  WHERE job_id = ? AND own_copy = 0
    AND state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR')
    AND EXISTS (
      SELECT 1 FROM outbox o
       WHERE o.outbox_id = deposit_jobs.outbox_id
         AND json_extract(o.payload, '$.planned.type') IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (
           SELECT 1 FROM conversation_participants p
            WHERE p.user_id = deposit_jobs.recipient_user_id
              AND p.left_at IS NULL
              AND p.acceptance_status IN ('ACCEPTED', 'PENDING')
              AND p.conversation_id = COALESCE(
                    (SELECT r.parent_group_id FROM group_rooms r
                      WHERE r.conversation_id = json_extract(o.payload, '$.planned.conversation_id')),
                    json_extract(o.payload, '$.planned.conversation_id'))))`;

export class DepositJobRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * A copy to `userId` (never an own copy) waits `AWAITING_DOOR`: this device holds no open door
   * of the account. The door pass looks up such a contact first.
   */
  async awaitsDoorFor(userId: string): Promise<boolean> {
    const rows = await this.db.getAllFresh<{ one: number }>(
      `SELECT 1 AS one FROM deposit_jobs
        WHERE recipient_user_id = ? AND own_copy = 0 AND state = 'AWAITING_DOOR' LIMIT 1`,
      [userId],
    );
    return rows.length > 0;
  }

  /** The jobs of a row are planned once, in the plan transaction. */
  async insertPlanned(tx: Tx, jobs: readonly NewDepositJob[]): Promise<void> {
    for (const j of jobs) {
      await tx.execute(
        `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device,
            mailbox_id, own_copy, not_before_ms, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'PLANNED')`,
        [
          j.jobId,
          j.outboxId,
          j.recipientUserId,
          j.recipientDevice,
          j.mailboxId,
          j.ownCopy ? 1 : 0,
          j.notBeforeMs,
        ],
      );
    }
  }

  /**
   * One job by its id: what a step reads back after writing that job. Never the
   * row's every job — a group send's seal read all of them, blobs included, after every copy:
   * quadratic in the devices (255 copies: 65,790 rows, ~99 MB of sealed copies).
   */
  async byId(jobId: string, via: ReadVia): Promise<DepositJobRow | null> {
    const sql = `SELECT * FROM deposit_jobs WHERE job_id = ?`;
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<DepositJobRow>(sql, [jobId])
        : await via.getAll<DepositJobRow>(sql, [jobId]);
    return rows[0] ?? null;
  }

  async ofOutbox(outboxId: string, via: ReadVia): Promise<DepositJobRow[]> {
    const sql = `SELECT * FROM deposit_jobs WHERE outbox_id = ? ORDER BY not_before_ms, job_id`;
    return via === "fresh"
      ? this.db.getAllFresh<DepositJobRow>(sql, [outboxId])
      : via.getAll<DepositJobRow>(sql, [outboxId]);
  }

  /**
   * The sealed copy, written in the seal's own transaction (the sealer's
   * `store`). Only out of PLANNED: a job another pass sealed, or settled, is not
   * sealed twice over it.
   */
  async markSealed(
    tx: Tx,
    jobId: string,
    blob: string,
    sealedAtMs: number,
    mailboxId: string,
  ): Promise<number> {
    // The mailbox the device has when it is sealed for: a deposit is bound to it.
    const res = await tx.execute(
      `UPDATE deposit_jobs SET state = 'SEALED', blob = ?, sealed_at_ms = ?, mailbox_id = ?,
              next_attempt_ms = NULL
        WHERE job_id = ? AND state = 'PLANNED'`,
      [blob, sealedAtMs, mailboxId, jobId],
    );
    return res.rowsAffected;
  }

  /**
   * A sealed copy past its window, sealed again under a new id:
   * the old job goes and the new one is SEALED, in the seal's own transaction.
   * The old id may have landed with the old blob; the receiver dedups by the
   * event's id, never by the deposit's.
   */
  async replaceSealed(
    tx: Tx,
    oldJobId: string,
    next: NewDepositJob,
    blob: string,
    sealedAtMs: number,
  ): Promise<void> {
    // Only out of SEALED: a job refused meanwhile (an account that vanished) is not sealed anew.
    // Thrown inside the seal's transaction, as `markSealed`'s miss is: the session step rolls back.
    const old = await tx.getAll<{ attempts: number }>(
      `SELECT attempts FROM deposit_jobs WHERE job_id = ? AND state = 'SEALED'`,
      [oldJobId],
    );
    if (old.length !== 1) {
      throw new Error(`DepositJobRepository.replaceSealed: job ${oldJobId} is no longer SEALED`);
    }
    await tx.execute(`DELETE FROM deposit_jobs WHERE job_id = ?`, [oldJobId]);
    await tx.execute(
      `INSERT INTO deposit_jobs (job_id, outbox_id, recipient_user_id, recipient_device,
          mailbox_id, own_copy, not_before_ms, state, blob, sealed_at_ms, attempts)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'SEALED', ?, ?, ?)`,
      [
        next.jobId,
        next.outboxId,
        next.recipientUserId,
        next.recipientDevice,
        next.mailboxId,
        next.ownCopy ? 1 : 0,
        next.notBeforeMs,
        blob,
        sealedAtMs,
        old[0].attempts,
      ],
    );
  }

  /**
   * A refused job stays refused: a deposit in the air when the account's vanish refused it
   * (`refuseJobsToVanished`) answers into nothing — and the other transitions below the same.
   * MUTATION: the guard dropped — the CHECK (a refusal named only on REFUSED) throws mid-run.
   *
   * A landed copy keeps no ciphertext: nothing deposits it again (a DEPOSITED job
   * is answered), and every later read of the row's jobs carried it.
   * `tx`: in the caller's transaction (the scheduler's shared write turn, `DeliveryWriteBatch`).
   */
  async markDeposited(jobId: string, tx?: Tx): Promise<void> {
    await (tx ?? this.db).execute(
      `UPDATE deposit_jobs SET state = 'DEPOSITED', blob = NULL, next_attempt_ms = NULL
        WHERE job_id = ? AND state != 'REFUSED'`,
      [jobId],
    );
  }

  /**
   * The floor under `refuseJobsToFormerMember`: a member-only copy whose recipient
   * is not a current member of the row's group (`REFUSE_IF_NOT_MEMBER_SQL`) is refused
   * `not-a-member` instead of being sealed, sent or retried — one statement, so the judgement
   * and the refusal are one. Closes a job planned before its member left and never re-checked
   * (the Pixel's job retried for ever as an unverifiable vanish). True when it refused.
   * Own copies and every other event (a membership control) are never refused here.
   * `tx`: in the caller's transaction (the scheduler's shared write turn, `DeliveryWriteBatch`).
   */
  async refuseIfNotMember(jobId: string, tx?: Tx): Promise<boolean> {
    const res = await (tx ?? this.db).execute(REFUSE_IF_NOT_MEMBER_SQL, [
      JOB_REFUSAL_NOT_A_MEMBER,
      jobId,
      JSON.stringify(MEMBER_ONLY_EVENT_TYPES),
    ]);
    return res.rowsAffected > 0;
  }

  async markRefused(jobId: string, refusal: string): Promise<void> {
    await this.db.execute(
      `UPDATE deposit_jobs SET state = 'REFUSED', refusal = ?, next_attempt_ms = NULL,
              awaiting_since_ms = NULL
        WHERE job_id = ?`,
      [refusal, jobId],
    );
  }

  /** No open door: the job waits, spending no attempt. Its blob, if any, is kept. */
  async markAwaitingDoor(jobId: string, nowMs: number): Promise<void> {
    await this.db.execute(
      `UPDATE deposit_jobs SET state = 'AWAITING_DOOR', next_attempt_ms = NULL,
              awaiting_since_ms = COALESCE(awaiting_since_ms, ?)
        WHERE job_id = ? AND state != 'REFUSED'`,
      [nowMs, jobId],
    );
  }

  /** A transient failure: one attempt spent, the next one not before `nextAttemptMs`. */
  async recordAttempt(jobId: string, nextAttemptMs: number): Promise<void> {
    await this.db.execute(
      `UPDATE deposit_jobs SET attempts = attempts + 1, next_attempt_ms = ?
        WHERE job_id = ? AND state != 'REFUSED'`,
      [nextAttemptMs, jobId],
    );
  }

  /** A wait the server asked for (`retry_after`): no attempt spent. */
  async deferTo(jobId: string, nextAttemptMs: number): Promise<void> {
    await this.db.execute(
      `UPDATE deposit_jobs SET next_attempt_ms = ? WHERE job_id = ? AND state != 'REFUSED'`,
      [nextAttemptMs, jobId],
    );
  }

  /**
   * The device's mailbox moved (`MAILBOX_NOT_BEHIND_DOOR`, the device still
   * listed): the copy is sealed again for the mailbox it has now — a deposit is
   * bound to its mailbox, so the old blob opens nowhere else.
   */
  async replan(jobId: string, mailboxId: string): Promise<void> {
    await this.db.execute(
      `UPDATE deposit_jobs SET state = 'PLANNED', mailbox_id = ?, blob = NULL,
              sealed_at_ms = NULL, next_attempt_ms = NULL, awaiting_since_ms = NULL
        WHERE job_id = ? AND state != 'REFUSED'`,
      [mailboxId, jobId],
    );
  }

  /**
   * A door from `recipientUserId` arrived (`doors_changed`): every job waiting
   * for one goes on — sealed again if it never was, sent if it was. Answers the
   * outbox rows they belong to.
   */
  async wakeAwaiting(recipientUserId: string): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ outbox_id: string }>(
      `SELECT DISTINCT outbox_id FROM deposit_jobs
        WHERE recipient_user_id = ? AND state = 'AWAITING_DOOR'`,
      [recipientUserId],
    );
    if (rows.length === 0) return [];
    await this.db.execute(
      `UPDATE deposit_jobs
          SET state = CASE WHEN blob IS NOT NULL THEN 'SEALED' ELSE 'PLANNED' END,
              awaiting_since_ms = NULL, next_attempt_ms = NULL
        WHERE recipient_user_id = ? AND state = 'AWAITING_DOOR'`,
      [recipientUserId],
    );
    return rows.map(r => r.outbox_id);
  }

  /**
   * One job's wait ended by a door that arrived as it was being written (the scheduler's
   * re-read after `markAwaitingDoor`): sealed again if it never was, sent if it was.
   */
  async wakeJob(jobId: string): Promise<void> {
    await this.db.execute(
      `UPDATE deposit_jobs
          SET state = CASE WHEN blob IS NOT NULL THEN 'SEALED' ELSE 'PLANNED' END,
              awaiting_since_ms = NULL, next_attempt_ms = NULL
        WHERE job_id = ? AND state = 'AWAITING_DOOR'`,
      [jobId],
    );
  }

  /**
   * A row the boot sends again after it was parked (`rehydrateInflightOnBoot`):
   * its unanswered jobs start their attempts afresh, as the row does.
   */
  async restartExhausted(outboxId: string, maxAttempts: number): Promise<number> {
    const res = await this.db.execute(
      `UPDATE deposit_jobs SET attempts = 0, next_attempt_ms = NULL
        WHERE outbox_id = ? AND state IN ('PLANNED', 'SEALED') AND attempts >= ?`,
      [outboxId, maxAttempts],
    );
    return res.rowsAffected;
  }

  /**
   * Jobs of a SYNCED row (a group row whose waiting jobs outlived it) that waited
   * for a door longer than `parkMs` are refused, by name: the member has been away
   * a month. Only those: a row not yet SYNCED (a pairwise copy
   * waiting for its hand-over) is decided by the scheduler's settle, which PARKS
   * it — refused here, its row would be refused and the send compensated.
   */
  async expireStaleAwaiting(
    nowMs: number,
    parkMs: number,
    tx: Tx,
  ): Promise<Array<{ outbox_id: string; recipient_user_id: string }>> {
    // The jobs this refuses, read first in the same transaction (the same predicate): each one's
    // planner is told in it (`onWaitingCopyExpired`), never pruned in silence.
    const rows = await tx.getAll<{ outbox_id: string; recipient_user_id: string }>(
      `SELECT outbox_id, recipient_user_id FROM deposit_jobs
        WHERE state = 'AWAITING_DOOR' AND awaiting_since_ms <= ?
          AND outbox_id IN (SELECT outbox_id FROM outbox WHERE status = 'SYNCED')`,
      [nowMs - parkMs],
    );
    await tx.execute(
      `UPDATE deposit_jobs
          SET state = 'REFUSED', refusal = 'awaiting-door-expired', awaiting_since_ms = NULL,
              next_attempt_ms = NULL
        WHERE state = 'AWAITING_DOOR' AND awaiting_since_ms <= ?
          -- MUTATION: unscoped — a pairwise row's placeholder is refused and its send undone.
          AND outbox_id IN (SELECT outbox_id FROM outbox WHERE status = 'SYNCED')`,
      [nowMs - parkMs],
    );
    return rows;
  }

  /** The accounts a peer copy waits a door for (`AWAITING_DOOR`, not an own copy). */
  async awaitingPeers(): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ recipient_user_id: string }>(
      `SELECT DISTINCT recipient_user_id FROM deposit_jobs
        WHERE state = 'AWAITING_DOOR' AND own_copy = 0 ORDER BY recipient_user_id`,
    );
    return rows.map(r => r.recipient_user_id);
  }

  /**
   * The jobs of a SYNCED row once none of them has anything left to do (all
   * answered): they were kept only for a door that came or expired.
   */
  async deleteSettledOfSynced(): Promise<number> {
    const res = await this.db.execute(
      `DELETE FROM deposit_jobs
        WHERE outbox_id IN (SELECT outbox_id FROM outbox WHERE status = 'SYNCED')
          AND outbox_id NOT IN (
            SELECT outbox_id FROM deposit_jobs
             WHERE state IN ('PLANNED', 'SEALED', 'AWAITING_DOOR'))`,
    );
    return res.rowsAffected;
  }

  /** The jobs of a row the scheduler settled; a row deleted takes its jobs (`deleteOutboxRows`). */
  async deleteOfOutbox(tx: Tx, outboxId: string): Promise<void> {
    await tx.execute(`DELETE FROM deposit_jobs WHERE outbox_id = ?`, [outboxId]);
  }
}
