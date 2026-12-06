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
