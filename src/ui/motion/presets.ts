/**
 * Entering and exiting presets.
 *
 * Built with `Keyframe`, which takes the token curves directly. Each takes
 * `reduced` (from `useReducedMotion()`): reduced motion keeps only the 100 ms
 * fade, no rise and no scale.
 *
 *   const reduced = useReducedMotion();
 *   <Animated.View entering={rowEntering(reduced)} exiting={rowExiting(reduced)} />
 *
 * Never on a list's first paint: wrap the first window in
 * `LayoutAnimationConfig skipEntering`, so only rows that arrive while the list
 * is live animate.
 */
import { Keyframe } from "react-native-reanimated";
import { motion } from "@/ui/theme/motion";
import { easingOf, ReduceMotion } from "./reducedMotion";

function reducedIn() {
  return new Keyframe({ 0: { opacity: 0 }, 100: { opacity: 1 } })
    .duration(motion.duration.reduced)
    .reduceMotion(ReduceMotion.Never);
}

function reducedOut() {
  return new Keyframe({ 0: { opacity: 1 }, 100: { opacity: 0 } })
    .duration(motion.duration.reduced)
    .reduceMotion(ReduceMotion.Never);
}

/** A row or card arriving: fade in, rise 12 points, scale from 0.98. */
export function rowEntering(reduced: boolean) {
  if (reduced) return reducedIn();
  return new Keyframe({
    0: {
      opacity: 0,
      transform: [{ translateY: motion.enter.offset }, { scale: motion.enter.scale }],
    },
    100: {
      opacity: 1,
      transform: [{ translateY: 0 }, { scale: 1 }],
      easing: easingOf(motion.easing.decelerate),
    },
  })
    .duration(motion.duration.normal)
    .reduceMotion(ReduceMotion.System);
}

/** A row or card leaving: a short fade, shorter than its enter. */
export function rowExiting(reduced: boolean) {
  if (reduced) return reducedOut();
  return new Keyframe({
    0: { opacity: 1, transform: [{ scale: 1 }] },
    100: {
      opacity: 0,
      transform: [{ scale: motion.enter.scale }],
      easing: easingOf(motion.easing.accelerate),
    },
  })
    .duration(motion.duration.fast)
    .reduceMotion(ReduceMotion.System);
}

/** The incoming step of a `StepSwap`: fade in and rise. */
export function stepEntering(reduced: boolean) {
  if (reduced) return reducedIn();
  return new Keyframe({
    0: { opacity: 0, transform: [{ translateY: motion.enter.offset }] },
    100: {
      opacity: 1,
      transform: [{ translateY: 0 }],
      easing: easingOf(motion.easing.decelerate),
    },
  })
    .duration(motion.duration.normal)
    .reduceMotion(ReduceMotion.System);
}

/** The outgoing step of a `StepSwap`: a short fade. */
export function stepExiting(reduced: boolean) {
  if (reduced) return reducedOut();
  return new Keyframe({
    0: { opacity: 1 },
    100: { opacity: 0, easing: easingOf(motion.easing.accelerate) },
  })
    .duration(motion.duration.fast)
    .reduceMotion(ReduceMotion.System);
}
