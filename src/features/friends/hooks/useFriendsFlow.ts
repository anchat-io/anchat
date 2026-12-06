/**
 * useFriendsFlow Hook
 * Manages friends list logic (1-on-1 conversations only)
 * Refactored from anchat-ios FriendsTab
 */

import { useCallback } from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useChatListFlow } from "@/features/chats/hooks/useChatListFlow";
import type { ConversationSummary } from "@/presentation/hooks/useSummaries";

interface UseFriendsFlowOptions {
  userId?: string;
}

export function useFriendsFlow({ userId }: UseFriendsFlowOptions) {
  const router = useGuardedRouter();
  const chatFlow = useChatListFlow({
    userId,
    showGroupChats: false,
  });

  const handleFriendPress = useCallback(
    (item: ConversationSummary) => {
      if (item.otherUser?.user_id) {
        router.push(`/profile/${item.otherUser.user_id}`);
      } else {
        console.warn("[useFriendsFlow] No otherUser found in conversation");
      }
    },
    [router],
  );

  return {
    ...chatFlow,
    handleFriendPress,
    filteredSummaries: chatFlow.directConversations,
    searchQuery: chatFlow.searchQuery,
    setSearchQuery: chatFlow.setSearchQuery,
  };
}
