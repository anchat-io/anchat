/**
 * A tap on a Space push, recorded as a fact for the sync to read.
 *
 * The tap opens the group at once, but "live" is a row the account feed's
 * `space.started` writes, and on a reconnect the feed was pulled behind the
 * owed queue and the device mail (6.3 s on devnet). So a
 * Space tap asks the sync to read the account feed FIRST.
 *
 * The tap can come before the infra exists (a cold start from the push), so the
 * request is a module-level fact, not a call: whoever serves the sync
 * (`wireOwedDrain`) takes it when it is live and connected, the same way the
 * pending chat-search open is consumed. Pure: no React, no I/O, so the tap hook
 * and a Node spec both load it.
 */
import { isSpaceTapType, type PushTapData } from "@/shared/pushTapRoute";

export interface SpaceTap {
  /** The group the Space lives in, as the push carries it. */
  conversationId: string;
  /**
   * The account the tap was for: resolved from the wake's tag on this phone (`pushTapAccount.ts`) and found to be the account signed in when it was tapped. No wake names one.
   */
  accountId: string;
  /** Wall clock at the tap: the start of the tap → live measurement. */
  tappedAtMs: number;
}

let pending: SpaceTap | null = null;
const listeners = new Set<() => void>();

/**
 * Record a Space tap for `accountId`, the account the tap resolved to (the caller refused it
 * already when that is not the account signed in). Anything else (a chat, a call, a request)
 * changes nothing. Only the latest tap is kept: an older one was superseded by a tap on another
 * Space, and the feed it asks for is the same account feed.
 */
export function noteSpaceTap(
  data: PushTapData,
  accountId: string,
  nowMs: number = Date.now(),
): void {
  if (!isSpaceTapType(data.type) || !data.conversationId) return;
  pending = { conversationId: data.conversationId, accountId, tappedAtMs: nowMs };
  for (const listener of [...listeners]) listener();
}

/** Read and clear the recorded tap; null when none is waiting. */
export function takeSpaceTap(): SpaceTap | null {
  const tap = pending;
  pending = null;
  return tap;
}

/**
 * Forget a recorded tap that belongs to `userId` when that account's infra is torn down. A tap has no age limit of its own: the repo has
 * no freshness constant for a Space push (STALE_INVITE_MS is a call ring's), so
 * its life is bounded by the fact that ends it: the account's teardown, a newer
 * tap, or being served.
 */
export function discardSpaceTapOf(userId: string | null): void {
  if (!pending) return;
  if (pending.accountId === userId) pending = null;
}

/** Be told of a tap recorded while connected. Returns the disposer. */
export function onSpaceTap(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
