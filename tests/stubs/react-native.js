/**
 * Minimal React Native stub — STYLESHEETS ONLY.
 *
 * This suite runs in plain Node and deliberately does not render anything; a UI
 * project with jest-expo remains the right home for component tests. What this
 * unlocks is narrower and worth it on its own: asserting the CONTENT of a
 * StyleSheet, so a layout rule that cost three platforms one night can be
 * pinned (a shared style carrying `flex`, which means width under one
 * parent and height under another).
 *
 * `create` returning its argument is not a convenience: modern React Native
 * returns the style objects themselves rather than registered numeric IDs, so
 * this matches the runtime rather than approximating it.
 *
 * `Platform.OS` is "ios" because a style file that branches on it must pick
 * SOMETHING here. Any assertion that depends on which branch was taken should
 * say so in the spec rather than relying on this default.
 */
const Platform = {
  OS: "ios",
  select: obj => (Object.hasOwn(obj, "ios") ? obj.ios : obj.default),
};

// Always in the foreground: the sign-in waits for it (waitForAppActive).
const AppState = {
  currentState: "active",
  addEventListener: () => ({ remove: () => {} }),
};

// The reduced-motion setting (src/ui/motion/reducedMotionSetting.ts):
// off, and no event ever arrives. A spec about the setting spies on these.
const AccessibilityInfo = {
  isReduceMotionEnabled: () => Promise.resolve(false),
  addEventListener: () => ({ remove: () => {} }),
};

module.exports = {
  AccessibilityInfo,
  AppState,
  Platform,
  StyleSheet: {
    create: styles => styles,
    flatten: style =>
      Array.isArray(style) ? Object.assign({}, ...style.filter(Boolean)) : (style ?? {}),
    absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 },
    hairlineWidth: 1,
  },
};
