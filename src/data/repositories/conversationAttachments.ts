/**
 * The attachments of one conversation as a profile's Media / Files tabs list them.
 * `AttachmentRepository` delegates here.
 *
 * - Nothing for a conversation erased from this device (`isConversationClosed`).
 * - Only rows of messages not deleted (a deleted message keeps only its tombstone).
 * - The bubbles' shown rule (`shownAttachmentRows`): a row the network
 *   released is listed only while this device holds its file.
 *
 * ORDER, as the chat draws it: own sends not placed yet first (newest first by time),
 * then by position (`created_seq`) descending; ties by time, then attachment id. Two
 * statements, so each is served by an index in that order: the unplaced rows
 * (`created_seq IS NULL`) and the placed ones (`idx_messages_conversation_created_seq`,
 * walked backwards, stopping at the limit). No read sorts the conversation.
 *
 * PAGING: a page reads on, at most `MAX_READS_PER_PAGE` underlying reads, until it
 * holds `limit` shown rows or the rows run out — a run of released rows never hands
 * back an empty page while more is held below it. `next` is null only when the rows
 * ran out.
 */

import { shownAttachmentRows } from "@/shared/localAttachmentCopy";
import type { AttachmentRow, AttachmentType } from "./AttachmentRepository";
import { isConversationClosed } from "./conversationWipes";

/** A Media / Files tab's row: the attachment, its message's sender, time and position. */
export type ConversationAttachment = AttachmentRow & {
  sender_id: string;
  sent_at: string;
  /** Null for an own send not placed yet. */
  created_seq: number | null;
};

/** Where a page ended (opaque to callers): the last row it handed on or read. */
export type ConversationAttachmentCursor = {
  createdSeq: number | null;
  sentAt: string;
  attachmentId: string;
};

export interface ConversationAttachmentPage {
  rows: ConversationAttachment[];
  /** Null when the rows ran out: nothing older is held. */
  next: ConversationAttachmentCursor | null;
}

interface ReadHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/** The bound on underlying reads one page makes while released rows are filtered out. */
export const MAX_READS_PER_PAGE = 5;

/** The unplaced own sends, newest first, after an unplaced cursor (or from the top). */
export const UNPLACED_ATTACHMENTS_SQL = `SELECT a.*, m.sender_id, m.sent_at, m.created_seq
     FROM messages m
     JOIN message_attachments a ON a.message_id = m.message_id
    WHERE m.conversation_id = ? AND m.created_seq IS NULL AND m.deleted_at IS NULL
      AND a.attachment_type IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR m.sent_at < ? OR (m.sent_at = ? AND a.attachment_id < ?))
    ORDER BY m.sent_at DESC, a.attachment_id DESC
    LIMIT ?`;

/** The placed rows by position, newest first, after a placed cursor (or from the top). */
export const PLACED_ATTACHMENTS_SQL = `SELECT a.*, m.sender_id, m.sent_at, m.created_seq
     FROM messages m
     JOIN message_attachments a ON a.message_id = m.message_id
    WHERE m.conversation_id = ? AND m.created_seq IS NOT NULL AND m.deleted_at IS NULL
      AND a.attachment_type IN (SELECT value FROM json_each(?))
      AND (? IS NULL OR m.created_seq < ?
           OR (m.created_seq = ? AND (m.sent_at < ? OR (m.sent_at = ? AND a.attachment_id < ?))))
    ORDER BY m.created_seq DESC, m.sent_at DESC, a.attachment_id DESC
    LIMIT ?`;

/** The order of the tabs, for a caller that splices one message's rows in (the read hook). */
export function compareConversationAttachments(
  a: Pick<ConversationAttachment, "created_seq" | "sent_at" | "attachment_id">,
  b: Pick<ConversationAttachment, "created_seq" | "sent_at" | "attachment_id">,
): number {
  if ((a.created_seq === null) !== (b.created_seq === null)) return a.created_seq === null ? -1 : 1;
  if (a.created_seq !== null && b.created_seq !== null && a.created_seq !== b.created_seq) {
    return b.created_seq - a.created_seq;
  }
  if (a.sent_at !== b.sent_at) return a.sent_at < b.sent_at ? 1 : -1;
  if (a.attachment_id !== b.attachment_id) return a.attachment_id < b.attachment_id ? 1 : -1;
  return 0;
}

function cursorOf(row: ConversationAttachment): ConversationAttachmentCursor {
  return { createdSeq: row.created_seq, sentAt: row.sent_at, attachmentId: row.attachment_id };
}

/** Up to `limit` rows in the tabs' order after `before`, released ones included. */
async function readInOrder(
  db: ReadHandle,
  conversationId: string,
  kinds: string,
  before: ConversationAttachmentCursor | null,
  limit: number,
): Promise<ConversationAttachment[]> {
  const out: ConversationAttachment[] = [];
  if (before === null || before.createdSeq === null) {
    out.push(
      ...(await db.getAll<ConversationAttachment>(UNPLACED_ATTACHMENTS_SQL, [
        conversationId,
        kinds,
        before ? 1 : null,
        before?.sentAt ?? null,
        before?.sentAt ?? null,
        before?.attachmentId ?? null,
        limit,
      ])),
    );
  }
  if (out.length < limit) {
    const placed = before !== null && before.createdSeq !== null ? before : null;
    out.push(
      ...(await db.getAll<ConversationAttachment>(PLACED_ATTACHMENTS_SQL, [
        conversationId,
        kinds,
        placed ? 1 : null,
        placed?.createdSeq ?? null,
        placed?.createdSeq ?? null,
        placed?.sentAt ?? null,
        placed?.sentAt ?? null,
        placed?.attachmentId ?? null,
        limit - out.length,
      ])),
    );
  }
  return out;
}

export async function listConversationAttachments(
  db: ReadHandle,
  conversationId: string,
  kinds: readonly AttachmentType[],
  opts: { before?: ConversationAttachmentCursor | null; limit: number },
): Promise<ConversationAttachmentPage> {
  const none: ConversationAttachmentPage = { rows: [], next: null };
  if (kinds.length === 0 || opts.limit <= 0) return none;
  if (await isConversationClosed(db, conversationId)) return none;
  const kindsJson = JSON.stringify(kinds);
  const rows: ConversationAttachment[] = [];
  let before = opts.before ?? null;
  for (let reads = 0; reads < MAX_READS_PER_PAGE; reads++) {
    const read = await readInOrder(db, conversationId, kindsJson, before, opts.limit);
    rows.push(...(await shownAttachmentRows(read)));
    if (read.length < opts.limit) {
      // The rows ran out: everything held is in this page (trimmed to the limit below).
      return rows.length > opts.limit
        ? { rows: rows.slice(0, opts.limit), next: cursorOf(rows[opts.limit - 1]) }
        : { rows, next: null };
    }
    before = cursorOf(read[read.length - 1]);
    if (rows.length >= opts.limit) break;
  }
  if (rows.length > opts.limit) {
    return { rows: rows.slice(0, opts.limit), next: cursorOf(rows[opts.limit - 1]) };
  }
  // Full, or the bound on reads met with more held below: on from the last row read.
  return { rows, next: before };
}

/**
 * One message's rows in the tabs, for a caller that patches one message (the read
 * hook on `messages_changed:<id>` with its `messageId`): nothing when the message is
 * not this conversation's, is deleted, or the conversation is erased.
 */
export async function listMessageAttachmentsInConversation(
  db: ReadHandle,
  conversationId: string,
  messageId: string,
  kinds: readonly AttachmentType[],
): Promise<ConversationAttachment[]> {
  if (kinds.length === 0) return [];
  if (await isConversationClosed(db, conversationId)) return [];
  const read = await db.getAll<ConversationAttachment>(
    `SELECT a.*, m.sender_id, m.sent_at, m.created_seq
       FROM messages m
       JOIN message_attachments a ON a.message_id = m.message_id
      WHERE m.message_id = ? AND m.conversation_id = ? AND m.deleted_at IS NULL
        AND a.attachment_type IN (SELECT value FROM json_each(?))
      ORDER BY a.attachment_id DESC`,
    [messageId, conversationId, JSON.stringify(kinds)],
  );
  return shownAttachmentRows(read);
}
