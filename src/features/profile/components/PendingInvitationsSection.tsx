/**
 * PendingInvitationsSection Component
 * Displays and manages pending group invitations
 */

import type { User } from "@/db/types";
import { IconSymbol, UserAvatar } from "@/ui";
import { useState } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { styles } from "./PendingInvitationsSection.styles";
import { peerDisplayName, verifiedHandle, knownPeerName } from "@/shared/formatters/userDisplay";
import { useVerifiedHandles } from "@/presentation/hooks/useVerifiedHandles";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

// The canonical `users.avatar_encryption_key` column is the only place the key lives.
const getUserAvatarInfo = (user: {
  avatar_encryption_key?: string | null;
  profile_picture_url?: string | null;
}): { encryptionKey?: string; isCustomAvatar: boolean } => {
  const info = resolveUserAvatarInfo(user);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
};

interface PendingInvitationsSectionProps {
  pendingUsers: User[];
  cancellingUserId: string | null;
  onCancelInvitation: (userId: string, displayName: string) => void;
  theme: {
    colors: {
      text: string;
      textSecondary: string;
      border: string;
    };
  };
}

export function PendingInvitationsSection({
  pendingUsers,
  cancellingUserId,
  onCancelInvitation,
  theme,
}: PendingInvitationsSectionProps) {
  const [isExpanded, setIsExpanded] = useState(false);
  // The @handle is drawn only once the server confirmed it.
  useVerifiedHandles(isExpanded ? pendingUsers : []);

  if (pendingUsers.length === 0) {
    return null;
  }

  return (
    <View style={[styles.container, { borderColor: theme.colors.border }]}>
      {/* Header Banner - Clickable to expand */}
      <TouchableOpacity
        onPress={() => setIsExpanded(!isExpanded)}
        activeOpacity={0.7}
        style={[styles.header, isExpanded && styles.headerExpanded]}
      >
        <View style={styles.iconTile}>
          <IconSymbol name="clock" size={18} color="#FF9500" />
        </View>
        <View style={styles.headerTextContainer}>
          <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
            {pendingUsers.length} Pending {pendingUsers.length === 1 ? "Invitation" : "Invitations"}
          </Text>
          <Text style={[styles.headerSubtitle, { color: theme.colors.textSecondary }]}>
            {isExpanded ? "Tap to close" : "Waiting for them to accept · tap to manage"}
          </Text>
        </View>
        <IconSymbol
          name={isExpanded ? "chevron.down" : "chevron.right"}
          size={16}
          color={theme.colors.textSecondary}
        />
      </TouchableOpacity>

      {/* Expanded Pending Users List */}
      {isExpanded && (
        <View style={styles.listContainer}>
          {pendingUsers.map(user => {
            const avatarInfo = getUserAvatarInfo(user);
            return (
              <View
                key={user.user_id}
                style={[styles.userItem, { borderTopColor: theme.colors.border }]}
              >
                <UserAvatar
                  avatarUrl={user.profile_picture_url}
                  displayName={knownPeerName(user) ?? undefined}
                  size="small"
                  userId={user.user_id}
                  encryptionKey={avatarInfo.encryptionKey}
                  isUserAvatar={avatarInfo.isCustomAvatar}
                />
                <View style={styles.userInfo}>
                  <Text style={[styles.userName, { color: theme.colors.text }]}>
                    {peerDisplayName(user)}
                  </Text>
                  {verifiedHandle(user) !== null && (
                    <Text style={[styles.userHandle, { color: theme.colors.textSecondary }]}>
                      {verifiedHandle(user)}
                    </Text>
                  )}
                </View>
                <TouchableOpacity
                  onPress={() => onCancelInvitation(user.user_id!, peerDisplayName(user))}
                  disabled={cancellingUserId === user.user_id}
                  style={[
                    styles.cancelButton,
                    { opacity: cancellingUserId === user.user_id ? 0.5 : 1 },
                  ]}
                >
                  {cancellingUserId === user.user_id ? (
                    <Spinner size={20} tone="muted" />
                  ) : (
                    <Text style={styles.cancelButtonText}>Cancel</Text>
                  )}
                </TouchableOpacity>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}
