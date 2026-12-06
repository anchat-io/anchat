/**
 * GlassOrb Component
 * visionOS-style glass sphere for pinned conversations
 * Features: liquid glass, depth shadow, press animation
 */

import React, { useEffect, useMemo } from "react";
import { View, Text, Pressable, Platform } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useTheme } from "@/ui/theme";
import { UserAvatar, IconSymbol } from "@/ui";
import { PrivacyShield } from "@/features/touchReveal";
import { UnreadBadge } from "@/ui/UnreadBadge";
import { createStyles } from "./GlassOrb.styles";

interface GlassOrbProps {
  avatarUrl?: string;
  /** Group/room name — shown as the label and used for avatar initials. */
  name: string;
  userId?: string;
  conversationId?: string;
  unreadCount: number;
  unreadReactionCount?: number;
  unreadMentionCount?: number;
  isGroup: boolean;
  isMuted?: boolean;
  /** Tier badge color shown inline next to the name (DM only). */
  badgeColor?: string | null;
  /** Whether to render the green PUBLIC indicator inline next to the name. */
  isPublic?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
  encryptionKey?: string;
  isUserAvatar?: boolean;
}

export default function GlassOrb({
  avatarUrl,
  name,
  userId,
  conversationId,
  unreadCount,
  unreadReactionCount = 0,
  unreadMentionCount = 0,
  isGroup,
  isMuted = false,
  badgeColor = null,
  isPublic = false,
  onPress,
  onLongPress,
  encryptionKey,
  isUserAvatar,
}: GlassOrbProps) {
  const { theme } = useTheme();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = isLiquidGlassAvailable();
  const hasUnread = unreadCount > 0;
  const hasReactions = unreadReactionCount > 0;
  const hasMentions = unreadMentionCount > 0;
  // Any notification activity (new message, mention, or reaction) draws
  // a pulsing primary-colored ring around the orb; unread messages also
  // carry their count (the rolling badge below).
  const hasNotification = hasUnread || hasReactions || hasMentions;

  // Slow, gentle pulse — keeps a visible floor (0.45) so the ring never
  // disappears, just dims and brightens between 0.45 → 1.0.
  const pulse = useSharedValue(hasNotification ? 0.45 : 1);
  useEffect(() => {
    if (hasNotification) {
      pulse.value = withRepeat(
        withTiming(1, { duration: 1600, easing: Easing.inOut(Easing.ease) }),
        -1,
        true,
      );
    } else {
      pulse.value = 1;
    }
  }, [hasNotification, pulse]);

  const borderPulseStyle = useAnimatedStyle(() => {
    if (!hasNotification) return {};
    return { opacity: pulse.value };
  }, [hasNotification]);

  // Display name (truncated)
  const displayName = name.length > 8 ? name.substring(0, 8) + "..." : name;

  // Orb content (avatar)
  const orbContent = (
    <View style={isGroup ? styles.avatarContainerRounded : styles.avatarContainer}>
      <PrivacyShield kind="avatar" coverBorderRadius={isGroup ? 14 : 9999} clipChildren>
        <UserAvatar
          displayName={name}
          avatarUrl={avatarUrl}
          size="large"
          variant={isGroup ? "rounded" : "circular"}
          showBadge={false}
          showMutedBadge={false}
          conversationId={isGroup ? conversationId : undefined}
          userId={isGroup ? undefined : userId}
          encryptionKey={encryptionKey}
          isUserAvatar={isUserAvatar}
          isGroupAvatar={isGroup}
        />
      </PrivacyShield>
    </View>
  );

  return (
    <Pressable onPress={onPress} onLongPress={onLongPress} delayLongPress={500}>
      <View style={styles.container}>
        {/* Orb stays visually stable; a separate ring overlay below
            carries the pulsing primary border. */}
        <View>
          {hasGlassSupport ? (
            <GlassView
              style={[
                isGroup ? styles.glassOrbRounded : styles.glassOrb,
                isMuted && styles.mutedOrb,
              ]}
              glassEffectStyle="regular"
            >
              {orbContent}
            </GlassView>
          ) : (
            <View
              style={[
                isGroup ? styles.fallbackOrbRounded : styles.fallbackOrb,
                isMuted && styles.mutedOrb,
              ]}
            >
              {orbContent}
            </View>
          )}
          {hasNotification && (
            <Animated.View
              pointerEvents="none"
              style={[
                isGroup ? styles.notificationRingRounded : styles.notificationRing,
                { borderColor: theme.colors.primary },
                borderPulseStyle,
              ]}
            />
          )}
          {/* The unread count, as a chat row's (I-5): it rolls up when it grows, and the
              badge pops when it appears (0 → 1, it mounts). */}
          {hasUnread && (
            <UnreadBadge
              count={unreadCount}
              style={styles.unreadBadge}
              textStyle={styles.unreadText}
            />
          )}
        </View>

        {/* Name + inline indicators below orb */}
        <View style={styles.nameRow}>
          <PrivacyShield kind="text">
            <Text style={styles.nameInRow} numberOfLines={1}>
              {displayName}
            </Text>
          </PrivacyShield>
          {badgeColor && (
            <PrivacyShield kind="avatar">
              <IconSymbol name="checkmark.seal.fill" size={12} color={badgeColor} />
            </PrivacyShield>
          )}
          {isPublic && (
            <PrivacyShield kind="avatar">
              <IconSymbol
                name={Platform.OS === "android" ? "globe" : "network"}
                size={12}
                color="#10B981"
              />
            </PrivacyShield>
          )}
          {isMuted && (
            <PrivacyShield kind="avatar">
              <IconSymbol name="bell.slash.fill" size={11} color="#FF3B30" />
            </PrivacyShield>
          )}
        </View>
      </View>
    </Pressable>
  );
}
