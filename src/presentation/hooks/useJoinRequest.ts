/**
 * useJoinRequest — local-first wrapper.
 * Self-service join requests for public groups. Inserts a PENDING participant
 * row (acceptance_status=PENDING, requested_by=self) and enqueues a
 * `join-request.create` outbox row for the server to broadcast/notify admins.
 */

import { useCallback, useMemo, useState } from "react";
import { canJoinByTiers, subscriptionService, type Tier } from "@/features/subscription";
import { generateUUID } from "@/shared/uuid";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { logger } from "@/infrastructure/logger";
import { withdrawJoinRequestWithin } from "@/core/use-cases/groups/withdrawJoinRequest";
import { writeJoinRequest } from "@/core/use-cases/groups/writeJoinRequest";
import { setUpProfileFirst } from "@/presentation/prompts/setUpProfileFirst";

type JoinRequestState = "idle" | "submitting" | "pending" | "approved" | "rejected" | "error";

/**
 * Loose shape of a discovered public group (from discovery.search-groups /
 * group-preview). Used as a fallback when the conversation is not yet in the
 * local DB (you are not a member, so a browse never persisted it).
 */
type DiscoveredGroup = {
  conversation_id?: string;
  conversation_type?: string;
  is_public?: number | boolean;
  join_allowed_tiers?: string | null;
  [key: string]: unknown;
};

interface UseJoinRequestReturn {
  state: JoinRequestState;
  error: Error | null;
  requestToJoinGroup: (
    conversationId: string,
    fallbackConversation?: DiscoveredGroup,
  ) => Promise<void>;
  /** Withdraw my own still-pending join request. */
  cancelRequestToJoin: (conversationId: string) => Promise<void>;
  checkExistingMembership: (conversationId: string) => Promise<{
    isMember: boolean;
    status: "ACTIVE" | "PENDING" | "DECLINED" | "NONE";
  }>;
}

const nowIso = () => new Date().toISOString();

export function useJoinRequest(userId: string): UseJoinRequestReturn {
  const [state, setState] = useState<JoinRequestState>("idle");
  const [error, setError] = useState<Error | null>(null);

  const checkExistingMembership = useCallback(
    async (conversationId: string) => {
      const infra = getLocalFirstInfra();
      const row = await infra.participantRepo.find(conversationId, userId);
      if (!row) return { isMember: false, status: "NONE" as const };
      if (row.left_at) return { isMember: false, status: "DECLINED" as const };
      if (row.acceptance_status === "PENDING") {
        return { isMember: false, status: "PENDING" as const };
      }
      if (row.acceptance_status === "DECLINED") {
        return { isMember: false, status: "DECLINED" as const };
      }
      return { isMember: true, status: "ACTIVE" as const };
    },
    [userId],
  );

  const requestToJoinGroup = useCallback(
    async (conversationId: string, fallbackConversation?: DiscoveredGroup) => {
      try {
        setError(null);
        setState("submitting");
        const infra = getLocalFirstInfra();
        // No name: the admins would read nobody. Asked first; nothing is sent.
        // MUTATION: not asked — a nameless account's request reaches the admins as nobody.
        if (!(await setUpProfileFirst(infra.db, userId, "join"))) {
          setState("idle");
          return;
        }

        // 1. Validate group is public. The conversation may NOT be in the local
        // DB yet — public groups are discovered via a remote search and are not
        // persisted on browse, so a non-member has no local row. Fall back to
        // the discovery-provided conversation; it is upserted locally inside the
        // transaction below so the pending group has a row to render against.
        const localRow = await infra.conversationRepo.findById(conversationId);
        const conversation = localRow ?? fallbackConversation ?? null;
        if (!conversation) {
          throw new Error("Group not found");
        }
        const isPublicValue = Number((conversation as any).is_public);
        if (isPublicValue !== 1) {
          throw new Error("This group is not accepting join requests");
        }

        // Tier-allowlist pre-check. A UX shortcut, NOT the security boundary:
        // join-request-create enforces the same rule (TIER_GATE), and
        // useOutboxFailureHandler withdraws the local request when it refuses.
        //
        // The policy comes from the freshest server read the caller holds. A local
        // row can be a stale cache — one written from the old preview payload,
        // which never carried the field, holds "" (open) — so it only decides when
        // the caller passed nothing newer.
        //
        // It blocks only when both the policy and the tier are KNOWN and disagree.
        // An unknown either way is not a decision the client can make: it is not
        // guessed as open or closed, and a failed tier read is logged rather than
        // swallowed. The server gate decides.
        const freshPolicy = fallbackConversation?.join_allowed_tiers;
        const allowed =
          typeof freshPolicy === "string" ? freshPolicy : localRow?.join_allowed_tiers;
        let myTier: Tier | null = null;
        try {
          myTier = (await subscriptionService.resolveTier(userId)).tier;
        } catch (tierErr) {
          logger.warn("join_request.tier_precheck_unavailable", {
            conversationId,
            error: String(tierErr),
          });
        }
        if (myTier && typeof allowed === "string" && !canJoinByTiers(allowed, myTier)) {
          const err = new Error(
            "This group doesn't accept join requests from your tier",
          ) as Error & { code?: string };
          err.code = "TIER_GATE_JOIN";
          throw err;
        }

        // 2. Check existing membership
        const existing = await checkExistingMembership(conversationId);
        if (existing.status === "ACTIVE") {
          setState("approved");
          throw new Error("You are already a member of this group");
        }
        if (existing.status === "PENDING") {
          setState("pending");
          throw new Error("Your request is already pending approval");
        }

        // 3. Insert/update participant row + enqueue outbox
        const ts = nowIso();
        const existingRow = await infra.participantRepo.find(conversationId, userId);
        const participantId = existingRow?.participant_id ?? generateUUID();

        await infra.db.runInTransaction(async tx => {
          await writeJoinRequest(
            infra,
            {
              conversationId,
              userId,
              participantId,
              requestedAt: ts,
              heldLocally: !!localRow,
              discovered: fallbackConversation ?? null,
            },
            tx,
          );
          // The Requests screen lists the request under Sent: it re-reads on this.
          tx.emit("conversations_changed", { conversationId });
        });

        setState("pending");
      } catch (err) {
        setError(err as Error);
        setState("error");
        throw err;
      }
    },
    [userId, checkExistingMembership],
  );

  const cancelRequestToJoin = useCallback(
    async (conversationId: string) => {
      const infra = getLocalFirstInfra();
      const ts = nowIso();
      // Withdraw my own pending request: set left_at locally + ship a
      // participant.remove (self) so the server drops me from the pending
      // set. The owner's incomingJoinRequests filters `left_at IS NULL`, so
      // the request leaves their inbox; my own row becomes re-requestable
      // (insertLocal ON CONFLICT clears left_at on the next request).
      await infra.db.runInTransaction(tx =>
        withdrawJoinRequestWithin(
          tx,
          { conversationId, userId, at: ts },
          { participantRepo: infra.participantRepo, outbox: infra.outboxRepo },
        ),
      );
      setState("idle");
    },
    [userId],
  );

  return useMemo(
    () => ({
      state,
      error,
      requestToJoinGroup,
      cancelRequestToJoin,
      checkExistingMembership,
    }),
    [state, error, requestToJoinGroup, cancelRequestToJoin, checkExistingMembership],
  );
}
