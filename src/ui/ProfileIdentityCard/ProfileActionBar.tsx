/**
 * The profile's quick actions under the card (Message / Call /
 * Video / Search, or Space / Mute / Search / Settings). With `scroll` the bar
 * pins `pinTop` points from the top as the page passes it and turns compact: the
 * labels fade, the icons close up, and the bar's own surface comes in behind them
 * ("the bar simply darkens, with no line"). Never a shadow.
 *
 * Pinning is a translate on the UI thread (`pinOffset`), so the bar stays where
 * the screen laid it out, under the card, and nothing below it moves. Under
 * reduced motion the compact form is a switch with the reduced fade
 * (`compactProgress`). Each action is a `Pressable` (`@/ui/motion`).
 */

import React, { useCallback, useRef } from "react";
import { StyleSheet, Text, View } from "react-native";
import Animated, {
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";
import { Pressable, reducedFade, useReducedMotion, type HapticRole } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import { measureInScrollContent } from "./measureInContent";
import { compactProgress, pinOffset, surfaceProgress } from "./profileScroll";
import type { ProfileScroll } from "./useProfileScroll";

export interface ProfileAction {
  key: string;
  icon: IconSymbolName;
  label: string;
  /** The action's colour (the app's: Message blue, Call green…); also its fill when `filled`. */
  color: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  /** A solid button (the live Space, red). */
  filled?: boolean;
  haptic?: HapticRole;
  accessibilityLabel?: string;
}

export interface ProfileActionBarProps {
  actions: readonly ProfileAction[];
  /**
   * The screen's scroll state (`useProfileScroll`); none: the bar does not pin. The
   * bar may sit inside wrappers: it measures itself against the scroll content. Its
   * `zIndex` lifts it above its siblings only, so a wrapper of it needs one too.
   */
  scroll?: ProfileScroll;
  /** How far from the top of the scroll view the bar pins (under the screen's bar). */
  pinTop?: number;
  testID?: string;
}

/** How much the icons close up when compact (the label's room). */
const LABEL_ROOM = 16;

export function ProfileActionBar({ actions, scroll, pinTop = 0, testID }: ProfileActionBarProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const scrollY = scroll?.scrollY;
  // Where the bar sits in the scroll CONTENT (never `layout.y`, its parent's frame).
  const offsetTop = useSharedValue(0);
  const barRef = useRef<View>(null);
  const scrollRef = scroll?.scrollRef;
  const measure = useCallback(() => {
    const bar = barRef.current;
    if (!scrollRef || !bar) return;
    measureInScrollContent(bar, scrollRef.current as never, y => {
      offsetTop.value = y;
    });
  }, [scrollRef, offsetTop]);
  // The card above can change height without the bar's own frame changing: measure again.
  const cardHeight = scroll?.cardHeight;
  useAnimatedReaction(
    () => (cardHeight ? cardHeight.value : 0),
    (height, previous) => {
      if (height !== previous) runOnJS(measure)();
    },
    [measure],
  );

  const barStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: scrollY ? pinOffset(scrollY.value, offsetTop.value, pinTop) : 0 }],
  }));
  const progress = (): number => {
    "worklet";
    return scrollY ? compactProgress(scrollY.value, offsetTop.value, pinTop, reduced) : 0;
  };
  // Opaque by the time the bar pins, so nothing scrolling under it shows through.
  const surfaceStyle = useAnimatedStyle(() => {
    const p = scrollY ? surfaceProgress(scrollY.value, offsetTop.value, pinTop, reduced) : 0;
    return { opacity: reduced ? withTiming(p, reducedFade()) : p };
  });
  const labelStyle = useAnimatedStyle(() => {
    const p = progress();
    return { opacity: reduced ? withTiming(1 - p, reducedFade()) : 1 - p };
  });
  const iconStyle = useAnimatedStyle(() =>
    reduced ? { transform: [] } : { transform: [{ translateY: (progress() * LABEL_ROOM) / 2 }] },
  );

  return (
    <Animated.View
      ref={barRef}
      testID={testID}
      onLayout={measure}
      // Above the content it pins over; zIndex alone (an elevation would draw a shadow).
      style={[styles.bar, barStyle]}
    >
      <Animated.View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { backgroundColor: theme.colors.background },
          surfaceStyle,
        ]}
      />
      <View style={styles.row}>
        {actions.map(action => {
          const tint = action.filled ? theme.colors.text : action.color;
          return (
            <Pressable
              key={action.key}
              onPress={action.onPress}
              disabled={action.disabled}
              busy={action.busy}
              haptic={action.haptic ?? "light"}
              accessibilityRole="button"
              accessibilityLabel={action.accessibilityLabel ?? action.label}
              style={[
                styles.action,
                action.filled
                  ? { backgroundColor: action.color }
                  : {
                      backgroundColor: theme.colors.surface,
                      borderColor: theme.colors.border,
                      borderWidth: StyleSheet.hairlineWidth,
                    },
              ]}
            >
              <Animated.View style={iconStyle}>
                <IconSymbol name={action.icon} size={20} color={tint} />
              </Animated.View>
              <Animated.View style={labelStyle}>
                <Text style={[styles.label, { color: tint }]} numberOfLines={1}>
                  {action.label}
                </Text>
              </Animated.View>
            </Pressable>
          );
        })}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  bar: {
    zIndex: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  row: {
    flexDirection: "row",
    gap: 8,
  },
  action: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    paddingVertical: 10,
    borderRadius: 14,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
  },
});
