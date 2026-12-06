/**
 * The "Make Admin" button's state for one member (see `memberAdminGate.ts`): a public group's
 * member by the subscription the server vouches for, a private group's member by the tier
 * certificate the chain's own rule reads. Optimistic while the answer is on its way (the use
 * case and the chain still refuse a wrong promotion), as the modal always was.
 */
import { useEffect, useState } from "react";
import { canBeGroupAdmin, useSubscription } from "@/features/subscription";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { freshReader } from "@/infrastructure/sync/deviceOnlyConversation";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { groupFlowsIfWired } from "@/core/use-cases/groups/groupFlowsRuntime";
import { logger } from "@/infrastructure/logger";
import {
  ADMIN_NEEDS_PAID_HINT,
  ADMIN_OPEN,
  privateAdminButtonState,
  provenTierOfMember,
  type AdminButtonState,
} from "../memberAdminGate";

export function useMemberAdminGate(
  conversationId: string | undefined,
  memberUserId: string | undefined,
): AdminButtonState {
  const infra = useInfra();
  const { tier, loading } = useSubscription(memberUserId);
  const [privateState, setPrivateState] = useState<AdminButtonState | null>(null);
  // Which kind of group this is, until read: unknown draws the open button, never a guess.
  const [kind, setKind] = useState<"unknown" | "public" | "private">("unknown");

  useEffect(() => {
    setPrivateState(null);
    setKind("unknown");
    if (!infra || !conversationId || !memberUserId) return;
    let live = true;
    void (async () => {
      const isPrivate = await isPrivateGroupIn(freshReader(infra.db), conversationId);
      if (!live) return;
      setKind(isPrivate ? "private" : "public");
      if (!isPrivate) return;
      const rt = groupFlowsIfWired();
      if (!rt) return;
      const proven = await provenTierOfMember(rt, conversationId, memberUserId, Date.now());
      if (live) setPrivateState(privateAdminButtonState(proven));
    })().catch(err => logger.error("member_admin_gate.read_failed", err));
    return () => {
      live = false;
    };
  }, [infra, conversationId, memberUserId]);

  if (kind === "unknown") return ADMIN_OPEN;
  if (kind === "private") return privateState ?? ADMIN_OPEN;
  const blocked = !loading && !canBeGroupAdmin(tier);
  return blocked ? { blocked, hint: ADMIN_NEEDS_PAID_HINT } : ADMIN_OPEN;
}
