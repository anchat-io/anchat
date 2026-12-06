/**
 * The small avatar in a profile's title panel (Settings' own, a friend's): its slot
 * opens (width 0 to 28, the title row's gap taken back) and the avatar fades and grows
 * in as the hero's avatar scrolls up under the bar (`titleAvatarScroll.ts`), on the UI
 * thread. Reduced motion: the reduced fade at half way, nothing grows.
 *
 * The picture is handed in by the screen and drawn inside its `PrivacyShield` here.
 */

import React, { type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, withTiming, type SharedValue } from "react-native-reanimated";
import { PrivacyShield } from "@/features/touchReveal";
import { reducedFade, useReducedMotion } from "@/ui/motion";
import {
  TITLE_AVATAR_MIN_SCALE,
  TITLE_AVATAR_SIZE,
  titleAvatarProgress,
} from "./titleAvatarScroll";

/** The title row's own gap (GlassHeader `titleRow`, the friend's panel): taken back while the slot is shut. */
export const TITLE_ROW_GAP = 10;

export interface TitleAvatarSlotProps {
  /** A `TITLE_AVATAR_SIZE` avatar, drawn by the screen. */
  picture: ReactNode;
  /** The page's scroll offset. */
  scrollY: SharedValue<number>;
  /** The scroll range over which it comes in (`titleAvatarRange`). */
  from: number;
  to: number;
  /** The picture's corner (a group's rounded square); none: a circle. */
  avatarRadius?: number;
}

export function TitleAvatarSlot({
  picture,
  scrollY,
  from,
  to,
  avatarRadius,
}: TitleAvatarSlotProps) {
  const reduced = useReducedMotion();

  const slotStyle = useAnimatedStyle(() => {
    const p = titleAvatarProgress(scrollY.value, from, to, reduced);
    return { width: TITLE_AVATAR_SIZE * p, marginRight: -TITLE_ROW_GAP * (1 - p) };
  });
  const avatarStyle = useAnimatedStyle(() => {
    const p = titleAvatarProgress(scrollY.value, from, to, reduced);
    return reduced
      ? { opacity: withTiming(p, reducedFade()), transform: [] }
      : {
          opacity: p,
          transform: [{ scale: TITLE_AVATAR_MIN_SCALE + (1 - TITLE_AVATAR_MIN_SCALE) * p }],
        };
  });

  return (
    <Animated.View
      style={[styles.slot, slotStyle]}
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {/* At the slot's start whatever its width, so the avatar never slides sideways. */}
      <Animated.View style={[styles.avatar, avatarStyle]}>
        <PrivacyShield
          kind="avatar"
          coverBorderRadius={avatarRadius ?? TITLE_AVATAR_SIZE / 2}
          clipChildren
        >
          <View style={styles.picture}>{picture}</View>
        </PrivacyShield>
      </Animated.View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  slot: {
    height: TITLE_AVATAR_SIZE,
  },
  avatar: {
    position: "absolute",
    left: 0,
    top: 0,
  },
  picture: {
    width: TITLE_AVATAR_SIZE,
    height: TITLE_AVATAR_SIZE,
  },
});
