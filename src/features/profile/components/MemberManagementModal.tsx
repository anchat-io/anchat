/**
 * MemberManagementModal Component
 * Modal for managing group member permissions (promote/demote/remove/ban)
 */

import type { User } from "@/db/types";
import { UserAvatar } from "@/ui";
import {
  isDeletedUser,
  DELETED_ACCOUNT_LABEL,
  peerDisplayName,
  verifiedHandle,
  knownPeerName,
} from "@/shared/formatters/userDisplay";
import { Pressable, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { useMemberAdminGate } from "../hooks/useMemberAdminGate";
import { styles } from "./MemberManagementModal.styles";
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

interface MemberManagementModalProps {
  member: User | null;
  /** The group the member is managed in: its kind decides which rule gates "Make Admin". */
  conversationId?: string;
  memberRole?: string;
  isLoading: boolean;
  /**
   * Whether the viewer may promote or demote (canChangeMemberRoles: the group's
   * owner). An admin manages members' presence, not their rank.
   */
  canChangeRoles: boolean;
  onClose: () => void;
  onPromoteToAdmin: (userId: string, displayName: string) => void;
  onDemoteToMember: (userId: string, displayName: string) => void;
  /**
   * Remove the member from the group. Given only when the viewer may remove this
   * member (canRemoveMember: an admin never removes another admin — the owner's).
   */
  onRemoveMember?: (userId: string, displayName: string) => void;
  /**
   * Ban the member from the group. Given only when the viewer may ban
   * this member (canBanMember: the owner always, an admin only a plain member).
   */
  onBanMember?: (userId: string, displayName: string) => void;
  theme: {
    colors: {
      surface: string;
      border: string;
      text: string;
      textSecondary: string;
      primary: string;
    };
  };
}

export function MemberManagementModal({
  member,
  conversationId,
  memberRole,
  isLoading,
  canChangeRoles,
  onClose,
  onPromoteToAdmin,
  onDemoteToMember,
  onRemoveMember,
  onBanMember,
  theme,
}: MemberManagementModalProps) {
  const isAdmin = memberRole === "ADMIN";
  const avatarInfo = member ? getUserAvatarInfo(member) : { isCustomAvatar: false };
  // The @handle is drawn only once the server confirmed it.
  useVerifiedHandles([member]);

  // Admin role requires a paid tier. A public group asks the member's subscription (the server's
  // rule, serverless/participant-promote); a private group asks the tier certificate the
  // chain's T-ADMIN reads, and says so when none is held (useMemberAdminGate). While the answer
  // is on its way the button stays enabled; the use case and the rule backstop a wrong promote.
  const { blocked: blockPromote, hint: promoteHint } = useMemberAdminGate(
    conversationId,
    member?.user_id || undefined,
  );

  return (
    <LockAwareModal visible={!!member} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable style={styles.backdrop} onPress={onClose}>
        <Pressable
          style={[styles.container, { backgroundColor: theme.colors.surface }]}
          onPress={e => e.stopPropagation()}
        >
          {/* Header */}
          <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
            {member && (
              <>
                <UserAvatar
                  avatarUrl={member.profile_picture_url}
                  displayName={
                    isDeletedUser(member)
                      ? DELETED_ACCOUNT_LABEL
                      : (knownPeerName(member) ?? undefined)
                  }
                  size="large"
                  userId={member.user_id}
                  encryptionKey={avatarInfo.encryptionKey}
                  isUserAvatar={avatarInfo.isCustomAvatar}
                />
                <Text style={[styles.displayName, { color: theme.colors.text }]}>
                  {peerDisplayName(member, true)}
                </Text>
                {verifiedHandle(member) !== null && (
                  <Text style={[styles.username, { color: theme.colors.textSecondary }]}>
                    {verifiedHandle(member)}
                  </Text>
                )}
                {member.user_id && (
                  <Text style={[styles.role, { color: theme.colors.primary }]}>
                    {isAdmin ? "Admin" : "Member"}
                  </Text>
                )}
              </>
            )}
          </View>

          {/* Actions */}
          <View style={styles.actions}>
            {/* Promote/Demote Button — the owner's alone */}
            {!canChangeRoles ? null : isAdmin ? (
              <TouchableOpacity
                onPress={() =>
                  member?.user_id && onDemoteToMember(member.user_id, peerDisplayName(member, true))
                }
                disabled={isLoading}
                style={[styles.demoteButton, { opacity: isLoading ? 0.5 : 1 }]}
              >
                <Text style={styles.demoteButtonText}>Remove Admin</Text>
              </TouchableOpacity>
            ) : (
              <>
                <TouchableOpacity
                  onPress={() =>
                    member?.user_id &&
                    onPromoteToAdmin(member.user_id, peerDisplayName(member, true))
                  }
                  disabled={isLoading || blockPromote}
                  style={[styles.promoteButton, { opacity: isLoading || blockPromote ? 0.5 : 1 }]}
                >
                  <Text style={styles.promoteButtonText}>Make Admin</Text>
                </TouchableOpacity>
                {blockPromote && promoteHint && (
                  <Text style={[styles.adminTierHint, { color: theme.colors.textSecondary }]}>
                    {promoteHint}
                  </Text>
                )}
              </>
            )}

            {/* Remove from Group Button */}
            {onRemoveMember && (
              <TouchableOpacity
                onPress={() =>
                  member?.user_id && onRemoveMember(member.user_id, peerDisplayName(member, true))
                }
                disabled={isLoading}
                style={[styles.removeButton, { opacity: isLoading ? 0.5 : 1 }]}
              >
                <Text style={styles.removeButtonText}>Remove from Group</Text>
              </TouchableOpacity>
            )}

            {/* Ban from Group — removes them and keeps them out */}
            {onBanMember && (
              <TouchableOpacity
                onPress={() =>
                  member?.user_id && onBanMember(member.user_id, peerDisplayName(member, true))
                }
                disabled={isLoading}
                style={[styles.removeButton, { opacity: isLoading ? 0.5 : 1 }]}
              >
                <Text style={styles.removeButtonText}>Ban from Group</Text>
              </TouchableOpacity>
            )}
          </View>

          {/* Cancel Button */}
          <View style={styles.cancelContainer}>
            <TouchableOpacity onPress={onClose} disabled={isLoading} style={styles.cancelButton}>
              <Text style={[styles.cancelButtonText, { color: theme.colors.textSecondary }]}>
                Cancel
              </Text>
            </TouchableOpacity>
          </View>

          {/* Loading Overlay */}
          {isLoading && (
            <View style={styles.loadingOverlay}>
              <Spinner size={36} tone="brand" />
            </View>
          )}
        </Pressable>
      </Pressable>
    </LockAwareModal>
  );
}
