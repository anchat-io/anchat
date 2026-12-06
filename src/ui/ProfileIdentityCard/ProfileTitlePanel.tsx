/**
 * A friend's title panel in the bar over the cover, as the own profile's
 * in Settings: a glass panel beside the back button, with the small avatar and the
 * name. It comes in as the hero's avatar scrolls up under the bar: the avatar's slot
 * opens and it grows in (`TitleAvatarSlot`, the range from `titleAvatarRange`) and the
 * panel and the name fade in with it, on the UI thread. Reduced motion: the reduced
 * fade at half way, nothing grows.
 *
 * Surfaces as the back button's (InnerGlassHeader `overCover`): liquid glass where iOS
 * has it, a blur on older iOS, solid dark on Android. The animated layer sits OUTSIDE
 * the glass (animated content inside a GlassView can fail to composite).
 *
 * A group's panel (its profile) takes the avatar's shape, as the chat header's pill
 * does: `avatarRadius` set, the panel's corner is the avatar's plus the inset around it,
 * so a rounded-square avatar sits in a rounded-square panel; none, a round pill.
 *
 * The avatar (shielded by the slot) and the name (shielded here) are the person's or
 * the group's.
 */

import React, { type ReactNode } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { BlurView } from "expo-blur";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import Animated, { useAnimatedStyle, withTiming, type SharedValue } from "react-native-reanimated";
import { PrivacyShield } from "@/features/touchReveal";
import { reducedFade, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { TITLE_ROW_GAP, TitleAvatarSlot } from "./TitleAvatarSlot";
import { TITLE_AVATAR_SIZE, titleAvatarProgress } from "./titleAvatarScroll";

export interface ProfileTitlePanelProps {
  /** A small avatar (`TITLE_AVATAR_SIZE`), drawn by the screen. Shielded by the slot. */
  avatar: ReactNode;
  /** The name as the screen resolved it (`peerDisplayName`). */
  name: string;
  /** The page's scroll offset (`useProfileScroll().scrollY`). */
  scrollY: SharedValue<number>;
  /** The scroll range over which it comes in (`titleAvatarRange`). */
  from: number;
  to: number;
  /** The small avatar's corner (a group's rounded square); none: a circle in a round pill. */
  avatarRadius?: number;
}

export function ProfileTitlePanel({
  avatar,
  name,
  scrollY,
  from,
  to,
  avatarRadius,
}: ProfileTitlePanelProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const hasGlassSupport = isLiquidGlassAvailable();

  const panelStyle = useAnimatedStyle(() => {
    const p = titleAvatarProgress(scrollY.value, from, to, reduced);
    return { opacity: reduced ? withTiming(p, reducedFade()) : p };
  });

  const shape =
    avatarRadius === undefined ? null : { borderRadius: avatarRadius + PANEL_AVATAR_INSET };
  const row = (
    <View style={styles.row}>
      <TitleAvatarSlot
        picture={avatar}
        scrollY={scrollY}
        from={from}
        to={to}
        avatarRadius={avatarRadius}
      />
      <PrivacyShield kind="text" style={styles.nameShield}>
        <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>
          {name}
        </Text>
      </PrivacyShield>
    </View>
  );

  return (
    <Animated.View
      style={[styles.wrap, panelStyle]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {hasGlassSupport ? (
        <GlassView glassEffectStyle="regular" isInteractive style={[styles.panel, shape]}>
          {row}
        </GlassView>
      ) : Platform.OS === "android" ? (
        <View style={[styles.panel, styles.android, shape]}>{row}</View>
      ) : (
        <BlurView intensity={80} tint="dark" style={[styles.panel, styles.blur, shape]}>
          {row}
        </BlurView>
      )}
    </Animated.View>
  );
}

const PANEL_HEIGHT = 44;
/** Between the small avatar and the panel's edge, above and below it. */
const PANEL_AVATAR_INSET = (PANEL_HEIGHT - TITLE_AVATAR_SIZE) / 2;

const styles = StyleSheet.create({
  wrap: {
    flexShrink: 1,
    minWidth: 0,
  },
  panel: {
    height: PANEL_HEIGHT,
    borderRadius: PANEL_HEIGHT / 2,
    overflow: "hidden",
    justifyContent: "center",
    paddingHorizontal: 14,
  },
  android: {
    backgroundColor: "rgba(40, 40, 40, 0.95)",
  },
  blur: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: TITLE_ROW_GAP,
    minWidth: 0,
  },
  nameShield: {
    flexShrink: 1,
    minWidth: 0,
  },
  name: {
    flexShrink: 1,
    fontSize: 17,
    fontWeight: "700",
  },
});
