/**
 * IncomingJoinRequestsSection
 *
 * Displays self-service JOIN requests sent by users who want to join this group
 * (only visible to OWNER/ADMIN). Shows Approve/Reject/Ban buttons; Ban hands the
 * person to the caller, who asks first (BanFromGroupDialog: naming them, with the
 * personal block as a separate choice) and bans them from the group.
 *
 * Distinct from PendingInvitationsSection which shows invitations the owner SENT.
 */

import { IconSymbol, UserAvatar } from "@/ui";
import type { IncomingJoinRequest } from "@/presentation/hooks/useMessageRequests";
import { useState } from "react";
import { StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { styles } from "./PendingInvitationsSection.styles";
import { avatarInfoOf } from "@/shared/avatarContext";
import { knownPeerName, requesterDisplayName } from "@/shared/formatters/userDisplay";
import {
  requesterCardRowOf,
  useRequesterCardsExpected,
} from "@/presentation/hooks/useRequesterCardsExpected";
import { useAuthUser } from "@/shared/hooks";
import { useBareProfilesAsked } from "@/presentation/hooks/useBareProfilesAsked";

// Resolve avatar info from the canonical avatar_encryption_key column. WITHOUT passing
// encryptionKey + isUserAvatar to UserAvatar, an ENCRYPTED custom avatar can't be
// decrypted and falls back to initials — which is exactly why a join-request row
// showed a placeholder while the same user's invitation row (which does pass these)
// showed the real image.
const getRequesterAvatarInfo = (req: {
  requester_avatar_encryption_key?: string | null;
  requester_avatar_url?: string | null;
}): { encryptionKey?: string; isCustomAvatar: boolean } => {
  const info = avatarInfoOf(req.requester_avatar_url, req.requester_avatar_encryption_key);
  return { encryptionKey: info.encryptionKey, isCustomAvatar: info.isCustom };
};

interface IncomingJoinRequestsSectionProps {
  /** Filtered to only requests targeting this conversation */
  requests: IncomingJoinRequest[];
  busyUserId: string | null;
  onApprove: (requesterUserId: string) => void;
  onReject: (requesterUserId: string) => void;
  /** Ban the requester: the caller asks first, naming them (BanFromGroupDialog). */
  onBan: (requesterUserId: string, requesterName: string) => void;
  theme: {
    colors: {
      text: string;
      textSecondary: string;
    };
  };
}

export function IncomingJoinRequestsSection({
  requests,
  busyUserId,
  onApprove,
  onReject,
  onBan,
  theme,
}: IncomingJoinRequestsSectionProps) {
  const [isExpanded, setIsExpanded] = useState(true);
  // A requester whose card is still on its way says it is loading, not "User" (the Requests
  // inbox's rule: `useRequesterCardsExpected`).
  const { userId } = useAuthUser();
  const cardsExpected = useRequesterCardsExpected(userId, requests.map(requesterCardRowOf));
  // A requester read before their profile landed is asked for again while the list is shown.
  useBareProfilesAsked(requests.map(r => r.requester_user_id));

  if (requests.length === 0) {
    return null;
  }

  return (
    <View style={styles.container}>
      <TouchableOpacity
        onPress={() => setIsExpanded(!isExpanded)}
        activeOpacity={0.7}
        style={[styles.header, isExpanded && styles.headerExpanded]}
      >
        <IconSymbol name="person.badge.plus" size={24} color="#34C759" />
        <View style={styles.headerTextContainer}>
          <Text style={[styles.headerTitle, { color: theme.colors.text }]}>
            {requests.length} Join {requests.length === 1 ? "Request" : "Requests"}
          </Text>
          <Text style={[styles.headerSubtitle, { color: theme.colors.textSecondary }]}>
            Tap to {isExpanded ? "collapse" : "review and approve"}
          </Text>
        </View>
        <IconSymbol
          name={isExpanded ? "chevron.down" : "chevron.right"}
          size={16}
          color={theme.colors.textSecondary}
        />
      </TouchableOpacity>

      {isExpanded && (
        <View style={styles.listContainer}>
          {requests.map((req, index) => {
            const isBusy = busyUserId === req.requester_user_id;
            const avatarInfo = getRequesterAvatarInfo(req);
            const requesterName = requesterDisplayName({
              display_name: req.requester_display_name,
              username: req.requester_username,
              handle_verified_for: req.requester_handle_verified_for,
              profile_state: req.requester_profile_state,
            });
            const cardExpected = cardsExpected.has(requesterCardRowOf(req).key);
            return (
              <View
                key={req.requester_user_id}
                style={[styles.userItem, index > 0 && styles.userItemBorder]}
              >
                <UserAvatar
                  avatarUrl={req.requester_avatar_url}
                  displayName={
                    knownPeerName({
                      display_name: req.requester_display_name,
                      username: req.requester_username,
                      handle_verified_for: req.requester_handle_verified_for,
                    }) ?? undefined
                  }
                  size="small"
                  userId={req.requester_user_id}
                  encryptionKey={avatarInfo.encryptionKey}
                  isUserAvatar={avatarInfo.isCustomAvatar}
                />
                <View style={styles.userInfo}>
                  {cardExpected ? (
                    <View
                      style={loadingStyles.row}
                      accessible
                      accessibilityRole="progressbar"
                      accessibilityLabel="Loading their name"
                      accessibilityState={{ busy: true }}
                      testID="join-request-name-loading"
                    >
                      <Spinner size={16} tone="muted" />
                      <Text style={[loadingStyles.text, { color: theme.colors.textSecondary }]}>
                        Loading…
                      </Text>
                    </View>
                  ) : (
                    <Text style={[styles.userName, { color: theme.colors.text }]}>
                      {requesterName}
                    </Text>
                  )}
                  {/* No @handle: a join requester is not related to the group's
                      admins until accepted, so no claimed
                      username of theirs can have been confirmed. */}
                </View>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <TouchableOpacity
                    onPress={() => onReject(req.requester_user_id)}
                    disabled={isBusy}
                    style={[styles.cancelButton, { opacity: isBusy ? 0.5 : 1 }]}
                  >
                    {isBusy ? (
                      <Spinner size={20} tone="muted" />
                    ) : (
                      <Text style={styles.cancelButtonText}>Reject</Text>
                    )}
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => onBan(req.requester_user_id, requesterName)}
                    disabled={isBusy}
                    accessibilityLabel={`Ban ${requesterName} from the group`}
                    style={[styles.cancelButton, { opacity: isBusy ? 0.5 : 1 }]}
                  >
                    <Text style={styles.cancelButtonText}>Ban</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={() => onApprove(req.requester_user_id)}
                    disabled={isBusy}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                      borderRadius: 8,
                      backgroundColor: "#34C759",
                      opacity: isBusy ? 0.5 : 1,
                    }}
                  >
                    {isBusy ? (
                      <Spinner size={20} tone="onPrimary" />
                    ) : (
                      <Text style={{ color: "#fff", fontSize: 13, fontWeight: "600" }}>
                        Approve
                      </Text>
                    )}
                  </TouchableOpacity>
                </View>
              </View>
            );
          })}
        </View>
      )}
    </View>
  );
}

// The link preview's loading line (`LinkPreviewLoadingCard`): the app's spinner beside muted text.
const loadingStyles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  text: {
    fontSize: 14,
  },
});
