/**
 * Which slice of the pins the banner's segmented bar draws.
 *
 * A plain module, not part of the component, so it can be tested without
 * pulling React Native into Node — and because the clamping at both ends is
 * the part that goes wrong quietly: a window running off the start draws fewer
 * segments than the cap, and one running off the end draws the wrong pins.
 */

/**
 * How many segments are drawn at most.
 *
 * The bar is the height of one banner row and cannot grow, so past a handful of
 * pins the segments stop being distinguishable — a conversation with thirty
 * pins would draw thirty hairlines. Beyond the cap the bar shows a WINDOW
 * centred on the active pin, which keeps each segment readable and still says
 * "there is more above / below" by never filling the ends.
 */
const MAX_SEGMENTS = 5;

/** Centred on the active pin, clamped so the window is always full. */
export function segmentWindow(count: number, active: number): { from: number; length: number } {
  if (count <= MAX_SEGMENTS) return { from: 0, length: count };
  const half = Math.floor(MAX_SEGMENTS / 2);
  const from = Math.min(Math.max(active - half, 0), count - MAX_SEGMENTS);
  return { from, length: MAX_SEGMENTS };
}
