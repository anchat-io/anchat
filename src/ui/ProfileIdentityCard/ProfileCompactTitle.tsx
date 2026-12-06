/**
 * The name in the screen's bar once the card has scrolled away ("the name appears in the bar").
 * The screen puts it in its header; it fades
 * and rises in over the last third of the card's height (`titleProgress`), on the
 * UI thread, from the same scroll value the card reads. Reduced motion: the
 * reduced fade at half way, no rise.
 *
 * The avatar and the name are inside their `PrivacyShield`s, as on the card.
 */

import React, { type ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, { useAnimatedStyle, withTiming } from "react-native-reanimated";
import { PrivacyShield } from "@/features/touchReveal";
import { reducedFade, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { titleProgress } from "./profileScroll";
import type { ProfileScroll } from "./useProfileScroll";

export interface ProfileCompactTitleProps {
  /** A small avatar (about 28 points), drawn by the screen. Shielded here. */
  avatar?: ReactNode;
  avatarSize?: number;
  /** The avatar's corner radius; a circle (`avatarSize / 2`) by default. The shield clips to it. */
  avatarRadius?: number;
  /** The name as the screen resolved it (`peerDisplayName`, a group's name). */
  name: string;
  /** The screen's scroll state (`useProfileScroll`), the same the card is given. */
  scroll: ProfileScroll;
}

/** How far the title rises as it comes in. */
const RISE = 6;

export function ProfileCompactTitle({
  avatar,
  avatarSize = 28,
  avatarRadius,
  name,
  scroll,
}: ProfileCompactTitleProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const { scrollY, cardHeight } = scroll;
  const style = useAnimatedStyle(() => {
    const p = titleProgress(scrollY.value, cardHeight.value, reduced);
    return reduced
      ? { opacity: withTiming(p, reducedFade()), transform: [] }
      : { opacity: p, transform: [{ translateY: (1 - p) * RISE }] };
  });

  return (
    <Animated.View style={[styles.row, style]}>
      {avatar ? (
        <PrivacyShield
          kind="avatar"
          coverBorderRadius={avatarRadius ?? avatarSize / 2}
          clipChildren
        >
          <View style={{ width: avatarSize, height: avatarSize }}>{avatar}</View>
        </PrivacyShield>
      ) : null}
      <PrivacyShield kind="text">
        <Text style={[styles.name, { color: theme.colors.text }]} numberOfLines={1}>
          {name}
        </Text>
      </PrivacyShield>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minWidth: 0,
  },
  name: {
    flexShrink: 1,
    fontSize: 16,
    fontWeight: "700",
  },
});
