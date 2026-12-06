/**
 * An admin's answer "no" to a join request.
 *
 * `declineJoinRequestWithin`: the requester's row goes DECLINED here and now, and
 * a `join-request.reject` is queued in the caller's transaction. "No, and never
 * again" is the group's ban (groupBans.ts), which declines the request
 * in its own commit and so does not come through here; the old decline-and-block
 * of a requester, which wrote a PERSONAL block, is gone.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { generateUUID } from "@/shared/uuid";

interface DeclineDeps {
  participantRepo: ConversationParticipantRepository;
  outbox: OutboxRepository;
}

/**
 * Declines the request of `requesterUserId` in `tx`. false when this device
 * holds no row for the requester (nothing to decline, nothing queued).
 */
export async function declineJoinRequestWithin(
  tx: Tx,
  input: { conversationId: string; requesterUserId: string; at: string },
  deps: DeclineDeps,
): Promise<boolean> {
  const target = await deps.participantRepo.find(input.conversationId, input.requesterUserId, tx);
  if (!target) return false;
  await deps.participantRepo.updateAcceptanceLocal(target.participant_id, "DECLINED", input.at, tx);
  await deps.outbox.enqueue(tx, {
    // PER-ATTEMPT key (a fresh id): a fixed `${pid}:reject` made a re-reject
    // after a re-request cycle a silent outbox no-op.
    op: "join-request.reject",
    idempotency_key: `${target.participant_id}:reject:${generateUUID()}`,
    conversation_id: input.conversationId,
    payload: {
      conversation_id: input.conversationId,
      participant_id: target.participant_id,
      // The server keys its UPDATE on (conversation_id, requester_user_id),
      // NOT participant_id (which diverges across devices). Send the
      // requester's user_id explicitly.
      requester_user_id: input.requesterUserId,
      rejected_at: input.at,
    },
  });
  return true;
}
