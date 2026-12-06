/**
 * A value the stack reads once, as a job of its lifetime, and publishes.
 *
 * The stack reads; screens subscribe. A screen's own database read is not a job
 * of the stack, so a teardown never waits for it and closes the database under
 * it. `publish` stores the new value BEFORE it tells anyone, and tells on every
 * change of the full value, so a listener always reads the value that woke it.
 */

/** Equality by content; a Map compares by its entries (the views hold some). */
export function sameContent(a: unknown, b: unknown): boolean {
  const text = (v: unknown) => JSON.stringify(v, (_k, x) => (x instanceof Map ? [...x] : x));
  return text(a) === text(b);
}

export function makePublishedValue<T>(
  initial: T,
  emitChanged: () => void,
  same: (a: T, b: T) => boolean = sameContent,
) {
  let current = initial;
  let latestRead = 0;
  return {
    current: (): T => current,
    /**
     * Returns whether the value differed from the published one. An unchanged
     * value keeps the published object, so a snapshot read by a subscriber is
     * stable for as long as the content is.
     */
    publish(next: T): boolean {
      if (same(current, next)) return false;
      current = next;
      emitChanged();
      return true;
    },
    /**
     * Reads can overlap: a trigger fires while an earlier read is still running.
     * Each read takes a ticket when it STARTS, and only the newest ticket may
     * publish, so an older read that finishes late never overwrites a newer one.
     */
    beginRead: (): number => ++latestRead,
    isLatestRead: (ticket: number): boolean => ticket === latestRead,
    /** Publish `next` only if `ticket` is the newest read; false when it is stale or unchanged. */
    publishRead(ticket: number, next: T): boolean {
      return ticket === latestRead && this.publish(next);
    },
  };
}
