/**
 * Message Delete Animation Hook
 *
 * Premium "pop" deletion effect:
 * 1. Quick anticipation scale up
 * 2. Fast implosion with rotation
 * 3. Smooth fade and collapse
 *
 * On the motion tokens. Under reduced motion nothing animates:
 * the message is removed at once.
 */

import { useCallback, useEffect, useRef } from "react";
import type { ViewStyle } from "react-native";
import {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withSequence,
  withSpring,
  runOnJS,
  interpolate,
  type AnimatedStyle,
} from "react-native-reanimated";
import { springFor, timingFor, useReducedMotion } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";

interface UseMessageDeleteAnimationOptions {
  /** Whether this message is being deleted */
  isDeleting?: boolean;
  /** Callback when animation completes */
  onAnimationComplete?: () => void;
}

interface UseMessageDeleteAnimationReturn {
  /** Animated style to apply to the message container */
  animatedStyle: AnimatedStyle<ViewStyle>;
  /** Animated style for the inner content (for scale/rotate) */
  contentAnimatedStyle: AnimatedStyle<ViewStyle>;
  /** Whether animation is in progress */
  isAnimating: boolean;
  /** Manually trigger the delete animation */
  triggerDelete: () => void;
}

export function useMessageDeleteAnimation({
  isDeleting = false,
  onAnimationComplete,
}: UseMessageDeleteAnimationOptions = {}): UseMessageDeleteAnimationReturn {
  const reduced = useReducedMotion();
  // Animation progress (0 = normal, 1 = deleted)
  const progress = useSharedValue(0);

  // Pop effect - quick scale up before imploding
  const pop = useSharedValue(0);

  // Track animation state
  const isAnimatingRef = useRef(false);

  const handleAnimationComplete = useCallback(() => {
    isAnimatingRef.current = false;
    onAnimationComplete?.();
  }, [onAnimationComplete]);

  const triggerDelete = useCallback(() => {
    if (isAnimatingRef.current) return;
    isAnimatingRef.current = true;

    // Reduced motion: no animation at all. The row goes at once and the list
    // closes the gap in the same frame; a fade followed by the removal made the
    // list jump at the end of it.
    if (reduced) {
      progress.value = 1;
      handleAnimationComplete();
      return;
    }

    // Quick pop anticipation
    pop.value = withSequence(
      withSpring(1, springFor(motion.spring.press)),
      withTiming(0, timingFor(false, motion.duration.press)),
    );

    // Main implosion (an exit: the accelerate curve)
    progress.value = withTiming(
      1,
      timingFor(false, motion.duration.normal, motion.easing.accelerate),
      finished => {
        if (finished) {
          runOnJS(handleAnimationComplete)();
        }
      },
    );
  }, [progress, pop, reduced, handleAnimationComplete]);

  // Auto-trigger when isDeleting becomes true. When it turns false again with the
  // row still drawn, the delete did not happen (refused, or it threw): the row
  // comes back as it was.
  // MUTATION: not reset — a delete that failed leaves an invisible row.
  useEffect(() => {
    if (isDeleting && !isAnimatingRef.current) {
      triggerDelete();
    } else if (!isDeleting && progress.value > 0) {
      isAnimatingRef.current = false;
      progress.value = 0;
      pop.value = 0;
    }
  }, [isDeleting, triggerDelete, progress, pop]);

  // Container style - height collapse. At the end the row takes no height at
  // all (a scale leaves its layout height in place): the list closes the gap
  // as the animation ends, not when the delete is written.
  // MUTATION: no `display: "none"` at the end — a blank gap, then a snap.
  const animatedStyle = useAnimatedStyle(() => {
    const gone = progress.value >= 1;
    if (reduced) {
      return { overflow: "hidden" as const, display: gone ? ("none" as const) : ("flex" as const) };
    }
    const scaleY = interpolate(progress.value, [0, 0.5, 1], [1, 1, 0]);

    const marginValue = interpolate(progress.value, [0, 0.7, 1], [4, 4, 0]);

    return {
      marginVertical: marginValue,
      overflow: "hidden" as const,
      transform: [{ scaleY }],
      display: gone ? ("none" as const) : ("flex" as const),
    };
  }, [reduced]);

  // Content style - pop and implode
  const contentAnimatedStyle = useAnimatedStyle(() => {
    if (reduced) return { opacity: 1 - progress.value };
    const popScale = interpolate(pop.value, [0, 1], [1, 1.08]);

    const implodeScale = interpolate(progress.value, [0, 0.3, 0.6, 1], [1, 0.95, 0.5, 0]);

    const rotate = interpolate(progress.value, [0, 0.5, 1], [0, -3, -8]);

    const opacity = interpolate(progress.value, [0, 0.4, 0.8, 1], [1, 1, 0.4, 0]);

    const translateY = interpolate(progress.value, [0, 0.5, 1], [0, -4, -10]);

    return {
      opacity,
      transform: [{ scale: popScale * implodeScale }, { rotate: `${rotate}deg` }, { translateY }],
    };
  }, [reduced]);

  return {
    animatedStyle,
    contentAnimatedStyle,
    isAnimating: isAnimatingRef.current,
    triggerDelete,
  };
}
