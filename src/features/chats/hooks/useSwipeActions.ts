/**
 * useSwipeActions Hook
 * Provides handlers for swipe actions: Mute, Block, Delete
 */

import { useCallback } from "react";
import { showAlert } from "@/shared/alert";
import { useConversationsContext } from "@/contexts/ConversationsContext";
import { useBlockedUsers } from "@/presentation/hooks";
import { MUTE_DURATIONS, type MuteDuration } from "@/presentation/hooks/useConversationMute";
import { isClientReady } from "@/infrastructure/sdk/client";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import {
  muteConversation,
  unmuteConversation,
  pinConversation,
  unpinConversation,
  type MuteDuration as UseCaseMuteDuration,
} from "@/core/use-cases/conversations";

function mapDuration(d?: MuteDuration): UseCaseMuteDuration {
  if (!d || d.value === undefined) return "FOREVER";
  if (d.value === "24h") return "1d";
  return d.value as UseCaseMuteDuration;
}

interface UseSwipeActionsOptions {
  userId: string;
  /** Callback after any action completes */
  onActionComplete?: () => void;
}

interface UseSwipeActionsReturn {
  /** Show mute duration picker and mute conversation */
  handleMute: (conversationId: string) => void;
  /** Unmute a conversation */
  handleUnmute: (conversationId: string) => Promise<void>;
  /** Show block confirmation and block user */
  handleBlock: (otherUserId: string) => void;
  /** Show delete confirmation and delete conversation */
  handleDelete: (conversationId: string, isGroup?: boolean) => void;
  /** Pin a conversation */
  handlePin: (conversationId: string) => Promise<void>;
  /** Unpin a conversation */
  handleUnpin: (conversationId: string) => Promise<void>;
}

export function useSwipeActions({
  userId,
  onActionComplete,
}: UseSwipeActionsOptions): UseSwipeActionsReturn {
  const { deleteConversation } = useConversationsContext();
  const { blockUser } = useBlockedUsers({ userId, enableRealtime: true });

  /**
   * Handle mute action - shows duration picker
   */
  const handleMute = useCallback(
    (conversationId: string) => {
      if (!userId || !isClientReady()) return;

      showAlert("Mute Notifications", "Choose how long to mute this conversation", [
        ...MUTE_DURATIONS.map(duration => ({
          text: duration.label,
          onPress: async () => {
            try {
              const infra = getLocalFirstInfra();
              await muteConversation(
                { conversationId, duration: mapDuration(duration) },
                { db: infra.db, records: infra.accountRecords },
              );
              console.log(
                `[useSwipeActions] Muted conversation ${conversationId} for ${duration.label}`,
              );
            } catch (error) {
              console.error("[useSwipeActions] Error muting conversation:", error);
              showAlert("Error", "Failed to mute conversation");
            }
          },
        })),
        { text: "Cancel", style: "cancel" },
      ]);
    },
    [userId, onActionComplete],
  );

  /**
   * Handle unmute action
   */
  const handleUnmute = useCallback(
    async (conversationId: string) => {
      if (!userId || !isClientReady()) return;

      try {
        const infra = getLocalFirstInfra();
        await unmuteConversation(
          { conversationId },
          { db: infra.db, records: infra.accountRecords },
        );
        console.log(`[useSwipeActions] Unmuted conversation ${conversationId}`);
      } catch (error) {
        console.error("[useSwipeActions] Error unmuting conversation:", error);
        showAlert("Error", "Failed to unmute conversation");
      }
    },
    [userId, onActionComplete],
  );

  /**
   * Handle block action - shows confirmation (same as profile block)
   */
  const handleBlock = useCallback(
    (otherUserId: string) => {
      if (!userId) return;

      showAlert("Block Friend", "Are you sure you want to block this friend?", [
        { text: "Cancel", style: "cancel" },
        {
          text: "Block",
          style: "destructive",
          onPress: async () => {
            try {
              await blockUser(otherUserId);
              showAlert("Success", "Friend has been blocked");
              console.log(`[useSwipeActions] Blocked user ${otherUserId}`);
              onActionComplete?.();
            } catch (error) {
              console.error("[useSwipeActions] Error blocking user:", error);
              showAlert("Error", "Failed to block user");
            }
          },
        },
      ]);
    },
    [userId, blockUser, onActionComplete],
  );

  /**
   * Handle delete action - shows confirmation (same as profile delete)
   */
  const handleDelete = useCallback(
    (conversationId: string, isGroup = false) => {
      if (!userId) return;

      const title = isGroup ? "Leave Group" : "Delete Friend";
      const message = isGroup
        ? "Are you sure? You will leave this group and lose access to its messages."
        : "Are you sure? This will remove the conversation and the friend.";
      const buttonText = isGroup ? "Leave" : "Delete";
      const successMessage = isGroup ? "Left group." : "Friend and conversation deleted.";

      showAlert(title, message, [
        { text: "Cancel", style: "cancel" },
        {
          text: buttonText,
          style: "destructive",
          onPress: async () => {
            try {
              await deleteConversation(conversationId);
              showAlert("Success", successMessage);
              console.log(`[useSwipeActions] Deleted conversation ${conversationId}`);
              onActionComplete?.();
            } catch (error) {
              console.error("[useSwipeActions] Error:", error);
              showAlert("Error", "Failed to complete action.");
            }
          },
        },
      ]);
    },
    [userId, deleteConversation, onActionComplete],
  );

  /** Handle pin action: the chat pin is an account record (pinConversation). */
  const handlePin = useCallback(
    async (conversationId: string) => {
      if (!userId) return;
      try {
        const infra = getLocalFirstInfra();
        await pinConversation({ conversationId }, { db: infra.db, records: infra.accountRecords });
        console.log(`[useSwipeActions] pinned conversation ${conversationId}`);
        onActionComplete?.();
      } catch (error) {
        console.error("[useSwipeActions] pin failed:", error);
        showAlert("Error", "Failed to pin conversation");
      }
    },
    [userId, onActionComplete],
  );

  /** Handle unpin action: the chat pin's record is put as a tombstone (unpinConversation). */
  const handleUnpin = useCallback(
    async (conversationId: string) => {
      if (!userId) return;
      try {
        const infra = getLocalFirstInfra();
        await unpinConversation(
          { conversationId },
          { db: infra.db, records: infra.accountRecords },
        );
        console.log(`[useSwipeActions] unpinned conversation ${conversationId}`);
        onActionComplete?.();
      } catch (error) {
        console.error("[useSwipeActions] unpin failed:", error);
        showAlert("Error", "Failed to unpin conversation");
      }
    },
    [userId, onActionComplete],
  );

  return {
    handleMute,
    handleUnmute,
    handleBlock,
    handleDelete,
    handlePin,
    handleUnpin,
  };
}
