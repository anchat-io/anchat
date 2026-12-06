/**
 * Where the "New messages" divider goes, given a read boundary and a window.
 *
 * Pure: no React, no I/O. It lives here rather than beside `useUnreadAnchor`
 * for the same reason `pushTapRoute` does — the hook pulls in expo-router, so
 * anything inside it is unreachable from the Node test suite, and these are
 * rules worth pinning. Every one of them has been wrong in a shipped build.
 */
import type { Message } from "@/db/types";

/**
 * The three states are NOT interchangeable:
 *   {kind:"unread"}  — never read this conversation. Everything incoming is new.
 *   {kind:"after"}   — read up to this position (the cursor message's
 *                      `created_seq`, migration 0067). The divider goes after it.
 *   {kind:"none"}    — no boundary can be established. NO divider.
 *
 * By position, never `sent_at`: the sender chooses `sent_at`, and a message
 * written offline yesterday and delivered today stands after everything
 * delivered since — it is new to the reader, whatever its date says.
 *
 * "none" covers a cursor whose position is unknown, and a failed read.
 * Collapsing either into "unread" puts a divider above the entire conversation,
 * which is the false "New messages on every open" this distinction exists for.
 */
export type UnreadBoundary = { kind: "unread" } | { kind: "after"; seq: number } | { kind: "none" };

/**
 * The OLDEST in-window message from someone else that falls after the boundary.
 *
 * `visibleMessages` is newest-first, so the walk runs from the tail: the
 * divider belongs above the FIRST unread message, not the last one.
 *
 * Own messages never anchor it — you cannot have unread yourself — and the
 * comparison is STRICT, since a message exactly at the cursor has been read.
 */
export function anchorForBoundary(
  visibleMessages: Message[],
  userId: string | null | undefined,
  boundary: UnreadBoundary,
): string | null {
  if (boundary.kind === "none") return null;
  const cursorSeq = boundary.kind === "after" ? boundary.seq : null;
  for (let i = visibleMessages.length - 1; i >= 0; i--) {
    const m = visibleMessages[i];
    if (!m.sender_id || m.sender_id === userId) continue;
    // A message with no position (an event from before 0067) cannot be placed
    // after the cursor, so it is not claimed as new.
    const isUnread = cursorSeq === null || (m.created_seq != null && m.created_seq > cursorSeq);
    if (isUnread) return m.message_id ?? null;
  }
  return null;
}

/**
 * Read the boundary out of what `findUnreadBoundary` returned.
 *
 * Kept next to the placement rule because the two halves only make sense
 * together: the query is shaped to keep these cases apart, and this is where
 * that shape is interpreted.
 */
export function boundaryFromRow(
  row: { cursor_id: string | null; cursor_seq: number | null } | null,
): UnreadBoundary {
  // No participant row yet.
  if (!row) return { kind: "unread" };
  // The position is the fact: with or without its message (a receipt that landed
  // before the message it read through leaves the cursor message NULL,
  // `advanceReadPosition`), the divider goes after it.
  // MUTATION: the cursor message asked first — a read position with no message
  // draws "New messages" above the whole chat.
  if (row.cursor_seq !== null) return { kind: "after", seq: row.cursor_seq };
  // Genuinely never read.
  if (row.cursor_id === null) return { kind: "unread" };
  // A cursor message nobody could place: the boundary is unknowable.
  return { kind: "none" };
}
