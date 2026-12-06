/**
 * react-native-reanimated, as DESCRIPTIONS.
 *
 * The library needs its native worklet runtime and cannot load under Node. The
 * motion specs do not run animations: they assert WHICH animation a primitive
 * asks for (a timing or a spring, to what value, with what duration and
 * reduced-motion policy). So the animation functions return what they were asked,
 * as plain objects, and a `Keyframe` keeps its frames, duration and policy.
 *
 * `Easing.bezierFn` is a real cubic bezier (the spinner's geometry is computed
 * through it); `Easing.bezier` returns the same function tagged with its points.
 * `useReducedMotion` answers false: a spec about the reduced path passes
 * `reduced: true` to the pure helper it tests.
 *
 * Nothing renders here (no hooks that hold state). The default export is the
 * `Animated` namespace a component file reaches at load
 * (`Animated.createAnimatedComponent(…)` at module top level, `Animated.View`),
 * so such a file can be loaded; `createAnimatedComponent` hands the component
 * back unchanged.
 */
const ReduceMotion = Object.freeze({ System: "system", Always: "always", Never: "never" });

function cubicBezier(x1, y1, x2, y2) {
  const bx = t => 3 * x1 * t * (1 - t) ** 2 + 3 * x2 * t ** 2 * (1 - t) + t ** 3;
  const by = t => 3 * y1 * t * (1 - t) ** 2 + 3 * y2 * t ** 2 * (1 - t) + t ** 3;
  return x => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (bx(mid) < x) lo = mid;
      else hi = mid;
    }
    return by((lo + hi) / 2);
  };
}

const Easing = {
  linear: t => t,
  bezierFn: cubicBezier,
  bezier: (x1, y1, x2, y2) =>
    Object.assign(cubicBezier(x1, y1, x2, y2), { points: [x1, y1, x2, y2] }),
};

class Keyframe {
  constructor(frames) {
    this.frames = frames;
    this.durationMs = undefined;
    this.reduceMotionV = undefined;
  }
  duration(ms) {
    this.durationMs = ms;
    return this;
  }
  reduceMotion(value) {
    this.reduceMotionV = value;
    return this;
  }
}

const Animated = {
  createAnimatedComponent: component => component,
  View: "Animated.View",
  Text: "Animated.Text",
  ScrollView: "Animated.ScrollView",
  FlatList: "Animated.FlatList",
  Image: "Animated.Image",
};

module.exports = {
  __esModule: true,
  default: Animated,
  ReduceMotion,
  Easing,
  Keyframe,
  withTiming: (toValue, config, callback) => ({ animation: "timing", toValue, config, callback }),
  withSpring: (toValue, config, callback) => ({ animation: "spring", toValue, config, callback }),
  useReducedMotion: () => false,
};
