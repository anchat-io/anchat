/**
 * SentRequestCard Component
 * A request this account sent and nobody has answered, with the button that takes
 * it back: a message request to a person (Cancel), or a join request to a public
 * group (Cancel Request, with the group's name and avatar).
 */

import React, { useMemo } from "react";
import { View, Text, Pressable } from "react-native";
import { useTheme } from "@/ui/theme";
import { UserAvatar } from "@/ui";
import { createStyles } from "./SentRequestCard.styles";
import { avatarInfoOf } from "@/shared/avatarContext";
import type { SendHold } from "@/shared/suspensionOps";
import { SUSPENDED_REQUEST_HELD_TEXT } from "@/features/reports/suspensionText";

// The canonical `users.avatar_encryption_key` column is the only place the key lives.
const getUserAvatarInfo = (
  avatarUrl?: string,
  columnKey?: string | null,
): { encryptionKey?: string; isCustomAvatar: boolean } => {
  const info = avatarInfoOf(avatarUrl, columnKey);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
};

interface SentRequestCardProps {
  /** Conversation ID */
  conversationId: string;
  /** Recipient's display name */
  recipientName: string;
  /** Recipient's avatar URL */
  avatarUrl?: string;
  /** Recipient's avatar encryption key (canonical, from `users.avatar_encryption_key` column) */
  recipientAvatarEncryptionKey?: string | null;
  /** Recipient's user ID (for encrypted avatars) */
  recipientId?: string;
  /** Message preview */
  messagePreview?: string;
  /** Handler for Cancel button */
  onCancel: () => void;
  /** Why the request has not left this phone: held by the account's suspension. */
  sendHold?: SendHold;
  /** A join request to a group: the group's avatar, its own words and button. */
  isGroup?: boolean;
}

export function SentRequestCard({
  conversationId,
  recipientName,
  avatarUrl,
  recipientAvatarEncryptionKey,
  recipientId,
  messagePreview,
  onCancel,
  sendHold,
  isGroup = false,
}: SentRequestCardProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const avatarInfo = getUserAvatarInfo(avatarUrl, recipientAvatarEncryptionKey);

  return (
    <View style={styles.container}>
      <View style={styles.content}>
        {/* Header with avatar and text */}
        <View style={styles.header}>
          <View style={styles.avatarContainer}>
            <UserAvatar
              avatarUrl={avatarUrl}
              displayName={recipientName}
              size={50}
              userId={recipientId}
              variant={isGroup ? "rounded" : "circular"}
              isGroupAvatar={isGroup}
              encryptionKey={isGroup ? undefined : avatarInfo.encryptionKey}
              isUserAvatar={isGroup ? false : avatarInfo.isCustomAvatar}
            />
          </View>
          <View style={styles.headerText}>
            <Text style={styles.title} numberOfLines={1}>
              {recipientName}
            </Text>
            {sendHold === "SUSPENDED" ? (
              <Text style={styles.subtitle} testID="sent-request-held-suspended">
                {SUSPENDED_REQUEST_HELD_TEXT}
              </Text>
            ) : (
              <Text style={styles.subtitle} numberOfLines={1}>
                {isGroup ? "Waiting for approval" : "Waiting for response"}
              </Text>
            )}
          </View>
        </View>

        {/* Message preview */}
        {messagePreview && (
          <View style={styles.messagePreview}>
            <Text style={styles.messageLabel}>Your message:</Text>
            <Text style={styles.messageText} numberOfLines={2}>
              {messagePreview.startsWith("{") ? "[Encrypted message]" : messagePreview}
            </Text>
          </View>
        )}

        {/* Cancel button */}
        <View style={styles.actions}>
          <Pressable
            style={styles.cancelButton}
            onPress={onCancel}
            accessibilityRole="button"
            testID={isGroup ? "sent-join-request-withdraw" : undefined}
          >
            <Text style={styles.cancelText}>Cancel Request</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
}
