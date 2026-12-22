/**
 * useBlockUser Hook
 * Manages user blocking/unblocking with confirmation dialogs
 * Extracted from UserProfileScreen.tsx
 */

import { useCallback } from "react";
import { showAlert } from "@/shared/alert";
import { doorsNotReady, formatUserError, isDoorsNotReady } from "@/shared/errorMessages";
import type { UnblockResult } from "@/core/use-cases/blocks/blockPerson";
import { unblockText } from "@/presentation/utils/unblockText";

interface UseBlockUserReturn {
  handleBlockAction: () => void;
}

export function useBlockUser(
  userId: string | null,
  profileUserId: string,
  isCurrentUser: boolean,
  isBlocked: boolean,
  onBlockStatusChange: (blocked: boolean) => void,
  blockUser: (id: string) => Promise<void>,
  unblockUser: (id: string) => Promise<UnblockResult>,
  onBlockSuccess?: () => void,
  /** What the screen shows for them, for the unblock's text. */
  name = "them",
): UseBlockUserReturn {
  const handleBlockAction = useCallback(async () => {
    if (!userId || isCurrentUser) return;

    if (isBlocked) {
      // Unblock
      try {
        const result = await unblockUser(profileUserId);
        onBlockStatusChange(false);
        showAlert("Unblocked", unblockText(result, name));
      } catch (error) {
        console.error("[useBlockUser] Error unblocking user:", error);
        if (isDoorsNotReady(error)) showAlert("Try again", formatUserError(doorsNotReady));
        else showAlert("Error", "Failed to unblock user");
      }
    } else {
      // Block with confirmation
      showAlert("Block Friend", "Are you sure you want to block this friend?", [
        { text: "Cancel", style: "cancel" },
        {
          text: "Block",
          style: "destructive",
          onPress: async () => {
            try {
              await blockUser(profileUserId);
              onBlockStatusChange(true);
              showAlert("Success", "Friend has been blocked", [
                {
                  text: "OK",
                  onPress: () => onBlockSuccess?.(),
                },
              ]);
            } catch (error) {
              console.error("[useBlockUser] Error blocking user:", error);
              showAlert("Error", "Failed to block user");
            }
          },
        },
      ]);
    }
  }, [
    userId,
    profileUserId,
    isCurrentUser,
    isBlocked,
    blockUser,
    unblockUser,
    onBlockStatusChange,
    onBlockSuccess,
    name,
  ]);

  return {
    handleBlockAction,
  };
}
