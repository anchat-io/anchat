/**
 * Where a jumped-to message should land in the message list.
 *
 * Pure, and separate from ChatScreen, because the number that was here before —
 * a flat 0.5 — looked exactly like "centre it" and was not, twice over.
 *
 * `landingWithinClamp` inverts VirtualizedList's own `scrollToIndex`
 * formula, from cell metrics useChatScroll reads off React Native INTERNALS (no
 * public getter exists). An RN upgrade is expected to fail
 * tests/specs/chat-jump-clamp.test.ts first, by design: re-read the formula
 * there before changing either side.
 */

/**
 * `viewPosition` for `scrollToIndex`, given the band of the list the reader can
 * actually read.
 *
 * ── WHY A BAND AND NOT THE FRAME ────────────────────────────────────────────
 *
 * The list's frame is not what the reader sees. It is pulled COMPOSER_OVERLAP
 * (500pt) below the top of the composer so the chat scrolls through the
 * composer's translucent bar, its top is under the floating header, room slider
 * and pinned banner, and the scroll-down and unread pills float above the
 * composer on top of all that. Half of that frame is behind something.
 *
 * So the caller passes the band — from the bottom of the chrome to the top of
 * whatever floats lowest — and the answer is its middle. This function makes no
 * assumption about the layout, which is the point: every wrong version of it so
 * far was a layout assumption that had gone stale.
 *
 * ── THE RESULT IS MIRRORED, BECAUSE THE LIST IS INVERTED ────────────────────
 *
 * `scrollToIndex` works in the list's own coordinates, and an inverted list is
 * flipped: `viewPosition: 0` is the visual BOTTOM of the screen, 1 is the top.
 * 0.5 hid this — it is the same point either way — so the first fix here read
 * as "37% down from the top", meant "37% up from the bottom", and pushed the
 * message FURTHER behind the composer than the 0.5 it replaced.
 *
 * Falls back to the frame's centre — the old behaviour — when the band is not
 * yet knowable, which is the first jump of a cold open, before the list has
 * been measured. A wrong-but-close landing beats not scrolling at all.
 */
export function jumpViewPosition(listHeight: number, bandTop: number, bandBottom: number): number {
  if (listHeight <= 0 || bandBottom <= bandTop) return 0.5;
  const fromTop = (bandTop + bandBottom) / 2 / listHeight;
  return Math.min(Math.max(1 - fromTop, 0), 1);
}

/**
 * Which end of a message the reader jumped to see.
 *
 * `message` is a jump that means the message itself — a reply, a pinned bar, a
 * push tap — and lands it centred, which is what those mean.
 *
 * The other two exist because `viewPosition` positions an ITEM and the reader
 * came for something INSIDE it. On a short message the difference is nothing,
 * which is why the earlier fix read as finished; on a long one it is most of the
 * message's height, which is where both of these were landing off screen.
 *
 *   - `end` — a REACTION, which sits at the bottom of every bubble by
 *     construction. On a long message, centring the bubble puts that bottom far
 *     below the band.
 *   - `start` — a MENTION, which is normally near the beginning: people address
 *     someone and then write. Centring a long message pushes the beginning off
 *     the top.
 */
export type JumpAnchor = "message" | "start" | "end";

/**
 * How to land a jump so its ANCHOR sits in the middle of the readable band,
 * whatever the message's height.
 *
 * ── WHY AN EDGE COSTS NOTHING TO PLACE ──────────────────────────────────────
 *
 * `viewPosition` is a fraction of `listHeight − itemHeight`, so aiming at a
 * point inside an item needs that item's height — which is not known until the
 * row is drawn, and the jump has to be issued before that.
 *
 * An EDGE is different. `viewPosition: 0` puts the item's leading edge against
 * the container's leading edge no matter how tall the item is, and `viewOffset`
 * then moves it a fixed number of pixels. So "the bottom of the bubble, in the
 * middle of the band" is expressible exactly, with no measurement and no second
 * scroll — and a second scroll is the one thing worth avoiding here, because
 * this list holds its content still through `maintainVisibleContentPosition`
 * and feeding it corrections is where the message-bounce in
 * floatingButtonsLayout.ts came from.
 *
 * ── THE LIST IS INVERTED ────────────────────────────────────────────────────
 *
 * Everything above is stated in VISUAL terms — what a person looking at the
 * screen would say. The list's own coordinates are flipped, so `viewPosition: 0`
 * is the visual BOTTOM. `end` therefore anchors at 0 and `start` at 1, which
 * reads backwards and is correct.
 */
export function jumpLanding(
  listHeight: number,
  bandTop: number,
  bandBottom: number,
  anchor: JumpAnchor,
): { viewPosition: number; viewOffset: number } {
  const centred = jumpViewPosition(listHeight, bandTop, bandBottom);
  if (anchor === "message" || listHeight <= 0 || bandBottom <= bandTop) {
    return { viewPosition: centred, viewOffset: 0 };
  }

  const bandMiddle = (bandTop + bandBottom) / 2;

  // The signs come from the list's own formula, not from intuition:
  //
  //   offset = max(0, cellOffset − viewPosition × (visibleLength − frameLength))
  //            − viewOffset
  //
  // `viewOffset` is SUBTRACTED from the scroll offset, and in an inverted list a
  // LARGER offset means going back in history, which moves what you are looking
  // at DOWN the screen. So a positive viewOffset moves the anchor UP and a
  // negative one moves it DOWN.
  return anchor === "end"
    ? // The bubble's bottom edge starts at the bottom of the screen and has to
      // come UP to the middle of the band: positive.
      { viewPosition: 0, viewOffset: listHeight - bandMiddle }
    : // The top edge starts at the TOP of the screen and has to go DOWN to the
      // same place: negative. Getting this one backwards pushed the mention
      // further off the top instead, which is how it first shipped.
      { viewPosition: 1, viewOffset: -bandMiddle };
}

/** What the list has measured of one row, in its own (un-inverted) coordinates. */
export interface MeasuredCell {
  /** Distance of the row's leading edge from the content's start (VISUAL bottom). */
  offset: number;
  /** The row's height. */
  length: number;
}

/**
 * The landing `jumpLanding` asked for, corrected for the list's clamp.
 *
 * ── WHY THE EDGE TRICK BREAKS NEAR THE NEWEST MESSAGE ───────────────────────
 *
 * The list's formula clamps only the bracket, not the whole:
 *
 *   offset = max(0, cellOffset − viewPosition × (visibleLength − itemLength))
 *            − viewOffset
 *
 * For a row within the first screenful of the content — the newest message,
 * and any other whose distance from the bottom is shorter than the screen — the
 * bracket is negative, `max()` eats it, and only `− viewOffset` survives. For a
 * mention (`start`: viewPosition 1, a NEGATIVE viewOffset) that is a positive
 * offset of half the band: the list scrolls BACK into older messages, and a
 * mention that was already on screen lands below its bottom. That was the bug.
 *
 * The offset the landing MEANT is the unclamped one, and the scroll view itself
 * cannot go below 0, so the right answer is `max(0, intended)`:
 *
 *   - the newest short mention: intended is negative → 0, the list stays where
 *     it is, and the mention is already in view at the bottom;
 *   - a newest mention TALLER than the screen: intended is positive → its top
 *     edge reaches the middle of the band, as for any other mention;
 *   - a reaction on the newest message (`end`, positive viewOffset): intended
 *     is negative → 0, exactly what the native clamp gave it before. A message
 *     taller than the screen is NOT scrolled to its middle: that carried the
 *     reaction off the bottom;
 *   - a row further up: the bracket is positive, nothing changes.
 *
 * Expressed back as a viewOffset for the SAME viewPosition, so the scroll still
 * goes through `scrollToIndex` and keeps its measured-frame check (an
 * unmeasured row still reports `onScrollToIndexFailed`): with
 * `viewOffset' = max(0, bracket) − max(0, intended)` the list's own formula
 * returns `max(0, intended)`, never a negative offset.
 */
export function landingWithinClamp(
  landing: { viewPosition: number; viewOffset: number },
  cell: MeasuredCell,
  visibleLength: number,
): { viewPosition: number; viewOffset: number } {
  const bracket = cell.offset - landing.viewPosition * (visibleLength - cell.length);
  const intended = bracket - landing.viewOffset;
  return {
    viewPosition: landing.viewPosition,
    viewOffset: Math.max(0, bracket) - Math.max(0, intended),
  };
}

/** The scroll offset the list's own `scrollToIndex` formula produces. */
export function listScrollOffset(
  landing: { viewPosition: number; viewOffset: number },
  cell: MeasuredCell,
  visibleLength: number,
): number {
  return (
    Math.max(0, cell.offset - landing.viewPosition * (visibleLength - cell.length)) -
    landing.viewOffset
  );
}
