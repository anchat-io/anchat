/**
 * ChatListItem Component
 * Individual chat item in the list
 * Refactored from anchat-ios
 */

import React, { useMemo, useEffect } from "react";
import { Platform, View, Text } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
  Easing,
} from "react-native-reanimated";
import { useTheme } from "@/ui/theme";
import { UserAvatar, IconSymbol } from "@/ui";
import { createStyles } from "./ChatListItem.styles";
import type { ConversationSummary } from "@/presentation/hooks";
import { Pressable } from "@/ui/motion";
import { useReducedMotion, ReduceMotion } from "@/ui/motion/reducedMotion";
import { useListEdgeAvatarStyle } from "../../hooks/useListEdge";
import { UnreadBadge } from "@/ui/UnreadBadge";
import { useChatListItemData } from "@/shared/hooks/useChatListItemData";
import { getStatusDisplay } from "@/shared/chatUtils";
import { useTimestampFormatter } from "@/shared/hooks/useTimestampFormatter";
import { useAuthUser } from "@/shared/hooks";
import { useSpaceLiveBadge } from "@/presentation/hooks/useSpaces";
import { useSubscription, getTierColor } from "@/features/subscription";
import { PrivacyShield } from "@/features/touchReveal";
import { MessageStatusIndicator } from "@/ui/MessageStatusIndicator/MessageStatusIndicator";

import type { PeerTrustBadge } from "@/presentation/hooks/usePeerTrustBadges";
import { holdsProfile } from "@/shared/formatters/userDisplay";
import { resolveUserAvatarInfo } from "@/shared/avatarContext";

interface ChatListItemProps {
  item: ConversationSummary;
  /** Optional press handler - omit when wrapped in LongPressChatRow */
  onPress?: (item: ConversationSummary) => void;
  hideMessagePreview?: boolean;
  showFriendStatus?: boolean;
  /** The avatar tap (friends mode) */
  onAvatarPress?: (item: ConversationSummary) => void;
  /**
   * Key-verification state for the other party, when the list has one.
   *
   * Only ever set for a state worth showing — verified, or changed since the
   * user verified. "Not verified" is deliberately absent rather than drawn in
   * grey: it would mark nearly every row, and a marker on every row is not a
   * signal. See `usePeerTrustBadges`.
   */
  trustBadge?: PeerTrustBadge;
}

/** Matches the profile row's tints so the same state reads the same colour. */
const TRUST_BADGE_COLOR: Record<PeerTrustBadge, string> = {
  verified: "#10B981",
  "account-key-changed": "#FF3B30",
  "roster-changed": "#FF9F0A",
};

/**
 * Short enough to sit beside a name without truncating it.
 *
 * The two change states say what to DO, not what happened: "Changed" alone
 * leaves a user staring at a red chip with no next step, and this is the one
 * place in the app where the next step actually matters.
 */
const TRUST_BADGE_LABEL: Record<PeerTrustBadge, string> = {
  verified: "Verified",
  "account-key-changed": "Re-verify",
  "roster-changed": "Confirm",
};

/**
 * Get status dot color based on user status and online state
 */
const getStatusColor = (status?: string, isOnline?: boolean): string => {
  if (isOnline) return "#10B981"; // Green for online (theme.colors.success)
  switch (status) {
    case "BUSY":
      return "#F59E0B"; // Amber for busy
    case "ON_VACATION":
      return "#3B82F6"; // Blue for on vacation
    case "OUT_SICK":
      return "#EF4444"; // Red for out sick
    case "OFFLINE":
    default:
      return "#6B7280"; // Gray for offline
  }
};

function ChatListItemInner({
  item,
  onPress,
  hideMessagePreview = false,
  showFriendStatus = false,
  onAvatarPress,
  trustBadge,
}: ChatListItemProps) {
  // Avatar shape: groups = rounded square, DMs = circular
  const avatarVariant = item.conversation.conversation_type === "GROUP" ? "rounded" : "circular";
  const { theme } = useTheme();
  const { userId } = useAuthUser();
  const styles = useMemo(() => createStyles(theme), [theme]);

  const { displayName, avatarUrl, messagePreview, isOnline, unreadCount } = useChatListItemData(
    item,
    hideMessagePreview,
  );

  // Group avatars are now plaintext IPFS bytes — no encryption
  // key needed. The legacy `settings.avatar_encryption_key` is intentionally
  // ignored: old groups whose avatar was uploaded encrypted will fall through
  // to the IPFS path and fail to render, prompting the owner to re-upload.

  // Extract encryption key for custom user avatars in DMs.
  // The canonical `users.avatar_encryption_key` column is the only place the key lives.
  const userAvatarInfo = useMemo(
    () =>
      item.conversation.conversation_type === "DIRECT"
        ? resolveUserAvatarInfo(item.otherUser)
        : { encryptionKey: undefined, isCustom: false },
    [item.otherUser, item.conversation.conversation_type],
  );

  const { formatTimestamp } = useTimestampFormatter();

  // Get status color based on user status
  const statusColor = getStatusColor(item.otherUser?.status, isOnline);

  // Resolve tier (Premium / VIP) for the other user — drives badge visibility/color
  const { tier: otherTier } = useSubscription(item.otherUser?.user_id);

  // A live Space in this group (LIVE indicator), from the local DB.
  const conversationId = item.conversation.conversation_id;
  const isGroupChat = item.conversation.conversation_type === "GROUP";
  const isPublicGroup = isGroupChat && Number(item.conversation.is_public) === 1;
  const liveSpace = useSpaceLiveBadge(isGroupChat ? conversationId : null);
  const hasActiveCall = !!liveSpace;

  // A-2: the avatar shrinks and fades at the chat list's edges (useListEdge).
  const edgeAvatarStyle = useListEdgeAvatarStyle(conversationId);

  // Pulsing animation for LIVE dot. A pulse: it stops under reduced motion,
  // with the dot lit. One beat is half a spinner turn, from the tokens.
  const reduced = useReducedMotion();
  const liveDotOpacity = useSharedValue(0.5);

  useEffect(() => {
    if (hasActiveCall && !reduced) {
      liveDotOpacity.value = withRepeat(
        withTiming(1, {
          duration: theme.motion.spinner.period / 2,
          easing: Easing.inOut(Easing.ease),
          reduceMotion: ReduceMotion.System,
        }),
        -1,
        true,
      );
    } else {
      liveDotOpacity.value = hasActiveCall ? 1 : 0.5;
    }
  }, [hasActiveCall, reduced, liveDotOpacity, theme.motion.spinner.period]);

  const liveDotStyle = useAnimatedStyle(() => ({
    opacity: liveDotOpacity.value,
  }));

  // Badge color: tier color → null (no badge for FREE)
  const badgeColor = getTierColor(otherTier);

  // Pending invitation indicator. A conversation in PENDING_ACCEPTANCE
  // is one that's waiting on the recipient's accept/decline. Recipients get
  // an amber envelope badge so the row visually stands out in the chat list
  // — handlers live in ChatScreen + PendingRequestSection.
  const isPendingRequest =
    (item.conversation as { status?: string }).status === "PENDING_ACCEPTANCE";

  // Compute status display info for friend status mode
  const statusInfo = useMemo(() => {
    if (!showFriendStatus || !hideMessagePreview) return null;
    // AN UNKNOWN FLAG NEVER READS AS OFF: the status
    // label depends on the peer's Ghost Trail, which is in their profile. A peer
    // whose profile this device does not hold gets no status line — never the
    // "not a ghost" default that would label a Ghost Trail user "offline".
    if (!holdsProfile(item.otherUser)) return null;
    return getStatusDisplay(
      // NULL stays "nothing known", never "offline".
      isOnline ? "ONLINE" : (item.otherUser?.status ?? null),
      item.otherUser?.last_seen,
      {
        success: theme.colors.success,
        textSecondary: theme.colors.textSecondary,
      },
      { isIncognito: item.otherUser?.ghost_trail_enabled },
    );
  }, [
    showFriendStatus,
    hideMessagePreview,
    isOnline,
    item.otherUser?.status,
    item.otherUser?.last_seen,
    item.otherUser?.ghost_trail_enabled,
    item.otherUser?.profile_state,
    item.otherUser?.profile_version,
    theme.colors.success,
    theme.colors.textSecondary,
  ]);

  // Mirror the GlassOrb (pinned) tap pattern exactly: a single outer Pressable
  // opens the chat on tap. Each PrivacyShield owns its own reveal lifecycle
  // — its cover Pressable catches the FIRST tap that lands on a shielded
  // element and reveals it for 3s, during which the cover becomes
  // pointerEvents="none" so a SECOND tap falls through to this outer
  // Pressable and opens the chat.
  return (
    // A full-width row: no press wash, no scale (the wash read as a
    // blur over Chats and Friends). The whole width is tappable, side gutters included.
    <Pressable feedback="none" onPress={onPress ? () => onPress(item) : undefined}>
      <View style={styles.container}>
        {/* Avatar — wrapped only in Animated.View (no inner Pressable) so that
            the PrivacyShield's cover Pressable wins the responder fight on
            tap, matching the GlassOrb (pinned) structure exactly. The
            previous inner avatar Pressable competed with the cover and
            caused single taps to reach the outer row Pressable instead of
            triggering the per-shield reveal. */}
        <Animated.View
          style={[
            { position: "relative" },
            edgeAvatarStyle,
            hasActiveCall && {
              borderWidth: 2,
              borderColor: "#FF3B30",
              borderRadius: avatarVariant === "rounded" ? 14 : 28,
              padding: 2,
            },
          ]}
        >
          <PrivacyShield
            kind="avatar"
            coverBorderRadius={avatarVariant === "rounded" ? 14 : 9999}
            clipChildren
          >
            <UserAvatar
              displayName={displayName}
              avatarUrl={avatarUrl}
              size={showFriendStatus ? "medium" : "large"}
              variant={avatarVariant}
              showBadge={!showFriendStatus && item.conversation.conversation_type !== "GROUP"}
              badgeColor={statusColor}
              showMutedBadge={false}
              userId={
                item.conversation.conversation_type === "DIRECT"
                  ? item.otherUser?.user_id
                  : userId || undefined
              }
              encryptionKey={
                item.conversation.conversation_type === "DIRECT"
                  ? userAvatarInfo.encryptionKey
                  : undefined
              }
              isUserAvatar={userAvatarInfo.isCustom}
              isGroupAvatar={
                item.conversation.conversation_type === "GROUP" ||
                item.conversation.conversation_type === "CHANNEL"
              }
            />
          </PrivacyShield>
          {/* LIVE badge for active group calls */}
          {hasActiveCall && (
            <View
              style={{
                position: "absolute",
                bottom: -4,
                right: -4,
                flexDirection: "row",
                alignItems: "center",
                backgroundColor: "#FF3B30",
                paddingHorizontal: 6,
                paddingVertical: 3,
                borderRadius: 10,
                gap: 4,
                shadowColor: "#FF3B30",
                shadowOffset: { width: 0, height: 2 },
                shadowOpacity: 0.4,
                shadowRadius: 4,
                elevation: 4,
              }}
            >
              <Animated.View
                style={[
                  {
                    width: 6,
                    height: 6,
                    borderRadius: 3,
                    backgroundColor: "#FFFFFF",
                  },
                  liveDotStyle,
                ]}
              />
              <Text
                style={{ color: "#FFFFFF", fontSize: 9, fontWeight: "700", letterSpacing: 0.5 }}
              >
                LIVE
              </Text>
            </View>
          )}
        </Animated.View>

        {statusInfo ? (
          <View style={styles.friendContent}>
            <View style={styles.friendTextColumn}>
              <View style={styles.nameContainer}>
                <PrivacyShield
                  kind="text"
                  textPlaceholderLength={Math.min(displayName?.length ?? 8, 16)}
                >
                  <Text style={styles.name} numberOfLines={1}>
                    {displayName}
                  </Text>
                </PrivacyShield>
                {badgeColor && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.verifiedBadge}>
                      <IconSymbol name="checkmark.seal.fill" size={14} color={badgeColor} />
                    </View>
                  </PrivacyShield>
                )}
                {isPublicGroup && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.publicBadge}>
                      <IconSymbol
                        name={Platform.OS === "android" ? "globe" : "network"}
                        size={14}
                        color="#10B981"
                      />
                    </View>
                  </PrivacyShield>
                )}
                {item.isMuted && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.mutedBadge}>
                      <IconSymbol name="bell.slash.fill" size={12} color="#FF3B30" />
                    </View>
                  </PrivacyShield>
                )}
                {isPendingRequest && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.publicBadge}>
                      <IconSymbol name="envelope.badge" size={12} color="#F59E0B" />
                    </View>
                  </PrivacyShield>
                )}
              </View>
              <PrivacyShield
                kind="text"
                textPlaceholderLength={Math.min(statusInfo.label?.length ?? 12, 24)}
              >
                <Text
                  style={[styles.message, { color: statusInfo.color, marginRight: 0 }]}
                  numberOfLines={1}
                >
                  {statusInfo.label}
                </Text>
              </PrivacyShield>
            </View>
            {trustBadge && (
              <PrivacyShield kind="avatar">
                <View
                  style={[
                    styles.trustChip,
                    {
                      borderColor: `${TRUST_BADGE_COLOR[trustBadge]}55`,
                      backgroundColor: `${TRUST_BADGE_COLOR[trustBadge]}14`,
                    },
                  ]}
                >
                  <IconSymbol
                    name={trustBadge === "verified" ? "lock.shield.fill" : "shield.fill"}
                    size={12}
                    color={TRUST_BADGE_COLOR[trustBadge]}
                  />
                  <Text style={[styles.trustChipText, { color: TRUST_BADGE_COLOR[trustBadge] }]}>
                    {TRUST_BADGE_LABEL[trustBadge]}
                  </Text>
                </View>
              </PrivacyShield>
            )}
          </View>
        ) : (
          <View style={styles.content}>
            <View style={styles.header}>
              <View style={styles.nameContainer}>
                <PrivacyShield
                  kind="text"
                  textPlaceholderLength={Math.min(displayName?.length ?? 8, 16)}
                >
                  <Text style={styles.name} numberOfLines={1}>
                    {displayName}
                  </Text>
                </PrivacyShield>
                {badgeColor && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.verifiedBadge}>
                      <IconSymbol name="checkmark.seal.fill" size={14} color={badgeColor} />
                    </View>
                  </PrivacyShield>
                )}
                {isPublicGroup && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.publicBadge}>
                      <IconSymbol
                        name={Platform.OS === "android" ? "globe" : "network"}
                        size={14}
                        color="#10B981"
                      />
                    </View>
                  </PrivacyShield>
                )}
                {item.isMuted && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.mutedBadge}>
                      <IconSymbol name="bell.slash.fill" size={12} color="#FF3B30" />
                    </View>
                  </PrivacyShield>
                )}
                {isPendingRequest && (
                  <PrivacyShield kind="avatar">
                    <View style={styles.publicBadge}>
                      <IconSymbol name="envelope.badge" size={12} color="#F59E0B" />
                    </View>
                  </PrivacyShield>
                )}
              </View>
              {item.lastMessage && item.lastMessage.sent_at && (
                <Text style={styles.timestamp}>{formatTimestamp(item.lastMessage.sent_at)}</Text>
              )}
            </View>

            {!hideMessagePreview && (
              <View style={styles.messageRow}>
                <PrivacyShield
                  kind="text"
                  textPlaceholderLength={Math.min(messagePreview?.length ?? 12, 24)}
                  style={{ flex: 1 }}
                >
                  <Text
                    style={[styles.message, unreadCount > 0 && styles.messageUnread]}
                    numberOfLines={1}
                  >
                    {messagePreview}
                  </Text>
                </PrivacyShield>
                <View style={styles.badgesContainer}>
                  {/* The pause mark a parked message has: the creation of
                      this chat is parked, and the preview says so (MSG-015). */}
                  {item.creationParked && <MessageStatusIndicator status="PARKED" size={14} />}
                  {item.unreadMentionCount > 0 && (
                    <View style={styles.reactionBadge}>
                      <IconSymbol name="at" size={14} color={theme.colors.primary} />
                    </View>
                  )}
                  {item.unreadReactionCount > 0 && (
                    <View style={styles.reactionBadge}>
                      <IconSymbol name="heart.fill" size={14} color={theme.colors.primary} />
                    </View>
                  )}
                  {/* I-5: the number rolls up when it grows (UnreadBadge). */}
                  {unreadCount > 0 && (
                    <UnreadBadge
                      count={unreadCount}
                      style={styles.unreadBadge}
                      textStyle={styles.unreadText}
                    />
                  )}
                </View>
              </View>
            )}
          </View>
        )}
      </View>
    </Pressable>
  );
}

// React.memo with default shallow compare. Defense-in-depth for ChatsScreen
// FlatList: parent state changes (typing, subscription, presence) used to
// re-render every row; with memo + stable per-row handlers in ChatsScreen,
// only the row whose ConversationSummary actually changed re-renders.
const ChatListItem = React.memo(ChatListItemInner);
export default ChatListItem;
