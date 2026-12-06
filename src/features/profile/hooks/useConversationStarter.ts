/**
 * useConversationStarter Hook
 * Manages conversation creation and navigation
 * Extracted from UserProfileScreen.tsx and FriendsScreen.tsx
 *
 * Updated: Now navigates to /compose for new conversations
 * Conversation is created only when the first message is sent
 */

import { useCallback, useState } from "react";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import type { User } from "@/db/types";

interface UseConversationStarterReturn {
  handleStartChat: () => Promise<void>;
  isStarting: boolean;
}

export function useConversationStarter(
  userId: string | null,
  user: User | null,
  findDirectConversation: (userId: string, otherId: string) => Promise<any>,
  // createConversation is kept for backward compatibility but no longer used here
  _createConversation?: (config: any) => Promise<any>,
  // fromConversation: the conversation ID we navigated from (if any)
  fromConversation?: string,
): UseConversationStarterReturn {
  const router = useGuardedRouter();
  const [isStarting, setIsStarting] = useState(false);

  const handleStartChat = useCallback(async () => {
    if (!userId || !user?.user_id || isStarting) return;

    setIsStarting(true);
    try {
      // First, check if a direct conversation already exists
      const existingConversation = await findDirectConversation(userId, user.user_id);

      if (existingConversation?.conversation_id) {
        // Navigate to existing conversation
        if (existingConversation.conversation_id === fromConversation) {
          // We came from this same DM - just go back to avoid duplicates
          router.back();
        } else {
          // We came from a different conversation (e.g., group) - replace profile with chat
          router.replace(`/chat/${existingConversation.conversation_id}`);
        }
        return;
      }

      // No existing conversation - navigate to compose screen
      // The conversation will be created when the first message is sent
      router.push(`/compose/${user.user_id}`);
    } catch (error) {
      console.error("[useConversationStarter] Error starting chat:", error);
      // Even if check fails, try to navigate to compose
      if (user?.user_id) {
        router.push(`/compose/${user.user_id}`);
      }
    } finally {
      setIsStarting(false);
    }
  }, [userId, user, findDirectConversation, router, isStarting, fromConversation]);

  return {
    handleStartChat,
    isStarting,
  };
}
