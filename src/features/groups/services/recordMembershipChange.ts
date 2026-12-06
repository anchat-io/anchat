/**
 * Sign an admin's REMOVAL of a member onto the group's chain.
 *
 * Admissions do not come here any more: an invitation or an approved request
 * carries its own link, signed by the outbox as it is sent and written by the
 * server in the admission's transaction (admissionSigning). A
 * removal still goes as its own publish, and that is enough for it: if this
 * one attempt cannot sign, every member who stays owes the link that drops the
 * removed member (`participant.removed` → drainGroupDepartures), so a removal
 * is never left unattested for good. Those members are the owner and the
 * admins: a plain member's device signs nobody out, and the removal of an admin
 * is the owner's alone to close.
 *
 * FAILING TO SIGN IS NOT FAILING TO REMOVE. The removal is already enqueued
 * and will land. The one thing that must never happen is the reverse: silently
 * attesting a membership this device did not verify.
 */

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  isDeviceOnlyConversation,
  freshReader,
} from "@/infrastructure/sync/deviceOnlyConversation";
import { logger } from "@/infrastructure/logger";
import { extendAsThisAccount } from "@/infrastructure/crypto/groupStateSigning";
import { chainVanishProofHolds } from "@/core/use-cases/groups/vanishProof";

export async function recordMembershipChange(
  conversationId: string,
  change: { remove: readonly string[] },
  /**
   * The outbox row of the removal this change records. The link waits for it:
   * sent first, it could reach the server before the removal does.
   */
  membershipOpOutboxId: string | null,
): Promise<void> {
  try {
    const infra = getLocalFirstInfra();
    // A private group's removal is its own `remove` link (removePrivateMember):
    // the chain is local and the server holds no chain to extend, so there is nothing to
    // record (`membership_record_failed`).
    if (await isDeviceOnlyConversation(freshReader(infra.db), conversationId)) return;
    const result = await extendAsThisAccount(
      conversationId,
      change,
      "publish",
      {
        db: infra.db,
        groupState: infra.groupStateRepo,
        vanishProofHolds: chainVanishProofHolds,
        peerTrust: infra.peerTrustRepo,
        sessions: infra.ratchetSessionRepo,
        revokedIds: infra.rosterRevokedIdRepo,
        outbox: infra.outboxRepo,
        clock: infra.serverClock,
        rpc: infra.rpc,
      },
      { publish: { parentOutboxId: membershipOpOutboxId } },
    );
    if (!result) return;
    logger.info("groupState.membership_recorded", { conversationId, result: result.kind });
    // We just wrote a link we do not hold. The next send must bind to the head
    // that includes it — otherwise the member we just removed is still sent to.
    //
    // NOT stored here when the server accepts it: the chain is the one object every member must see the same,
    // and a device holding a link the gateway acknowledged but never served
    // would bind keys to a history nobody else has. It is learned back from
    // the server, like every other link.
    if (result.kind === "extended") infra.groupCrypto.markChainStale(conversationId);
  } catch (err) {
    // Reported, never swallowed — and paid later by the members who stay
    // (drainGroupDepartures).
    logger.warn("groupState.membership_record_failed", {
      conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
