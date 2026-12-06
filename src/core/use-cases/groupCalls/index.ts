/**
 * Group call use cases (anonymous seats).
 *
 * A group call's seat ops are no outbox writes any more: they run on a call-cap
 * socket (`GroupCallSeats`), never on the account's own, and the outbox sends on
 * the account's own socket alone. What stays here is the history's: a group call
 * is a row of THIS device's own history, and deleting it is local.
 */

import type { Tx } from "@/infrastructure/db";
import type { GroupCallRepository } from "@/data/repositories/GroupCallRepository";

/**
 * Delete a group call from this device's history (the call history is local,
 * there is no other copy and nothing is sent). False when this
 * account holds no row of `callId`: not a group call of its history, the
 * caller's to answer otherwise.
 */
export async function hideGroupCall(
  input: { userId: string; callId: string },
  deps: {
    db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
    groupCallRepo: Pick<GroupCallRepository, "holdsParty" | "deleteLocal">;
  },
): Promise<boolean> {
  return deps.db.runInTransaction(async tx => {
    if (!(await deps.groupCallRepo.holdsParty(input.callId, input.userId, tx))) return false;
    await deps.groupCallRepo.deleteLocal(input.callId, tx);
    return true;
  });
}
