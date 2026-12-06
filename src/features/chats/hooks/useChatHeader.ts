/**
 * useChatHeader Hook
 * Manages chat header display logic (title, subtitle, avatar)
 * Extracted from ChatScreen.tsx
 */

import { useMemo } from "react";
import { getStatusDisplay } from "@/shared/chatUtils";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import type { Conversation, User } from "@/db/types";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";
import { PEER_DEVICE_WAIT_TEXT } from "@/shared/requestCopy";

/**
 * A DM header's line under the name: presence, unless the friendship cannot reach the friend yet
 * (`usePeerDeviceWait`), which it says instead — a presence line there
 * would read as a contact like any other.
 * MUTATION: presence kept — the acceptor sees "online" while nothing it sends arrives.
 */
export function directHeaderSubtitle(presenceLabel: string, peerDeviceWaiting: boolean): string {
  return peerDeviceWaiting ? PEER_DEVICE_WAIT_TEXT : presenceLabel;
}

interface UseChatHeaderReturn {
  headerTitle: string;
  headerSubtitle: string;
  headerAvatarUrl: string | undefined;
  headerAvatarEncryptionKey: string | undefined;
  headerIsUserAvatar: boolean;
  headerStatusColor: string;
  headerStatusShowDot: boolean;
}

export function useChatHeader(
  conversation: Conversation | null,
  otherUser: User | null,
  otherUserStatus: string | null,
  otherUserLastSeen: string | null,
  theme: any,
  memberCount?: number,
  /** The DM's friendship cannot reach the friend yet (`usePeerDeviceWait`). */
  peerDeviceWaiting = false,
): UseChatHeaderReturn {
  const headerTitle = useMemo(() => {
    if (!conversation) return "";
    if (conversation.conversation_type === "DIRECT" && otherUser) {
      return peerDisplayName(otherUser);
    }
    return conversation.name || "Chat";
  }, [conversation, otherUser]);

  // Get direct status info for both label and indicator
  const directStatusInfo = useMemo(() => {
    if (conversation?.conversation_type === "DIRECT" && otherUser) {
      // Presence comes from the presence hooks alone. The user row loaded with
      // the chat keeps the status it had then, and falling back to it showed a
      // peer this device had stopped hearing as still there.
      return getStatusDisplay(
        otherUserStatus,
        otherUserLastSeen,
        {
          success: theme.colors.success,
          textSecondary: theme.colors.textSecondary,
        },
        { format: "compact", isIncognito: otherUser.ghost_trail_enabled },
      );
    }
    return null;
  }, [
    conversation?.conversation_type,
    otherUser,
    otherUserStatus,
    otherUserLastSeen,
    theme.colors.success,
    theme.colors.textSecondary,
  ]);

  const headerSubtitle = useMemo(() => {
    // 2. User Status (only for Direct chats)
    if (directStatusInfo) {
      return directHeaderSubtitle(directStatusInfo.label, peerDeviceWaiting);
    }

    // 3. Group status with member count
    if (conversation?.conversation_type === "GROUP") {
      const parts = [];
      if (memberCount !== undefined && memberCount > 0) {
        parts.push(`${memberCount} member${memberCount === 1 ? "" : "s"}`);
      }
      return parts.length > 0 ? parts.join(", ") : "E2EE Encrypted";
    }

    // 4. Default
    return "E2EE Encrypted";
  }, [directStatusInfo, conversation?.conversation_type, memberCount, peerDeviceWaiting]);

  const headerAvatarUrl = useMemo(() => {
    if (!conversation) return undefined;
    if (conversation.conversation_type === "DIRECT" && otherUser) {
      return otherUser.profile_picture_url;
    }
    return conversation.avatar_url;
  }, [conversation, otherUser]);

  // Extract encryption key for custom user avatars in DMs.
  // Group avatars are now plaintext IPFS bytes — no key needed.
  const { headerAvatarEncryptionKey, headerIsUserAvatar } = useMemo(() => {
    if (!conversation || conversation.conversation_type !== "DIRECT") {
      return { headerAvatarEncryptionKey: undefined, headerIsUserAvatar: false };
    }

    if (!otherUser) {
      return { headerAvatarEncryptionKey: undefined, headerIsUserAvatar: false };
    }
    const info = resolveUserAvatarInfo(otherUser);
    return { headerAvatarEncryptionKey: info.encryptionKey, headerIsUserAvatar: info.isCustom };
  }, [conversation, otherUser]);

  // The status dot and its colour are PRESENCE, not typing — typing only ever
  // borrowed them for a moment (grey text, dot hidden) while someone was
  // writing. With typing gone they answer only to online/offline.
  const headerStatusColor = useMemo(
    () => directStatusInfo?.color || theme.colors.textSecondary,
    [directStatusInfo, theme.colors.textSecondary],
  );

  const headerStatusShowDot = useMemo(() => directStatusInfo?.showDot ?? false, [directStatusInfo]);

  return {
    headerTitle,
    headerSubtitle,
    headerAvatarUrl,
    headerAvatarEncryptionKey,
    headerIsUserAvatar,
    headerStatusColor,
    headerStatusShowDot,
  };
}
