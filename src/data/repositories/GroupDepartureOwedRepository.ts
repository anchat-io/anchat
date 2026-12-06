/**
 * Departed members a group's chain may still list (migration 0092). Durable
 * intent: written by the apply of a departure on a REMAINING member's device,
 * cleared once the served chain no longer lists them (drainGroupDepartures).
 */

import type { Tx } from "@/infrastructure/db";

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export interface OwedDeparture {
  conversationId: string;
  userId: string;
  recordedAt: string;
  /** Not looked at again before this; null = now. */
  nextCheckAt: string | null;
}

export class GroupDepartureOwedRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Owe the removal of `userId` from a group's chain — only where it can be
   * owed: a group (a room has no chain of its own; it follows its parent's), a
   * member other than this account, and a group this account is still in (one
   * it left is no longer its to re-key, and is erased from this device).
   */
  async owe(
    conversationId: string,
    userId: string,
    selfUserId: string,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    if (!userId || userId === selfUserId) return;
    await tx.execute(
      `INSERT OR IGNORE INTO group_departure_owed (conversation_id, user_id, recorded_at)
       SELECT ?, ?, ?
        WHERE EXISTS (SELECT 1 FROM conversations
                       WHERE conversation_id = ? AND conversation_type = 'GROUP')
          AND NOT EXISTS (SELECT 1 FROM group_rooms WHERE conversation_id = ?)
          AND EXISTS (SELECT 1 FROM conversation_participants
                       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL)`,
      [conversationId, userId, nowIso, conversationId, conversationId, conversationId, selfUserId],
    );
  }

  async list(): Promise<OwedDeparture[]> {
    const rows = await this.db.getAll<{
      conversation_id: string;
      user_id: string;
      recorded_at: string;
      next_check_at: string | null;
    }>(
      `SELECT conversation_id, user_id, recorded_at, next_check_at
         FROM group_departure_owed ORDER BY recorded_at ASC`,
    );
    return rows.map(r => ({
      conversationId: r.conversation_id,
      userId: r.user_id,
      recordedAt: r.recorded_at,
      nextCheckAt: r.next_check_at,
    }));
  }

  /** Leave these debts alone until `untilIso`. */
  async deferUntil(
    conversationId: string,
    userIds: readonly string[],
    untilIso: string,
    tx: Tx,
  ): Promise<void> {
    for (const userId of userIds) {
      await tx.execute(
        `UPDATE group_departure_owed SET next_check_at = ?
          WHERE conversation_id = ? AND user_id = ?`,
        [untilIso, conversationId, userId],
      );
    }
  }

  /**
   * The groups (never a room) this account owns by the server's word and is an
   * active member of — where a vanish may have handed it ownership the chain
   * does not record yet (pendingSuccessions).
   */
  async groupsOwnedBy(selfUserId: string): Promise<string[]> {
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT c.conversation_id FROM conversations c
        WHERE c.conversation_type = 'GROUP' AND c.created_by = ? AND c.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM group_rooms r WHERE r.conversation_id = c.conversation_id)
          AND EXISTS (SELECT 1 FROM conversation_participants p
                       WHERE p.conversation_id = c.conversation_id AND p.user_id = ?
                         AND p.left_at IS NULL)
        ORDER BY c.conversation_id`,
      [selfUserId, selfUserId],
    );
    return rows.map(r => r.conversation_id);
  }

  async clear(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_departure_owed WHERE conversation_id = ? AND user_id = ?`, [
      conversationId,
      userId,
    ]);
  }
}
