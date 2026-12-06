/**
 * Whether a conversation is a PRIVATE group or one of its rooms.
 *
 * The one place the user actions ask it: a private group's writes go by `grp.*`
 * deposits, a public group's (archive) keep their server ops byte for byte. Read from
 * the conversation's own row, through the caller's transaction, so a tap decides on
 * the state its own write sees and never on a lagging read connection.
 */
import type { Tx } from "@/infrastructure/db";
import type { SqlArg } from "@/infrastructure/db/types";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { GRP_RECEIPT_OP, grpReceiptPayload } from "./grpPlanners";

export interface PrivateGroupReader {
  get<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
}

export async function isPrivateGroupIn(
  q: PrivateGroupReader,
  conversationId: string,
): Promise<boolean> {
  const row = await q.get<{ conversation_type: string; crypto_model: string | null }>(
    `SELECT conversation_type, crypto_model FROM conversations WHERE conversation_id = ?`,
    [conversationId],
  );
  return (
    !!row &&
    (row.conversation_type === "GROUP" || row.conversation_type === "CHANNEL") &&
    row.crypto_model === "sender-keys"
  );
}

/** The read cursor a participant holds, as a position (before it is advanced). */
export async function readCursorSeqOf(
  q: PrivateGroupReader,
  conversationId: string,
  userId: string,
): Promise<number> {
  const row = await q.get<{ last_read_seq: number | null }>(
    `SELECT last_read_seq FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    [conversationId, userId],
  );
  return row?.last_read_seq ?? 0;
}

/**
 * The `grp.receipt` of a private group: the position read through, addressed
 * to the AUTHORS of what was newly read (`previousSeq`, `readThrough`], others only. A
 * span with no one else's message in it sends nothing: nobody wrote it, nobody draws a
 * tick on it.
 */
export async function enqueuePrivateReceipt(
  tx: Tx,
  outbox: Pick<OutboxRepository, "enqueue">,
  input: { conversationId: string; userId: string; readThrough: number; previousSeq: number },
): Promise<void> {
  const rows = await tx.getAll<{ sender_id: string }>(
    `SELECT DISTINCT sender_id FROM messages
      WHERE conversation_id = ? AND sender_id != ? AND deleted_at IS NULL
        AND created_seq > ? AND created_seq <= ?`,
    [input.conversationId, input.userId, input.previousSeq, input.readThrough],
  );
  if (rows.length === 0) return;
  await outbox.enqueue(tx, {
    op: GRP_RECEIPT_OP,
    idempotency_key: `${input.conversationId}:${input.userId}:receipt:${input.readThrough}`,
    conversation_id: input.conversationId,
    payload: grpReceiptPayload({
      conversation_id: input.conversationId,
      read_through: input.readThrough,
      authors: rows.map(r => r.sender_id).sort(),
    }),
  });
}

/**
 * `isPrivateGroupIn` for a caller that holds a database and no transaction: asked inside one,
 * so the answer is the write connection's and never a read connection's lag.
 */
export function isPrivateGroup(
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> },
  conversationId: string,
): Promise<boolean> {
  return db.runInTransaction(tx => isPrivateGroupIn(tx, conversationId));
}
