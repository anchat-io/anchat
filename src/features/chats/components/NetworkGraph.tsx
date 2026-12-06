/**
 * Network Graph — the dotted globe of the status drawer (ST-2).
 *
 * The globe does not turn. Twelve fixed nodes, brighter than its dots, never move; about ten
 * signals run between two of them, each a piece of its own arc that leaves one node and enters
 * the other, about 3.6 s a trip, one after another (`networkArcs.ts`: only the
 * lines travel). The arcs
 * are reanimated `useAnimatedProps` on the UI thread, driven by one clock a frame callback
 * advances, and that callback runs only while the drawer is shown (`active`): a hidden drawer
 * costs nothing.
 *
 * - connected: the lights, in the brand colour;
 * - reconnecting: four amber dashed arcs, searching;
 * - offline: the globe dims and nothing moves.
 *
 * Reduced motion: nothing moves; the lights are drawn still, partway along their arcs.
 */

import React, { useEffect } from "react";
import { StyleSheet, View } from "react-native";
import Animated, {
  useAnimatedProps,
  useFrameCallback,
  useSharedValue,
  type SharedValue,
} from "react-native-reanimated";
import Svg, { Circle, Path } from "react-native-svg";
import { useReducedMotion } from "@/ui/motion";
import { useTheme } from "@/ui/theme";
import {
  ARC_COUNT,
  arcFrame,
  GLOBE_DOTS,
  GLOBE_SIZE,
  NETWORK_NODES,
  RECONNECTING_ARC_COUNT,
  STILL_CLOCK_MS,
} from "./networkArcs";

export type NetworkGraphState = "connected" | "reconnecting" | "offline";

interface NetworkGraphProps {
  state: NetworkGraphState;
  /** The drawer is shown: the lights run only then. */
  active: boolean;
}

const AnimatedPath = Animated.createAnimatedComponent(Path);

/** The globe's own dots: drawn once, never animated. */
const GlobeDots = React.memo(function GlobeDots({ color, dim }: { color: string; dim: boolean }) {
  return (
    <>
      {GLOBE_DOTS.map((d, i) => (
        <Circle
          key={`dot-${i}`}
          cx={d.cx}
          cy={d.cy}
          r={0.7 + 0.8 * d.depth}
          fill={color}
          opacity={(dim ? 0.35 : 1) * (0.22 + 0.55 * Math.sqrt(d.depth))}
        />
      ))}
    </>
  );
});

/** The nodes the signals run between: fixed, brighter than the globe's dots. */
const Nodes = React.memo(function Nodes({ color, dim }: { color: string; dim: boolean }) {
  return (
    <>
      {NETWORK_NODES.map((n, i) => (
        <Circle
          key={`node-${i}`}
          cx={n.cx}
          cy={n.cy}
          r={2.4 + 1.2 * n.depth}
          fill={color}
          opacity={dim ? 0.4 : 0.95}
        />
      ))}
    </>
  );
});

function Light({
  index,
  clock,
  color,
  dashed,
}: {
  index: number;
  clock: SharedValue<number>;
  color: string;
  dashed: boolean;
}) {
  const signalProps = useAnimatedProps(() => {
    const f = arcFrame(index, clock.value, NETWORK_NODES);
    return { d: f.d, opacity: f.opacity };
  });
  return (
    <AnimatedPath
      animatedProps={signalProps}
      stroke={color}
      strokeWidth={1.4}
      fill="none"
      strokeLinecap="round"
      strokeDasharray={dashed ? "3 4" : undefined}
    />
  );
}

export default function NetworkGraph({ state, active }: NetworkGraphProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const clock = useSharedValue(STILL_CLOCK_MS);

  const frame = useFrameCallback(info => {
    clock.value += info.timeSincePreviousFrame ?? 0;
  }, false);

  const running = active && state !== "offline" && !reduced;
  useEffect(() => {
    if (reduced) clock.value = STILL_CLOCK_MS;
    frame.setActive(running);
    return () => frame.setActive(false);
  }, [running, reduced, frame, clock]);

  const lights =
    state === "connected" ? ARC_COUNT : state === "reconnecting" ? RECONNECTING_ARC_COUNT : 0;
  const lightColor = state === "reconnecting" ? theme.colors.warning : theme.colors.primary;

  return (
    <View style={styles.container}>
      <Svg width={GLOBE_SIZE} height={GLOBE_SIZE}>
        <GlobeDots color={theme.colors.primary} dim={state === "offline"} />
        <Nodes color={theme.colors.primary} dim={state === "offline"} />
        {Array.from({ length: lights }, (_, i) => (
          <Light
            key={`light-${i}`}
            index={i}
            clock={clock}
            color={lightColor}
            dashed={state === "reconnecting"}
          />
        ))}
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: GLOBE_SIZE,
    height: GLOBE_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
});
