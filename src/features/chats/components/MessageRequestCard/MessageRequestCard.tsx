/**
 * MessageRequestCard Component
 * Card for displaying a message request with action buttons
 *
 * DIRECT: Accept | Decline | Block  (incoming DM)
 * GROUP:  Accept | Decline | Block  (group invite I received)
 * JOIN:   Approve | Reject | Ban   (someone wants to join my public group)
 */

import React, { useMemo } from "react";
import { View, Text, Pressable, StyleSheet } from "react-native";
import { useTheme } from "@/ui/theme";
import { UserAvatar, IconSymbol } from "@/ui";
import { Spinner } from "@/ui/motion";
import { TIER_COLORS, getTierDisplayName, type Tier } from "@/features/subscription";
import { createStyles } from "./MessageRequestCard.styles";

interface MessageRequestCardProps {
  /** Type of request */
  type: "DIRECT" | "GROUP" | "JOIN";
  /** Conversation ID */
  conversationId: string;
  /** Display title (username for DIRECT/JOIN, group name for GROUP) */
  title: string;
  /**
   * The person's card is on its way (a join request whose requester's name has not arrived yet):
   * the title says it is loading, in the app's muted loading style, instead of a placeholder name.
   */
  titleLoading?: boolean;
  /** Subtitle text */
  subtitle: string;
  /** Avatar URL */
  avatarUrl?: string;
  /** Sender user ID (for DIRECT avatar encryption) */
  senderId?: string;
  /** Avatar encryption key (for custom user avatars) */
  avatarEncryptionKey?: string;
  /** Whether this is a user avatar with raw key decryption */
  isUserAvatar?: boolean;
  /** User bio (for DIRECT) */
  bio?: string;
  /** Group description (for GROUP) */
  description?: string;
  /** Message preview (for DIRECT) */
  messagePreview?: string;
  /** Member count (for GROUP) */
  memberCount?: number;
  /** Handler for Accept button (or Approve for JOIN) */
  onAccept: () => void;
  /** Handler for Decline button (or Reject for JOIN) */
  onDecline?: () => void;
  /** Handler for Block button (DIRECT, GROUP) */
  onBlock?: () => void;
  /** Handler for Ban button (JOIN: ban the requester from the group) */
  onBan?: () => void;
  /** Sender's subscription/NFT tier — renders a tier badge next to the title
   *  for user-type requests (DIRECT/JOIN). Omitted for GROUP (title is a
   *  group name, not a user). */
  tier?: Tier;
}

export function MessageRequestCard({
  type,
  conversationId,
  title,
  titleLoading = false,
  subtitle,
  avatarUrl,
  senderId,
  avatarEncryptionKey,
  isUserAvatar,
  bio,
  description,
  messagePreview,
  memberCount,
  onAccept,
  onDecline,
  onBlock,
  onBan,
  tier,
}: MessageRequestCardProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);

  // Tier badge only for user-type requests (DIRECT/JOIN) — GROUP's title is a
  // group name. Mirrors the Add-Friend / Blocked-Users badge.
  const tierBadgeColor = tier && type !== "GROUP" ? TIER_COLORS[tier] : undefined;

  // Block is a person's own (a DM request, a group invitation); a join request
  // offers Ban instead, the GROUP's fact kept apart from the admin's blocks. The third button is whichever the screen gives a handler for.
  const showBlock = !!onBlock;
  const showBan = !!onBan;
  const visibleButtonCount = (onDecline ? 1 : 0) + (showBlock || showBan ? 1 : 0) + 1;
  const buttonStyle = visibleButtonCount === 3 ? styles.actionButtonThird : styles.actionButtonHalf;
  const acceptLabel = type === "JOIN" ? "Approve" : "Accept";
  const declineLabel = type === "JOIN" ? "Reject" : "Decline";
  const avatarVariant = type === "GROUP" ? "rounded" : "circular";

  return (
    <View style={styles.container}>
      <View style={styles.content}>
        {/* Header with avatar and text */}
        <View style={styles.header}>
          <View style={styles.avatarContainer}>
            <UserAvatar
              avatarUrl={avatarUrl}
              displayName={titleLoading ? undefined : title}
              size={50}
              variant={avatarVariant}
              userId={senderId}
              encryptionKey={avatarEncryptionKey}
              isUserAvatar={isUserAvatar}
              isGroupAvatar={type === "GROUP" || type === "JOIN"}
            />
          </View>
          <View style={styles.headerText}>
            {titleLoading ? (
              <View
                style={tierBadgeStyles.nameLine}
                accessible
                accessibilityRole="progressbar"
                accessibilityLabel="Loading their name"
                accessibilityState={{ busy: true }}
                testID="request-card-name-loading"
              >
                <Spinner size={16} tone="muted" />
                <Text
                  style={[tierBadgeStyles.loading, { color: theme.colors.textSecondary }]}
                  numberOfLines={1}
                >
                  Loading…
                </Text>
              </View>
            ) : (
              <View style={tierBadgeStyles.nameLine}>
                <Text style={[styles.title, tierBadgeStyles.titleShrink]} numberOfLines={1}>
                  {title}
                </Text>
                {tierBadgeColor && tier && (
                  <>
                    <IconSymbol name="checkmark.seal.fill" size={14} color={tierBadgeColor} />
                    <View
                      style={[
                        tierBadgeStyles.tierBadge,
                        {
                          backgroundColor: `${tierBadgeColor}26`,
                          borderColor: `${tierBadgeColor}55`,
                        },
                      ]}
                    >
                      <Text style={[tierBadgeStyles.tierBadgeText, { color: tierBadgeColor }]}>
                        {getTierDisplayName(tier)}
                      </Text>
                    </View>
                  </>
                )}
              </View>
            )}
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
            {bio && type === "DIRECT" ? (
              <Text style={styles.bio} numberOfLines={2}>
                {bio}
              </Text>
            ) : null}
            {description && type === "GROUP" ? (
              <Text style={styles.bio} numberOfLines={1} ellipsizeMode="tail">
                {description}
              </Text>
            ) : null}
          </View>
        </View>

        {/* Message preview for DIRECT */}
        {type === "DIRECT" && messagePreview && (
          <View style={styles.messagePreview}>
            <Text style={styles.messageText} numberOfLines={2}>
              {messagePreview.startsWith("{") ? "[Encrypted message]" : messagePreview}
            </Text>
          </View>
        )}

        {/* Member count for GROUP */}
        {type === "GROUP" && memberCount !== undefined && (
          <View style={styles.memberCount}>
            <IconSymbol name="person.2.fill" size={14} color={theme.colors.textSecondary} />
            <Text style={styles.memberCountText}>
              {memberCount} {memberCount === 1 ? "member" : "members"}
            </Text>
          </View>
        )}

        {/* Action buttons */}
        <View style={styles.actions}>
          {/* Accept / Approve — always shown */}
          <Pressable style={[buttonStyle, styles.acceptButton]} onPress={onAccept}>
            <Text style={styles.acceptText}>{acceptLabel}</Text>
          </Pressable>

          {/* Decline / Reject */}
          {onDecline && (
            <Pressable style={[buttonStyle, styles.declineButton]} onPress={onDecline}>
              <Text style={styles.declineText}>{declineLabel}</Text>
            </Pressable>
          )}

          {/* Block */}
          {showBlock && (
            <Pressable style={[buttonStyle, styles.blockButton]} onPress={onBlock}>
              <Text style={styles.blockText}>Block</Text>
            </Pressable>
          )}

          {/* Ban (a join request) */}
          {showBan && (
            <Pressable style={[buttonStyle, styles.blockButton]} onPress={onBan}>
              <Text style={styles.blockText}>Ban</Text>
            </Pressable>
          )}
        </View>
      </View>
    </View>
  );
}

// Tier badge styling — mirrors tierGateStyles in UserSearchModal so the badge
// reads identically across Add-Friend, Blocked Users, and Chat Requests.
const tierBadgeStyles = StyleSheet.create({
  nameLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  titleShrink: {
    flexShrink: 1,
  },
  // The link preview's loading line (`LinkPreviewLoadingCard`): the same size, muted.
  loading: {
    fontSize: 14,
  },
  tierBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    borderWidth: 1,
  },
  tierBadgeText: {
    fontSize: 9,
    fontWeight: "700",
    letterSpacing: 0.5,
  },
});
