/**
 * MessageReceiptRepository — local-first reads + writes for message_receipts.
 *
 * Uses (message_id, user_id, status) UNIQUE for idempotency: same SENT/READ
 * receipt inserted twice is a no-op. UPSERT semantics on apply from sync.
 */

import { generateUUID } from "@/shared/uuid";
import type { Tx } from "@/infrastructure/db";
import { isUserPurged } from "./purgedUsers";
import { isConversationClosed } from "./conversationWipes";

type ReceiptStatus = "SENT" | "DELIVERED" | "READ";

export interface ReceiptRow {
  receipt_id: string;
  message_id: string;
  conversation_id: string;
  user_id: string;
  status: ReceiptStatus;
  timestamp: string;
  server_seq: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class MessageReceiptRepository {
  constructor(private readonly db: DbHandle) {}

  async findByMessage(messageId: string): Promise<ReceiptRow[]> {
    return this.db.getAll<ReceiptRow>(
      `SELECT * FROM message_receipts WHERE message_id = ? ORDER BY timestamp ASC`,
      [messageId],
    );
  }

  async insertSentLocal(
    input: {
      message_id: string;
      conversation_id: string;
      user_id: string;
      timestamp: string;
    },
    tx: Tx,
  ): Promise<string> {
    const receiptId = generateUUID();
    await tx.execute(
      `INSERT OR IGNORE INTO message_receipts
        (receipt_id, message_id, conversation_id, user_id, status, timestamp)
       VALUES (?, ?, ?, ?, 'SENT', ?)`,
      [receiptId, input.message_id, input.conversation_id, input.user_id, input.timestamp],
    );
    tx.emit(`receipts_changed:${input.conversation_id}`, { messageId: input.message_id });
    tx.emit("receipts_changed_global", { conversationId: input.conversation_id });
    return receiptId;
  }

  async upsertFromSync(row: ReceiptRow, tx: Tx): Promise<void> {
    // Vanish tombstone: never re-learn a purged user's receipt from a
    // replayed receipt.updated event (mirrors MessageRepository/sender_id and
    // MessageReactionRepository/user_id). Without this, a vanished peer's
    // read/delivered state reappears against surviving messages after re-login.
    if (await isUserPurged(tx, row.user_id)) return;
    // Tombstone: nothing is stored for a conversation erased here.
    if (await isConversationClosed(tx, row.conversation_id)) return;
    await tx.execute(
      `INSERT INTO message_receipts
        (receipt_id, message_id, conversation_id, user_id, status, timestamp, server_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id, user_id, status) DO UPDATE SET
         timestamp = excluded.timestamp,
         server_seq = excluded.server_seq`,
      [
        row.receipt_id,
        row.message_id,
        row.conversation_id,
        row.user_id,
        row.status,
        row.timestamp,
        row.server_seq,
      ],
    );
    tx.emit(`receipts_changed:${row.conversation_id}`, { messageId: row.message_id });
    tx.emit("receipts_changed_global", { conversationId: row.conversation_id });
  }
}
