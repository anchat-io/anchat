/**
 * The hand-over to this device has landed: recorded, so its notice never shows again. Asked by the notice when it reads `complete`; the facts are read again in the
 * transaction that records it, so a fact that moved since the read decides, not the read.
 */
import type { Tx } from "@/infrastructure/db";
import type { OwnHandoverRepository } from "@/data/repositories/OwnHandoverRepository";
import { ownHandoverState } from "@/shared/ownHandoverState";

export interface CompleteOwnHandoverDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  handover: Pick<OwnHandoverRepository, "facts" | "markComplete">;
  nowMs: () => number;
}

/** True when this call recorded the completion. */
export async function completeOwnHandover(
  userId: string,
  deps: CompleteOwnHandoverDeps,
): Promise<boolean> {
  return deps.db.runInTransaction(async tx => {
    const facts = await deps.handover.facts(userId, tx);
    // MUTATION: recorded without reading the facts again — the notice closes for good on a read
    // that no longer holds (or never did).
    if (ownHandoverState(facts).kind !== "complete") return false;
    return deps.handover.markComplete(userId, deps.nowMs(), tx);
  });
}
