/**
 * useChatListItemData Hook
 * Manages derived data for chat list items
 * Extracted from ChatListItem.tsx
 */

import type { ConversationSummary } from "@/presentation/hooks";
import { useMemo } from "react";
import { useAuthUser } from "../hooks";
import { knownPeerName, peerDisplayName } from "@/shared/formatters/userDisplay";
import { messageParkedNote } from "@/shared/errorMessages";

interface UseChatListItemDataReturn {
  displayName: string;
  avatarUrl: string | undefined;
  messagePreview: string;
  isOnline: boolean;
  unreadCount: number;
}

/**
 * Check if content looks like encrypted JSON (should not be displayed)
 */
function isEncryptedContent(content: string | undefined): boolean {
  if (!content) return false;
  // Encrypted content starts with {"type": or similar JSON patterns
  return content.startsWith("{") && content.includes('"type"');
}

/**
 * Get a preview text for the last message based on content type
 */
function getMessagePreviewText(item: ConversationSummary): string {
  const lastMessage = item.lastMessage;
  if (!lastMessage) {
    return "No messages yet";
  }

  // Check content type first - this takes priority over decrypted content
  // because attachment messages have "[image]", "[audio]" etc as content
  switch (lastMessage.content_type) {
    case "IMAGE":
      return "Photo 📷";
    case "VIDEO":
      return "Video 🎬";
    case "AUDIO":
      return "Voice message 🎤";
    case "FILE":
      return "File 📎";
    case "TEXT":
      // For text messages, use the decrypted content if available
      if (item.lastMessageDecrypted) {
        return item.lastMessageDecrypted;
      }
      // Never show raw encrypted JSON content - show nothing until decryption succeeds
      if (isEncryptedContent(lastMessage.encrypted_content)) {
        return "";
      }
      return lastMessage.encrypted_content || "";
    default:
      if (item.lastMessageDecrypted) {
        return item.lastMessageDecrypted;
      }
      // Never show raw encrypted JSON content - show nothing until decryption succeeds
      if (isEncryptedContent(lastMessage.encrypted_content)) {
        return "";
      }
      return lastMessage.encrypted_content || "";
  }
}

/**
 * The sender's name for a group message preview, or null for no prefix. Never
 * the username itself: inside a profile blob it is its owner's CLAIM until it is
 * verified, and a sender with no known name
 * gets no prefix rather than a placeholder in front of their words.
 */
function getSenderName(item: ConversationSummary, senderId: string): string | null {
  const sender = item.participants?.find(p => p.user_id === senderId);
  return knownPeerName(sender);
}

/**
 * The chat-list preview line of a conversation, for the account `userId`. Pure,
 * so what it says in each state is held by a spec without a screen.
 */
export function chatListPreview(
  item: ConversationSummary,
  hideMessagePreview: boolean,
  userId: string | null | undefined,
): string {
  if (hideMessagePreview) return "";

  // A conversation whose creation is parked says so in the words a parked
  // message has (MSG-015), before any other preview: a group with no message
  // would otherwise sit like a chat that is only waiting.
  if (item.creationParked) return messageParkedNote();

  const lastMessage = item.lastMessage;
  if (!lastMessage) {
    return "No messages yet";
  }

  // Check if decryption failed for this message. Groups get a more
  // specific placeholder because "no key yet" is the dominant failure
  // mode for groups (rotation/race-on-open), distinct from genuine
  // corruption in DMs. UI signals to the user that the message exists
  // server-side but the group key is still in flight.
  // The history is locked: the preview waits for the unlock, which
  // reads the list again. Not a failure, so not "Message unavailable".
  if (item.previewLocked) return "🔒 Unlock to read";
  // The history is opening again (the app is back): nothing yet, as before any preview opens,
  // and never "locked". The opening reads the list again.
  if (item.previewOpening) return "";

  if (item.decryptionFailed) {
    const isGroup = item.conversation.conversation_type === "GROUP";
    return isGroup ? "🔒 Encrypted message" : "Message unavailable";
  }

  // Check if this is the user's own message
  const isOwnMessage = lastMessage.sender_id === userId;
  const isGroupChat = item.conversation.conversation_type === "GROUP";

  // For own messages, try to show decrypted content if available
  if (isOwnMessage) {
    // First check attachment types and show appropriate labels
    switch (lastMessage.content_type) {
      case "IMAGE":
        return "You: Photo 📷";
      case "VIDEO":
        return "You: Video 🎬";
      case "AUDIO":
        return "You: Voice message 🎤";
      case "FILE":
        return "You: File 📎";
    }

    // For text and other types, use decrypted content if available
    if (item.lastMessageDecrypted) {
      return `You: ${item.lastMessageDecrypted}`;
    }

    // Fall back to placeholder if decryption isn't available
    return "You: [Message sent]";
  }

  // For group chats, prefix with sender name
  if (isGroupChat) {
    const senderName = getSenderName(item, lastMessage.sender_id);
    const basePreview = getMessagePreviewText(item);
    if (senderName && basePreview) {
      return `${senderName}: ${basePreview}`;
    }
  }

  return getMessagePreviewText(item);
}

export function useChatListItemData(
  item: ConversationSummary,
  hideMessagePreview = false,
): UseChatListItemDataReturn {
  const { userId } = useAuthUser();

  const displayName = useMemo(() => {
    if (item.conversation.conversation_type === "GROUP") {
      return item.conversation.name || "Group Chat";
    }
    return peerDisplayName(item.otherUser);
  }, [item]);

  const avatarUrl = useMemo(() => {
    return item.conversation.conversation_type === "DIRECT"
      ? item.otherUser?.profile_picture_url
      : item.conversation.avatar_url;
  }, [item]);

  const messagePreview = useMemo(
    () => chatListPreview(item, hideMessagePreview, userId),
    [item, hideMessagePreview, userId],
  );

  const isOnline = useMemo(() => item.isOnline ?? false, [item]);

  const unreadCount = useMemo(() => item.unreadCount || 0, [item]);

  return {
    displayName,
    avatarUrl,
    messagePreview,
    isOnline,
    unreadCount,
  };
}
