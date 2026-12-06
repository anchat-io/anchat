/**
 * ConversationMuteRepository + ConversationPinRepository.
 *
 * Schema (canonical baseline):
 *   - conversation_mutes: mute_id, conversation_id, user_id, muted_until,
 *     muted_at, UNIQUE(conversation_id, user_id). No client_status, no
 *     server_seq, no created_at.
 *   - conversation_pins: pin_id, conversation_id, user_id, pinned_at,
 *     UNIQUE(conversation_id, user_id). No sort_order, no client_status,
 *     no server_seq.
 *
 * PROJECTIONS of the account records: a mute and a chat pin are
 * `mute` / `conv-pin` records sealed to the account's own devices, and these rows are
 * laid from them by `recordProjections.ts`, the only writer, in the record's own
 * transaction. `mute_id` / `pin_id` hold the record's id. The readers are unchanged.
 */

import type { Tx } from "@/infrastructure/db";

export interface MuteRow {
  mute_id: string;
  conversation_id: string;
  user_id: string;
  muted_until: string | null;
  muted_at: string;
}

export interface PinRow {
  pin_id: string;
  conversation_id: string;
  user_id: string;
  pinned_at: string;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class ConversationMuteRepository {
  constructor(private readonly db: DbHandle) {}

  async findByConvAndUser(conversationId: string, userId: string): Promise<MuteRow | null> {
    return this.db.get<MuteRow>(
      `SELECT * FROM conversation_mutes WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  /** The projection of a `mute` record (recordProjections.ts). */
  async project(row: MuteRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO conversation_mutes
        (mute_id, conversation_id, user_id, muted_until, muted_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         mute_id = excluded.mute_id,
         muted_until = excluded.muted_until,
         muted_at = excluded.muted_at`,
      [row.mute_id, row.conversation_id, row.user_id, row.muted_until, row.muted_at],
    );
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
  }

  /** A `mute` record deleted, or a conversation this device erased (recordProjections.ts). */
  async unproject(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM conversation_mutes WHERE conversation_id = ? AND user_id = ?`, [
      conversationId,
      userId,
    ]);
    tx.emit(`conversations_changed`, { conversationId });
  }
}

export class ConversationPinRepository {
  constructor(private readonly db: DbHandle) {}

  async findByConvAndUser(conversationId: string, userId: string): Promise<PinRow | null> {
    return this.db.get<PinRow>(
      `SELECT * FROM conversation_pins WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  async listForUser(userId: string): Promise<PinRow[]> {
    return this.db.getAll<PinRow>(
      `SELECT * FROM conversation_pins WHERE user_id = ? ORDER BY pinned_at ASC`,
      [userId],
    );
  }

  /** The projection of a `conv-pin` record (recordProjections.ts). */
  async project(row: PinRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO conversation_pins
        (pin_id, conversation_id, user_id, pinned_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         pin_id = excluded.pin_id,
         pinned_at = excluded.pinned_at`,
      [row.pin_id, row.conversation_id, row.user_id, row.pinned_at],
    );
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
  }

  /** An unpinned or deleted `conv-pin` record, or an erased conversation (recordProjections.ts). */
  async unproject(conversationId: string, userId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM conversation_pins WHERE conversation_id = ? AND user_id = ?`, [
      conversationId,
      userId,
    ]);
    tx.emit(`conversations_changed`, { conversationId });
  }
}
