/**
 * `<Spinner size tone>`: the Sweep, the app's one spinner.
 *
 * A plain gradient arc on a faint ring, no head point (`spinnerSweep.ts` for the
 * geometry). One shared value drives it on the UI thread: the stroke's dash
 * offset and the ring's rotation are both read from it.
 *
 * Under reduced motion the sweep stops: a still arc that fades in over 100 ms.
 * It does not decide WHEN it shows: a caller that may finish fast waits through
 * `useDelayedFlag` (or `BusyLabel`) first.
 */
import React, { useEffect, useId } from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedProps,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import Svg, { Circle, Defs, LinearGradient, Stop } from "react-native-svg";
import { useTheme } from "@/ui/theme";
import { reducedFade, ReduceMotion, useReducedMotion } from "./reducedMotion";
import {
  SWEEP_CIRCUMFERENCE,
  SWEEP_RADIUS,
  SWEEP_RESTING,
  SWEEP_STROKE,
  SWEEP_VIEWBOX,
  sweepFrame,
  sweepStroke,
} from "./spinnerSweep";

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

/**
 * - `brand`: teal to purple, on the app's dark surfaces;
 * - `onPrimary`: white, on a teal button;
 * - `muted`: the secondary text colour, for quiet inline waits.
 */
export type SpinnerTone = "brand" | "onPrimary" | "muted";

export interface SpinnerProps {
  /** The spinner's square, in points. */
  size?: number;
  tone?: SpinnerTone;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
}

const CENTER = SWEEP_VIEWBOX / 2;

export function Spinner({
  size = 20,
  tone = "brand",
  style,
  accessibilityLabel = "Loading",
}: SpinnerProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const gradientId = `spinner-${useId().replace(/:/g, "")}`;

  const t = useSharedValue(0);
  const shown = useSharedValue(reduced ? 0 : 1);

  useEffect(() => {
    if (reduced) {
      cancelAnimation(t);
      t.value = 0;
      shown.value = withTiming(1, reducedFade());
      return;
    }
    shown.value = 1;
    t.value = 0;
    t.value = withRepeat(
      withTiming(1, {
        duration: theme.motion.spinner.period,
        easing: Easing.linear,
        // A pulse: it stops under reduced motion, which the branch above draws still.
        reduceMotion: ReduceMotion.System,
      }),
      -1,
      false,
    );
    return () => cancelAnimation(t);
  }, [reduced, t, shown, theme.motion.spinner.period]);

  const arcProps = useAnimatedProps(() => {
    "worklet";
    const frame = reduced ? SWEEP_RESTING : sweepFrame(t.value);
    return { strokeDashoffset: sweepStroke(0, frame).dashOffset };
  });
  const ringStyle = useAnimatedStyle(() => {
    "worklet";
    const frame = reduced ? SWEEP_RESTING : sweepFrame(t.value);
    const rotate = reduced ? 0 : sweepStroke(t.value, frame).rotate;
    return { opacity: shown.value, transform: [{ rotate: `${rotate}deg` }] };
  });

  const solid =
    tone === "onPrimary" ? "#FFFFFF" : tone === "muted" ? theme.colors.textSecondary : null;
  const track = tone === "onPrimary" ? "rgba(255,255,255,0.25)" : "rgba(255,255,255,0.08)";

  return (
    <View
      style={[{ width: size, height: size }, style]}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ busy: true }}
    >
      <Animated.View style={[{ width: size, height: size }, ringStyle]}>
        <Svg width={size} height={size} viewBox={`0 0 ${SWEEP_VIEWBOX} ${SWEEP_VIEWBOX}`}>
          {solid === null && (
            <Defs>
              <LinearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
                <Stop offset="0" stopColor={theme.colors.primary} />
                <Stop offset="1" stopColor={theme.colors.accent} />
              </LinearGradient>
            </Defs>
          )}
          <Circle
            cx={CENTER}
            cy={CENTER}
            r={SWEEP_RADIUS}
            fill="none"
            stroke={track}
            strokeWidth={SWEEP_STROKE}
          />
          <AnimatedCircle
            cx={CENTER}
            cy={CENTER}
            r={SWEEP_RADIUS}
            fill="none"
            stroke={solid ?? `url(#${gradientId})`}
            strokeWidth={SWEEP_STROKE}
            strokeLinecap="round"
            strokeDasharray={`${SWEEP_CIRCUMFERENCE} ${SWEEP_CIRCUMFERENCE}`}
            animatedProps={arcProps}
          />
        </Svg>
      </Animated.View>
    </View>
  );
}
