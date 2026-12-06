/**
 * MessagePinRepository — local-first reads + writes for message_pins.
 *
 * A message pin is chat-wide and synced (pin for EVERYONE). conversation_id is
 * the EFFECTIVE conversation, so a room (its own CHANNEL) has its own pins.
 * Multiple pins per conversation are allowed; the banner shows the latest + N.
 *
 * Change-event contract: every mutation emits ONE `pins_changed:${conversationId}`
 * event after commit. usePinnedMessages subscribes per-conversation.
 *
 * Optimistic: pin/unpin write locally first (server_seq NULL until confirmed) and
 * the banner paints immediately; the server round-trip stamps server_seq via
 * upsertFromSync. The Pin/Unpin action is only offered to users the server gate
 * would accept (admins in groups/rooms, either party in a DM), so a server
 * rejection — which would leave a phantom local pin — does not arise in practice.
 */

import type { Tx } from "@/infrastructure/db";
import { isUserPurged } from "./purgedUsers";
import { isConversationClosed } from "./conversationWipes";

export interface PinRow {
  pin_id: string;
  conversation_id: string;
  message_id: string;
  pinned_by: string;
  pinned_at: string;
  server_seq: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class MessagePinRepository {
  constructor(private readonly db: DbHandle) {}

  /** Pins for a conversation, newest first (drives the banner + "1/N"). */
  async listByConversation(conversationId: string): Promise<PinRow[]> {
    return this.db.getAll<PinRow>(
      `SELECT * FROM message_pins WHERE conversation_id = ? ORDER BY pinned_at DESC`,
      [conversationId],
    );
  }

  async findByMessage(conversationId: string, messageId: string): Promise<PinRow | null> {
    return this.db.get<PinRow>(
      `SELECT * FROM message_pins WHERE conversation_id = ? AND message_id = ? LIMIT 1`,
      [conversationId, messageId],
    );
  }

  /** Optimistic pin (server_seq NULL until the server confirms). */
  async insertLocal(row: Omit<PinRow, "server_seq">, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR IGNORE INTO message_pins
        (pin_id, conversation_id, message_id, pinned_by, pinned_at)
       VALUES (?, ?, ?, ?, ?)`,
      [row.pin_id, row.conversation_id, row.message_id, row.pinned_by, row.pinned_at],
    );
    tx.emit(`pins_changed:${row.conversation_id}`, { messageId: row.message_id });
  }

  /** Optimistic unpin (and the target of a cascade from a local delete). */
  async deleteLocal(conversationId: string, messageId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM message_pins WHERE conversation_id = ? AND message_id = ?`, [
      conversationId,
      messageId,
    ]);
    tx.emit(`pins_changed:${conversationId}`, { messageId });
  }

  /** message.pinned apply → canonical row + server_seq (monotonic on conflict). */
  async upsertFromSync(row: PinRow, tx: Tx): Promise<void> {
    // Vanish tombstone: never re-learn a purged user's pin on replay.
    if (await isUserPurged(tx, row.pinned_by)) return;
    // Tombstone: nothing is stored for a conversation erased here.
    if (await isConversationClosed(tx, row.conversation_id)) return;
    await tx.execute(
      `INSERT INTO message_pins
        (pin_id, conversation_id, message_id, pinned_by, pinned_at, server_seq)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, message_id) DO UPDATE SET
         pin_id     = excluded.pin_id,
         pinned_by  = excluded.pinned_by,
         pinned_at  = excluded.pinned_at,
         server_seq = excluded.server_seq`,
      [
        row.pin_id,
        row.conversation_id,
        row.message_id,
        row.pinned_by,
        row.pinned_at,
        row.server_seq,
      ],
    );
    tx.emit(`pins_changed:${row.conversation_id}`, { messageId: row.message_id });
  }

  /** message.unpinned apply + delete cascade. Idempotent. */
  async deleteFromSync(conversationId: string, messageId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM message_pins WHERE conversation_id = ? AND message_id = ?`, [
      conversationId,
      messageId,
    ]);
    tx.emit(`pins_changed:${conversationId}`, { messageId });
  }
}
