/**
 * The requester takes back their own join request to a public group.
 *
 * One writer for the two places that offer it (the public groups list's
 * "Cancel request" and the Requests screen's "Withdraw"): the row is marked left
 * here and now, and a self `participant.remove` is queued in the caller's
 * transaction, which the server answers by closing the request for the group's
 * admins. Marked left, never deleted: the next request clears `left_at`
 * (insertLocal), so the group stays re-requestable.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  OPEN_JOIN_REQUEST_SQL,
  type ConversationParticipantRepository,
} from "@/data/repositories/ParticipantRoomRepositories";
import { generateUUID } from "@/shared/uuid";

interface WithdrawDeps {
  participantRepo: Pick<ConversationParticipantRepository, "markLeftLocal">;
  outbox: Pick<OutboxRepository, "enqueue">;
}

interface WithdrawInput {
  conversationId: string;
  userId: string;
  at: string;
}

/** Withdraws the request in `tx`, whatever the row says. */
export async function withdrawJoinRequestWithin(
  tx: Tx,
  input: WithdrawInput,
  deps: WithdrawDeps,
): Promise<void> {
  const { conversationId, userId, at } = input;
  await deps.participantRepo.markLeftLocal(conversationId, userId, at, tx);
  await deps.outbox.enqueue(tx, {
    // PER-ATTEMPT key (a fresh id). The outbox dedupes on
    // (op, idempotency_key) via INSERT OR IGNORE; a fixed key made a
    // SECOND cancel (after a request→cancel→request cycle) a silent
    // no-op — it never shipped, so the owner kept seeing the request.
    // The server idemKey already includes removed_at, so this aligns both.
    op: "participant.remove",
    idempotency_key: `${conversationId}:${userId}:cancel-join:${generateUUID()}`,
    conversation_id: conversationId,
    payload: { conversation_id: conversationId, target_user_id: userId, removed_at: at },
  });
}

/**
 * Withdraws the request in `tx` only while it is still open (PENDING, the
 * account's own, not left). A request approved a moment before the tap is a
 * membership now, and a self remove would leave the group: nothing is written
 * and false is returned.
 */
export async function withdrawOpenJoinRequestWithin(
  tx: Tx,
  input: WithdrawInput,
  deps: WithdrawDeps,
): Promise<boolean> {
  const open = await tx.get<{ one: number }>(
    `SELECT 1 AS one FROM conversation_participants
      WHERE conversation_id = ? AND user_id = ? AND ${OPEN_JOIN_REQUEST_SQL}`,
    [input.conversationId, input.userId],
  );
  if (!open) return false;
  await withdrawJoinRequestWithin(tx, input, deps);
  return true;
}
