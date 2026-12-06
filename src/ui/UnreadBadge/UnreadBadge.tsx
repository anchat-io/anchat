/**
 * The unread badge with I-5's roll (`unreadRoll.ts` for when it rolls): a chat row's, a
 * pinned orb's, and the header's waiting count (ST-1).
 *
 * The new number rises into the badge from below while the old one leaves at
 * the top, and the badge swells once. The row must stay mounted across the
 * change for this to show at all: the chat list keys a row by its conversation
 * alone (`ChatsScreen`).
 *
 * Under reduced motion nothing moves: the new number fades in over 100 ms.
 */
import React, { useEffect, useLayoutEffect, useState } from "react";
import {
  StyleSheet,
  View,
  Text,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { reducedFade, springFor, timingFor, useReducedMotion } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { rollsFrom, unreadLabel } from "./unreadRoll";

/** The window the numbers roll through, in points: one line of the badge's text. */
export const UNREAD_ROLL_LINE = 16;
/** How far the badge swells at an arrival. */
const BUMP_SCALE = 1.25;

/** The badge's swell: up on the press duration, back on the press spring. */
function pop() {
  return withSequence(
    withTiming(1, timingFor(false, motion.duration.press)),
    withSpring(0, springFor(motion.spring.press)),
  );
}

interface UnreadBadgeProps {
  count: number;
  style: StyleProp<ViewStyle>;
  textStyle: StyleProp<TextStyle>;
}

export function UnreadBadge({ count, style, textStyle }: UnreadBadgeProps) {
  const reduced = useReducedMotion();
  // The count drawn, and the one rolling out (null when nothing rolls). Derived
  // during render, so the frame that brings the new count already draws the roll
  // from the old one, never the new number alone first.
  const [shown, setShown] = useState<{ count: number; from: number | null }>({
    count,
    from: null,
  });
  if (shown.count !== count) {
    setShown({ count, from: !reduced && rollsFrom(shown.count, count) ? shown.count : null });
  }

  const roll = useSharedValue(0);
  const bump = useSharedValue(0);
  const fade = useSharedValue(1);

  useEffect(() => {
    if (shown.from === null) return;
    const done = () => setShown(s => (s.from === null ? s : { count: s.count, from: null }));
    roll.value = 0;
    // Left at 1 when it ends: the old number stays out of the window until the
    // commit that removes it (the layout effect below puts the roll back to rest).
    roll.value = withTiming(1, timingFor(false, motion.duration.normal), finished => {
      "worklet";
      if (finished) runOnJS(done)();
    });
    bump.value = pop();
  }, [shown, roll, bump]);

  // The old number is gone: back to rest, before that frame is painted.
  useLayoutEffect(() => {
    if (shown.from === null) roll.value = 0;
  }, [shown.from, roll]);

  // A badge that appears (0 → 1, the row mounts it) pops; it has nothing to roll from.
  useEffect(() => {
    if (!reduced) bump.value = pop();
    // Once, at mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!reduced) return;
    fade.value = 0;
    fade.value = withTiming(1, reducedFade());
  }, [reduced, shown.count, fade]);

  const badgeStyle = useAnimatedStyle(() => ({
    transform: [{ scale: 1 + (BUMP_SCALE - 1) * bump.value }],
  }));
  // Not rolling, the window shows the one number at rest whatever `roll` holds.
  const rolling = shown.from !== null;
  const rollStyle = useAnimatedStyle(
    () => ({
      opacity: fade.value,
      transform: [{ translateY: rolling ? -UNREAD_ROLL_LINE * roll.value : 0 }],
    }),
    [rolling],
  );

  const line = [textStyle, styles.line];
  return (
    <Animated.View style={[style, badgeStyle]}>
      <View style={styles.window}>
        <Animated.View style={rollStyle}>
          {shown.from !== null && <Text style={line}>{unreadLabel(shown.from)}</Text>}
          <Text style={line}>{unreadLabel(shown.count)}</Text>
        </Animated.View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  window: { height: UNREAD_ROLL_LINE, overflow: "hidden" },
  line: { lineHeight: UNREAD_ROLL_LINE, height: UNREAD_ROLL_LINE },
});
