/**
 * useGroupScreenshotBlock — read & write the group-level screenshot
 * protection flag.
 *
 * Owner/admin-managed. When ON, every member's device blocks screenshots
 * while the group chat is open. The flag lives on the `conversations` row and
 * is replicated like any other group setting.
 *
 * Persists via `useConversation`'s generic `updateConversation` — that path
 * already enforces tier soft-locks (canManageGroup) and self-heals migrations.
 *
 * The role check (OWNER / ADMIN) lives in `canManage` so callers can hide /
 * disable the toggle UI and we hard-guard the write.
 */

import { useCallback, useMemo } from "react";
import { useConversation } from "@/presentation/hooks/useConversation";
import { useAuthUser } from "@/shared/hooks/useAuthUser";

interface UseGroupScreenshotBlockReturn {
  enabled: boolean;
  canManage: boolean;
  loading: boolean;
  setEnabled: (next: boolean) => Promise<void>;
}

export function useGroupScreenshotBlock(
  conversationId: string | undefined,
): UseGroupScreenshotBlockReturn {
  const { userId } = useAuthUser();
  const { conversation, participantRoles, loading, updateConversation } = useConversation({
    conversationId: conversationId ?? "",
    userId: userId ?? "",
    enableRealtime: true,
  });

  const enabled = useMemo(
    () => Number(conversation?.screenshot_block_enabled ?? 0) === 1,
    [conversation?.screenshot_block_enabled],
  );

  const canManage = useMemo(() => {
    if (!conversation || conversation.conversation_type !== "GROUP") return false;
    if (!userId) return false;
    if (conversation.created_by === userId) return true;
    const role = participantRoles.get(userId);
    return role === "OWNER" || role === "ADMIN";
  }, [conversation, participantRoles, userId]);

  const setEnabled = useCallback(
    async (next: boolean) => {
      if (!conversationId || !canManage) return;
      await updateConversation({ screenshot_block_enabled: next ? 1 : 0 });
    },
    [conversationId, canManage, updateConversation],
  );

  return { enabled, canManage, loading, setEnabled };
}
