/**
 * The Sweep's geometry (`.sp-sweep`): a ring of radius 16 in a 40-unit box, and on it an arc that
 * grows from a short arc to 70 units while it turns, then shrinks from its tail while
 * it runs ahead. The whole ring turns once per `motion.spinner.period`. No head
 * point.
 *
 * CSS keyframes apply their curve to each interval between two keyframes, so the
 * curve (`cubic-bezier(.4, 0, .2, 1)`) runs twice per period here too:
 *   0 → 50 %:  the head runs from 0 to 85 units while the arc grows to 70;
 *   50 → 100 %: the tail runs from 15 to 88 units and the head stops at the
 *              ring's end, so the arc shrinks to C − 88 (about 12.5): the small
 *              end the sample shows (where the 70-unit dash runs off the end
 *              of the circle's path).
 * The next period starts where this one ended: the same arc, at the same place
 * (the ring's full turn is the identity), so nothing pops at the boundary. The
 * sample's own restart from a 1-unit dot did pop; here the first half starts from
 * the end arc instead.
 */
import { Easing } from "react-native-reanimated";

export const SWEEP_VIEWBOX = 40;
export const SWEEP_RADIUS = 16;
export const SWEEP_STROKE = 4;
export const SWEEP_CIRCUMFERENCE = 2 * Math.PI * SWEEP_RADIUS;

const DASH_MAX = 70;
const SHIFT_MID = 15;
const SHIFT_END = 88;
/** The arc at the end of a period, and so at the start of the next. */
const DASH_START = SWEEP_CIRCUMFERENCE - SHIFT_END;
/** The end arc's tail, one turn back: where the next period's tail starts. */
const SHIFT_START = SHIFT_END - SWEEP_CIRCUMFERENCE;

/** The arc drawn under reduced motion: still, the length of a full sweep. */
export const SWEEP_RESTING = { dash: DASH_MAX, shift: 0 } as const;

const curve = Easing.bezierFn(0.4, 0, 0.2, 1);

export interface SweepFrame {
  /** The visible arc's length, in viewBox units along the ring. */
  dash: number;
  /** How far the arc's start has run ahead of the ring's start, in the same units. */
  shift: number;
}

/** The arc at `t`, one period's fraction (0 ≤ t < 1). */
export function sweepFrame(t: number): SweepFrame {
  "worklet";
  if (t < 0.5) {
    const e = curve(t / 0.5);
    return {
      dash: DASH_START + (DASH_MAX - DASH_START) * e,
      shift: SHIFT_START + (SHIFT_MID - SHIFT_START) * e,
    };
  }
  const e = curve((t - 0.5) / 0.5);
  const shift = SHIFT_MID + (SHIFT_END - SHIFT_MID) * e;
  // The head never passes the ring's end: past it the arc shrinks from the tail.
  return { dash: Math.min(DASH_MAX, SWEEP_CIRCUMFERENCE - shift), shift };
}

/**
 * The frame as one stroke can draw it: a dash pattern of one circumference on,
 * one off, offset so `dash` shows from the ring's start (`dashOffset`), and the
 * ring rotated so that start sits where the arc begins (`rotate`, degrees,
 * the turn of the whole ring included). Only numbers move, so the stroke's
 * pattern stays fixed and the UI thread animates a number and a rotation.
 */
export function sweepStroke(t: number, frame: SweepFrame): { dashOffset: number; rotate: number } {
  "worklet";
  return {
    dashOffset: SWEEP_CIRCUMFERENCE - frame.dash,
    rotate: t * 360 + (frame.shift / SWEEP_CIRCUMFERENCE) * 360,
  };
}
