/**
 * useGroupMembers — REWRITTEN to use the local-first infra.
 */

import type { User } from "@/db/types";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  addGroupMembers as addGroupMembersUseCase,
  changeMemberRole as changeMemberRoleUseCase,
  removeMember as removeMemberUseCase,
} from "@/core/use-cases/groups";
import {
  assertGroupHasRoomFor,
  assertPrivateAdminAllowed,
} from "@/core/use-cases/groups/memberCap";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { groupFlowsOf } from "@/core/use-cases/groups/groupFlowsRuntime";
import { provenTierOfMember } from "@/features/profile/memberAdminGate";
import { DomainError } from "@/core/use-cases/messages";
import { canBeGroupAdmin } from "@/features/subscription";
import { subscriptionService } from "@/features/subscription/services/SubscriptionService";
import { recordMembershipChange } from "@/features/groups/services/recordMembershipChange";

interface UseGroupMembersOptions {
  conversationId: string;
  currentUserId: string;
}

interface UseGroupMembersReturn {
  participantRoles: Map<string, "OWNER" | "ADMIN" | "MEMBER">;
  loading: boolean;
  error: Error | null;
  addMembers: (users: User[]) => Promise<number>;
  removeMember: (memberId: string) => Promise<void>;
  promoteToAdmin: (memberId: string) => Promise<void>;
  demoteToMember: (memberId: string) => Promise<void>;
  refreshRoles: () => Promise<void>;
}

export function useGroupMembers({
  conversationId,
  currentUserId,
}: UseGroupMembersOptions): UseGroupMembersReturn {
  const [participantRoles, setParticipantRoles] = useState<
    Map<string, "OWNER" | "ADMIN" | "MEMBER">
  >(new Map());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  useEffect(() => {
    if (!conversationId) return;
    let cancelled = false;
    let infra: ReturnType<typeof getLocalFirstInfra>;
    try {
      infra = getLocalFirstInfra();
    } catch {
      return;
    }
    const fetch = async () => {
      try {
        setLoading(true);
        const list = await infra.participantRepo.listActive(conversationId);
        if (cancelled) return;
        const map = new Map<string, "OWNER" | "ADMIN" | "MEMBER">();
        for (const p of list) map.set(p.user_id, p.role);
        setParticipantRoles(map);
      } catch (e) {
        if (!cancelled) setError(e as Error);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void fetch();
    const off = infra.emitter.on(`participants_changed:${conversationId}`, () => void fetch());
    return () => {
      cancelled = true;
      off();
    };
  }, [conversationId]);

  const addMembers = useCallback(
    async (users: User[]): Promise<number> => {
      const infra = getLocalFirstInfra();
      const userIdsToAdd = users.map(u => u.user_id!).filter((id): id is string => Boolean(id));
      // The cap follows the group CREATOR's plan (participant-add). What this
      // device already knows of it, no network: unknown skips the courtesy
      // check and leaves the server's.
      const conv = await infra.conversationRepo.findById(conversationId);
      const ownerTier = conv?.created_by
        ? subscriptionService.peekTier(conv.created_by)
        : undefined;
      await assertGroupHasRoomFor(
        { conversationId, userIds: userIdsToAdd, ownerTier: ownerTier ?? null },
        { participantRepo: infra.participantRepo },
      );
      const result = await addGroupMembersUseCase(
        {
          conversationId,
          adminUserId: currentUserId,
          userIdsToAdd,
        },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          roomRepo: infra.roomRepo,
          outbox: infra.outboxRepo,
        },
      );
      // The admission carries its own link, signed as the outbox sends
      // it (admissionSigning) — an addition nobody signed is exactly what an
      // injected member looks like.
      return result.added.length;
    },
    [conversationId, currentUserId],
  );

  const promoteToAdmin = useCallback(
    async (memberId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      // Admin role requires a paid tier (gates.ts canBeGroupAdmin). Resolve the
      // TARGET's tier and block BEFORE the use case writes the optimistic local
      // role — so we never create a FREE admin locally that the server would
      // reject (serverless/participant-promote re-checks authoritatively). The
      // UI also hides the affordance, so this fires only for a modified client
      // or a tier that downgraded since the modal opened.
      if (await isPrivateGroupIn(freshReader(infra.db), conversationId)) {
        // A private group's rule is the chain's T-ADMIN: the target's tier CERTIFICATE, none held
        // being refused like a Free one. The same read the modal's button makes.
        const rt = groupFlowsOf();
        assertPrivateAdminAllowed(
          await provenTierOfMember(rt, conversationId, memberId, Date.now()),
        );
      } else {
        // The server's word, or none: a member whose tier the server did not say
        // is UNKNOWN, not FREE. Unknown skips this courtesy
        // check; participant-promote decides authoritatively either way.
        const tier = await subscriptionService.resolveTierStrict(memberId);
        if (tier !== null && !canBeGroupAdmin(tier)) {
          throw new DomainError(
            "TIER_GATE_ADMIN_REQUIRES_PAID",
            "Only Premium or VIP members can be made an admin",
          );
        }
      }
      await changeMemberRoleUseCase(
        { conversationId, adminUserId: currentUserId, targetUserId: memberId, newRole: "ADMIN" },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          roomRepo: infra.roomRepo,
          outbox: infra.outboxRepo,
        },
      );
    },
    [conversationId, currentUserId],
  );

  const demoteToMember = useCallback(
    async (memberId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      await changeMemberRoleUseCase(
        { conversationId, adminUserId: currentUserId, targetUserId: memberId, newRole: "MEMBER" },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          roomRepo: infra.roomRepo,
          outbox: infra.outboxRepo,
        },
      );
    },
    [conversationId, currentUserId],
  );

  const removeMember = useCallback(
    async (memberId: string): Promise<void> => {
      const infra = getLocalFirstInfra();
      const { outboxId } = await removeMemberUseCase(
        { conversationId, adminUserId: currentUserId, targetUserId: memberId },
        {
          db: infra.db,
          conversationRepo: infra.conversationRepo,
          participantRepo: infra.participantRepo,
          roomRepo: infra.roomRepo,
          outbox: infra.outboxRepo,
        },
      );
      await recordMembershipChange(conversationId, { remove: [memberId] }, outboxId);
    },
    [conversationId, currentUserId],
  );

  // Leaving, and handing ownership over to leave, are not here: they are the
  // group exit flow's (features/groups/hooks/useGroupExitFlow), the one path
  // that signs the departure onto the group's chain. A second, unsigned path
  // here was how a departure left the group's keys unrotated.

  const refreshRoles = useCallback(async (): Promise<void> => {
    const infra = getLocalFirstInfra();
    infra.emitter.emit(`participants_changed:${conversationId}`);
  }, [conversationId]);

  return useMemo(
    () => ({
      participantRoles,
      loading,
      error,
      addMembers,
      removeMember,
      promoteToAdmin,
      demoteToMember,
      refreshRoles,
    }),
    [
      participantRoles,
      loading,
      error,
      addMembers,
      removeMember,
      promoteToAdmin,
      demoteToMember,
      refreshRoles,
    ],
  );
}
