/**
 * Chat list edges: in the chat
 * list an avatar shrinks to 0.7 and fades as its row goes under the top edge or
 * rises from the bottom one. In the middle of the screen it stays still.
 *
 * Pure numbers, worklets: the scroll handler and each row's animated style run
 * them on the UI thread. The edges are the safe-area insets:
 * the top inset, and the window's height less the bottom inset (`edgeBox`).
 */

/** The avatar's scale at (and past) an edge. */
export const EDGE_SCALE_MIN = 0.7;
/** The avatar's opacity at (and past) an edge. */
export const EDGE_OPACITY_MIN = 0.15;
/** How far inside an edge the shrink starts, in points from the row's centre. */
export const EDGE_RAMP = 70;
/** How far past an edge the row's centre is when the shrink is complete. */
export const EDGE_OVERHANG = 10;
/** The list's separator between two rows (`ItemSeparatorComponent`), in points. */
export const ROW_SEPARATOR = 1;

/** 1 in the middle of the list, 0 at (and past) an edge. */
export function edgeProgress(center: number, top: number, bottom: number): number {
  "worklet";
  const distance = Math.min(center - top, bottom - center);
  return Math.min(1, Math.max(0, (distance + EDGE_OVERHANG) / EDGE_RAMP));
}

/**
 * The avatar's style for a row centred at `center` (list coordinates already
 * less the scroll). Under reduced motion nothing moves: the fade stays, the
 * scale does not.
 */
export function edgeAvatarStyle(
  center: number,
  top: number,
  bottom: number,
  reduced: boolean,
): { opacity: number; transform?: { scale: number }[] } {
  "worklet";
  const t = edgeProgress(center, top, bottom);
  const opacity = EDGE_OPACITY_MIN + (1 - EDGE_OPACITY_MIN) * t;
  if (reduced) return { opacity };
  return { opacity, transform: [{ scale: EDGE_SCALE_MIN + (1 - EDGE_SCALE_MIN) * t }] };
}

/**
 * The edges, in the list's coordinates. The chat list is the whole of the app's
 * window: it scrolls behind the header and the bottom bar, edge to edge, from the
 * window's top. So its edges are the window's: the top inset, and the window's
 * height less the bottom inset. The window, not the physical screen: in split
 * screen, freeform or an iPad's Split View the window is shorter, and its bottom
 * is the list's. Never a height the list measured: a measurement is a fact of the
 * layout it was taken in, and one taken with a keyboard up or under the link cover
 * outlived it on the Pixel, drawing the lower half of a short list faded
 * at rest until a tab return laid the screen out again. Under edge to edge a
 * keyboard does not change the window.
 */
export function edgeBox(
  windowHeight: number,
  insetTop: number,
  insetBottom: number,
): { top: number; bottom: number } {
  return { top: insetTop, bottom: windowHeight - insetBottom };
}

/**
 * The scroll offset the edges read. Android's overscroll (the stretch) can
 * report an offset past the content's ends: held to them there, so a row at an
 * end does not shrink and grow with the stretch. iOS keeps its bounce, where the
 * rows really do move with the content.
 */
export function edgeScrollY(
  offsetY: number,
  contentHeight: number,
  viewportHeight: number,
  clampToContent: boolean,
): number {
  "worklet";
  if (!clampToContent) return offsetY;
  const max = Math.max(0, contentHeight - viewportHeight);
  return Math.min(max, Math.max(0, offsetY));
}

/**
 * Each row's centre in the list's content, from the list's own layout: the
 * content's top padding, the header, then each row and the separator after it
 * (FlatList draws one between two rows, not after the last). A row whose height
 * is not measured yet has no centre, and neither has any row after it: an
 * unknown height is not a zero one. A row with no centre is drawn still.
 */
export function rowCenters(
  order: readonly string[],
  heights: ReadonlyMap<string, number>,
  paddingTop: number,
  headerHeight: number,
): Record<string, number> {
  const centers: Record<string, number> = {};
  let top = paddingTop + headerHeight;
  for (const id of order) {
    const height = heights.get(id);
    if (height === undefined) break;
    centers[id] = top + height / 2;
    top += height + ROW_SEPARATOR;
  }
  return centers;
}
