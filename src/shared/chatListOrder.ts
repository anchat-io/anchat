/**
 * The chat list's order, total: no two conversations ever compare equal.
 *
 * The keys before the last one (pin, pin time, last message time, activity) tie
 * all the time: every conversation with no message yet has no
 * `last_message_at`, and a newly linked device holds several of them. A tie left
 * the rows' order to whoever produced the list, and the producers disagreed: the
 * full read returned tied rows in SQLite's scan order, and a one-row patch
 * (`spliceSummary`) put the patched row at the END of its tie group, so a sync
 * that patched and re-read the list in turn moved those rows back and forth on a
 * screen nobody touched.
 *
 * So every comparison ends with the same final key, the conversation's own:
 * newest created first, then its id. The summary query ends its ORDER BY with
 * `CHAT_LIST_TIE_BREAK_SQL`, the same key in SQL; change one and the other
 * changes with it.
 */

/** The fields of a conversation the final key reads. */
interface TieBreakConversation {
  conversation_id?: string;
  created_at?: string;
  last_message_at?: string;
}

/** The fields of a chat-list row the orders below read. */
export interface OrderedChatRow {
  conversation: TieBreakConversation;
  lastMessage?: { sent_at?: string } | null;
  isPinned?: boolean;
  pinnedAt?: string;
  unreadCount?: number;
  unreadMentionCount?: number;
  unreadReactionCount?: number;
}

/**
 * The final key in SQL, for a query that names the conversation `c`. SQLite
 * sorts NULL last under DESC, as the `?? ""` of `compareConversationTieBreak`
 * does; `created_at` is NOT NULL and the id is the primary key.
 */
export const CHAT_LIST_TIE_BREAK_SQL = "c.created_at DESC, c.conversation_id ASC";

/** Newest descending, empty (no value) last. */
function desc(a: string | undefined, b: string | undefined): number {
  const x = a ?? "";
  const y = b ?? "";
  if (x === y) return 0;
  return x < y ? 1 : -1;
}

/** The final key: newest created first, then the conversation id ascending. */
export function compareConversationTieBreak(
  a: TieBreakConversation,
  b: TieBreakConversation,
): number {
  const created = desc(a.created_at, b.created_at);
  if (created !== 0) return created;
  const aId = a.conversation_id ?? "";
  const bId = b.conversation_id ?? "";
  if (aId === bId) return 0;
  return aId < bId ? -1 : 1;
}

/**
 * The summary query's order (`useSummaries`): pinned first, newest pin first,
 * newest last message first, then the final key. A patched row is re-placed with
 * this, so an incremental update puts it exactly where a full read would.
 */
export function compareSummaryRows(a: OrderedChatRow, b: OrderedChatRow): number {
  const aPinned = a.isPinned ? 0 : 1;
  const bPinned = b.isPinned ? 0 : 1;
  if (aPinned !== bPinned) return aPinned - bPinned;
  const pinned = desc(a.pinnedAt, b.pinnedAt);
  if (pinned !== 0) return pinned;
  const last = desc(a.conversation.last_message_at, b.conversation.last_message_at);
  if (last !== 0) return last;
  return compareConversationTieBreak(a.conversation, b.conversation);
}

/**
 * Replace one conversation's row in the list, or drop it when the scoped read
 * returned nothing (deleted, left or archived: the query filters all of them).
 */
export function spliceSummaryRow<T extends OrderedChatRow>(
  list: T[],
  conversationId: string,
  next: T | undefined,
): T[] {
  const rest = list.filter(s => s.conversation.conversation_id !== conversationId);
  if (!next) return rest;
  rest.push(next);
  return rest.sort(compareSummaryRows);
}

/**
 * Newest first by the last message alone, for the two lists a folder view
 * merges (the global pin decides nothing inside a folder), then the final key.
 */
export function byLastMessageDesc(a: OrderedChatRow, b: OrderedChatRow): number {
  const last = desc(a.conversation.last_message_at, b.conversation.last_message_at);
  if (last !== 0) return last;
  return compareConversationTieBreak(a.conversation, b.conversation);
}

// #274: a group's list activity time must include child-room messages.
// `lastMessage` is the room-inclusive last message (useSummaries), while
// `conversation.last_message_at` tracks the parent alone; the LATER of the two
// makes a group active only in a room rank by that room. DIRECT: the same value.
function latestActivityAt(s: OrderedChatRow): string {
  const own = s.conversation.last_message_at ?? "";
  const msg = s.lastMessage?.sent_at ?? "";
  return own.localeCompare(msg) >= 0 ? own : msg;
}

function hasActivity(s: OrderedChatRow): boolean {
  return (
    (s.unreadCount || 0) > 0 || (s.unreadMentionCount || 0) > 0 || (s.unreadReactionCount || 0) > 0
  );
}

/**
 * The order the chat list, the pinned orbs and search draw (`useChatListFlow`):
 * anything with a notification (unread / mention / reaction) first, newest
 * activity within each tier, then the final key. ISO timestamps sort
 * lexicographically; a row with no activity sinks to the end of its tier.
 */
export function byActivityThenRecency(a: OrderedChatRow, b: OrderedChatRow): number {
  const aHas = hasActivity(a);
  const bHas = hasActivity(b);
  if (aHas !== bHas) return aHas ? -1 : 1;

  const aAt = latestActivityAt(a);
  const bAt = latestActivityAt(b);
  if (aAt !== bAt) {
    if (!aAt) return 1;
    if (!bAt) return -1;
    return bAt.localeCompare(aAt);
  }
  return compareConversationTieBreak(a.conversation, b.conversation);
}

/**
 * Newest activity first, then the final key: `byActivityThenRecency` without its notification
 * tier. While the mailbox catches up the list orders by
 * this: the history laid in deposit by deposit, a message and the read of it in two commits, made
 * rows jump up to the unread tier and back down. The normal order returns when the catch-up ends.
 */
export function byRecency(a: OrderedChatRow, b: OrderedChatRow): number {
  const aAt = latestActivityAt(a);
  const bAt = latestActivityAt(b);
  if (aAt !== bAt) {
    if (!aAt) return 1;
    if (!bAt) return -1;
    return bAt.localeCompare(aAt);
  }
  return compareConversationTieBreak(a.conversation, b.conversation);
}

/** The chat list's order: recency alone while the mailbox catches up, else notifications first. */
export function chatListOrder(
  mailboxCatchingUp: boolean,
): (a: OrderedChatRow, b: OrderedChatRow) => number {
  // MUTATION: the activity order while catching up — rows jump up and down as reads land.
  return mailboxCatchingUp ? byRecency : byActivityThenRecency;
}
