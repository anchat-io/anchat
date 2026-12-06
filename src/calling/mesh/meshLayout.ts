/**
 * How the call screen draws a mesh call.
 * With one other person left it looks like a 1:1 call: that person fills the
 * screen and this phone's own picture is the call screen's small window (the
 * 1×2 grid drew two tall strips on a phone). With two or three others it is the
 * grid. Pure, so a spec can hold it.
 */
export type MeshLayout = "one-to-one" | "grid";

export function meshLayout(others: number): MeshLayout {
  return others <= 1 ? "one-to-one" : "grid";
}

/** The gap the grid keeps from what is above and below it, the same on both platforms. */
export const MESH_GRID_GAP = 8;

/** What the call screen measured, in its own coordinates (its top is the screen's). */
export interface MeshGridMeasures {
  /** The call screen's height. */
  screenHeight: number;
  /** The safe-area insets: the status bar / notch, and the home indicator / gesture bar. */
  topInset: number;
  bottomInset: number;
  /** Where the call's title and time end (the header's measured y + height). */
  headerBottom: number;
  /** Where the call controls begin while they are shown, null while they are hidden. */
  controlsTop: number | null;
}

/**
 * Where the grid sits (a fixed 110 below the inset left a
 * wide empty band under the header on the Pixel, and the tiles, sized from the
 * window, ran under the gesture bar): from just below the header — never above
 * the top inset — to just above the controls when they are shown, else just
 * above the bottom inset.
 */
export function meshGridFrame(m: MeshGridMeasures): { top: number; height: number } {
  const top = Math.max(m.headerBottom, m.topInset) + MESH_GRID_GAP;
  const floor = m.screenHeight - m.bottomInset;
  const bottom = Math.min(floor, m.controlsTop ?? floor) - MESH_GRID_GAP;
  return { top, height: Math.max(0, bottom - top) };
}
