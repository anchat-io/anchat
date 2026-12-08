/**
 * rollbackRejectedJoinRequest — compensation for a join request the server
 * definitively refused (sibling of rollbackFailedGroupConversation).
 *
 * requestToJoinGroup writes a PENDING self-request row locally and turns the
 * button into "Cancel request" before the server sees it. When the server
 * refuses the request — TIER_GATE on a group that does not admit this tier, a
 * group that is gone or no longer public — nothing used to undo that row: the
 * button stayed on "Cancel request", the owner never saw a request, and the user
 * was told nothing. This withdraws exactly that still-pending self-request, the
 * same way the user's own cancel does.
 *
 * Withdraw = `left_at` (via markLeftLocal), NOT a delete: insertLocal's
 * ON CONFLICT clears left_at on the next request, so the group stays
 * re-requestable after an upgrade. Same axis as useJoinRequest.cancelRequestToJoin.
 *
 * Four guards, all necessary — it runs from a generic failure event, so it must
 * refuse anything that is not the phantom it exists to clear:
 *   - the row is PENDING (not an accepted membership),
 *   - it is a self-request (requested_by === me), not an invitation,
 *   - it has not already been withdrawn (left_at IS NULL),
 *   - no newer join-request.create for this group is still PENDING/INFLIGHT — a
 *     later attempt may yet be admitted (the tier could have changed), and
 *     withdrawing the row would contradict the request actually in flight.
 */

import type { LocalDb } from "@/infrastructure/db";
import type { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { logger } from "@/infrastructure/logger";

/** The op this compensates, named once so the dispatcher and the in-flight check agree. */
export const JOIN_REQUEST_CREATE_OP = "join-request.create";

/**
 * Refusals after which the server holds NO request: join-request-create returns
 * each of them before it writes anything. Only these may withdraw the local row.
 *
 * The failure event also fires when retries run out on a transient error, and
 * then the request may well be on the server with only the acks lost — the owner
 * can see it. Withdrawing it locally would hide a live request from the one
 * person who can cancel it, so that case is deliberately left alone.
 */
const DEFINITIVE_JOIN_REJECTIONS: ReadonlySet<string> = new Set([
  "TIER_GATE",
  "AUTH_FORBIDDEN",
  "NOT_FOUND",
  "VALIDATION_FAILED",
  // Never sent: the request waited behind the account's profile publish
  // (`ownPublishToFollow`), and that publish was refused for good, or is gone.
  "PARENT_FAILED",
  "PARENT_MISSING",
]);

/** Whether a failed join-request.create means the server recorded nothing. */
export function isDefinitiveJoinRejection(code: string): boolean {
  return DEFINITIVE_JOIN_REJECTIONS.has(code);
}

interface RollbackRejectedJoinRequestDeps {
  db: Pick<LocalDb, "runInTransaction">;
  participantRepo: ConversationParticipantRepository;
  now?: () => Date;
}

export async function rollbackRejectedJoinRequest(
  conversationId: string,
  userId: string,
  deps: RollbackRejectedJoinRequestDeps,
): Promise<boolean> {
  if (!conversationId || !userId) return false;

  return deps.db.runInTransaction(async tx => {
    const row = await tx.get<{
      acceptance_status: string | null;
      requested_by: string | null;
      left_at: string | null;
    }>(
      `SELECT acceptance_status, requested_by, left_at
         FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );

    if (
      !row ||
      row.acceptance_status !== "PENDING" ||
      row.requested_by !== userId ||
      row.left_at !== null
    ) {
      logger.info("join_request.rollback_skipped_not_pending_self_request", { conversationId });
      return false;
    }

    // A later attempt for the same group still on its way to the server must win
    // over the one that was refused — do not withdraw the row out from under it.
    const inflight = await tx.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM outbox
        WHERE op = ?
          AND conversation_id = ?
          AND user_id = ?
          AND status IN ('PENDING', 'INFLIGHT')`,
      [JOIN_REQUEST_CREATE_OP, conversationId, userId],
    );
    if ((inflight?.n ?? 0) > 0) {
      logger.info("join_request.rollback_skipped_newer_attempt_inflight", { conversationId });
      return false;
    }

    const ts = (deps.now?.() ?? new Date()).toISOString();
    await deps.participantRepo.markLeftLocal(conversationId, userId, ts, tx);
    logger.info("join_request.rolled_back_rejected", { conversationId });
    return true;
  });
}
