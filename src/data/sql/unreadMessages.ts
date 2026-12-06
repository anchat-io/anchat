/**
 * Whether a message stands past a member's read position: the one unread rule.
 *
 * The read POSITION (`conversation_participants.last_read_seq`) is the fact. A
 * receipt this device applies says how far the reader read, and it may land
 * before the message it reads through (a DM's or a private group's message and
 * this account's own read are two deposits from two senders, opened in any
 * order). Such a receipt moves the position with no cursor message
 * (`last_read_message_id` NULL, `advanceReadPosition`), so no unread rule may ask
 * for the message: a message that lands later at or below the position is read
 * the moment it lands, never counted and then dropped.
 *
 * Three states, kept apart:
 *   - never read (no position, no message)        -> every placed message counts;
 *   - a position (with or without its message)     -> only what is past it counts;
 *   - a cursor message nobody could place (a message, no position) -> nothing
 *     counts: the boundary is unknowable, and counting everything is the false
 *     "New messages on every open" `findUnreadBoundary` documents.
 *
 * Every unread count reads it: the chat list (`useSummaries`), the badge and the
 * rooms' roll-up (`MessageRepository`), the room strip (`GroupRoomRepository`)
 * and the dismissal of a chat read elsewhere (`ownReadLanded`).
 * `tests/specs/unread-position.test.ts` holds that no other spelling is left.
 *
 * @param message the messages alias as the outer query spells it (`m2`, `m`)
 * @param participant the reader's conversation_participants alias (`cp2`, `cpr`)
 */
export function pastReadPositionSql(message: string, participant: string): string {
  return `(${message}.created_seq > COALESCE(${participant}.last_read_seq, 0)
           AND (${participant}.last_read_seq IS NOT NULL OR ${participant}.last_read_message_id IS NULL))`;
}

/**
 * Whether a message is KNOWN read: it stands at or below a member's read position.
 *
 * Not the negation of `pastReadPositionSql`. A notification may only be withheld on a fact, so
 * the two states that rule leaves unknowable are not read here: no position (never read, or a
 * cursor message nobody could place) and a message with no position of its own. Both are
 * notified, as before the rule existed. A read applied before its message landed (the two are
 * deposits from two senders, `readThrough.ts`) makes the message read the moment it lands, and a
 * notification posted for it then is one nothing ever takes down (a DM read on
 * another device was posted again, quietly, by the next pull).
 *
 * @param messageSeq the message's position as the outer query spells it (`m.created_seq`, `?`)
 * @param participant the reader's conversation_participants alias
 */
export function readAtPositionSql(messageSeq: string, participant: string): string {
  return `(${participant}.last_read_seq IS NOT NULL AND ${messageSeq} IS NOT NULL
           AND ${messageSeq} <= ${participant}.last_read_seq)`;
}
