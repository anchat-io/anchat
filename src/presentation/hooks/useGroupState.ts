/**
 * The group's safety indicator — who is in this group, attested by the members.
 *
 * Reads the chain, verifies it against account keys this device pinned, and
 * renders the head as digits two members can read to each other. A pairwise
 * safety number cannot answer this question: nothing about any PAIR is wrong
 * when a gateway injects a member of its own.
 *
 * IT NEVER WRITES. A group's genesis names its creator alone, as the owner, and
 * rides inside the group's creation (`createGroup`); an empty chain is shown as
 * unwritten. It used to write a genesis naming every member it found on an empty
 * chain: under signed roles that would let any member crown itself, and the
 * server refuses a published genesis for the same reason.
 */

import { useCallback, useEffect, useState } from "react";

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "./useInfraReactivity";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { getSelfAccountPublicKey } from "@/data/crypto/v2/selfAccountIdentity";
import { groupStateIndicator } from "@/data/crypto/v2/safetyNumber";
import { groupStateTopic } from "@/data/crypto/v2/groupState";
import {
  isDeviceOnlyConversation,
  freshReader,
} from "@/infrastructure/sync/deviceOnlyConversation";
import { readPrivateGroupState } from "@/core/use-cases/groupState/readPrivateGroupState";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { chainVanishProofHolds } from "@/core/use-cases/groups/vanishProof";
import { unattestedMembers } from "@/core/use-cases/groupState/unattestedMembers";
import { reconcileConversationParticipants } from "@/infrastructure/sync/reconcileConversations";

export type GroupStateStatus =
  | "loading"
  /** The chain verified. `digits` is what two members compare. */
  | "verified"
  /** No genesis link held: the chain is written only with the group's creation. */
  | "unwritten"
  /** A member's account key is not pinned here, so the chain cannot be checked. */
  | "unknown-member"
  /** The chain served does not hold together, or a link is not what its author signed. */
  | "broken"
  /**
   * The chain verifies, but the server lists people it does not authorise.
   * This is the finding the chain exists to produce.
   */
  | "unattested-members"
  | "error";

interface GroupStateView {
  status: GroupStateStatus;
  /** Twelve groups of five digits, or null when there is nothing verified to show. */
  digits: string | null;
  memberCount: number;
  /**
   * User ids the server puts in this group that no member has signed for.
   *
   * The whole point of the automatic check: a gateway that inserts a member
   * leaves it here, because it cannot produce a signature from an account whose
   * key it does not hold. Empty in the ordinary case.
   */
  unattested: string[];
  refresh: () => Promise<void>;
}

export function useGroupState(conversationId: string | undefined): GroupStateView {
  const [status, setStatus] = useState<GroupStateStatus>("loading");
  const [digits, setDigits] = useState<string | null>(null);
  const [memberCount, setMemberCount] = useState(0);
  const [unattested, setUnattested] = useState<string[]>([]);

  const load = useCallback(async () => {
    if (!conversationId) {
      setStatus("error");
      return;
    }
    try {
      // A private group's head is its log's, on this device: the server holds no membership
      // and answers "caller is not a participant". Read locally, never ask it.
      const local = getLocalFirstInfra();
      if (await isDeviceOnlyConversation(freshReader(local.db), conversationId)) {
        const view = await readPrivateGroupState(conversationId, {
          db: local.db,
          store: local.groupLogStore,
        });
        setStatus(view.status);
        setDigits(view.digits);
        setMemberCount(view.memberCount);
        setUnattested([]);
        return;
      }
      const { userId, rootId } = authStore.getState();
      if (!userId || !rootId) return;
      const selfAccountPublicKey = await getSelfAccountPublicKey(rootId);
      if (!selfAccountPublicKey) {
        setStatus("error");
        return;
      }
      const infra = getLocalFirstInfra();
      const read = () =>
        refreshGroupState(
          { conversationId, selfUserId: userId, selfAccountPublicKey },
          {
            db: infra.db,
            groupState: infra.groupStateRepo,
            vanishProofHolds: chainVanishProofHolds,
            peerTrust: infra.peerTrustRepo,
            rpc: infra.rpc,
          },
        );

      const { verdict, servedMembers } = await read();

      if (verdict.kind === "verified") {
        setDigits(groupStateIndicator(verdict.head).digits);
        setMemberCount(verdict.members.length);

        // THE AUTOMATIC CHECK, and the reason this is worth having without
        // anyone reading digits aloud. The chain says who the members
        // authorised; the server's members, read with it, say who it puts in the
        // room. Someone in the second and not the first was added by nobody. This
        // device's own list is a cache: what only it holds is converged, never
        // reported (`unattestedMembers`).
        const strangers = await unattestedMembers(
          conversationId,
          { chain: verdict.members.map(m => m.userId), served: servedMembers },
          {
            localActive: async () =>
              (
                await infra.db.getAllFresh<{ user_id: string }>(
                  `SELECT user_id FROM conversation_participants
                    WHERE conversation_id = ? AND acceptance_status = 'ACCEPTED' AND left_at IS NULL`,
                  [conversationId],
                )
              ).map(r => r.user_id),
            reconcile: () => reconcileConversationParticipants(infra, conversationId),
            refetch: async () => {
              const again = await read();
              return again.verdict.kind === "verified"
                ? {
                    chain: again.verdict.members.map(m => m.userId),
                    served: again.servedMembers,
                  }
                : null;
            },
          },
        );
        setUnattested(strangers);
        setStatus(strangers.length > 0 ? "unattested-members" : "verified");
        return;
      }
      setDigits(null);
      if (verdict.kind !== "empty") {
        // Broken or forged. Loud, because this is the finding the whole
        // section exists to produce.
        logger.warn("groupState.chain_rejected", { conversationId, verdict: verdict.kind });
        setStatus("broken");
        return;
      }
      // Empty: shown as it is. Only the creation writes a genesis.
      // MUTATION: a genesis written here — a member crowns itself on an empty chain.
      setMemberCount((await infra.participantRepo.listActive(conversationId)).length);
      setStatus("unwritten");
    } catch (err) {
      // Surfaced, not swallowed. "Could not read the chain" and "this group's
      // membership is not what you think" must never look the same.
      logger.warn("groupState.load_failed", {
        conversationId,
        error: err instanceof Error ? err.message : String(err),
      });
      setStatus("error");
    }
  }, [conversationId]);

  const liveInfra = useInfra();
  useEffect(() => {
    void load();
    if (!conversationId || !liveInfra) return;
    return liveInfra.emitter.on(groupStateTopic(conversationId), () => void load());
  }, [conversationId, load, liveInfra]);

  return { status, digits, memberCount, unattested, refresh: load };
}
