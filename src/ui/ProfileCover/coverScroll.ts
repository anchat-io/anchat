/**
 * The cover's scroll effect: pulled down past the top, the blurred picture
 * grows so the stretched cover stays filled; scrolled up, it moves at a fraction of the page's speed
 * (parallax) and darkens. Worklets of the scroll offset (UI thread, no JS per
 * frame), pure, so a spec computes the same numbers. Reduced motion: nothing moves
 * or grows; only the darkening (an opacity) stays.
 */

/** How fast the picture moves against the page as it scrolls up (0 = with it). */
export const COVER_PARALLAX = 0.4;
/** How dark the cover gets once it has scrolled its own height away. */
export const COVER_MAX_DIM = 0.6;

function clamp01(value: number): number {
  "worklet";
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * The picture's transform at `scrollY`. `side` is the picture's square side. A pull
 * of `-y` uncovers `-y` points above the cover; growing the picture by `2·(-y)`
 * about its centre keeps that strip filled.
 */
export function coverTransform(
  scrollY: number,
  side: number,
  reduced: boolean,
): ({ translateY: number } | { scale: number })[] {
  "worklet";
  if (reduced || side <= 0) return [];
  if (scrollY < 0) return [{ scale: 1 + (-2 * scrollY) / side }];
  return [{ translateY: scrollY * COVER_PARALLAX }];
}

/** The black over the cover, 0 at rest to `COVER_MAX_DIM` once its height is gone. */
export function coverDim(scrollY: number, coverHeight: number): number {
  "worklet";
  if (coverHeight <= 0) return 0;
  return COVER_MAX_DIM * clamp01(scrollY / coverHeight);
}
