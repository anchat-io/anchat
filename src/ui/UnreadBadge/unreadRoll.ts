/**
 * The unread badge that counts: when a row's unread count goes
 * UP, the number rolls up like an odometer and the badge pulses once. Pure, so the rule is held by a spec.
 */

/** What the badge draws for a count: past 99 it says "99+". */
export function unreadLabel(count: number): string {
  return count > 99 ? "99+" : String(count);
}

/**
 * Whether going from `previous` to `next` rolls. Only an arrival rolls: a count
 * that drops (the chat was read) or holds changes in place, and so does one that
 * stays past 99, where the label does not change at all.
 */
export function rollsFrom(previous: number, next: number): boolean {
  return next > previous && unreadLabel(previous) !== unreadLabel(next);
}
