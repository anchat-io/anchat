/**
 * useMessageContextMenu Hook
 * Manages message context menu state and operations
 * Extracted from ChatScreen.tsx
 */

import { useState, useCallback } from "react";
import { showAlert } from "@/shared/alert";
import { logger } from "@/infrastructure/logger";
import { setSensitiveString } from "anchat-private-keyboard";
import { cacheAttachment, getCachedAttachmentUri } from "@/shared/attachmentCache";
import { downloadAttachmentInto } from "@/services/AttachmentService";
import * as FileSystem from "expo-file-system/legacy";
import { resolveAttachmentKeys } from "@/shared/attachmentKeys";
import { canEditMessage } from "@/shared/messageHelpers";
import { createMessageClipboard } from "@/shared/messageClipboard";
import type { Message } from "@/db/types";

interface UseMessageContextMenuReturn {
  selectedMessage: Message | null;
  contextMenuVisible: boolean;
  selectedImageUri: string | null;
  canEdit: boolean;
  handleMessageLongPress: (message: Message) => Promise<void>;
  handleCopyMessage: () => void;
  handleDeleteMessage: (onDelete: (messageId: string) => Promise<void>) => void;
  handleAddReaction: (emoji: string, onReaction: (message: Message, emoji: string) => void) => void;
  handleStartEdit: () => void;
  handleSeenBy: (onShowReceipts: (message: Message) => void) => void;
  closeContextMenu: () => void;
}

/**
 * The text goes on as a sensitive clip (native) and stays there: nothing clears
 * a copied message (`messageClipboard.ts`).
 */
const messageClipboard = createMessageClipboard({ setSensitiveString });

/**
 * `mayPost`: whether this account may post in the conversation shown
 * (`mayPostInRoom`) — in a read-only room a member's own message offers no
 * Edit, as it offers no Reply: an edit is new text there.
 */
export function useMessageContextMenu(
  userId: string | null,
  mayPost = true,
): UseMessageContextMenuReturn {
  const [selectedMessage, setSelectedMessage] = useState<Message | null>(null);
  const [contextMenuVisible, setContextMenuVisible] = useState(false);
  const [selectedImageUri, setSelectedImageUri] = useState<string | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const handleMessageLongPress = useCallback(
    async (message: Message) => {
      setSelectedMessage(message);
      setSelectedImageUri(null);

      // Check if message can be edited
      setCanEdit(userId && mayPost ? canEditMessage(message, userId, new Date()) : false);

      const isMedia = message.content_type === "IMAGE" || message.content_type === "VIDEO";
      const attachment = isMedia ? (message as any).attachments?.[0] : null;

      // FAST resolution first (no network): prefer the local file the bubble
      // already renders from (the sender's just-taken photo / any locally-cached
      // copy), then the CID cache index. Done BEFORE showing the menu so Save +
      // Share are ready the instant it opens for the common (local) case — a
      // local getInfoAsync is sub-frame, so the menu is not perceptibly delayed.
      let resolvedUri: string | null = null;
      if (attachment) {
        try {
          if (attachment.local_uri) {
            const info = await FileSystem.getInfoAsync(attachment.local_uri);
            if (info.exists) resolvedUri = attachment.local_uri;
          }
          if (!resolvedUri) resolvedUri = await getCachedAttachmentUri(attachment);
          if (resolvedUri) setSelectedImageUri(resolvedUri);
        } catch (err) {
          console.warn("[useMessageContextMenu] Error resolving local media:", err);
        }
      }

      // Show the menu now — after the fast local resolution, before any slow
      // network download. A local photo already has its preview + Save/Share
      // ready; a photo that still needs downloading opens the menu INSTANTLY and
      // fills the preview async below (never block the menu on the
      // download/decrypt/base64).
      setContextMenuVisible(true);

      // SLOW path (network) — images only, and only if not resolved locally.
      if (
        attachment &&
        !resolvedUri &&
        message.content_type === "IMAGE" &&
        attachment.encrypted_file_url &&
        attachment.encryption_key
      ) {
        try {
          const keys = await resolveAttachmentKeys(
            attachment,
            message.conversation_id,
            userId || "",
          );
          if (keys) {
            // Kept sealed in the cache, as the bubble keeps it: the
            // preview, Save and Share read it through the gate like the fast
            // path's file, and the picture is never a data URI in JS memory.
            const kept = await cacheAttachment(attachment, path =>
              downloadAttachmentInto(attachment, keys.fileKey, path),
            );
            setSelectedImageUri(kept);
          }
        } catch (err) {
          // Keep ONLY the fields that carry signal, the same shape
          // attachment.avatar_download_failed already uses: SDK rejections are
          // often not Error instances and their `.message` can itself be the
          // useless "[object Object]", so log code/status — the actual WHY —
          // and a message only when it is a real one.
          const e = err as { message?: string; status?: number; code?: string | number };
          const message = err instanceof Error ? err.message : e?.message;
          logger.warn("context_menu.media_download_failed", {
            code: e?.code,
            status: e?.status,
            ...(message && message !== "[object Object]" ? { message } : {}),
          });
        }
      }
    },
    [userId, mayPost],
  );

  const handleCopyMessage = useCallback(() => {
    if (!selectedMessage) return;
    setContextMenuVisible(false);
    // The text this device opened, never the row's ciphertext.
    const text = (selectedMessage as { decrypted_content?: string | null }).decrypted_content;
    messageClipboard.copy(text).then(
      outcome => {
        if (outcome === "no-text") {
          logger.info("message.copy_no_text", { messageId: selectedMessage.message_id });
          showAlert("Nothing to copy", "This message has no text to copy.");
        }
      },
      err => logger.error("message.copy_failed", err, { messageId: selectedMessage.message_id }),
    );
  }, [selectedMessage]);

  const handleDeleteMessage = useCallback(
    (onDelete: (messageId: string) => Promise<void>) => {
      if (!selectedMessage) return;

      showAlert("Delete Message", "Are you sure you want to delete this message?", [
        {
          text: "Cancel",
          style: "cancel",
          onPress: () => setContextMenuVisible(false),
        },
        {
          text: "Delete",
          style: "destructive",
          onPress: async () => {
            try {
              if (selectedMessage.message_id) {
                await onDelete(selectedMessage.message_id);
              }
              setContextMenuVisible(false);
              setSelectedMessage(null);
            } catch (error) {
              console.error("[useMessageContextMenu] Error deleting message:", error);
              showAlert("Error", "Failed to delete message");
            }
          },
        },
      ]);
    },
    [selectedMessage],
  );

  const handleAddReaction = useCallback(
    (emoji: string, onReaction: (message: Message, emoji: string) => void) => {
      if (!selectedMessage) return;
      onReaction(selectedMessage, emoji);
      setContextMenuVisible(false);
    },
    [selectedMessage],
  );

  const closeContextMenu = useCallback(() => {
    setContextMenuVisible(false);
  }, []);

  const handleStartEdit = useCallback(() => {
    // Just close the context menu - the ChatScreen will handle showing the edit modal
    setContextMenuVisible(false);
  }, []);

  const handleSeenBy = useCallback(
    (onShowReceipts: (message: Message) => void) => {
      if (!selectedMessage) return;
      onShowReceipts(selectedMessage);
      setContextMenuVisible(false);
    },
    [selectedMessage],
  );

  return {
    selectedMessage,
    contextMenuVisible,
    selectedImageUri,
    canEdit,
    handleMessageLongPress,
    handleCopyMessage,
    handleDeleteMessage,
    handleAddReaction,
    handleStartEdit,
    handleSeenBy,
    closeContextMenu,
  };
}
