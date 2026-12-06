/**
 * Where the tab strip's pill sits: equal segments inside the
 * strip's inset. Pure, so a spec computes what the strip draws.
 */

/** The strip's inner padding, around the segments and the pill. */
export const TAB_STRIP_INSET = 4;

/** One segment's width in a strip `width` points wide; 0 before the strip is measured. */
export function segmentWidth(width: number, count: number): number {
  if (width <= 0 || count <= 0) return 0;
  return (width - TAB_STRIP_INSET * 2) / count;
}

/** The pill's left edge for the segment at `index` (clamped to the strip). */
export function segmentOffset(width: number, count: number, index: number): number {
  if (count <= 0) return TAB_STRIP_INSET;
  const i = index < 0 ? 0 : index >= count ? count - 1 : index;
  return TAB_STRIP_INSET + segmentWidth(width, count) * i;
}

/** The strip was given a `selected` key none of its tabs has: a defect of the screen. */
export class ProfileTabsSelectionError extends Error {
  constructor(selected: string, keys: readonly string[]) {
    super(`ProfileTabs: "${selected}" is not one of its tabs (${keys.join(", ")})`);
    this.name = "ProfileTabsSelectionError";
  }
}

/**
 * The chosen tab's index. A key no tab has throws in development (the screen is
 * wrong) and is -1 in a release: no tab is drawn chosen and no pill is drawn,
 * never the first tab by mistake.
 */
export function selectedIndex(
  keys: readonly string[],
  selected: string,
  dev: boolean = __DEV__,
): number {
  const i = keys.indexOf(selected);
  if (i < 0 && dev) throw new ProfileTabsSelectionError(selected, keys);
  return i;
}

export type PillMove = "none" | "snap" | "fade" | "spring";

/**
 * How the pill goes to its place: nowhere without a chosen tab or a measured strip;
 * SET (snap) the first time, after no tab was chosen, or when the strip's width
 * changed (a rotation: a slide there would be motion nobody asked for); under
 * reduced motion set and faded in; else the spring.
 */
export function pillMove(
  prev: { width: number; index: number } | null,
  next: { width: number; index: number },
  reduced: boolean,
): PillMove {
  if (next.index < 0 || next.width <= 0) return "none";
  if (prev === null || prev.index < 0 || prev.width <= 0 || prev.width !== next.width) {
    return "snap";
  }
  if (prev.index === next.index) return "none";
  return reduced ? "fade" : "spring";
}
