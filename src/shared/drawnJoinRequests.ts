/**
 * When this process first drew each incoming join request, for the account signed in: what the
 * requests lists count a requester card's wait from (`useRequesterCardsExpected`).
 *
 * Held for one account: another account drawing forgets the last one's, and the account's stack
 * forgets them at its teardown (`forgetDrawnRequests`). At most `DRAWN_REQUESTS_MAX`, the oldest
 * forgotten first. Nothing here is read as a fact about a request; losing it costs one wait.
 */

/** How many drawn requests are remembered at most (the oldest forgotten first). */
export const DRAWN_REQUESTS_MAX = 256;

const firstDrawn = new Map<string, number>();
let drawnFor: string | null = null;

/** When `key` was first drawn for `accountId`; now, if this is the first time. */
export function drawnAt(accountId: string | null | undefined, key: string, now: number): number {
  // MUTATION: kept across accounts — the next account inherits the last one's requests.
  if ((accountId ?? null) !== drawnFor) {
    firstDrawn.clear();
    drawnFor = accountId ?? null;
  }
  const at = firstDrawn.get(key);
  if (at !== undefined) return at;
  firstDrawn.set(key, now);
  // MUTATION: no cap — every request ever drawn is kept for the life of the process.
  while (firstDrawn.size > DRAWN_REQUESTS_MAX) {
    const oldest = firstDrawn.keys().next().value;
    if (oldest === undefined) break;
    firstDrawn.delete(oldest);
  }
  return now;
}

/** Forget every request drawn: the account's stack is torn down. */
export function forgetDrawnRequests(): void {
  firstDrawn.clear();
  drawnFor = null;
}

/** How many requests are remembered now (for the specs). */
export function drawnRequestCount(): number {
  return firstDrawn.size;
}
