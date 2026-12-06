/**
 * Does the text under the cursor open the mention list, and on what query?
 *
 * Pure: no React, no react-native, no state. The composer is a 2000-line
 * component and this decision was buried inside it, which is why the bug below
 * was never covered by anything.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 *
 * An `@` followed by non-space characters, running to the cursor. `\S` rather
 * than `\w` so Greek — and anything else outside ASCII — counts as part of a
 * username instead of ending it.
 *
 * The trailing space is what CLOSES it, and that is not incidental: inserting a
 * suggestion writes `@username ` with a space, so the same rule that opened the
 * list is what dismisses it a moment later. There is no separate "close" path
 * to forget.
 *
 * ── THE BUG THIS EXISTS FOR ───────────────────────────────────────
 *
 * Choosing a suggestion left the list open. `handleMentionSelect` wrote the new
 * text into state but left `textRef` / `cursorRef` holding the PRE-INSERT
 * values, and the `focus()` that follows fires onSelectionChange — which
 * re-asks this question using those stale refs. The text it saw still ended in
 * the half-typed `@que`, so the list re-opened the instant it had closed.
 *
 * Latent on Android, where the list never received the tap at all, so choosing
 * a suggestion was unreachable. LIVE on iOS, where it did.
 *
 * The fix is to keep the refs in step with the state. This module is where the
 * rule that catches it can actually be tested.
 */

interface MentionTrigger {
  /** Text between the `@` and the cursor. Empty right after typing `@`. */
  query: string;
}

/**
 * The trigger under `cursor`, or null when the list should be closed.
 *
 * `cursor` is the selection start. A negative or out-of-range value is clamped
 * rather than rejected: it arrives from native selection events during text
 * replacement, and being briefly out of step with the text is normal there.
 */
export function mentionTriggerAt(text: string, cursor: number): MentionTrigger | null {
  const beforeCursor = text.slice(0, Math.max(0, cursor));
  const match = beforeCursor.match(/@(\S*)$/);
  return match ? { query: match[1] } : null;
}
