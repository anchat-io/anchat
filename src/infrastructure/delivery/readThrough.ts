/**
 * A read receipt of a DM or a private group, applied: the reader read through a
 * POSITION, and the position is the fact.
 *
 * The message and the read are two deposits from two senders, opened in any
 * order. The applier used to need a held message at or below the position and
 * moved nothing without one, so a receipt that opened first was lost for good
 * (`receipt.not_applied` `no-message-at-position`), and a message that opened
 * first was drawn unread, ranked above every read chat, and dropped back when the
 * read came. Now:
 *
 *   - a held message at or below the position: the cursor stands on the newest of
 *     them, at the position (`advanceReadCursor`, as before);
 *   - none: the position moves alone (`advanceReadPosition`), and the message
 *     that lands later at or below it is read the moment it lands, every unread
 *     rule reading the position (`pastReadPositionSql`).
 *
 * Either way this account's own read takes the chat's notifications down when
 * nothing is left unread (`noteOwnReadLanded`), in the receipt's transaction.
 * A public group's `receipt.cursor.advanced` carries the position from the server
 * and always applied without the message.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { noteOwnReadLanded } from "./ownReadLanded";

export async function applyReadThrough(
  tx: Tx,
  participants: Pick<
    ConversationParticipantRepository,
    "advanceReadCursor" | "advanceReadPosition"
  >,
  conversationId: string,
  readerUserId: string,
  readThrough: number,
  selfUserId: string | null,
  where: { plane: "dm" | "group"; mailboxSeq: number },
): Promise<void> {
  const at = await tx.get<{ message_id: string }>(
    `SELECT message_id FROM messages
      WHERE conversation_id = ? AND created_seq IS NOT NULL AND created_seq <= ?
      ORDER BY created_seq DESC LIMIT 1`,
    [conversationId, readThrough],
  );
  if (at) {
    await participants.advanceReadCursor(
      conversationId,
      readerUserId,
      at.message_id,
      readThrough,
      tx,
    );
  } else {
    // MUTATION: a return here (the message required) — a read that opened before its message is
    // lost, and the message lands unread.
    const moved = await participants.advanceReadPosition(
      conversationId,
      readerUserId,
      readThrough,
      tx,
    );
    // Said by name: a position with no message is a different fact from a cursor on one.
    logger.info("receipt.position_only", {
      plane: where.plane,
      moved,
      mailboxSeq: where.mailboxSeq,
      senderUserId: readerUserId,
    });
  }
  // This account read the chat on another device: its notifications here go.
  await noteOwnReadLanded(tx, conversationId, readerUserId, selfUserId);
}
