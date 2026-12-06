/**
 * MemberItem Component
 * Displays a single group member with avatar, name, role, and management options
 */

import type { User } from "@/db/types";
import { useSubscription, getTierColor } from "@/features/subscription";
import { IconSymbol, UserAvatar } from "@/ui";
import {
  isDeletedUser,
  DELETED_ACCOUNT_LABEL,
  peerDisplayName,
  knownPeerName,
} from "@/shared/formatters/userDisplay";
import { PrivacyShield } from "@/features/touchReveal";
import { Pressable, Text, TouchableOpacity, View } from "react-native";
import { styles } from "./MemberItem.styles";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

// The canonical `users.avatar_encryption_key` column is the only place the key lives.
const getUserAvatarInfo = (user: {
  avatar_encryption_key?: string | null;
  profile_picture_url?: string | null;
}): { encryptionKey?: string; isCustomAvatar: boolean } => {
  const info = resolveUserAvatarInfo(user);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
};

interface MemberItemProps {
  member: User;
  isCurrentUser: boolean;
  memberRole?: string;
  canManage: boolean;
  onManage: () => void;
  onPress: () => void;
  theme: {
    colors: {
      text: string;
      textSecondary: string;
      primary: string;
      border: string;
    };
  };
}

export function MemberItem({
  member,
  isCurrentUser,
  memberRole,
  canManage,
  onManage,
  onPress,
  theme,
}: MemberItemProps) {
  // Get avatar info for encrypted custom avatars
  const avatarInfo = getUserAvatarInfo(member);

  // Resolve tier (Premium / VIP) for this member
  const { tier: memberTier } = useSubscription(member.user_id);

  // Badge color: tier color → null for FREE (no badge)
  const badgeColor = getTierColor(memberTier);

  const renderContent = () => (
    <>
      <View style={styles.memberInfo}>
        <View>
          <PrivacyShield kind="avatar" clipChildren>
            <UserAvatar
              avatarUrl={member.profile_picture_url}
              displayName={
                isDeletedUser(member) ? DELETED_ACCOUNT_LABEL : (knownPeerName(member) ?? undefined)
              }
              size="medium"
              showBadge={false}
              userId={member.user_id}
              encryptionKey={avatarInfo.encryptionKey}
              isUserAvatar={avatarInfo.isCustomAvatar}
            />
          </PrivacyShield>
        </View>
        <View style={styles.memberDetails}>
          <View style={styles.nameContainer}>
            <PrivacyShield kind="text">
              <Text style={[styles.memberName, { color: theme.colors.text }]}>
                {peerDisplayName(member, true)}
              </Text>
            </PrivacyShield>
            {badgeColor && (
              <PrivacyShield kind="avatar">
                <View style={styles.verifiedBadge}>
                  <IconSymbol name="checkmark.seal.fill" size={14} color={badgeColor} />
                </View>
              </PrivacyShield>
            )}
          </View>
          <View style={styles.statusRow}>
            {isCurrentUser ? (
              <Text style={[styles.memberRole, { color: theme.colors.textSecondary }]}>You</Text>
            ) : null}
            {memberRole === "OWNER" && (
              <Text style={[styles.memberRole, { color: theme.colors.primary }]}>Owner</Text>
            )}
            {memberRole === "ADMIN" && !isCurrentUser && (
              <Text style={[styles.memberRole, { color: theme.colors.textSecondary }]}>Admin</Text>
            )}
          </View>
        </View>
      </View>
      {canManage && (
        <TouchableOpacity onPress={onManage} style={styles.removeButton}>
          <IconSymbol name="gearshape" size={20} color={theme.colors.textSecondary} />
        </TouchableOpacity>
      )}
    </>
  );

  return (
    <Pressable
      onPress={onPress}
      disabled={isCurrentUser}
      style={{ opacity: isCurrentUser ? 0.7 : 1 }}
    >
      {/* A plain row with a hairline under it, as the profile's other lists: no
          card, no glass, nothing that reads as a button. */}
      <View style={[styles.memberRow, { borderBottomColor: theme.colors.border }]}>
        {renderContent()}
      </View>
    </Pressable>
  );
}
