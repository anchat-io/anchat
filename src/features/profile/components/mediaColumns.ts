/** The most rows of tiles the profile's media strip is high. */
export const MEDIA_MAX_ROWS = 3;

/**
 * The media as the columns the strip draws, top to bottom in each. The rows are as many as
 * the media need, at most three (1-3 media one row, 4-6 two, more three and the strip
 * scrolls sideways), so a few media sit side by side instead of down one column beside an
 * empty panel.
 */
export function mediaColumns<T>(items: readonly T[]): T[][] {
  const rows = Math.min(MEDIA_MAX_ROWS, Math.max(1, Math.ceil(items.length / MEDIA_MAX_ROWS)));
  const columns: T[][] = [];
  for (let i = 0; i < items.length; i += rows) columns.push(items.slice(i, i + rows));
  return columns;
}

/**
 * Which columns of the strip are on screen, `first` up to `end` (not included), when its
 * visible part runs from `left` (the scroll offset) for `width`, each column `columnWidth`
 * wide. A column counts once more than half a pixel of it shows: the rounding of a third of
 * the panel never brings the next column in.
 */
export function columnsOnScreen(
  left: number,
  width: number,
  columnWidth: number,
): { first: number; end: number } {
  if (!(columnWidth > 0) || !(width > 0) || !Number.isFinite(left)) return { first: 0, end: 0 };
  const from = Math.max(0, left);
  return {
    first: Math.max(0, Math.floor((from + 0.5) / columnWidth)),
    end: Math.max(0, Math.ceil((from + width - 0.5) / columnWidth)),
  };
}
