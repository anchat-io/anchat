/**
 * rollbackRefusedGroupAccept — compensation for accepting a group invitation
 * the server refused because the group is full on its owner's plan (TIER_GATE
 * group_full): the invitation is an invitation again.
 *
 * Accepting wrote this user's participant row ACCEPTED before the server saw
 * it. The server refused for good, so it is not true. The participants
 * reconcile cannot put it back — the server answers a still-pending member
 * "not a participant" — and left alone, the group looks joined until the next
 * send is refused and the device marks the member left. So the accept's own
 * write is undone here, guarded on what the accept wrote (ACCEPTED, not left).
 *
 * It was `rollbackBlockedRequestAccept` until DMs left the server: a DM's accept no
 * longer reaches the server (`acceptDm` is a deposit), and a person block is no
 * server fact a group accept could be refused for, so the only refusal
 * left to undo is a full group's.
 *
 * Raw SQL deliberately, as the other compensations do: a guarded undo of one
 * failed optimistic write — a repository setter would write unconditionally.
 */

import type { LocalDb } from "@/infrastructure/db";

export async function rollbackRefusedGroupAccept(
  conversationId: string,
  userId: string,
  deps: { db: LocalDb },
): Promise<void> {
  await deps.db.runInTransaction(async tx => {
    await tx.execute(
      `UPDATE conversation_participants SET acceptance_status = 'PENDING', accepted_seq = NULL
        WHERE conversation_id = ? AND user_id = ? AND acceptance_status = 'ACCEPTED'
          AND left_at IS NULL`,
      [conversationId, userId],
    );
    tx.emit(`participants_changed:${conversationId}`);
    tx.emit("conversations_changed", { conversationId });
  });
}
