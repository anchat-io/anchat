/**
 * The skipped-message-key buffer.
 *
 * Messages arrive out of order, so a receiver that has walked its chain to
 * message 9 must still be able to read message 6 when it turns up. The keys
 * for the messages it passed are therefore kept — and every one of them is an
 * UNUSED key sitting on a device, which is the single hole in forward secrecy
 * the Double Ratchet specification (section 8.4) names by itself: a ciphertext recorded off the
 * wire but never delivered can be decrypted after a later device compromise.
 *
 * So this file is mostly about limits, and each one bounds a different thing:
 *
 * - `MAX_SKIP_JUMP` (25000) bounds CPU, and is checked BEFORE a single key is
 *   derived. A header claiming `N = 2³²` must cost zero derivations. It
 *   is set this high deliberately: tightening it buys
 *   no security, while a too-tight bound turns a legitimate gap — a device
 *   returning after a long absence, catching up on a chatty sender — into
 *   permanent, unrecoverable loss.
 * - `MAX_SKIP_STORED` (1000 per chain) bounds the forward-secrecy hole, and is
 *   where being strict pays: we keep 1000, the spec's worked example, at
 *   essentially no availability cost because eviction is oldest-first rather
 *   than fail-closed.
 * - `SKIP_TTL` (30 days) bounds it by AGE, which a count alone cannot: in a
 *   chain that goes quiet, a count-based buffer holds its unused keys
 *   indefinitely. Thirty days is not a round number — it is the hard cap on a
 *   message body (`prune-message-bodies`), so a key older
 *   than that is waiting for a message that no longer exists anywhere in the
 *   system. It was 7, the `device_inbox` window, while a body was (wrongly)
 *   gone at 7 too.
 * - `MAX_SKIP_CHAINS` (5) bounds how many superseded receiving chains stay
 *   around at all.
 *
 * A KEY IS DELETED THE FIRST TIME IT IS USED. Not marked, not kept for
 * idempotency: deleted. A replayed ciphertext at the same `N` must not decrypt
 * twice, and the deletion is what makes that true rather than a check someone
 * could forget to write.
 *
 * NOTHING HERE PERSISTS ANYTHING. These are pure functions over a value the
 * session owns, because the protocol forbids state moving before the message that
 * caused the move has authenticated.
 */

import { advanceChain } from "./ratchetChain";

/** How far ONE decrypt may skip ahead. CPU bound, pre-checked. */
export const MAX_SKIP_JUMP = 25_000;
/** Skipped keys retained per chain, oldest evicted first. */
export const MAX_SKIP_STORED = 1_000;
/** Superseded receiving chains retained per session. */
export const MAX_SKIP_CHAINS = 5;
/**
 * Age bound: the oldest message that can still exist — a body lives 30 days for
 * a device that has not taken it. It once followed the 7-day
 * queue, but the queue never carried the message.
 */
export const SKIP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Is a key kept at `storedAtMs` past its age bound at `nowMs`? ONE definition,
 * for every place that asks: a pairwise open (`prune`), a group open
 * (`senderKey.ts`) and the sweep of idle chains (`sweepSkippedKeys`). A key is
 * expired when it is OLDER than `SKIP_TTL_MS`: a key kept exactly that long is
 * still the oldest message that can exist.
 */
export function isSkippedKeyExpired(storedAtMs: number, nowMs: number): boolean {
  return nowMs - storedAtMs > SKIP_TTL_MS;
}

/**
 * What the sweep of ONE chain's or session's expired skipped keys found
 * (`sweepSkippedKeys`): every outcome its own fact.
 */
export type SkippedSweepVerdict =
  /** Nothing in it was past its age bound. */
  | { kind: "clean" }
  | { kind: "swept"; dropped: number }
  /** The row changed after it was read: left exactly as the other writer made it. */
  | { kind: "raced" }
  /** The row was not there (a purge, a replaced session): nothing to sweep, nothing made. */
  | { kind: "gone" }
  /** The row opens to a shape this build does not read: nothing in it can be swept. */
  | { kind: "unreadable" };

/** One retained key: which chain, which message, and when it was kept. */
export interface SkippedKey {
  /** Identifies the receiving chain — the sender's ratchet public key, hex. */
  chainId: string;
  messageNumber: number;
  messageKey: Uint8Array;
  storedAtMs: number;
}

/** The buffer as the session holds it. Treated as immutable by everything here. */
export type SkippedKeyStore = ReadonlyArray<SkippedKey>;

type SkipVerdict =
  | { ok: true; count: number }
  /** Over `MAX_SKIP_JUMP`: refuse without deriving anything. */
  | { ok: false; reason: "jump-too-large"; claimed: number }
  /** A counter that moved backwards is not a skip; it is a replay or a bug. */
  | { ok: false; reason: "not-ahead"; claimed: number };

/**
 * How many keys a message at `claimedNumber` would skip — checked BEFORE any
 * derivation, which is the whole point.
 */
export function planSkip(currentNumber: number, claimedNumber: number): SkipVerdict {
  if (!Number.isInteger(claimedNumber) || claimedNumber < 0) {
    return { ok: false, reason: "not-ahead", claimed: claimedNumber };
  }
  if (claimedNumber < currentNumber) {
    return { ok: false, reason: "not-ahead", claimed: claimedNumber };
  }
  const count = claimedNumber - currentNumber;
  if (count > MAX_SKIP_JUMP) {
    return { ok: false, reason: "jump-too-large", claimed: claimedNumber };
  }
  return { ok: true, count };
}

interface SkipResult {
  /** The chain key after walking past the skipped messages. */
  chainKey: Uint8Array;
  /** The key for the message that caused the skip. */
  messageKey: Uint8Array;
  /** The buffer with the passed-over keys added, bounded and aged. */
  store: SkippedKeyStore;
}

/**
 * Walk a chain up to `claimedNumber`, keeping the keys passed on the way.
 *
 * The caller has already run `planSkip`; this throws if it did not, because
 * deriving 4 billion keys because a check was skipped is the failure the skip bound
 * exists to make impossible.
 */
export function skipAhead(
  store: SkippedKeyStore,
  params: {
    chainId: string;
    chainKey: Uint8Array;
    currentNumber: number;
    claimedNumber: number;
    nowMs: number;
  },
): SkipResult {
  const verdict = planSkip(params.currentNumber, params.claimedNumber);
  if (!verdict.ok) {
    throw new Error(`skippedKeys: refusing to skip (${verdict.reason})`);
  }

  const { chainKey, skippedMessageKeys } = advanceChain(params.chainKey, verdict.count);
  const kept: SkippedKey[] = skippedMessageKeys.map((messageKey, i) => ({
    chainId: params.chainId,
    messageNumber: params.currentNumber + i,
    messageKey,
    storedAtMs: params.nowMs,
  }));

  // One more step for the message that actually arrived. Its key is returned
  // rather than stored: it is about to be used or thrown away with the
  // message that failed to authenticate.
  const final = advanceChain(chainKey, 1);

  return {
    chainKey: final.chainKey,
    messageKey: final.skippedMessageKeys[0],
    store: prune([...store, ...kept], params.nowMs),
  };
}

/**
 * Take a retained key, and REMOVE it — a replay at the same number must not
 * decrypt twice.
 */
export function takeSkipped(
  store: SkippedKeyStore,
  chainId: string,
  messageNumber: number,
): { messageKey: Uint8Array; store: SkippedKeyStore } | null {
  const index = store.findIndex(k => k.chainId === chainId && k.messageNumber === messageNumber);
  if (index < 0) return null;
  const messageKey = store[index].messageKey;
  return { messageKey, store: [...store.slice(0, index), ...store.slice(index + 1)] };
}

/**
 * Apply every bound: age first, then per-chain count, then how many chains are
 * retained at all. Oldest goes first everywhere, so a legitimate late message
 * is only ever lost after the buffer has genuinely moved on.
 */
export function prune(store: SkippedKeyStore, nowMs: number): SkippedKeyStore {
  const fresh = store.filter(k => !isSkippedKeyExpired(k.storedAtMs, nowMs));

  // Per-chain count, oldest first within a chain.
  const byChain = new Map<string, SkippedKey[]>();
  for (const key of fresh) {
    const list = byChain.get(key.chainId);
    if (list) list.push(key);
    else byChain.set(key.chainId, [key]);
  }
  for (const [chainId, list] of byChain) {
    if (list.length > MAX_SKIP_STORED) {
      byChain.set(chainId, list.slice(list.length - MAX_SKIP_STORED));
    }
  }

  // Then the chain count itself: the chains whose newest key is oldest go. Two chains
  // whose newest keys share a millisecond are ranked by the store position of the LAST
  // key each chain stored — the chain touched last is kept: a stable sort alone
  // kept the chain stored FIRST and cut the newest, the current one included.
  if (byChain.size > MAX_SKIP_CHAINS) {
    const position = new Map<SkippedKey, number>();
    fresh.forEach((k, i) => position.set(k, i));
    const last = (list: ReadonlyArray<SkippedKey>) => position.get(list[list.length - 1]) ?? -1;
    const ranked = [...byChain.entries()].sort(
      (a, b) => newest(b[1]) - newest(a[1]) || last(b[1]) - last(a[1]),
    );
    for (const [chainId] of ranked.slice(MAX_SKIP_CHAINS)) byChain.delete(chainId);
  }

  // Back to one list, in the order the keys were stored.
  const kept = new Set<SkippedKey>();
  for (const list of byChain.values()) for (const key of list) kept.add(key);
  return fresh.filter(k => kept.has(k));
}

function newest(list: ReadonlyArray<SkippedKey>): number {
  let max = 0;
  for (const k of list) if (k.storedAtMs > max) max = k.storedAtMs;
  return max;
}
