import React from "react";
// READ-ONLY use of StatusBar.currentHeight — the exception is justified here.
//
// The rule exists because RN's <StatusBar> applies `translucent:false` on first
// mount and keyboard-controller turns that into a permanent app-wide top-inset
// loss on Android. That is about MANAGING the bar — setBarStyle,
// setHidden, rendering <StatusBar>. This file does none of it: the single use
// (`Math.max(insets.top, StatusBar.currentHeight ?? 0)`, ~line 410) reads a
// height so the header clears the cutout AND the status band on devices where
// insets.top under-reports. Deleting the read would regress that spacing.
//
// The rule is stated on the IMPORT, so it cannot tell a read from a mutation;
// the exception lives here rather than in eslint.config.mjs so the reasoning
// sits next to the use it justifies.
// eslint-disable-next-line no-restricted-imports
import { View, Text, TouchableOpacity, Platform, StatusBar } from "react-native";
import Animated, { useAnimatedStyle, SharedValue } from "react-native-reanimated";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { UserAvatar } from "@/ui/UserAvatar";
import { PrivacyShield } from "@/features/touchReveal";
import { styles } from "./ChatHeader.styles";

/** The avatar inside the title pill: 48 (the pill) less 4 on each side, so the pill hugs it. */
const INLINE_AVATAR_SIZE = 40;
/** A group avatar's corner at that size (UserAvatar's rounded variant). */
const INLINE_ROUNDED_RADIUS = 10;

import { headerTopInset } from "@/ui/headerTopInset";

interface ChatHeaderProps {
  title: string;
  subtitle?: string;
  /**
   * Name the AVATAR derives its fallback initial from. Defaults to `title`.
   *
   * Split from `title` because the two are not the same string once a room is
   * open: the title becomes "<emoji> <room name>" for the user to read, while
   * the avatar still represents the parent GROUP. Feeding the composed title to
   * the initial generator took `charAt(0)` of an emoji — half of a surrogate
   * pair — which renders as the replacement character. Pass the plain group /
   * peer name here.
   */
  avatarName?: string;
  avatarUrl?: string;
  onBackPress: () => void;
  onProfilePress?: () => void;
  rightAction?: React.ReactNode;
  /**
   * A 1:1 conversation's voice and video call: drawn at the header's right,
   * where the avatar was; the avatar moved into the title pill, at its left. Absent where no
   * 1:1 call exists (a group, the compose screen).
   */
  onVoiceCall?: () => void;
  onVideoCall?: () => void;
  /** The chat's search: beside the calls in a 1:1 chat, alone in a group. */
  onSearch?: () => void;
  // For encrypted group avatars
  conversationId?: string;
  userId?: string;
  encryptionKey?: string;
  // For custom user avatars (raw key decryption)
  isUserAvatar?: boolean;
  // For group/room avatars (plaintext IPFS — bypass the encryption guard
  // in UserAvatar that refuses bare CIDs without decryption context).
  isGroupAvatar?: boolean;
  // For status indicator in direct chats
  statusColor?: string;
  showStatusDot?: boolean;
  // Avatar shape variant
  avatarVariant?: "circular" | "rounded";
  // Live call indicator
  hasActiveCall?: boolean;
  onJoinCall?: () => void;
  liveDotOpacity?: SharedValue<number>;
}

export function ChatHeader({
  title,
  subtitle,
  avatarName,
  avatarUrl,
  onBackPress,
  onProfilePress,
  rightAction,
  onVoiceCall,
  onVideoCall,
  onSearch,
  conversationId,
  userId,
  encryptionKey,
  isUserAvatar,
  isGroupAvatar,
  statusColor,
  showStatusDot,
  avatarVariant = "circular",
  hasActiveCall,
  onJoinCall,
  liveDotOpacity,
}: ChatHeaderProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  // Connection status (offline / reconnecting) deliberately does NOT render
  // here — the global indicator on the main-screen header (GlassHeader) is the
  // single surface for it. The chat header always shows the real subtitle.
  const hasGlassSupport = isLiquidGlassAvailable();

  // Rapid-tap dedupe for both profile entry points (avatar + header info
  // area) is handled at the navigation layer: `onProfilePress` ends in a
  // useGuardedRouter push, which drops duplicate pushes of the same route
  // regardless of which surface fired them.
  const guardedProfilePress = onProfilePress;

  // Animated style for live dot
  const liveDotStyle = useAnimatedStyle(() => ({
    opacity: liveDotOpacity?.value ?? 1,
  }));

  const renderGlassButton = (
    onPress: () => void,
    children: React.ReactNode,
    style?: any,
    disabled?: boolean,
  ) => {
    if (hasGlassSupport) {
      return (
        <GlassView
          style={[styles.headerGlassButton, style]}
          glassEffectStyle="regular"
          isInteractive
        >
          <TouchableOpacity
            style={styles.headerButtonContent}
            onPress={onPress}
            activeOpacity={0.7}
            disabled={disabled}
          >
            {children}
          </TouchableOpacity>
        </GlassView>
      );
    }

    if (Platform.OS === "android") {
      return (
        <View
          style={[styles.headerGlassButton, style, { backgroundColor: "rgba(40, 40, 40, 0.95)" }]}
        >
          <TouchableOpacity
            style={styles.headerButtonContent}
            onPress={onPress}
            activeOpacity={0.7}
            disabled={disabled}
          >
            {children}
          </TouchableOpacity>
        </View>
      );
    }

    return (
      <BlurView
        intensity={80}
        tint="dark"
        style={[styles.headerGlassButton, style, { backgroundColor: "rgba(255, 255, 255, 0.08)" }]}
      >
        <TouchableOpacity
          style={styles.headerButtonContent}
          onPress={onPress}
          activeOpacity={0.7}
          disabled={disabled}
        >
          {children}
        </TouchableOpacity>
      </BlurView>
    );
  };

  // The avatar inside the title pill, at its left. A live call still rings it in red.
  const renderInlineAvatar = () => {
    const radius = avatarVariant === "rounded" ? INLINE_ROUNDED_RADIUS : 9999;
    const avatar = (
      <PrivacyShield kind="avatar" coverBorderRadius={radius} clipChildren>
        <UserAvatar
          displayName={avatarName ?? title}
          avatarUrl={avatarUrl}
          size={INLINE_AVATAR_SIZE}
          variant={avatarVariant}
          conversationId={conversationId}
          userId={userId}
          encryptionKey={encryptionKey}
          isUserAvatar={isUserAvatar}
          isGroupAvatar={isGroupAvatar}
        />
      </PrivacyShield>
    );
    return (
      <View
        style={[
          styles.inlineAvatar,
          hasActiveCall && { borderWidth: 2, borderColor: "#FF3B30", borderRadius: radius },
        ]}
      >
        {avatar}
      </View>
    );
  };

  const renderCallButtons = () => (
    <View style={styles.callButtons}>
      {onSearch &&
        renderGlassButton(
          onSearch,
          <IconSymbol name="magnifyingglass" size={20} color={theme.colors.text} />,
        )}
      {onVoiceCall &&
        renderGlassButton(
          onVoiceCall,
          <IconSymbol name="phone.fill" size={20} color={theme.colors.text} />,
        )}
      {onVideoCall &&
        renderGlassButton(
          onVideoCall,
          <IconSymbol name="video.fill" size={20} color={theme.colors.text} />,
        )}
    </View>
  );

  // The pill takes the avatar's shape: round around a person's round avatar,
  // a rounded square around a group's, its corner the avatar's plus the 4 between them.
  const pillShape = { borderRadius: avatarVariant === "rounded" ? INLINE_ROUNDED_RADIUS + 4 : 24 };

  const renderInfoSection = () => {
    const content = (
      <View style={styles.headerInfoRow}>
        {renderInlineAvatar()}
        <View style={styles.headerText}>
          <PrivacyShield kind="text" textPlaceholderLength={Math.min(title?.length ?? 8, 16)}>
            <Text style={[styles.contactName, { color: theme.colors.text }]} numberOfLines={1}>
              {title}
            </Text>
          </PrivacyShield>
          {subtitle && (
            <View style={styles.statusRow}>
              {showStatusDot && (
                <View
                  style={[
                    styles.onlineDot,
                    { backgroundColor: statusColor || theme.colors.textSecondary },
                  ]}
                />
              )}
              {subtitle.includes("E2EE Encrypted") ? (
                <>
                  <IconSymbol name="lock.fill" size={14} color={theme.colors.textSecondary} />
                  <PrivacyShield kind="text">
                    <Text
                      numberOfLines={1}
                      style={[
                        styles.onlineStatus,
                        { color: statusColor || theme.colors.textSecondary, marginLeft: 4 },
                      ]}
                    >
                      E2EE Encrypted
                    </Text>
                  </PrivacyShield>
                </>
              ) : subtitle.includes(", ") && subtitle.toLowerCase().includes("online") ? (
                <PrivacyShield kind="text">
                  <Text
                    numberOfLines={1}
                    style={[styles.onlineStatus, { color: theme.colors.textSecondary }]}
                  >
                    {subtitle.split(", ")[0]}
                    {", "}
                    <Text style={{ color: theme.colors.success }}>{subtitle.split(", ")[1]}</Text>
                  </Text>
                </PrivacyShield>
              ) : (
                <PrivacyShield kind="text">
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.onlineStatus,
                      { color: statusColor || theme.colors.textSecondary },
                    ]}
                  >
                    {subtitle}
                  </Text>
                </PrivacyShield>
              )}
            </View>
          )}
        </View>
      </View>
    );

    if (hasGlassSupport) {
      return (
        <GlassView
          style={[styles.headerInfoGlass, pillShape]}
          glassEffectStyle="regular"
          isInteractive
        >
          {content}
        </GlassView>
      );
    }

    if (Platform.OS === "android") {
      return (
        <View
          style={[styles.headerInfoGlass, pillShape, { backgroundColor: "rgba(40, 40, 40, 0.95)" }]}
        >
          {content}
        </View>
      );
    }

    return (
      <BlurView
        intensity={80}
        tint="dark"
        style={[
          styles.headerInfoGlass,
          pillShape,
          { backgroundColor: "rgba(255, 255, 255, 0.08)" },
        ]}
      >
        {content}
      </BlurView>
    );
  };

  // Render LIVE indicator button for center
  const renderLiveIndicator = () => {
    if (!hasActiveCall) return null;

    const liveContent = (
      <TouchableOpacity
        style={{
          flexDirection: "row",
          alignItems: "center",
          paddingHorizontal: 16,
          paddingVertical: 8,
          gap: 8,
        }}
        onPress={onJoinCall}
        activeOpacity={0.7}
      >
        <Animated.View
          style={[
            {
              width: 10,
              height: 10,
              borderRadius: 5,
              backgroundColor: "#FFFFFF",
            },
            liveDotStyle,
          ]}
        />
        <Text style={{ color: "#FFFFFF", fontSize: 14, fontWeight: "700", letterSpacing: 0.5 }}>
          LIVE
        </Text>
        <IconSymbol name="chevron.right" size={14} color="#FFFFFF" />
      </TouchableOpacity>
    );

    if (hasGlassSupport) {
      return (
        <GlassView
          style={{
            borderRadius: 20,
            overflow: "hidden",
            backgroundColor: "rgba(255, 59, 48, 0.9)",
          }}
          glassEffectStyle="regular"
          isInteractive
        >
          {liveContent}
        </GlassView>
      );
    }

    return (
      <View
        style={{
          borderRadius: 20,
          overflow: "hidden",
          backgroundColor: "#FF3B30",
          shadowColor: "#FF3B30",
          shadowOffset: { width: 0, height: 4 },
          shadowOpacity: 0.4,
          shadowRadius: 8,
          elevation: 8,
        }}
      >
        {liveContent}
      </View>
    );
  };

  return (
    <View
      style={[
        styles.header,
        {
          // NEVER subtract from the safe-area inset — the old `insets.top - 8`
          // intruded into the display cutout, so the header/back/avatar touched
          // the punch-hole camera on Android devices whose cutout sits in the
          // status-bar band. Clear BOTH the cutout inset AND the status bar.
          top: headerTopInset(insets.top),
        },
      ]}
      pointerEvents="box-none"
    >
      <View pointerEvents="auto">
        {renderGlassButton(
          onBackPress,
          <IconSymbol name="chevron.left" size={22} color={theme.colors.text} />,
        )}
      </View>

      <View pointerEvents="auto" style={styles.headerCenter}>
        {hasActiveCall ? (
          renderLiveIndicator()
        ) : (
          <TouchableOpacity
            style={styles.headerInfoContainer}
            onPress={guardedProfilePress}
            activeOpacity={0.7}
            disabled={!onProfilePress}
          >
            {renderInfoSection()}
          </TouchableOpacity>
        )}
      </View>

      <View pointerEvents="auto">
        {rightAction && !hasActiveCall ? (
          <View>{rightAction}</View>
        ) : onVoiceCall || onVideoCall ? (
          renderCallButtons()
        ) : onSearch ? (
          renderGlassButton(
            onSearch,
            <IconSymbol name="magnifyingglass" size={20} color={theme.colors.text} />,
          )
        ) : (
          // Keeps the title pill centred where the header has nothing on its right.
          <View style={styles.rightSpacer} />
        )}
      </View>
    </View>
  );
}
