/**
 * The list a state setter keeps when a read answered the same rows again: React
 * re-renders on a new array even when every row is equal, and a chat's reactions, mentions and
 * pins were read again on every database event of an open, each read a full re-render of the
 * chat screen. `key` names everything a row draws: equal keys in the same order mean the same
 * list. Pure.
 */
export function keepIfSame<T>(prev: readonly T[], next: T[], key: (row: T) => string): T[] {
  if (prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) {
    if (key(prev[i]) !== key(next[i])) return next;
  }
  return prev as T[];
}

/**
 * The row a state setter keeps when a read answered an equal one: every own field
 * equal (a database row is flat; a nested value compares by identity, so a changed one is a
 * change). Null and a row are different. Pure.
 */
export function keepIfSameRow<T extends object>(prev: T | null, next: T | null): T | null {
  if (prev === null || next === null) return next;
  const a = prev as Record<string, unknown>;
  const b = next as Record<string, unknown>;
  const keys = Object.keys(b);
  if (keys.length !== Object.keys(a).length) return next;
  for (const k of keys) if (a[k] !== b[k]) return next;
  return prev;
}
