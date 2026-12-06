/**
 * The press primitive: RN `Pressable` with one shared value for
 * its feedback. See `pressFeedback.ts` for what moves and when the haptic fires.
 *
 * Not for a `GlassView isInteractive` site: the glass draws its own press there.
 */
import React, { useMemo, type ReactNode } from "react";
import {
  Pressable as RNPressable,
  StyleSheet,
  type PressableProps as RNPressableProps,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import Animated, { useAnimatedStyle, useSharedValue } from "react-native-reanimated";
import { useTheme } from "@/ui/theme";
import type { HapticRole } from "./haptics";
import {
  createPressHandlers,
  pressBoxStyle,
  pressOverlayOpacity,
  type PressFeedback,
} from "./pressFeedback";
import { useReducedMotion } from "./reducedMotion";

const AnimatedPressable = Animated.createAnimatedComponent(RNPressable);

export interface PressableProps extends Omit<RNPressableProps, "style" | "children"> {
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
  /** How the press shows; `scale` by default. A full-width row takes `overlay`. */
  feedback?: PressFeedback;
  /** Fired on commit, never on press-in; `none` by default. */
  haptic?: HapticRole;
  /** Working: presses are refused and assistive technology hears "busy". */
  busy?: boolean;
  /**
   * Placement of the `overlay` feedback's wash, laid over the default (the whole
   * box, with the box's corner radius): for a row whose tappable area is wider
   * than the card it draws (insets and the card's radius).
   */
  overlayStyle?: StyleProp<ViewStyle>;
}

export function Pressable({
  style,
  children,
  feedback = "scale",
  haptic = "none",
  busy = false,
  disabled,
  onPress,
  onPressIn,
  onPressOut,
  accessibilityState,
  overlayStyle,
  unstable_pressDelay,
  ...rest
}: PressableProps) {
  const { theme } = useTheme();
  const reduced = useReducedMotion();
  const progress = useSharedValue(0);
  const isDisabled = !!disabled;
  const blocked = isDisabled || busy;

  const handlers = useMemo(
    () =>
      createPressHandlers({
        progress,
        reduced,
        haptic,
        blocked,
        onPress: onPress ?? undefined,
        onPressIn: onPressIn ?? undefined,
        onPressOut: onPressOut ?? undefined,
      }),
    [progress, reduced, haptic, blocked, onPress, onPressIn, onPressOut],
  );

  // The press composes onto the caller's own opacity and transform (pressBoxStyle).
  const flat = StyleSheet.flatten(style) ?? {};
  const callerOpacity = flat.opacity ?? 1;
  if (typeof callerOpacity !== "number") {
    // An RN Animated node lives on another animation system: the press cannot
    // multiply it on the UI thread. Drive that opacity with reanimated instead.
    throw new Error("Pressable: style.opacity must be a number, not an Animated value");
  }
  const base = {
    opacity: callerOpacity,
    transform: flat.transform,
    disabledOpacity: theme.motion.disabled.opacity,
  };
  const boxStyle = useAnimatedStyle(() =>
    pressBoxStyle(progress.value, feedback, reduced, isDisabled, base),
  );
  const washStyle = useAnimatedStyle(() => ({
    opacity: pressOverlayOpacity(progress.value, feedback),
  }));

  return (
    <AnimatedPressable
      {...rest}
      disabled={blocked}
      accessibilityState={{ ...accessibilityState, disabled: isDisabled, busy }}
      onPressIn={handlers.onPressIn}
      onPressOut={handlers.onPressOut}
      // A row whose tap belongs to a parent (LongPressChatRow's tap mode) passes no
      // onPress, and gets none: the press still shows.
      onPress={onPress ? handlers.onPress : undefined}
      // A row shows its press only once the touch has not become a scroll.
      unstable_pressDelay={
        unstable_pressDelay ?? (feedback === "overlay" ? theme.motion.press.rowDelay : undefined)
      }
      style={[style, boxStyle]}
    >
      {children}
      {feedback === "overlay" && (
        <Animated.View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: theme.motion.press.rowOverlay, borderRadius: flat.borderRadius },
            overlayStyle,
            washStyle,
          ]}
        />
      )}
    </AnimatedPressable>
  );
}
