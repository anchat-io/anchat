/**
 * The two halves of the chat list, and every way a row enters or leaves them.
 *
 * `useMessages` renders `dbMessages ∪ optimistic`: the rows read from the local
 * database, plus the transient placeholders of messages whose send has been
 * tapped and whose row has not been seen yet. A placeholder is superseded by
 * the row of the SAME id (the merge hides it the moment the id is in the DB
 * set) and pruned when a read sees that row.
 *
 * That is only half of a placeholder's life. It also ends when its row leaves
 * for good without ever having been seen: a message taken back before it left
 * the device is deleted outright, so no later read will ever carry
 * its id, nothing prunes the placeholder, and — the DB set no longer holding
 * the id — the merge stops hiding it. It stayed on screen as the bubble the
 * delete animation had already faded out: an empty gap, until the chat was
 * re-entered.
 *
 * So a row that is gone leaves BOTH halves in ONE step, `withoutMessage`, which
 * `useMessages.patchOne` calls for a row that is missing, deleted or retired,
 * and which a delete the user just committed calls itself: the list
 * must not depend on a change emit to learn of a delete it has just made.
 * Removing only the rows was a bug. The two halves are held together as one
 * `ListState` for exactly that reason: a step that changes one without the
 * other cannot be written as a single update.
 *
 * Pure, no React, no I/O: the specs drive these directly.
 */

import type { DecryptedMessage } from "./useMessages.types";

/** What the chat list holds: rows read from the database, and send placeholders. */
export interface ListState {
  db: DecryptedMessage[];
  placeholders: Map<string, DecryptedMessage>;
}

/** A `setState` argument: a value, or a function of the previous one. */
export type Updater<T> = T | ((prev: T) => T);

function resolve<T>(update: Updater<T>, prev: T): T {
  return typeof update === "function" ? (update as (prev: T) => T)(prev) : update;
}

/**
 * Newest first, matching the window query (`MessageRepository.listWindow`):
 * unplaced messages (no `created_seq` — this device's own sends the server has
 * not placed, and their placeholders) first, then by position, then by
 * `sent_at` and id. By POSITION because a window is a range of positions: an order by the sender's clock put a message written offline
 * yesterday among yesterday's, inside a window that never asked for it.
 */
export function newestFirst(a: DecryptedMessage, b: DecryptedMessage): number {
  const pa = a.created_seq ?? null;
  const pb = b.created_seq ?? null;
  if (pa === null && pb !== null) return -1;
  if (pb === null && pa !== null) return 1;
  if (pa !== null && pb !== null && pa !== pb) return pb - pa;
  const t = (b.sent_at ?? "").localeCompare(a.sent_at ?? "");
  return t !== 0 ? t : (b.message_id ?? "").localeCompare(a.message_id ?? "");
}

/**
 * Merge persisted DB rows with transient optimistic placeholders for the
 * rendered list. Deduped by message_id — the DB row ALWAYS wins, so a
 * placeholder is structurally impossible to render alongside its persisted
 * row (the filter drops it the instant the id appears in `db`). Newest-first,
 * matching the enriched query.
 */
export function mergeOptimistic(
  db: DecryptedMessage[],
  optimistic: Map<string, DecryptedMessage>,
  conversationId: string,
): DecryptedMessage[] {
  if (optimistic.size === 0) return db;
  const dbIds = new Set(db.map(m => m.message_id));
  const extras: DecryptedMessage[] = [];
  for (const o of optimistic.values()) {
    // Scope to THIS conversation: one useMessages instance can switch
    // conversationId (group ↔ room in ChatScreen) while the optimistic Map
    // persists across re-renders — without this filter a placeholder from
    // conversation A would render in conversation B's list.
    if (o.conversation_id !== conversationId) continue;
    if (!dbIds.has(o.message_id)) extras.push(o);
  }
  if (extras.length === 0) return db;
  return [...extras, ...db].sort(newestFirst);
}

/**
 * Replace-or-insert `item` into the rendered DB list by message_id, keeping the
 * window query's order. A position is written once, so a replace moves a row
 * only when the server has just placed it; an insert lands at its sorted slot. O(n log n) over
 * the ≤window list — microseconds.
 */
export function spliceById(list: DecryptedMessage[], item: DecryptedMessage): DecryptedMessage[] {
  // `filter` already returns a fresh array (prev state untouched); spread keeps
  // it obviously immutable.
  return [...list.filter(m => m.message_id !== item.message_id), item].sort(newestFirst);
}

/** `list` without the row of `messageId`; the same array when it was not there. */
export function dropById(list: DecryptedMessage[], messageId: string): DecryptedMessage[] {
  return list.some(m => m.message_id === messageId)
    ? list.filter(m => m.message_id !== messageId)
    : list;
}

/**
 * `placeholders` without the given ids; the same Map when none was there, so a
 * state update that finds nothing to remove renders nothing.
 */
export function withoutPlaceholders(
  placeholders: Map<string, DecryptedMessage>,
  messageIds: Iterable<string>,
): Map<string, DecryptedMessage> {
  let next: Map<string, DecryptedMessage> | null = null;
  for (const id of messageIds) {
    if (!(next ?? placeholders).has(id)) continue;
    if (!next) next = new Map(placeholders);
    next.delete(id);
  }
  return next ?? placeholders;
}

/** The state with its rows replaced/updated; the same state when the rows are the same. */
export function withDb(state: ListState, update: Updater<DecryptedMessage[]>): ListState {
  const db = resolve(update, state.db);
  return db === state.db ? state : { ...state, db };
}

/** The state with its placeholders replaced/updated; the same state when they are the same. */
export function withPlaceholders(
  state: ListState,
  update: Updater<Map<string, DecryptedMessage>>,
): ListState {
  const placeholders = resolve(update, state.placeholders);
  return placeholders === state.placeholders ? state : { ...state, placeholders };
}

/**
 * A message that is no longer in the database as a message (taken back before
 * it left the device, deleted, or a retired notice) leaves the list: its row
 * AND its placeholder, whichever of the two the list holds. The same state when
 * it held neither, so an update that finds nothing renders nothing.
 */
export function withoutMessage(state: ListState, messageId: string): ListState {
  const db = dropById(state.db, messageId);
  const placeholders = withoutPlaceholders(state.placeholders, [messageId]);
  return db === state.db && placeholders === state.placeholders ? state : { db, placeholders };
}

/**
 * `withoutMessage` for several messages at once; the same state when the list
 * held none of them.
 */
export function withoutMessages(state: ListState, messageIds: Iterable<string>): ListState {
  let next = state;
  for (const id of messageIds) next = withoutMessage(next, id);
  return next;
}
