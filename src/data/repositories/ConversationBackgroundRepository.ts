/**
 * ConversationBackgroundRepository — the DM side of per-conversation
 * backgrounds.
 *
 * Per-user private state, keyed (conversation_id, user_id): each side of a DM
 * picks their own and the other side must never learn about it. A PROJECTION of the
 * account's `background` records, laid by `recordProjections.ts`,
 * the only writer, in the record's own transaction; the server holds the sealed record
 * and cannot read it.
 *
 * Groups do NOT use this table — a group background is one shared value on the
 * conversations row, written through the normal conversation.update path.
 */

import type { Tx } from "@/infrastructure/db";

interface ConversationBackgroundRow {
  conversation_id: string;
  user_id: string;
  background_id: string;
  updated_at: string;
  server_seq?: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

const UPSERT = `INSERT INTO conversation_backgrounds
    (conversation_id, user_id, background_id, updated_at, server_seq)
   VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(conversation_id, user_id) DO UPDATE SET
     background_id = excluded.background_id,
     updated_at = excluded.updated_at,
     server_seq = COALESCE(excluded.server_seq, conversation_backgrounds.server_seq)`;

export class ConversationBackgroundRepository {
  constructor(private readonly db: DbHandle) {}

  async findByConvAndUser(
    conversationId: string,
    userId: string,
  ): Promise<ConversationBackgroundRow | null> {
    return this.db.get<ConversationBackgroundRow>(
      `SELECT * FROM conversation_backgrounds WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  /**
   * Whether this user has any per-conversation override at all.
   *
   * A count rather than a list because the only caller asks a yes/no question
   * (is there anything here to clear?) and the rows are of no
   * further interest to it.
   */
  async hasAnyForUser(userId: string): Promise<boolean> {
    const row = await this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM conversation_backgrounds WHERE user_id = ?`,
      [userId],
    );
    return Number(row?.n ?? 0) > 0;
  }

  /** The projection of a `background` record (recordProjections.ts). */
  async project(row: ConversationBackgroundRow, tx: Tx): Promise<void> {
    await tx.execute(UPSERT, [
      row.conversation_id,
      row.user_id,
      row.background_id,
      row.updated_at,
      row.server_seq ?? null,
    ]);
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
  }

  /** A deleted `background` record, or an erased conversation (recordProjections.ts). */
  async unproject(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM conversation_backgrounds WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
    tx.emit(`conversations_changed`, { conversationId });
  }
}
