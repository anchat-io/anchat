/**
 * Which devices hold which of our sender keys, and through which pairwise
 * session (migration 0058).
 *
 * The record the send path consults to answer "who is still owed the key in
 * use": a verified member device with no row, or with a row naming a session it
 * no longer shares with us. See the migration for why the session id, rather
 * than a flag someone has to set, is what decides.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";
import { isUserPurged } from "./purgedUsers";

interface SenderKeyRecipientRow {
  conversation_id: string;
  epoch: number;
  user_id: string;
  device_id: string;
  /** Empty for a device the hand-over could not reach — see `refused_at`. */
  session_id: string;
  distributed_at: string;
  /** When the hand-over to this device was last refused, or null once it landed. */
  refused_at: string | null;
  /**
   * The chain position this device was first handed the epoch at (migration
   * 0117): null until a hand-over lands. Set once, never raised by a
   * later hand-over — "given the key at or before message N" has one answer.
   */
  from_message_number: number | null;
}

/** What the record says about one device for one epoch. */
interface HandOver {
  sessionId: string;
  refusedAt: string | null;
  /** A key want made it owed again (`oweAgain`), or null. */
  owedAgainAt: string | null;
}

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class SenderKeyRecipientRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * `userId:deviceId` → the session our key for this epoch was sealed into.
   *
   * `via` is required: the send that recorded the previous hand-over committed
   * moments ago, and a stale answer re-hands a key for nothing — or, read the
   * other way, misses one that is owed.
   */
  async sessionsFor(
    conversationId: string,
    epoch: number,
    via: ReadVia,
  ): Promise<Map<string, HandOver>> {
    const sql = `SELECT user_id, device_id, session_id, refused_at, owed_again_at
                   FROM sender_key_recipients WHERE conversation_id = ? AND epoch = ?`;
    const args = [conversationId, epoch];
    type Row = SenderKeyRecipientRow & { owed_again_at: string | null };
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<Row>(sql, args)
        : await via.getAll<Row>(sql, args);
    return new Map(
      rows.map(r => [
        `${r.user_id}:${r.device_id}`,
        { sessionId: r.session_id, refusedAt: r.refused_at, owedAgainAt: r.owed_again_at },
      ]),
    );
  }

  /** Record hand-overs, replacing an older record for the same device and epoch. */
  async record(rows: readonly SenderKeyRecipientRow[], tx: Tx): Promise<void> {
    for (const r of rows) {
      // Tombstone: nothing is stored for a conversation erased here.
      if (await isConversationClosed(tx, r.conversation_id)) continue;
      // Nor for an account that vanished: the purge deleted
      // every record naming it, and a late hand-over must not write one again.
      if (await isUserPurged(tx, r.user_id)) continue;
      await tx.execute(
        `INSERT INTO sender_key_recipients
           (conversation_id, epoch, user_id, device_id, session_id, distributed_at, refused_at,
            from_message_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id, epoch, user_id, device_id) DO UPDATE SET
           session_id = excluded.session_id,
           distributed_at = excluded.distributed_at,
           refused_at = excluded.refused_at,
           owed_again_at = NULL,
           from_message_number = COALESCE(sender_key_recipients.from_message_number,
                                          excluded.from_message_number)`,
        [
          r.conversation_id,
          r.epoch,
          r.user_id,
          r.device_id,
          r.session_id,
          r.distributed_at,
          r.refused_at,
          r.from_message_number,
        ],
      );
    }
  }

  /**
   * The chain position that device was first handed this epoch at, or null
   * when it never was (entitled to message N if handed at N or before).
   */
  async handedFrom(
    conversationId: string,
    epoch: number,
    userId: string,
    deviceId: string,
    tx: Tx,
  ): Promise<number | null> {
    const row = await tx.get<{ n: number | null }>(
      `SELECT from_message_number AS n FROM sender_key_recipients
        WHERE conversation_id = ? AND epoch = ? AND user_id = ? AND device_id = ?`,
      [conversationId, epoch, userId, deviceId],
    );
    return row?.n ?? null;
  }

  /**
   * The record of one device for one epoch, read in `tx`: when it was last handed the key, the
   * position it was first handed it at, and whether a refusal stands. Null: never recorded.
   */
  async handOverOf(
    conversationId: string,
    epoch: number,
    userId: string,
    deviceId: string,
    tx: Tx,
  ): Promise<{
    distributedAt: string;
    fromMessageNumber: number | null;
    refusedAt: string | null;
  } | null> {
    const row = await tx.get<{
      distributed_at: string;
      from_message_number: number | null;
      refused_at: string | null;
    }>(
      `SELECT distributed_at, from_message_number, refused_at FROM sender_key_recipients
        WHERE conversation_id = ? AND epoch = ? AND user_id = ? AND device_id = ?`,
      [conversationId, epoch, userId, deviceId],
    );
    return row
      ? {
          distributedAt: row.distributed_at,
          fromMessageNumber: row.from_message_number,
          refusedAt: row.refused_at,
        }
      : null;
  }

  /**
   * A member device asked for the key of this epoch (`group.key-want`): that ONE record is
   * owed again at once — no refusal's hour of backoff, and nothing of another epoch — and keeps
   * the position the device was first handed the epoch at (`from_message_number`: its retry
   * entitlement, never lost to a re-hand). The next hand-over recorded clears the mark.
   * Answers whether a record was there to mark (none: the device is owed already).
   * MUTATION: the record deleted — the device's entitlement from its first position is lost.
   */
  async oweAgain(
    conversationId: string,
    epoch: number,
    userId: string,
    deviceId: string,
    nowIso: string,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE sender_key_recipients SET owed_again_at = ?
        WHERE conversation_id = ? AND epoch = ? AND user_id = ? AND device_id = ?`,
      [nowIso, conversationId, epoch, userId, deviceId],
    );
    return res.rowsAffected > 0;
  }

  /**
   * Every door of this device refused the key's deposit (the scheduler's verdict
   * on the row): it is owed again once the backoff passes. Only records
   * not already refused, so the backoff counts from the first refusal.
   */
  async markRefused(
    conversationId: string,
    userId: string,
    deviceId: string,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE sender_key_recipients SET refused_at = ?
        WHERE conversation_id = ? AND user_id = ? AND device_id = ? AND refused_at IS NULL`,
      [nowIso, conversationId, userId, deviceId],
    );
  }

  /**
   * A review of `userId`'s roster is a new fact on every refused hand-over to its devices (a
   * device the served list did not name yet may be named now): their refusals are forgotten, so
   * the next re-hand owes them again without waiting out the backoff. The record is KEPT, owed
   * again at once (`owed_again_at`, as a want makes it), with the position the device was first
   * handed the epoch at (`from_message_number`, its entitlement): a re-hand at the
   * chain's current position must not become the device's first position (the
   * held copies sealed below it waited an hour).
   * MUTATION: the record deleted — the re-hand records the current position as the first, and
   *   every message the device was owed below it is refused `message_key_not_given`.
   */
  async forgetRefusedOf(userId: string, nowIso: string, tx: Tx): Promise<number> {
    const res = await tx.execute(
      `UPDATE sender_key_recipients SET refused_at = NULL, owed_again_at = ?
        WHERE user_id = ? AND refused_at IS NOT NULL`,
      [nowIso, userId],
    );
    return res.rowsAffected;
  }

  /**
   * `userId:deviceId` → the position each device was first handed this epoch at (null: recorded
   * with none), read once in `tx`: what the copies of one message are judged against when they
   * are planned (`oweHeldCopyKeys`). A device with no entry holds no record.
   */
  async firstPositionsOf(
    conversationId: string,
    epoch: number,
    tx: Tx,
  ): Promise<Map<string, number | null>> {
    const rows = await tx.getAll<{
      user_id: string;
      device_id: string;
      from_message_number: number | null;
    }>(
      `SELECT user_id, device_id, from_message_number FROM sender_key_recipients
        WHERE conversation_id = ? AND epoch = ?`,
      [conversationId, epoch],
    );
    return new Map(rows.map(r => [`${r.user_id}:${r.device_id}`, r.from_message_number]));
  }

  /**
   * Drop the records of epochs a rotation retired — nobody is owed those keys — with what the
   * held copies of those epochs entitled and the wants of them answered (local 0330).
   */
  async retireBefore(conversationId: string, epoch: number, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM sender_key_recipients WHERE conversation_id = ? AND epoch < ?`, [
      conversationId,
      epoch,
    ]);
    // MUTATION: kept — an entitlement of a retired epoch outlives every key it could name.
    await tx.execute(
      `DELETE FROM group_copy_key_entitlements WHERE conversation_id = ? AND epoch < ?`,
      [conversationId, epoch],
    );
    await tx.execute(`DELETE FROM group_key_want_answers WHERE conversation_id = ? AND epoch < ?`, [
      conversationId,
      epoch,
    ]);
  }
}
