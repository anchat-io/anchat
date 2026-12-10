/**
 * A send lost the race for the state it stepped (migration 0061).
 *
 * Thrown from inside the send's transaction so that everything it would have
 * written — the message, the outbox row, the stepped state — rolls back
 * together, and nothing encrypted under the stale state ever leaves the device.
 * The caller starts the send over; see `retryOnConcurrentStateWrite`.
 */
export class ConcurrentStateWrite extends Error {
  constructor(what: string) {
    super(`${what} changed after it was loaded for this send`);
    this.name = "ConcurrentStateWrite";
  }
}

/**
 * What a send-side save expects to find: the version it loaded, or no row at
 * all (a first handshake, a freshly minted epoch). Receive-side saves carry
 * none — they read and write inside one transaction, so nothing can move the
 * row between the two.
 */
export type RowExpectation = { version: number } | "absent";

/**
 * A pairwise session's send-side save: a `RowExpectation`, or
 * `replaces` — a fresh handshake taking over from the active session it was
 * loaded at, which is kept to read with. That is how a session left
 * unanswered is replaced: the old one may still have envelopes on their way.
 */
export type SessionExpectation = RowExpectation | { replaces: number };

/**
 * Run a send, and run it again from the top when it lost the race for the
 * state it stepped. The attempt that lost wrote nothing and sent nothing — its
 * transaction rolled back — so starting over re-reads the state that won and
 * encrypts under the next key. Bounded: a send that keeps losing is not racing,
 * it is broken, and the error surfaces.
 */
export async function retryOnConcurrentStateWrite<T>(
  attempt: () => Promise<T>,
  onRetry: (err: ConcurrentStateWrite, attemptNumber: number) => void,
  maxAttempts = 3,
): Promise<T> {
  for (let n = 1; ; n++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof ConcurrentStateWrite) || n >= maxAttempts) throw err;
      onRetry(err, n);
    }
  }
}

/**
 * ONE SEND OR EDIT PER CONVERSATION AT A TIME, IN THIS PROCESS.
 *
 * Every send and edit of a conversation steps the same state — a group's
 * sender chain, a DM's ratchet with its peer — and they used to race for it
 * through the retry above. That bound is right for what it is for, a writer
 * this queue cannot see; it is wrong as the only order among this device's own
 * writes. Three edits saved in a row while the gateway was down took three
 * rounds for the last one, and a fourth writer of any kind pushed it over:
 * "Error editing message" for an edit that had done nothing wrong. Queued
 * here, they run one after the other in the order they enter the lane — which
 * is the order they were asked for, except where a send awaits something of
 * its own first (a link preview, an attachment key) before it gets here.
 *
 * What this queue does not cover, and the retry still does: pairwise sessions
 * shared ACROSS conversations (this account's other devices, a peer in both a
 * DM and a group), stepped by sends of another conversation and by receives.
 *
 * WHAT IT HOLDS, honestly: `fn` is the encrypt and its transaction, and the
 * encrypt can make network calls of its own inside that window — a stale group
 * chain refreshed, a roster re-read, a key handed to a member whose trust has
 * to be fetched, a DM peer's bundles. Each is bounded by the RPC timeouts (20 s
 * waiting for a connection, 30 s per round trip), so nothing waits forever, but
 * a send that needs the network holds the next one in the same conversation
 * behind it for that long.
 */
const lanes = new Map<string, Promise<void>>();

/** Whether a seal or a write runs, or waits, in `conversationId`'s lane now. */
export function conversationLaneBusy(conversationId: string): boolean {
  return lanes.has(conversationId);
}

export async function inConversationLane<T>(
  conversationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const ahead = lanes.get(conversationId) ?? Promise.resolve();
  let done!: () => void;
  const mine = ahead.then(() => new Promise<void>(resolve => (done = resolve)));
  lanes.set(conversationId, mine);
  await ahead;
  try {
    return await fn();
  } finally {
    done();
    // The last one out clears the lane, so an idle conversation holds nothing.
    if (lanes.get(conversationId) === mine) lanes.delete(conversationId);
  }
}
