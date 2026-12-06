/**
 * The ticks: the one status
 * change that animates is a sent message becoming delivered, its second check
 * drawing itself in, left to right, inside the fixed slot. Pure: the component
 * draws it, the spec holds it.
 *
 * Nothing else moves. The clock, the upload ring, parked and failed are drawn
 * as they always were; a mark that is already there when the bubble mounts
 * (opening a chat, a remount of the list) is drawn at rest; "read" turns the
 * checks teal without drawing them again.
 */
import type { StatusMark } from "./statusMark";

type MarkKind = StatusMark["kind"];

/**
 * Whether the second check draws itself in: only on the change from a single
 * check to a double one, seen by the same mounted slot. `previous` is null on
 * the first render (no animation on mount).
 */
export function drawsSecondCheck(previous: MarkKind | null, current: MarkKind | null): boolean {
  return previous === "check" && current === "double-check";
}

/**
 * The wipe at `drawn` (0 hidden, 1 drawn), as two translations and no size: the
 * clip box slides left by what is not yet drawn and the glyph inside it slides
 * back by the same, so the glyph stays where it rests and only the clip's edge
 * travels. Transforms only: the slot and the time beside it never move.
 */
export function secondCheckWipe(drawn: number, width: number): { clip: number; glyph: number } {
  "worklet";
  const hidden = width * (1 - Math.min(1, Math.max(0, drawn)));
  return { clip: -hidden, glyph: hidden };
}
