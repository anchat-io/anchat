/**
 * Reusable Status Line Component
 * Used in NetworkStatusDrawer.
 *
 * A row's value and colour change with a soft cross-fade; a live row's dot pulses on the UI
 * thread (reanimated) and holds still under reduced motion.
 */

import React, { useEffect } from "react";
import { View, Text, StyleSheet } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  FadeIn,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { useTheme } from "@/ui/theme";
import { motion } from "@/ui/theme/motion";
import { Pressable, ReduceMotion, useReducedMotion } from "@/ui/motion";
import { IconSymbol, type IconSymbolName } from "@/ui/IconSymbol";

interface StatusLineProps {
  label: string;
  value: string;
  /** A second line under the value (the connection's last sync). */
  detail?: string;
  status?: "active" | "inactive" | "warning";
  /** The value's own colour (the proxy location, white); the status colour without one. */
  valueColor?: string;
  animated?: boolean;
  /**
   * Renders a copy button on the trailing edge and calls this on a single tap.
   *
   * The copyable row used to be a long-press on the card with nothing to say
   * so. A gesture no affordance announces is a feature only the person who
   * wrote it knows about; a button is the affordance. It also replaces a
   * 500ms hold with a tap.
   *
   * It takes the slot the pulsing dot occupies, which never collides: the dot
   * belongs to `animated` rows reporting a live state, and a value worth
   * copying is a fixed string, not a state.
   */
  onCopy?: () => void;
  icon?: IconSymbolName;
}

/** The live dot's glow at its widest. */
const PULSE_SCALE = 1.4;
const GLOW_FLOOR = 0.4;

export default function StatusLine({
  label,
  value,
  detail,
  status = "active",
  valueColor,
  animated = false,
  onCopy,
  icon,
}: StatusLineProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const pulse = useSharedValue(0);
  const pulsing = animated && !reduced;

  useEffect(() => {
    if (!pulsing) {
      cancelAnimation(pulse);
      pulse.value = 0;
      return;
    }
    pulse.value = withRepeat(
      withTiming(1, {
        duration: motion.spinner.period,
        easing: Easing.inOut(Easing.ease),
        reduceMotion: ReduceMotion.System,
      }),
      -1,
      true,
    );
    return () => cancelAnimation(pulse);
  }, [pulsing, pulse]);

  const glowStyle = useAnimatedStyle(() => ({
    opacity: GLOW_FLOOR + (1 - GLOW_FLOOR) * pulse.value,
    transform: [{ scale: 1 + (PULSE_SCALE - 1) * pulse.value }],
  }));

  // The live/healthy accent is the brand cyan, taken from the theme rather
  // than written down here. It was a hardcoded green, and so were the pill and
  // the globe in NetworkStatusDrawer/NetworkGraph -- three literals, two
  // different greens between them, for one colour. Reading the token means the
  // status page follows the brand from one place and cannot drift from itself
  // again.
  const statusColor =
    status === "active"
      ? theme.colors.primary
      : status === "warning"
        ? theme.colors.warning
        : theme.colors.textSecondary;

  // A new value (or colour) fades in: keyed on both, so the change is the swap.
  const fade = FadeIn.duration(motion.duration.normal).reduceMotion(ReduceMotion.System);

  return (
    <View style={styles.card}>
      {icon && (
        <View
          style={[
            styles.iconWrap,
            { backgroundColor: `${statusColor}22`, borderColor: `${statusColor}44` },
          ]}
        >
          <IconSymbol name={icon} size={16} color={statusColor} />
        </View>
      )}
      <View style={styles.textWrap}>
        <Text style={[styles.statusLabel, { color: theme.colors.textSecondary }]}>{label}</Text>
        <Animated.Text
          key={`${value}|${statusColor}`}
          entering={fade}
          style={[styles.statusValue, { color: valueColor ?? statusColor }]}
          numberOfLines={1}
        >
          {value}
        </Animated.Text>
        {detail !== undefined && (
          <Animated.Text
            key={detail}
            entering={fade}
            style={[styles.statusDetail, { color: theme.colors.textSecondary }]}
            numberOfLines={1}
          >
            {detail}
          </Animated.Text>
        )}
      </View>
      {onCopy && (
        <Pressable
          onPress={onCopy}
          feedback="opacity"
          // The card is short and the icon smaller than a fingertip, so the
          // touch target is widened past the glyph rather than the glyph past
          // legibility.
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          accessibilityRole="button"
          accessibilityLabel={`Copy ${label.toLowerCase()}`}
        >
          <IconSymbol name="doc.on.doc" size={16} color={statusColor} />
        </Pressable>
      )}
      {animated && (
        <View style={styles.dotWrap}>
          <Animated.View style={[styles.dotGlow, { backgroundColor: statusColor }, glowStyle]} />
          <View style={[styles.dot, { backgroundColor: statusColor }]} />
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(255, 255, 255, 0.04)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(255, 255, 255, 0.08)",
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 12,
    marginBottom: 10,
    gap: 12,
  },
  iconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    justifyContent: "center",
    alignItems: "center",
    borderWidth: StyleSheet.hairlineWidth,
  },
  textWrap: {
    flex: 1,
    justifyContent: "center",
    gap: 2,
  },
  statusLabel: {
    fontSize: 10,
    fontWeight: "600",
    letterSpacing: 1,
    textTransform: "uppercase",
  },
  statusValue: {
    fontSize: 13,
    fontWeight: "700",
    letterSpacing: 0.4,
    fontVariant: ["tabular-nums"],
  },
  statusDetail: {
    fontSize: 11,
    fontWeight: "500",
  },
  dotWrap: {
    width: 10,
    height: 10,
    justifyContent: "center",
    alignItems: "center",
    marginLeft: 4,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  dotGlow: {
    position: "absolute",
    width: 12,
    height: 12,
    borderRadius: 6,
  },
});
