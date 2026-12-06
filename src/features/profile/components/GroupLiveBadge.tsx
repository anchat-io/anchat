/**
 * The LIVE badge on a group's avatar while its Space is live (as today). The dot pulses on the
 * motion tokens; under reduced motion pulses
 * stop and the dot rests at full opacity.
 */
import React, { useEffect } from "react";
import { StyleSheet, Text } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { timingFor, useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";

export function GroupLiveBadge() {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const dot = useSharedValue(1);

  useEffect(() => {
    if (reduced) {
      cancelAnimation(dot);
      dot.value = 1;
      return;
    }
    dot.value = 0.5;
    dot.value = withRepeat(withTiming(1, timingFor(false, theme.motion.duration.slow)), -1, true);
    return () => cancelAnimation(dot);
  }, [reduced, dot, theme.motion.duration.slow]);

  const dotStyle = useAnimatedStyle(() => ({ opacity: dot.value }));

  return (
    <Animated.View style={styles.badge} accessibilityLabel="Live Space">
      <Animated.View style={[styles.dot, dotStyle]} />
      <Text style={styles.text}>LIVE</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  badge: {
    position: "absolute",
    bottom: 2,
    alignSelf: "center",
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(255, 59, 48, 0.95)",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    gap: 3,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: "#FFFFFF",
  },
  text: {
    color: "#FFFFFF",
    fontSize: 9,
    fontWeight: "800",
    letterSpacing: 0.8,
  },
});
