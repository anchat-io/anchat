/**
 * KeyReconcileQueue — collects conversation IDs whose group-key shares need a
 * reconcile pass (grant missing member shares).
 *
 * WHY. Apply handlers must be a PURE fold: translate a server event
 * into local-DB rows, nothing else. The old code fired `group-key.distribute`
 * directly from `applyParticipantsAdded` / `applyMessageRequestAccepted` via a
 * detached `void Promise.resolve().then(grant)`. That ran DURING replay, on
 * point-in-time committed state — so on a re-import the historical
 * `participants.added` of a group the user LATER LEFT triggered a grant while
 * the later `participant.removed-self` (different topic: user/<self>/feed vs the
 * conversation topic) had not yet applied. Self still looked like an active
 * key-holder → the server rejected with AUTH_FORBIDDEN "not a participant", and
 * because the per-member idempotency_key varies, every replayed subset minted a
 * fresh failing outbox row → the storm.
 *
 * The fix separates the side-effect from the fold. Apply handlers only RECORD
 * intent here (pure, synchronous, no I/O). The SyncEngine DRAINS the queue after
 * a sync batch has SETTLED (the whole fullSync loop completed / a live wake
 * committed), so the reconcile reads FINAL membership — every leave has landed —
 * and the self-participant guard in `grantSharesToMembersIfKeyHolder` is then
 * authoritative. Live joins still get their share: a live
 * `participants.added` enqueues here and drains right after that wake, with self
 * genuinely active.
 *
 * Not a divergent store: it holds only conversation IDs (a to-do set), never
 * data read as truth. Drained-and-cleared each pass; idempotent if a convId is
 * enqueued twice (Set semantics) or reconciled again later (grants are ON
 * CONFLICT server-side + skip members who already hold a share).
 */
export class KeyReconcileQueue {
  private readonly pending = new Set<string>();

  /** Record intent to reconcile a conversation's key shares. Pure, no I/O. */
  enqueue(conversationId: string): void {
    if (conversationId) this.pending.add(conversationId);
  }

  /** Return every queued conversation ID and clear the queue. */
  drain(): string[] {
    const ids = Array.from(this.pending);
    this.pending.clear();
    return ids;
  }

  get size(): number {
    return this.pending.size;
  }
}
