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
 *
 * The transaction holds only the decision and its writes. The newest incoming
 * message and its position are read before it (a position is written once and
 * never moved, so it cannot go stale), and the UPDATE's own guard decides inside
 * it whether the cursor moved: a read that moves nothing queues nothing.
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

/** What a read reads through: the newest incoming message when the read was asked for, and its position. */
export interface ReadTarget {
  message_id: string;
  created_seq: number;
}

/** Named on the write lane for `db.lane_waited`: a person waits on it. */
const MARK_READ_TX = { origin: "mark-read" } as const;

/**
 * Read the conversation through `target` — given by a caller that fixed it when the read
 * was asked for (the chat on screen), or, without one, the newest incoming message now.
 */
export async function markAsRead(
  input: MarkAsReadInput,
  deps: MarkAsReadDeps,
  target?: ReadTarget,
): Promise<{ markedCount: number }> {
  // "Seen to here": the newest non-deleted message FROM OTHERS by position is
  // the cursor target. Clamping to others-only means the cursor can never jump
  // past an unread incoming message (see header), while still settling the
  // divider for the common monotonic case. null = no incoming messages →
  // nothing to mark read. The two reads do not depend on each other.
  const [newest, me] = await Promise.all([
    target ?? deps.messageRepo.getNewestIncoming(input.conversationId, input.userId),
    deps.participantRepo.find(input.conversationId, input.userId),
  ]);
  if (newest === null) return { markedCount: 0 };

  // Skip the transaction + RPC if the cursor is already at the bottom. This
  // read may lag the write connection, but it can only show an older cursor
  // (a cursor never moves back), so "already there" on it is still true.
  if (me?.last_read_message_id === newest.message_id) return { markedCount: 0 };
  // The read POSITION is the fact (`pastReadPositionSql`): a receipt from another of this
  // account's devices may have moved it past every message held here, with no cursor message
  // (`advanceReadPosition`). The newest incoming message at or below it is read already, and
  // re-reading it would only send a receipt for an older position. A position strictly past
  // the newest message: the cursor's guard would refuse it inside the transaction, and this
  // spares the turn. A position EQUAL to it with no cursor message (another device's receipt
  // opened before the message landed): the guard accepts the row to name the message, so this
  // check is what keeps a receipt for an already-read position from going.
  // MUTATION: this check dropped — such a chat takes a turn on the write lane, and at an equal
  // position queues a receipt for what was read already.
  if (me?.last_read_seq != null && newest.created_seq <= me.last_read_seq) {
    return { markedCount: 0 };
  }

  const ts = (deps.now?.() ?? new Date()).toISOString();
  // After the early returns: it throws for a DM with no peer row, and a chat with
  // nothing to read must not start throwing.
  const peer = await dmPeerOf(deps.db, input.conversationId, input.userId);

  const moved = await deps.db.runInTransaction(async tx => {
    // Which plane the receipt takes is decided on the write connection, never a lagging read.
    // A private group's receipt names the span newly read, so the cursor it moves
    // from is read before it moves.
    const privateGroup = peer === null && (await isPrivateGroupIn(tx, input.conversationId));
    const previousSeq = privateGroup
      ? await readCursorSeqOf(tx, input.conversationId, input.userId)
      : 0;
    // Local cursor advance (monotonic on position, created_seq). UI re-renders
    // immediately via the participants_changed emit + unread count drops to
    // 0 for this conv before the network round-trip. The position is the one
    // read with the message; the UPDATE moves nothing when that message is no
    // longer held (erased, or the conversation wiped, since it was read).
    const advanced = await deps.participantRepo.advanceReadCursorToHeld(
      input.conversationId,
      input.userId,
      newest,
      tx,
    );
    // A receipt is queued only for a cursor that moved. A read that moved nothing
    // (another read, or another device, got there first, or the message is gone)
    // would only send a receipt for a position already read through, or for a
    // conversation no longer here.
    // MUTATION: this return dropped — a read that moves nothing queues a second receipt.
    if (!advanced) return false;

    if (peer !== null) {
      // A DM's read state is a receipt deposited to the peer (while read
      // receipts are on) and to this account's other devices: the
      // position read through, which both parties order by.
      await deps.outbox.enqueue(tx, {
        op: DM_RECEIPT_OP,
        idempotency_key: `${input.conversationId}:${input.userId}:receipt:${newest.created_seq}`,
        conversation_id: input.conversationId,
        payload: dmReceiptPayload({
          conversation_id: input.conversationId,
          peer_user_id: peer,
          read_through: newest.created_seq,
        }),
      });
      return true;
    }

    if (privateGroup) {
      await enqueuePrivateReceipt(tx, deps.outbox, {
        conversationId: input.conversationId,
        userId: input.userId,
        readThrough: newest.created_seq,
        previousSeq,
      });
      return true;
    }

    // One RPC per read that moved the cursor. Server-side cursor is monotonic +
    // idempotent — rapid successive calls collapse server-side without
    // any client-side debounce or outbox coalescer middleware.
    await deps.outbox.enqueue(tx, {
      op: "receipt.cursor.update",
      idempotency_key: `${input.conversationId}:${input.userId}:cursor:${newest.message_id}`,
      conversation_id: input.conversationId,
      payload: {
        conversation_id: input.conversationId,
        user_id: input.userId,
        last_read_message_id: newest.message_id,
        timestamp: ts,
      },
    });
    return true;
  }, MARK_READ_TX);

  return { markedCount: moved ? 1 : 0 };
}
