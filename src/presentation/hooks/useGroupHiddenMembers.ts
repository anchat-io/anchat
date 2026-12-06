/**
 * useGroupHiddenMembers — read & write the group-level "hide member list" flag.
 *
 * Owner/admin-managed. When ON, non-admin/owner members do not see the member
 * list in group info (the chat header still shows the member COUNT). The flag
 * lives on the `conversations` row and replicates like any other group setting —
 * this is the exact same shape as useGroupScreenshotBlock.
 *
 * Persists via `useConversation`'s generic `updateConversation`, which enqueues
 * a `conversation.update` op (server admin-gated) and self-heals migrations.
 *
 * The role check (OWNER / ADMIN) lives in `canManage` so callers can hide /
 * disable the toggle UI, and the server hard-guards the write.
 */

import { useCallback, useMemo } from "react";
import { useConversation } from "@/presentation/hooks/useConversation";
import { useAuthUser } from "@/shared/hooks/useAuthUser";

interface UseGroupHiddenMembersReturn {
  /** True when the member list is hidden from non-admins. */
  hidden: boolean;
  canManage: boolean;
  loading: boolean;
  setHidden: (next: boolean) => Promise<void>;
}

export function useGroupHiddenMembers(
  conversationId: string | undefined,
): UseGroupHiddenMembersReturn {
  const { userId } = useAuthUser();
  const { conversation, participantRoles, loading, updateConversation } = useConversation({
    conversationId: conversationId ?? "",
    userId: userId ?? "",
    enableRealtime: true,
  });

  const hidden = useMemo(
    () => Number(conversation?.member_list_hidden ?? 0) === 1,
    [conversation?.member_list_hidden],
  );

  const canManage = useMemo(() => {
    if (!conversation || conversation.conversation_type !== "GROUP") return false;
    if (!userId) return false;
    if (conversation.created_by === userId) return true;
    const role = participantRoles.get(userId);
    return role === "OWNER" || role === "ADMIN";
  }, [conversation, participantRoles, userId]);

  const setHidden = useCallback(
    async (next: boolean) => {
      if (!conversationId || !canManage) return;
      await updateConversation({ member_list_hidden: next ? 1 : 0 });
    },
    [conversationId, canManage, updateConversation],
  );

  return { hidden, canManage, loading, setHidden };
}
