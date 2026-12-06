/**
 * The press primitive's behaviour, apart from its view.
 *
 * One shared value, `progress`, 0 at rest and 1 pressed. RN `Pressable`'s
 * `onPressIn` / `onPressOut` write it (a timing in, the `press` spring out);
 * the style is a worklet of it, so the motion itself runs on the UI thread.
 * No gesture-handler `Tap`, which raced `PrivacyShield`'s
 * cover inside lists.
 *
 * The haptic and the caller's `onPress` run only on commit, never on press-in.
 */
import type { GestureResponderEvent, ViewStyle } from "react-native";
import { withSpring, withTiming } from "react-native-reanimated";
import { motion } from "@/ui/theme/motion";
import { fireHaptic, type HapticRole } from "./haptics";
import { reducedFade, springFor, timingFor } from "./reducedMotion";

/**
 * How a press shows:
 * - `scale`: buttons and cards, a slight shrink and dim;
 * - `opacity`: icon-only and text buttons, a dim alone;
 * - `overlay`: full-width rows, a light wash over the row and no scale;
 * - `none`: nothing moves (the chat and friend lists' rows).
 */
export type PressFeedback = "scale" | "opacity" | "overlay" | "none";

/** What the handlers write: a reanimated shared value, or anything with `value`. */
export interface PressProgress {
  value: number;
}

export interface PressHandlerOptions {
  progress: PressProgress;
  reduced: boolean;
  haptic: HapticRole;
  /** Disabled or busy: a press is not accepted, nothing moves and nothing fires. */
  blocked: boolean;
  onPress?: (event: GestureResponderEvent) => void;
  onPressIn?: (event: GestureResponderEvent) => void;
  onPressOut?: (event: GestureResponderEvent) => void;
}

export interface PressHandlers {
  onPressIn: (event: GestureResponderEvent) => void;
  onPressOut: (event: GestureResponderEvent) => void;
  onPress: (event: GestureResponderEvent) => void;
}

export function createPressHandlers(options: PressHandlerOptions): PressHandlers {
  const { progress, reduced, haptic, blocked } = options;
  return {
    onPressIn(event) {
      if (blocked) return;
      progress.value = withTiming(1, timingFor(reduced, motion.duration.press));
      options.onPressIn?.(event);
    },
    onPressOut(event) {
      progress.value = reduced
        ? withTiming(0, reducedFade())
        : withSpring(0, springFor(motion.spring.press));
      options.onPressOut?.(event);
    },
    onPress(event) {
      if (blocked) return;
      fireHaptic(haptic);
      options.onPress?.(event);
    },
  };
}

/** What the caller's own style already says, which the press composes onto. */
export interface PressBase {
  /** The caller's opacity (1 when it sets none). */
  opacity: number;
  /** The caller's transform, as an array or RN's string form; undefined when none. */
  transform: ViewStyle["transform"];
  /** The theme's disabled opacity (`theme.motion.disabled.opacity`). */
  disabledOpacity: number;
}

/** The caller's transform with the press's scale after it. */
export function composeTransform(
  base: ViewStyle["transform"],
  scale: number,
): NonNullable<ViewStyle["transform"]> {
  "worklet";
  if (base === undefined) return [{ scale }];
  if (typeof base === "string") return `${base} scale(${scale})`;
  return [...base, { scale }];
}

/**
 * The pressable box's style at `progress`, composed onto the caller's: its
 * opacity is multiplied, never replaced, and the press's scale follows its
 * transform. Under reduced motion a press never scales: only its opacity changes.
 */
export function pressBoxStyle(
  progress: number,
  feedback: PressFeedback,
  reduced: boolean,
  disabled: boolean,
  base: PressBase,
): ViewStyle {
  "worklet";
  let factor = 1;
  let scale = 1;
  if (disabled) {
    factor = base.disabledOpacity;
  } else if (feedback === "opacity") {
    factor = 1 - (1 - motion.press.opacityAlone) * progress;
  } else if (feedback === "scale") {
    factor = 1 - (1 - motion.press.opacity) * progress;
    if (!reduced) scale = 1 - (1 - motion.press.scale) * progress;
  }
  return { opacity: base.opacity * factor, transform: composeTransform(base.transform, scale) };
}

/** The overlay's opacity at `progress` (only the `overlay` feedback draws one). */
export function pressOverlayOpacity(progress: number, feedback: PressFeedback): number {
  "worklet";
  return feedback === "overlay" ? progress : 0;
}
