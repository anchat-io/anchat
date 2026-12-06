/**
 * The algebra of a conversation's held ranges.
 *
 * A range `[from, to]` on a conversation's seq axis says: every message of the
 * conversation whose position (`created_seq`, the conversation topic's seq at
 * which the server created it) lies in it, and that this device keeps, is held
 * here. `from = 0` is the start: the conversation's first event this member may
 * read (seqs are allocated from 1, so 0 is never a message's position).
 *
 * The ranges of one conversation are kept DISJOINT and NON-ADJACENT: two ranges
 * that touch are one range. That is what lets the chat render one range as one
 * contiguous list and draw a boundary where it ends — two ranges that are not
 * one are exactly the place where messages may be missing.
 *
 * Pure: no React, no I/O. The repository (`messageRanges.ts`) writes what this
 * computes, in the transaction that writes the rows.
 */

/** One held interval, inclusive at both ends. */
export interface SeqRange {
  from: number;
  to: number;
}

/** The position that means "from the conversation's first event". */
export const RANGE_START = 0;

/** True when `a` and `b` overlap or touch, i.e. their union is one interval. */
export function touches(a: SeqRange, b: SeqRange): boolean {
  return a.from <= b.to + 1 && b.from <= a.to + 1;
}

/**
 * `added` merged into `held`: every range that touches it is absorbed into one.
 * Returns the merged range and the ranges it absorbed (which the caller deletes).
 */
export function mergeInto(
  held: readonly SeqRange[],
  added: SeqRange,
): { merged: SeqRange; absorbed: SeqRange[] } {
  let from = added.from;
  let to = added.to;
  const absorbed: SeqRange[] = [];
  for (const r of held) {
    if (!touches(r, added)) continue;
    absorbed.push(r);
    if (r.from < from) from = r.from;
    if (r.to > to) to = r.to;
  }
  return { merged: { from, to }, absorbed };
}

/**
 * `range` without the positions in `dead`: the pieces left when the messages at
 * those positions are no longer held. A range never claims a row that is gone.
 */
export function subtract(range: SeqRange, dead: readonly number[]): SeqRange[] {
  const cuts = [...new Set(dead)]
    .filter(s => s >= range.from && s <= range.to)
    .sort((a, b) => a - b);
  if (cuts.length === 0) return [range];
  const pieces: SeqRange[] = [];
  let lo = range.from;
  for (const s of cuts) {
    if (lo <= s - 1) pieces.push({ from: lo, to: s - 1 });
    lo = s + 1;
  }
  if (lo <= range.to) pieces.push({ from: lo, to: range.to });
  return pieces;
}

/** The range holding `seq`, or null when no range does. */
export function rangeHolding(ranges: readonly SeqRange[], seq: number): SeqRange | null {
  return ranges.find(r => r.from <= seq && seq <= r.to) ?? null;
}

/**
 * The live range: the one that reaches this device's sync cursor on the
 * conversation topic — everything the live sync applied, up to where it stands.
 *
 * "Reaches" is `from <= cursor + 1` and `to >= cursor`: the range ends at the
 * cursor or runs past it (a snapshot or a history page may state a tip above it).
 * Null when none does — nothing at or below the cursor is known to be contiguous
 * with the live edge, and the chat draws a boundary there instead of putting an
 * older island against the newest messages.
 */
export function liveRange(ranges: readonly SeqRange[], cursor: number): SeqRange | null {
  return ranges.find(r => r.from <= cursor + 1 && r.to >= cursor) ?? null;
}
