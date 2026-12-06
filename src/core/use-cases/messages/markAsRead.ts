/**
 * markAsRead — auto on chat focus / scroll. Advances the per-(conversation,
 * user) read-state cursor (`conversation_participants.last_read_message_id`)
 * to the newest message FROM SOMEONE OTHER THAN the user — newest by position
 * in the conversation (`created_seq`, migration 0067), not by `sent_at` — and
 * queues a single cursor-update RPC.
 *
 * "Read" unifies on a single axis: `last_read_message_id` = "seen to here".
 * Opening or replying advances the cursor to the newest incoming message, so
 * the next open finds no incoming message past the cursor and the
 * new-messages divider does not anchor. There is no separate `last_read_at`
 * field in the read path — the cursor's position (`last_read_seq`) against each
 * message's `created_seq` is the canonical "is this message read" source,
 * derived in UI rather than stored per-message.
 * See feature #82.
 *
 * The cursor MUST clamp to the newest incoming message, never the user's own
 * newest. The unread COUNT queries (useSummaries,
 * MessageRepository.getTotalUnreadCount,
 * GroupRoomRepository.getParentGroupUnreadCount) and the new-messages divider
 * both gate on `incoming.created_seq > cursor.last_read_seq` (strict, sender !=
 * self). Own messages are never counted or dividered, so the cursor never
 * needs to stand on one — and this device's own pending send has no position
 * to stand on yet.
 *
 */

import type { LocalDb } from "@/infrastructure/db";
import type { MessageRepository } from "@/data/repositories/MessageRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { dmPeerOf } from "@/core/use-cases/dm/sendDm";
import { DM_RECEIPT_OP, dmReceiptPayload } from "@/core/use-cases/dm/receiptDm";
import {
  enqueuePrivateReceipt,
  isPrivateGroupIn,
  readCursorSeqOf,
} from "@/core/use-cases/groups/privateGroup";

interface MarkAsReadInput {
  conversationId: string;
  userId: string;
}

interface MarkAsReadDeps {
  db: LocalDb;
  messageRepo: MessageRepository;
  participantRepo: ConversationParticipantRepository;
  outbox: OutboxRepository;
  now?: () => Date;
}

/** Named on the write lane for `db.lane_waited`: a person waits on it. */
const MARK_READ_TX = { origin: "mark-read" } as const;

export async function markAsRead(
  input: MarkAsReadInput,
  deps: MarkAsReadDeps,
): Promise<{ markedCount: number }> {
  // "Seen to here": the newest non-deleted message FROM OTHERS by sent_at is
  // the cursor target. Clamping to others-only means the cursor can never jump
  // past an unread incoming message (see header), while still settling the
  // divider for the common monotonic case. null = no incoming messages →
  // nothing to mark read.
  const newestId = await deps.messageRepo.getNewestIncomingMessageId(
    input.conversationId,
    input.userId,
  );
  if (newestId === null) return { markedCount: 0 };

  // Skip the transaction + RPC if the cursor is already at the bottom. The
  // monotonic guard in advanceReadCursor would no-op the UPDATE anyway, but
  // skipping here also avoids enqueuing a redundant outbox row.
  const me = await deps.participantRepo.find(input.conversationId, input.userId);
  if (me?.last_read_message_id === newestId) return { markedCount: 0 };
  // The read POSITION is the fact (`pastReadPositionSql`): a receipt from another of this
  // account's devices may have moved it past every message held here, with no cursor message
  // (`advanceReadPosition`). The newest incoming message at or below it is read already, and
  // re-reading it would only send a receipt for an older position.
  // MUTATION: this check dropped — opening such a chat queues a receipt behind the read.
  if (me?.last_read_seq != null) {
    const newest = await deps.messageRepo.findById(newestId);
    if (newest?.created_seq != null && newest.created_seq <= me.last_read_seq) {
      return { markedCount: 0 };
    }
  }

  const ts = (deps.now?.() ?? new Date()).toISOString();
  const peer = await dmPeerOf(deps.db, input.conversationId, input.userId);

  await deps.db.runInTransaction(async tx => {
    // A private group's receipt names the span newly read, so the cursor it moves
    // from is read before it moves.
    const privateGroup = peer === null && (await isPrivateGroupIn(tx, input.conversationId));
    const previousSeq = privateGroup
      ? await readCursorSeqOf(tx, input.conversationId, input.userId)
      : 0;
    // Local cursor advance (monotonic on position, created_seq). UI re-renders
    // immediately via the participants_changed emit + unread count drops to
    // 0 for this conv before the network round-trip.
    await deps.participantRepo.advanceReadCursor(
      input.conversationId,
      input.userId,
      newestId,
      // The message is on this device; its own sent_at places the cursor.
      null,
      tx,
    );

    if (peer !== null) {
      // A DM's read state is a receipt deposited to the peer (while read
      // receipts are on) and to this account's other devices: the
      // position read through, which both parties order by.
      const placed = await tx.get<{ created_seq: number | null }>(
        `SELECT created_seq FROM messages WHERE message_id = ?`,
        [newestId],
      );
      // The newest incoming message is placed (it arrived with its position);
      // one with none is not a message this device received.
      if (placed?.created_seq == null) {
        throw new Error(`markAsRead: message ${newestId} of a DM holds no position`);
      }
      await deps.outbox.enqueue(tx, {
        op: DM_RECEIPT_OP,
        idempotency_key: `${input.conversationId}:${input.userId}:receipt:${placed.created_seq}`,
        conversation_id: input.conversationId,
        payload: dmReceiptPayload({
          conversation_id: input.conversationId,
          peer_user_id: peer,
          read_through: placed.created_seq,
        }),
      });
      return;
    }

    if (privateGroup) {
      const placed = await tx.get<{ created_seq: number | null }>(
        `SELECT created_seq FROM messages WHERE message_id = ?`,
        [newestId],
      );
      if (placed?.created_seq == null) {
        throw new Error(`markAsRead: message ${newestId} of a group holds no position`);
      }
      await enqueuePrivateReceipt(tx, deps.outbox, {
        conversationId: input.conversationId,
        userId: input.userId,
        readThrough: placed.created_seq,
        previousSeq,
      });
      return;
    }

    // One RPC per markAsRead call. Server-side cursor is monotonic +
    // idempotent — rapid successive calls collapse server-side without
    // any client-side debounce or outbox coalescer middleware.
    await deps.outbox.enqueue(tx, {
      op: "receipt.cursor.update",
      idempotency_key: `${input.conversationId}:${input.userId}:cursor:${newestId}`,
      conversation_id: input.conversationId,
      payload: {
        conversation_id: input.conversationId,
        user_id: input.userId,
        last_read_message_id: newestId,
        timestamp: ts,
      },
    });
  }, MARK_READ_TX);

  return { markedCount: 1 };
}
