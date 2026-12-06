/**
 * Canonical server_seq resolution for multi-topic entities.
 *
 * An entity fanned out to multiple topics (a message → conversation/<id> AND
 * each user/<uid>/feed; a participant → conversation/<id> AND user/<uid>/feed
 * AND user/<admin>/requests) is delivered with the DELIVERING topic's per-topic
 * `event.seq`, which differs per topic — each topic has an INDEPENDENT NextSeq
 * counter. The server stamps the canonical HOME-topic (conversation) seq into
 * the payload as `data.server_seq` so the stored entity row carries a STABLE,
 * comparable seq regardless of which topic delivered the event.
 *
 * The stored row's server_seq MUST use this canonical value so upsertFromSync's
 * monotonic LWW guard (`excluded.server_seq > local.server_seq`) compares a
 * single comparable axis instead of two unrelated per-topic counters (the
 * cross-topic LWW contamination the SyncEngine header warns against).
 *
 * Falling back to `event.seq` keeps single-topic events (and pre-stamp legacy
 * events) correct.
 *
 * NOTE: `local_sync_state` still advances on `event.seq` (the per-topic
 * cursor) — only the ENTITY row's server_seq uses this canonical value.
 */
import type { SyncEvent } from "@/infrastructure/sync/SyncEngine";

export function canonicalSeq(data: Record<string, unknown>, event: SyncEvent): number {
  const stamped = data.server_seq;
  return typeof stamped === "number" ? stamped : event.seq;
}

/**
 * The conversation-axis seq of an event about a conversation, or null when it
 * has none that compares.
 *
 * Unlike `canonicalSeq`, this never falls back to the seq of another topic: an
 * event whose payload carries no `server_seq` (a member's conversation.deleted,
 * and a conversation.owner-changed logged before the server stamped it —
 * conversation-transfer-owner v4 stamps every copy) has a comparable seq only
 * when it arrived on the conversation's own topic. A
 * copy from a user feed carries that feed's counter, and writing it into a
 * membership row would set the row's LWW axis to an unrelated number — a later
 * re-invite on the true axis would then lose to it. Null means "no seq": the
 * caller applies the write unguarded, as it did before the seq existed.
 */
export function conversationAxisSeq(
  data: Record<string, unknown>,
  event: SyncEvent | undefined,
  conversationId: string,
): number | null {
  const stamped = data.server_seq;
  if (typeof stamped === "number") return stamped;
  if (event && event.topic === `conversation/${conversationId}`) return event.seq;
  return null;
}
