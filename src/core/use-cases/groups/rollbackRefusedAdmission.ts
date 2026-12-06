/**
 * rollbackRefusedAdmission — compensation for a `participant.add` the server
 * refused for good because an invitee can't be added (USER_BLOCKED).
 *
 * addGroupMembers writes the invitees as PENDING members locally before the
 * server sees the admission. A refusal leaves the server with none of them, so
 * the rows this device wrote are taken back here — in one transaction — and
 * the admin is not left looking at invitations that exist nowhere else.
 *
 * Only rows this very admission wrote are removed: PENDING, invited by its
 * admin, at its `joined_at`, not left, and never acknowledged by the server
 * (`server_seq IS NULL`). A row the server already holds (a former member
 * invited again, an earlier invitation) is not this device's to delete; the
 * participants reconcile that follows puts the server's own state back, as it
 * does for every other refused participant op.
 *
 * Raw SQL, as the other compensations (rollbackFailedGroupConversation): the
 * guards ARE the undo.
 */

import type { LocalDb } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { admittedUserIds } from "@/core/use-cases/groupState/admissionSigning";
import { logger } from "@/infrastructure/logger";

/** The code the server refuses an invitation with when an invitee can't be added. */
export const USER_BLOCKED = "USER_BLOCKED";

/**
 * The code it refuses with when someone it names is banned from the group. Same undo as USER_BLOCKED — nobody was added — but told to the
 * admin by name, since a ban is the group's fact.
 */
export const USER_BANNED_FROM_GROUP = "USER_BANNED_FROM_GROUP";

interface RollbackRefusedAdmissionDeps {
  db: Pick<LocalDb, "runInTransaction">;
  outbox: Pick<OutboxRepository, "findById">;
}

/** How many local invitations were taken back. */
export async function rollbackRefusedAdmission(
  outboxId: string,
  deps: RollbackRefusedAdmissionDeps,
): Promise<number> {
  const row = await deps.outbox.findById(outboxId);
  if (!row || row.op !== "participant.add" || !row.conversation_id) return 0;
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  const admin = payload.admin_user_id;
  const joinedAt = payload.joined_at;
  if (typeof admin !== "string" || typeof joinedAt !== "string") {
    throw new Error("participant.add payload without admin_user_id / joined_at");
  }
  const conversationId = row.conversation_id;
  const invited = admittedUserIds("participant.add", payload);

  return deps.db.runInTransaction(async tx => {
    let removed = 0;
    for (const userId of invited) {
      const res = await tx.execute(
        `DELETE FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ?
            AND acceptance_status = 'PENDING' AND invited_by = ? AND joined_at = ?
            AND left_at IS NULL AND server_seq IS NULL`,
        [conversationId, userId, admin, joinedAt],
      );
      removed += res.rowsAffected;
    }
    if (removed > 0) {
      tx.emit(`participants_changed:${conversationId}`);
      tx.emit("conversations_changed", { conversationId });
    }
    logger.info("participant_add.rolled_back_refused", { conversationId, removed });
    return removed;
  });
}
