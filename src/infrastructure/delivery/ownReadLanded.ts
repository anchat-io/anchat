/**
 * A chat this account read on ANOTHER of its devices: its notifications here
 * are taken down (G2/G1).
 *
 * A read moves the account's read cursor on its other devices by three paths:
 * a DM's `receipt` and a private group's `group.receipt` deposited to this
 * account's own devices (a quiet wake reaches a device behind:
 * `quietWakeOf`), and a public group's `receipt.cursor.advanced` on the
 * account's feed. Each applies the cursor in its own transaction and calls
 * `noteOwnReadLanded` there. The chat's notifications go only when nothing in
 * it is left unread for this account after the advance: a receipt that read up
 * to an earlier message leaves the notification of a newer one standing (the
 * notification shown for a chat is its newest message's).
 *
 * The command fires after the commit (`tx.emit`), with its payload, even in a
 * coalescing batch; the composition root takes the notifications down per
 * platform (Android: the native module by conversation, rooms included; iOS:
 * the delivered notifications naming the chat) and the badge listener
 * recomputes the icon's number. It is an emit, never a pull or a send: nothing
 * it starts can come back here, so it cannot loop.
 *
 * The judgement reads the cursor as the advance left it, inside the same
 * transaction (`tx`), with the cursor rule of the unread count
 * (`MessageRepository.getTotalUnreadCount`): a message from someone else, not
 * deleted, past the join floor and past the read position.
 */

import type { Tx } from "@/infrastructure/db";
import { pastReadPositionSql } from "@/data/sql/unreadMessages";

/** `{ conversationId }`: everything in that chat is read; declared a command where it is heard. */
export const OWN_READ_LANDED = "own_read_landed";

const UNREAD_LEFT_SQL = `SELECT EXISTS (
    SELECT 1 FROM messages m
      JOIN conversation_participants cp
        ON cp.conversation_id = m.conversation_id AND cp.user_id = ?
     WHERE m.conversation_id = ?
       AND m.sender_id <> ?
       AND m.deleted_at IS NULL
       AND m.created_seq > cp.join_seq
       AND ${pastReadPositionSql("m", "cp")}
  ) AS unread_left`;

/**
 * A read cursor of `readerUserId` was applied in `conversationId` inside `tx`.
 * When the reader is this account and nothing is left unread there, the chat's
 * notifications are owed a dismissal after the commit. A peer's read says
 * nothing about this device's notifications.
 */
export async function noteOwnReadLanded(
  tx: Tx,
  conversationId: string,
  readerUserId: string,
  selfUserId: string | null,
): Promise<void> {
  // MUTATION: a peer's read taken for ours — bob reading the chat takes down
  // this account's notification of it.
  if (selfUserId === null || readerUserId !== selfUserId) return;
  const row = await tx.get<{ unread_left: number }>(UNREAD_LEFT_SQL, [
    selfUserId,
    conversationId,
    selfUserId,
  ]);
  if (!row) throw new Error("noteOwnReadLanded: SELECT EXISTS answered no row");
  // MUTATION: emitted whatever is left — a read up to an earlier message takes
  // down the notification of a newer one nobody has seen.
  if (row.unread_left !== 0) return;
  tx.emit(OWN_READ_LANDED, { conversationId });
}
