/**
 * Which pinned message belongs to where the reader is.
 *
 * Pure, and separate from ChatScreen, because every attempt at this before it
 * was wrong in a way that looked plausible on screen.
 */

/** Just enough of a pin to place it: the timestamp of the MESSAGE, not the pin. */
interface PinPosition {
  sentAt: string;
}

/**
 * The index of the pin the reader has reached, or `null` when there is nothing
 * to name. `pins` must be sorted oldest-message-first.
 *
 * ── ONE REFERENCE LINE: THE BOTTOM EDGE ─────────────────────────────────────
 *
 * A pin is REACHED when it crosses above the bottom of the viewport. That is
 * the whole rule, and having exactly one reference line is what makes it a rule
 * rather than a pile of cases.
 *
 * The attempts before it each tried to read a discrete answer — which pin — out
 * of the SET of visible items, and a set is ambiguous: with two pins sharing a
 * screenful, "which one am I at" has no answer, so every version needed an
 * exception, and the exceptions contradicted each other. Measuring against a
 * single line has exactly one answer at every scroll position, needs no special
 * case at the end of the conversation, and cannot flicker between two readings
 * of the same screen.
 *
 * Before the earliest pin nothing has been reached, and this answers 0 rather
 * than nothing: the banner holds the nearest instead of disappearing, so it
 * stays tappable and does not blink in and out while scrolling.
 */
export function pinIndexForPosition(
  pins: readonly PinPosition[],
  newestVisibleSentAt: string | null,
): number | null {
  if (pins.length === 0) return null;
  if (!newestVisibleSentAt) return null;
  let reached = 0;
  for (let i = 0; i < pins.length; i++) {
    if (pins[i].sentAt <= newestVisibleSentAt) reached = i;
    else break; // sorted oldest-first, so the first miss ends it
  }
  return reached;
}
