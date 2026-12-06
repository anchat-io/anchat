/** The thumb never shrinks below this, so a long list still shows a bar to grab. */
const SCROLL_THUMB_MIN = 28;

/**
 * Where the list's scroll bar is drawn: always visible while the list is longer
 * than its box (the privacy features sat below the
 * fold and nobody knew the list went on). The platform indicator shows only
 * while scrolling on iOS, so the sheet draws its own; null when it all fits.
 */
export function scrollThumb(
  viewport: number,
  content: number,
  offset: number,
): { height: number; top: number } | null {
  if (viewport <= 0 || content <= viewport) return null;
  const height = Math.max(SCROLL_THUMB_MIN, (viewport / content) * viewport);
  const travel = viewport - height;
  const progress = Math.min(1, Math.max(0, offset / (content - viewport)));
  return { height, top: travel * progress };
}
