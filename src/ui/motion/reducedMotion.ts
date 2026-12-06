/**
 * Reduced motion.
 *
 * With the OS setting on, nothing moves: no transforms, no springs, no layout
 * moves. The one change left is an opacity fade of `motion.duration.reduced`
 * (100 ms), and pulses (a live dot, a skeleton, a spinner's sweep) stop at their
 * resting value. The one exemption is the upload ring's spin,
 * which turns at half speed: it is the only sign of an upload of unknown
 * progress.
 *
 * A component reads `useReducedMotion()` (this module's, from
 * `reducedMotionSetting.ts`: it follows the setting while the app runs, which
 * reanimated's own hook does not) and picks its animation with the helpers
 * below. The full-motion configs also carry `ReduceMotion.System`, which
 * `ReducedMotionSync` keeps on the live setting: an animation started in the
 * frame before a component re-renders with the new value still honours it. The
 * reduced fade carries `ReduceMotion.Never`: it IS the reduced form, and
 * `System` would turn it into a jump.
 *
 * The config helpers are worklets: a gesture or scroll handler builds its spring
 * on the UI thread (on an iPhone 13 the pull-to-refresh's release called
 * `springFor` there and threw "Tried to synchronously call a Remote Function").
 */
import {
  Easing,
  ReduceMotion,
  type WithSpringConfig,
  type WithTimingConfig,
} from "react-native-reanimated";
import { motion, type BezierTuple, type SpringToken } from "@/ui/theme/motion";
import { useReducedMotion } from "./reducedMotionSetting";

export { ReduceMotion, useReducedMotion };

/** The curve of a token, as reanimated takes it. */
export function easingOf(curve: BezierTuple) {
  "worklet";
  return Easing.bezier(curve[0], curve[1], curve[2], curve[3]);
}

/** The opacity fade that is all reduced motion leaves. */
export function reducedFade(): WithTimingConfig {
  "worklet";
  return {
    duration: motion.duration.reduced,
    easing: Easing.linear,
    reduceMotion: ReduceMotion.Never,
  };
}

/** A timing on the tokens, or the reduced fade when `reduced`. */
export function timingFor(
  reduced: boolean,
  duration: number,
  curve: BezierTuple = motion.easing.standard,
): WithTimingConfig {
  "worklet";
  if (reduced) return reducedFade();
  return { duration, easing: easingOf(curve), reduceMotion: ReduceMotion.System };
}

/** A spring on the tokens. Under reduced motion there is no spring: call `reducedFade`. */
export function springFor(spring: SpringToken): WithSpringConfig {
  "worklet";
  return {
    damping: spring.damping,
    stiffness: spring.stiffness,
    mass: spring.mass,
    reduceMotion: ReduceMotion.System,
  };
}
