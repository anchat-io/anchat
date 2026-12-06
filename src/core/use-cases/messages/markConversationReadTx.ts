import type { Tx } from "@/infrastructure/db";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { dmPeerOf } from "@/core/use-cases/dm/sendDm";
import { DM_RECEIPT_OP, dmReceiptPayload } from "@/core/use-cases/dm/receiptDm";
import {
  enqueuePrivateReceipt,
  isPrivateGroupIn,
  readCursorSeqOf,
} from "@/core/use-cases/groups/privateGroup";

/**
 * Mark a conversation fully read within an EXISTING transaction: advance the
 * caller's read cursor to the newest INCOMING message (sender != self, newest by
 * position — `created_seq`, migration 0067) and enqueue
 * the canonical `receipt.cursor.update`.
 *
 * Used by the delete / leave flows so a deleted conversation's unread is 0 both
 * locally AND — once the cursor syncs — server-side, INDEPENDENT of whether the
 * delete op itself converges. This is the "deleted chat = no more badge for its
 * backlog" guarantee: the primary lever
 * is the delete op setting the caller's server-side `left_at` (excluded by
 * UnreadCountForUser's `cp.left_at IS NULL`); this cursor-advance is the redundant
 * second guarantee for when the delete op fails to converge (a degraded gateway) or
 * for a DIRECT that stays technically active — the unread still reads 0 for us.
 *
 * Mirrors markAsRead exactly (same newest-incoming clamp, same idempotency-key
 * shape, same monotonic advanceReadCursor guard). No-op when there are no local
 * incoming messages — nothing to mark read, and the local `deleted_at` filter
 * already covers the in-app badge.
 */
export async function markConversationReadTx(
  tx: Tx,
  conversationId: string,
  userId: string,
  participantRepo: ConversationParticipantRepository,
  outbox: OutboxRepository,
  ts: string,
): Promise<void> {
  const row = await tx.get<{ message_id: string; created_seq: number }>(
    `SELECT message_id, created_seq FROM messages
      WHERE conversation_id = ? AND sender_id != ? AND deleted_at IS NULL
        AND created_seq IS NOT NULL
      ORDER BY created_seq DESC
      LIMIT 1`,
    [conversationId, userId],
  );
  const newestId = row?.message_id;
  if (!newestId) return;

  const previousSeq = await readCursorSeqOf(tx, conversationId, userId);
  await participantRepo.advanceReadCursor(conversationId, userId, newestId, null, tx);
  // A DM's read state is a receipt deposited to the peer and this account's
  // other devices: a position, never a server cursor.
  const peer = await dmPeerOf(tx, conversationId, userId);
  if (peer !== null) {
    await outbox.enqueue(tx, {
      op: DM_RECEIPT_OP,
      idempotency_key: `${conversationId}:${userId}:receipt:${row.created_seq}`,
      conversation_id: conversationId,
      payload: dmReceiptPayload({
        conversation_id: conversationId,
        peer_user_id: peer,
        read_through: row.created_seq,
      }),
    });
    return;
  }
  if (await isPrivateGroupIn(tx, conversationId)) {
    // A private group's receipt goes to the authors of what was read.
    await enqueuePrivateReceipt(tx, outbox, {
      conversationId,
      userId,
      readThrough: row.created_seq,
      previousSeq,
    });
    return;
  }
  await outbox.enqueue(tx, {
    op: "receipt.cursor.update",
    idempotency_key: `${conversationId}:${userId}:cursor:${newestId}`,
    conversation_id: conversationId,
    payload: {
      conversation_id: conversationId,
      user_id: userId,
      last_read_message_id: newestId,
      timestamp: ts,
    },
  });
}
