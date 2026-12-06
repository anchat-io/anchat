/**
 * One reaction pill's pop and burst (I-2). `reactionChanges.ts`
 * decides when; this draws it, on the UI thread.
 *
 * - pop: the pill swells and springs back, when its count rose;
 * - burst: a ring of dots flies out of it and fades, when this account's own
 *   pick landed on it.
 *
 * The tally the pill showed is held in a ref and compared after each commit;
 * a pill that mounts while its bubble was already on screen (`live`: a new
 * emoji) compares against nothing, so it pops. Under reduced motion neither
 * plays: the pill simply shows its new count.
 */
import React, { useEffect, useRef, useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withSequence,
  withSpring,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { springFor, timingFor, useReducedMotion } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { useTheme } from "@/ui/theme";
import { reactionChangeOf, seenReactionsOf, type SeenReactions } from "./reactionChanges";

/** How far the pill swells. */
const POP_SCALE = 1.25;
/** The burst's dots and how far they fly (the round-3 sample: ten, 26-40 points). */
const BURST_DOTS = 8;
const BURST_DISTANCE = 28;
const DOT = 6;

interface ReactionPopProps {
  emoji: string;
  count: number;
  /** This account reacted with it. */
  mine: boolean;
  /** The bubble's reactions had rendered before this pill mounted (a new emoji). */
  live: boolean;
  children: ReactNode;
}

export function ReactionPop({ emoji, count, mine, live, children }: ReactionPopProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const scale = useSharedValue(1);
  const spread = useSharedValue(1);
  const [bursting, setBursting] = useState(false);
  // What the pill showed at the last commit; null for a pill that was there
  // when its bubble first rendered, so it never animates on mount.
  const seen = useRef<SeenReactions | null>(live ? new Map() : null);

  useEffect(() => {
    const tally = { emoji, count, hasReacted: mine };
    const change = reactionChangeOf(seen.current, tally);
    seen.current = seenReactionsOf([tally]);
    if (reduced) return;
    if (change.pop) {
      scale.value = withSequence(
        withTiming(POP_SCALE, timingFor(false, motion.duration.press)),
        withSpring(1, springFor(motion.spring.press)),
      );
    }
    if (!change.burst) return;
    setBursting(true);
    spread.value = 0;
    spread.value = withTiming(
      1,
      timingFor(false, motion.duration.slow, motion.easing.decelerate),
      finished => {
        if (finished) runOnJS(setBursting)(false);
      },
    );
  }, [emoji, count, mine, reduced, scale, spread]);

  const popStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const colors = [theme.colors.primary, "#7C4DFF", "#FF3366", "#FFAA00"];

  return (
    <View>
      <Animated.View style={popStyle}>{children}</Animated.View>
      {bursting && (
        <View pointerEvents="none" style={styles.burstOrigin}>
          {Array.from({ length: BURST_DOTS }, (_, i) => (
            <BurstDot
              key={i}
              angle={(i / BURST_DOTS) * Math.PI * 2}
              color={colors[i % colors.length]}
              spread={spread}
            />
          ))}
        </View>
      )}
    </View>
  );
}

function BurstDot({
  angle,
  color,
  spread,
}: {
  angle: number;
  color: string;
  spread: SharedValue<number>;
}) {
  const style = useAnimatedStyle(() => ({
    opacity: 1 - spread.value,
    transform: [
      { translateX: Math.cos(angle) * BURST_DISTANCE * spread.value },
      { translateY: Math.sin(angle) * BURST_DISTANCE * spread.value },
      { scale: 1 - 0.7 * spread.value },
    ],
  }));
  return <Animated.View style={[styles.dot, { backgroundColor: color }, style]} />;
}

const styles = StyleSheet.create({
  burstOrigin: {
    position: "absolute",
    left: "50%",
    top: "50%",
  },
  dot: {
    position: "absolute",
    width: DOT,
    height: DOT,
    marginLeft: -DOT / 2,
    marginTop: -DOT / 2,
    borderRadius: DOT / 2,
  },
});
