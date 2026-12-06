/**
 * The profile's tab strip (Media / Files / Groups, or Members /
 * Rooms / Media / Files): equal segments on a surface, and a pill that slides to
 * the chosen one ("A pill slides to the tab you pick").
 *
 * Controlled: the screen holds the chosen key and gets `onSelect`. The pill is a
 * translate on the UI thread (the `smooth` spring of `theme.motion`); under
 * reduced motion it does not travel: it is set in place and comes in with the
 * reduced fade. A screen reader hears a tab list, each tab with its selected
 * state and its place ("2 of 4").
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { StyleSheet, Text, View, type LayoutChangeEvent } from "react-native";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { Pressable, reducedFade, springFor, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import {
  pillMove,
  segmentOffset,
  segmentWidth,
  selectedIndex,
  TAB_STRIP_INSET,
} from "./tabGeometry";

export interface ProfileTab<K extends string> {
  key: K;
  label: string;
  /** A count beside the label (24 members); none: the label alone. */
  count?: number;
}

export interface ProfileTabsProps<K extends string> {
  tabs: readonly ProfileTab<K>[];
  selected: K;
  onSelect: (key: K) => void;
  /** What the list is, for a screen reader ("Shared with Maria"). */
  accessibilityLabel?: string;
  testID?: string;
}

export function ProfileTabs<K extends string>({
  tabs,
  selected,
  onSelect,
  accessibilityLabel,
  testID,
}: ProfileTabsProps<K>) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const [width, setWidth] = useState(0);
  // A key no tab has: thrown in development, no pill and no chosen tab in a release.
  const index = selectedIndex(
    tabs.map(t => t.key),
    selected,
  );
  const x = useSharedValue(0);
  const opacity = useSharedValue(1);

  const onLayout = useCallback((e: LayoutChangeEvent) => {
    setWidth(e.nativeEvent.layout.width);
  }, []);

  const pillWidth = segmentWidth(width, tabs.length);
  // Where the pill was last put: a first place or a new width is set, never travelled to.
  const last = useRef<{ width: number; index: number } | null>(null);
  useEffect(() => {
    const move = pillMove(last.current, { width, index }, reduced);
    last.current = { width, index };
    if (move === "none") return;
    const to = segmentOffset(width, tabs.length, index);
    if (move === "snap") {
      x.value = to;
    } else if (move === "fade") {
      x.value = to;
      opacity.value = 0;
      opacity.value = withTiming(1, reducedFade());
    } else {
      x.value = withSpring(to, springFor(theme.motion.spring.smooth));
    }
  }, [index, width, tabs.length, reduced, x, opacity, theme.motion.spring.smooth]);

  const pillStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateX: x.value }],
  }));

  return (
    <View
      testID={testID}
      onLayout={onLayout}
      accessibilityRole="tablist"
      accessibilityLabel={accessibilityLabel}
      style={[styles.strip, { backgroundColor: theme.colors.surface }]}
    >
      {width > 0 && index >= 0 ? (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.pill,
            { width: pillWidth, backgroundColor: theme.colors.primary },
            pillStyle,
          ]}
        />
      ) : null}
      {tabs.map((tab, i) => {
        const on = i === index;
        return (
          <Pressable
            key={tab.key}
            feedback="opacity"
            haptic="selection"
            onPress={() => {
              if (!on) onSelect(tab.key);
            }}
            accessibilityRole="tab"
            accessibilityState={{ selected: on }}
            accessibilityLabel={tab.count === undefined ? tab.label : `${tab.label}, ${tab.count}`}
            accessibilityHint={`${i + 1} of ${tabs.length}`}
            style={styles.tab}
          >
            <Text
              numberOfLines={1}
              style={[
                styles.label,
                { color: on ? theme.colors.background : theme.colors.textSecondary },
              ]}
            >
              {tab.label}
              {tab.count === undefined ? "" : ` ${tab.count}`}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  strip: {
    flexDirection: "row",
    padding: TAB_STRIP_INSET,
    borderRadius: 14,
  },
  pill: {
    position: "absolute",
    top: TAB_STRIP_INSET,
    bottom: TAB_STRIP_INSET,
    left: 0,
    borderRadius: 10,
  },
  tab: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 8,
  },
  label: {
    fontSize: 13,
    fontWeight: "600",
  },
});
