/**
 * The motion tokens. One place for every duration, curve and
 * spring the app animates with; `theme.motion` is this object.
 *
 * Plain numbers and tuples only: a worklet reads them on the UI thread, where a
 * function or a class instance from the JS side would not survive the copy.
 *
 * Rules that go with them: an exit is shorter than its enter (about 0.6x);
 * only `transform` and `opacity` animate; a state that may last under
 * `spinner.showAfter` is not shown; under the OS's reduced motion only an
 * opacity change of `duration.reduced` remains and pulses stop
 * (`src/ui/motion/reducedMotion.ts`).
 */

/** A cubic bezier's four control values, as CSS writes them. */
export type BezierTuple = readonly [number, number, number, number];

export interface SpringToken {
  readonly damping: number;
  readonly stiffness: number;
  readonly mass: number;
}

export const motion = {
  duration: {
    /** Press-in. */
    press: 80,
    /** Exits, cross-fades, the busy swap, small state changes. */
    fast: 150,
    /** Enters: rows, banners, toasts, steps. */
    normal: 240,
    /** A sheet's enter. */
    slow: 360,
    /** The one change left under reduced motion: an opacity fade. */
    reduced: 100,
  },
  easing: {
    /** Between two resting places. */
    standard: [0.2, 0, 0, 1] as BezierTuple,
    /** Enter. */
    decelerate: [0.05, 0.7, 0.1, 1] as BezierTuple,
    /** Exit. */
    accelerate: [0.3, 0, 0.8, 0.15] as BezierTuple,
  },
  spring: {
    /** Press release, toggles (zeta 0.6). */
    press: { damping: 24, stiffness: 400, mass: 1 } as SpringToken,
    /** List layout moves, reorder (zeta 0.74). */
    smooth: { damping: 22, stiffness: 220, mass: 1 } as SpringToken,
    /** Drag release, sheet settle (zeta 0.81). */
    settle: { damping: 28, stiffness: 300, mass: 1 } as SpringToken,
  },
  press: {
    /** Buttons and cards. A full-width row never scales: it takes the overlay. */
    scale: 0.97,
    /** The opacity that goes with the scale. */
    opacity: 0.85,
    /** The opacity of a press with no scale (icon-only and text buttons). */
    opacityAlone: 0.6,
    /** A full-width row's pressed overlay. */
    rowOverlay: "rgba(255,255,255,0.06)",
    /**
     * A full-width row shows its press only after this long, so a scroll that
     * starts on a row (the touch is taken by the list within it) draws nothing.
     */
    rowDelay: 100,
  },
  disabled: {
    opacity: 0.4,
  },
  enter: {
    /** Rows, cards and steps rise this far as they fade in. */
    offset: 12,
    scale: 0.98,
    /** Toasts and banners slide this far from their edge. */
    toastOffset: 8,
  },
  sheet: {
    /** A drag past this many points, or a fling past `flingVelocity`, closes the sheet. */
    dismissDistance: 120,
    flingVelocity: 800,
  },
  spinner: {
    /** A busy state shorter than this is never shown. */
    showAfter: 300,
    /** Once shown, a spinner stays at least this long, so it never flickers. */
    holdFor: 400,
    /** One turn of the sweep (`.sp-sweep`). */
    period: 1400,
  },
} as const;

export type Motion = typeof motion;
