/**
 * The pull-to-sync dial:
 * the arc fills with the pull, scales from half size and turns up to 270°;
 * at the threshold it is a full sweep, the arc the turning spinner starts from.
 * Pure worklets, so the rule is held by a spec.
 */

/** The pull, in points after the resistance, that starts a refresh. */
export const PULL_THRESHOLD = 80;
/** The list moves twice as far as the pull reads (the bounce's resistance). */
export const PULL_RESISTANCE = 0.5;
/** The arc at the threshold, in viewBox units: the sweep's longest arc. */
export const DIAL_ARC_FULL = 70;

/** The pull a scroll offset makes: only past the top, after the resistance. */
export function pullOf(offsetY: number): number {
  "worklet";
  return offsetY < 0 ? -offsetY * PULL_RESISTANCE : 0;
}

/** The dial at `pull`: its arc length, scale and turn. */
export function dialFrame(
  pull: number,
  threshold: number,
): { dash: number; scale: number; rotate: number } {
  "worklet";
  const p = threshold > 0 ? Math.min(1, Math.max(0, pull / threshold)) : 0;
  return { dash: DIAL_ARC_FULL * p, scale: 0.5 + 0.5 * p, rotate: 270 * p };
}
