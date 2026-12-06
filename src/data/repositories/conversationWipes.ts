/**
 * Conversation wipes — the intent to erase a conversation from this device,
 * and the tombstone it leaves (migration 0090).
 *
 * Armed only by a fact the server wrote — this user removed, left, the
 * conversation deleted, a room deleted, the group blocked, the other side of a
 * DM vanished — inside the transaction that applies it, so the cursor cannot
 * move past the fact without the intent being on disk. Never by a tap, never by
 * a reconcile guess: the server can refuse a leave, and a refused leave must not
 * cost anyone their history.
 *
 * A wipe is anchored to the user's membership row by its `server_seq` — the
 * row's one monotonic axis (ParticipantRepository): a confirmed removal and a
 * re-invite advance it; a replayed event and an optimistic tap do not. Neither
 * `left_at` nor "was a member a moment ago" can carry this: a tap writes
 * `left_at` before the server answers, so by the time the server's word lands
 * the membership already looks closed, and a second leave after a re-join
 * would look exactly like a replay of the first.
 *
 * `drainConversationWipes` (core/use-cases/conversations/wipeConversation.ts)
 * carries the erase out and stamps `wiped_at`.
 */

import { logger } from "@/infrastructure/logger";
import { releaseHeldOfGroup } from "@/data/repositories/DepositWaitingRepository";
import type { Tx } from "@/infrastructure/db";

type WipeReason =
  | "removed" // this user left or was removed
  | "deleted" // the conversation was deleted
  | "room_deleted" // the room itself was deleted
  | "peer_vanished"; // the other side of the DM vanished

/** The membership row's seq, or null when there is no row or it never synced. */
async function memberSeq(
  tx: Pick<Tx, "get">,
  conversationId: string,
  userId: string,
): Promise<number | null> {
  const row = await tx.get<{ server_seq: number | null }>(
    `SELECT server_seq FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    [conversationId, userId],
  );
  return row?.server_seq ?? null;
}

/**
 * Arm the erase of a conversation for `userId` (this account's user), AFTER the
 * event has been applied to the membership row.
 *
 * Not armed again when a wipe already stands for the membership at this same
 * seq: that is a replay of an end already handled (the boot re-purge of a
 * vanished peer replays every one), and nothing is re-done. A membership whose
 * seq moved since — a re-invite, then a new end — is armed again. A
 * conversation with no wipe record at all is always armed; that is also how
 * one left before this existed gets erased.
 *
 * `markSelfLeft` — for facts that end the conversation for everyone (deleted,
 * room deleted, peer vanished): the user's own membership row is closed too, so
 * the tombstone holds. NOT for a removal: there the handler's own seq-guarded
 * `markLeftLocal` decides, and the caller arms only when it left the membership
 * closed (`armIfMembershipClosed`).
 */
export async function armConversationWipe(
  tx: Tx,
  input: {
    conversationId: string;
    userId: string;
    reason: WipeReason;
    markSelfLeft: boolean;
  },
): Promise<boolean> {
  const now = new Date().toISOString();
  if (input.markSelfLeft) {
    await tx.execute(
      `UPDATE conversation_participants SET left_at = COALESCE(left_at, ?)
       WHERE conversation_id = ? AND user_id = ?`,
      [now, input.conversationId, input.userId],
    );
  }
  const seq = await memberSeq(tx, input.conversationId, input.userId);
  const existing = await tx.get<{ member_seq: number | null }>(
    `SELECT member_seq FROM conversation_wipes WHERE conversation_id = ?`,
    [input.conversationId],
  );
  if (existing && existing.member_seq === seq) return false;
  await tx.execute(
    `INSERT INTO conversation_wipes
       (conversation_id, user_id, reason, member_seq, armed_at, wiped_at)
     VALUES (?, ?, ?, ?, ?, NULL)
     ON CONFLICT(conversation_id) DO UPDATE SET
       user_id    = excluded.user_id,
       reason     = excluded.reason,
       member_seq = excluded.member_seq,
       armed_at   = excluded.armed_at,
       wiped_at   = NULL`,
    [input.conversationId, input.userId, input.reason, seq, now],
  );
  // A private group's deposits that wait here for a key or an admission go with the group: they
  // would never be opened (the erase drops them), and the server keeps them only until the next
  // ack's release. Released in this transaction, said by count.
  // MUTATION: kept — a group left behind is re-read by the sweep for a month.
  const released = await releaseHeldOfGroup(tx, input.conversationId, Date.now());
  if (released > 0) logger.info("mailbox.held_released", { why: "group-left", count: released });
  // After the commit: the erase runs now, not behind the next settle. A settle
  // queued behind slow network passes held it ~16s on device — long enough for
  // a re-invite to land first.
  tx.emit(CONVERSATION_WIPE_ARMED);
  return true;
}

/**
 * Lift the tombstones of conversations whose erase was CARRIED OUT, for `userId`: a private
 * group's re-invitation brought the account back (`GroupLogRuntime.followInvitation`). An erase still
 * owed (`wiped_at` null) is never lifted here: the drain owes it and would take what the
 * returning membership writes.
 */
export async function liftCarriedOutWipes(
  tx: Tx,
  input: { userId: string; conversationIds: readonly string[] },
): Promise<void> {
  if (input.conversationIds.length === 0) return;
  await tx.execute(
    `DELETE FROM conversation_wipes
      WHERE user_id = ? AND wiped_at IS NOT NULL
        AND conversation_id IN (${input.conversationIds.map(() => "?").join(", ")})`,
    [input.userId, ...input.conversationIds],
  );
}

/** Emitted (post-commit) when an erase is armed — the drain runs on it. */
export const CONVERSATION_WIPE_ARMED = "conversation_wipe_armed";

/**
 * Emitted (post-commit) with `{ conversationId, messageIds }` when a purge
 * deletes messages from a conversation that stays: their plaintext leaves
 * memory, as an erased conversation's does.
 */
export const MESSAGES_PURGED = "messages_purged";

/**
 * Arm a removal: only when THIS event closed the membership — the row is closed
 * and stands at the event's own seq (`appliedSeq`, written by the handler's
 * seq-guarded `markLeftLocal`). A closed row alone proves nothing: a tap writes
 * `left_at` before the server answers, so a stale removal the seq guard refused
 * would otherwise find a closed row and arm a wipe the server never confirmed.
 * A removal with no comparable seq cannot show it landed, and arms nothing.
 * Returns whether it armed.
 */
async function armIfMembershipClosed(
  tx: Tx,
  input: {
    conversationId: string;
    userId: string;
    reason: WipeReason;
    appliedSeq: number | null;
  },
): Promise<boolean> {
  if (input.appliedSeq === null) return false;
  const row = await tx.get<{ left_at: string | null; server_seq: number | null }>(
    `SELECT left_at, server_seq FROM conversation_participants
     WHERE conversation_id = ? AND user_id = ?`,
    [input.conversationId, input.userId],
  );
  if (!row || row.left_at === null || row.server_seq !== input.appliedSeq) return false;
  return armConversationWipe(tx, {
    conversationId: input.conversationId,
    userId: input.userId,
    reason: input.reason,
    markSelfLeft: false,
  });
}

/** Every room of a group, as conversation ids — read in the arming transaction. */
async function roomConversationsOf(tx: Tx, groupId: string): Promise<string[]> {
  const rows = await tx.getAll<{ conversation_id: string }>(
    `SELECT conversation_id FROM group_rooms WHERE parent_group_id = ?`,
    [groupId],
  );
  return rows.map(r => r.conversation_id);
}

/**
 * True while a conversation is erased (or being erased) for this device: a wipe
 * stands, and the user it was armed for has no row, or a row still at the seq
 * the wipe was armed for that is not an accepted, current membership. A writer
 * that stores content for a conversation consults this and stores nothing — a
 * late replay cannot bring an erased conversation back.
 *
 * Reopened by either of the two ways a membership really comes back: the server
 * moves the row's seq (a re-invite, an approval), or the row is an accepted,
 * current membership (a re-join read from a snapshot, whose seq is not the
 * row's axis). NOT by a local pending row: a re-request written optimistically
 * keeps the seq and is not accepted, so it neither cancels an erase still owed
 * nor lets content in before the server says yes.
 *
 * A re-invite leaves this false through a later tap-leave until the server
 * confirms it (which arms a new wipe) — so a leave the server refuses loses
 * nothing that arrived meanwhile.
 *
 * A DIRECT conversation is closed by its wipe alone: a DM has no
 * server membership whose seq could reopen it — each generation of a DM is a
 * new conversation id (a request after a delete or a decline starts a new
 * one), so a wipe of this id is final and no member seq is involved.
 */
export async function isConversationClosed(
  tx: Pick<Tx, "get">,
  conversationId: string,
): Promise<boolean> {
  const row = await tx.get<{ c: number }>(
    `SELECT 1 AS c FROM conversation_wipes w
     LEFT JOIN conversation_participants cp
       ON cp.conversation_id = w.conversation_id AND cp.user_id = w.user_id
     LEFT JOIN conversations c ON c.conversation_id = w.conversation_id
     WHERE w.conversation_id = ?
       AND (c.conversation_type = 'DIRECT'
            OR cp.user_id IS NULL
            OR (cp.server_seq IS w.member_seq
                AND (cp.left_at IS NOT NULL
                     OR COALESCE(cp.acceptance_status, 'ACCEPTED') != 'ACCEPTED')))
     LIMIT 1`,
    [conversationId],
  );
  return row !== null;
}

/**
 * Arm the erase of a conversation this user is out of — and of every room of
 * it. The server closes the member's room memberships with the group's, in the
 * same commit (LeaveRooms), and tells each room on its own, but this device
 * does not wait for those: the group's removal is the fact that the member is
 * out of all of it, and a room's own event arriving later re-arms nothing (same
 * seq) or moves its seq and is erased again, idempotently. Only when the
 * removal landed (armIfMembershipClosed).
 */
export async function armRemovalWithRooms(
  tx: Tx,
  input: {
    conversationId: string;
    userId: string;
    reason: WipeReason;
    appliedSeq: number | null;
  },
): Promise<boolean> {
  const rooms = await roomConversationsOf(tx, input.conversationId);
  const armed = await armIfMembershipClosed(tx, input);
  if (!armed) return false;
  for (const room of rooms) {
    await armConversationWipe(tx, {
      conversationId: room,
      userId: input.userId,
      reason: input.reason,
      markSelfLeft: true,
    });
  }
  return true;
}
