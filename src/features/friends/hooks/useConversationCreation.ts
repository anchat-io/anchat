/**
 * useConversationCreation Hook
 * Manage conversation/group creation logic
 * Extracted from FriendsScreen.tsx
 */

import { useState, useCallback } from "react";
import { showAlert } from "@/shared/alert";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import type { User } from "@/db/types";
import { useConversationsContext } from "@/contexts/ConversationsContext";

interface UseConversationCreationReturn {
  isCreatingConversation: boolean;
  /** Users selected for group creation (when modal is needed) */
  pendingGroupUsers: User[];
  /** Clear pending group users (call when modal closes) */
  clearPendingGroupUsers: () => void;
  handleSelectUsers: (selectedUsers: User[]) => Promise<void>;
}

/**
 * How the chat (or the compose screen) is opened. `push` from a tab, where back
 * returns to it; `replace` from a screen that only exists to choose the person
 * (Add friend → Search), so back does not return to the search.
 */
export type ConversationNavigation = "push" | "replace";

export function useConversationCreation(
  userId: string | null,
  _createConversation: (config: any) => Promise<any>,
  refreshConversations: () => Promise<void>,
  navigation: ConversationNavigation = "push",
): UseConversationCreationReturn {
  const router = useGuardedRouter();
  const [isCreatingConversation, setIsCreatingConversation] = useState(false);
  const [pendingGroupUsers, setPendingGroupUsers] = useState<User[]>([]);

  // Single source of truth for "active DM between A and B". The previous
  // local copy of `findDirectConversation` filtered by `cp.left_at IS NULL`
  // but not `c.deleted_at IS NULL`, while the shared one did the opposite —
  // so the same user pair could resolve to different conversations depending
  // on which hook ran. Using the shared one keeps Add-Friend → Start Chat
  // and ComposeScreen aligned.
  const { findDirectConversation } = useConversationsContext();

  /**
   * Clear pending group users (called when CreateGroupModal closes)
   */
  const clearPendingGroupUsers = useCallback(() => {
    setPendingGroupUsers([]);
    setIsCreatingConversation(false);
  }, []);

  const handleSelectUsers = useCallback(
    async (selectedUsers: User[]) => {
      if (!userId || selectedUsers.length === 0 || isCreatingConversation) {
        console.log("[useConversationCreation] Already creating or invalid state, skipping");
        return;
      }

      setIsCreatingConversation(true);

      try {
        if (selectedUsers.length === 1) {
          // Single user - check if conversation already exists
          const selectedUser = selectedUsers[0];
          const existing = await findDirectConversation(userId, selectedUser.user_id!);

          if (existing?.conversation_id) {
            // Direct conversation already exists - go to chat
            await refreshConversations();
            router[navigation](`/chat/${existing.conversation_id}`);
            setIsCreatingConversation(false);
            return;
          }

          // No existing conversation - navigate to compose screen
          // The conversation will be created when the first message is sent
          // A stranger found by a pair code is told so on the request screen: the
          // code says nothing about their name (found_by lives in memory only).
          router[navigation](
            selectedUser.found_by === "code"
              ? `/compose/${selectedUser.user_id}?via=code`
              : `/compose/${selectedUser.user_id}`,
          );
        } else {
          // Multiple users - show CreateGroupModal instead of Alert.prompt
          // Store users and let the parent component show the modal
          setPendingGroupUsers(selectedUsers);
          // Keep isCreatingConversation false so the UserSearchModal closes
          setIsCreatingConversation(false);
          return;
        }
      } catch (error) {
        console.error("[useConversationCreation] Error creating conversation:", error);
        showAlert("Error", "Failed to create conversation. Please try again.");
        setIsCreatingConversation(false);
      } finally {
        // Only set false if we didn't enter the prompt path or navigate away
        if (selectedUsers.length === 1) {
          setIsCreatingConversation(false);
        }
      }
    },
    [
      userId,
      isCreatingConversation,
      refreshConversations,
      router,
      navigation,
      findDirectConversation,
    ],
  );

  return {
    isCreatingConversation,
    pendingGroupUsers,
    clearPendingGroupUsers,
    handleSelectUsers,
  };
}
