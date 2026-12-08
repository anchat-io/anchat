/**
 * MessageReactionRepository — local-first reads + writes for message_reactions.
 *
 * The rules:
 *   - One reaction per (user, message) — UNIQUE on (message_id, user_id).
 *     Changing emoji is an UPSERT that replaces emoji + reaction_id on the
 *     existing row (categorical state, not a log).
 *   - Mirrors the cursor pattern used for READ receipts: one canonical row
 *     per user-X, last-write-wins via server_seq.
 *
 * A removal is a TOMBSTONE, not a DELETE. A reaction reaches this
 * device by more than one topic — the conversation's, and the message owner's
 * feed — and topics are read independently, so a removal can land before an
 * add the server committed earlier. Every copy carries the same canonical
 * `server_seq` (the conversation topic's, stamped in the write's commit), so
 * the row is last-writer-wins on it: a write applies only when its seq is
 * newer than the row's. A removal keeps the row with `removed = 1` at its own
 * seq, so the older add delivered after it finds a newer row and changes
 * nothing. A row with no seq (written here, not yet ordered by the server)
 * loses to any ordered write; the server's echo of the local write puts it
 * back in order.
 *
 * EVERY read filters `removed = 0` — here and in MessageRepository,
 * `unreadReactionCountSql`, useSummaries. A removed reaction is absent from
 * every count, list and badge (tests/specs/reaction-lww.test.ts holds them).
 *
 * Change-event contract: every mutation emits ONE
 * `reactions_changed_conv:${conversationId}` event after commit. Consumers
 * (useReactions) subscribe per-conversation, not per-message — N visible
 * messages share a single subscription, no per-message subscription churn
 * when the visible-message window shifts.
 */

import { isConversationClosed } from "./conversationWipes";
import type { Tx } from "@/infrastructure/db";
import { isUserPurged } from "./purgedUsers";
import { logger } from "@/infrastructure/logger";

/** A reaction id as the server keeps it (reaction-add's `oh.IsUUID`). */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReactionRow {
  reaction_id: string;
  message_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
  client_status: "PENDING" | "SYNCED" | "FAILED";
  server_seq: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class MessageReactionRepository {
  constructor(private readonly db: DbHandle) {}

  async findByMessageAndUser(messageId: string, userId: string): Promise<ReactionRow | null> {
    return this.db.get<ReactionRow>(
      `SELECT * FROM message_reactions
        WHERE message_id = ? AND user_id = ? AND removed = 0 LIMIT 1`,
      [messageId, userId],
    );
  }

  async listByMessage(messageId: string): Promise<ReactionRow[]> {
    return this.db.getAll<ReactionRow>(
      `SELECT * FROM message_reactions
        WHERE message_id = ? AND removed = 0 ORDER BY created_at ASC`,
      [messageId],
    );
  }

  /**
   * Batched fetch for the visible-message window. Replaces N sequential
   * `listByMessage` calls in useReactions — one SQL round-trip instead of N.
   *
   * Empty input returns immediately without hitting the DB.
   */
  async listByMessageIds(messageIds: readonly string[]): Promise<ReactionRow[]> {
    if (messageIds.length === 0) return [];
    const placeholders = messageIds.map(() => "?").join(",");
    return this.db.getAll<ReactionRow>(
      `SELECT * FROM message_reactions
       WHERE message_id IN (${placeholders}) AND removed = 0
       ORDER BY message_id ASC, created_at ASC`,
      messageIds as readonly unknown[],
    );
  }

  /**
   * Reactions BY OTHERS on MY messages in this conversation, newer than the
   * read cursor — CONVERSATION-WIDE, not window-scoped.
   *
   * The in-chat unread-reaction indicator used to be derived by filtering the
   * loaded window: `listByMessageIds(visibleIds)` and then a second filter
   * against the ids of my messages in that same window. Both halves stop at the
   * scroll position, so a reaction on an older message produced NO indicator —
   * the one control whose entire job is to take you to a reaction you cannot
   * see was blind to exactly that case. Meanwhile the chats-list badge, which
   * reads the feed rather than the window, showed it: outside the conversation
   * it was there, inside it was not.
   *
   * `created_at` is normalised the same way the caller used to: rows can be
   * stored with a space separator while the cursor uses "T", and comparing the
   * two as-is puts every reaction on the wrong side of the cursor.
   *
   * Oldest first — the caller jumps to the earliest unread.
   */
  async listUnreadOnMyMessages(
    conversationId: string,
    userId: string,
    lastSeenAt: string | null,
  ): Promise<ReactionRow[]> {
    return this.db.getAll<ReactionRow>(
      `SELECT r.* FROM message_reactions r
         JOIN messages m ON m.message_id = r.message_id
        WHERE m.conversation_id = ?
          AND m.sender_id = ?
          AND m.deleted_at IS NULL
          AND r.user_id <> ?
          AND r.removed = 0
          AND (? IS NULL OR REPLACE(r.created_at, ' ', 'T') > ?)
        ORDER BY r.created_at ASC`,
      [conversationId, userId, userId, lastSeenAt, lastSeenAt],
    );
  }

  /**
   * The user's own reaction, before the server has ordered it. It takes the
   * (message, user) row whatever is there — a tombstone this device left a
   * moment ago when the user changed emoji, or one a sync removal left — since
   * a tap is the newest write this device knows of. The row's `server_seq` is
   * KEPT: it is the seq of the last ordered state the user saw and replaced, so
   * a sync write no newer than it (an add the user has since removed or
   * changed) still loses to this one. The server's echo carries the add's own,
   * newer seq.
   */
  async insertLocal(
    row: Omit<ReactionRow, "client_status" | "server_seq">,
    conversationId: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO message_reactions
        (reaction_id, message_id, user_id, emoji, created_at, client_status, removed)
       VALUES (?, ?, ?, ?, ?, 'PENDING', 0)
       ON CONFLICT(message_id, user_id) DO UPDATE SET
         reaction_id   = excluded.reaction_id,
         emoji         = excluded.emoji,
         created_at    = excluded.created_at,
         client_status = 'PENDING',
         removed       = 0`,
      [row.reaction_id, row.message_id, row.user_id, row.emoji, row.created_at],
    );
    // `messageId` lets useMessages patch just the affected message's reactions
    // (incremental) instead of re-querying the window; consumers that
    // don't need it (useReactions) ignore the payload.
    tx.emit(`reactions_changed_conv:${conversationId}`, { messageId: row.message_id });
    tx.emit(`reactions_changed_global`, { conversationId });
  }

  /**
   * The user's own removal, before the server has ordered it: the row stays as
   * a tombstone at the seq it had — the seq of the add being removed — so that
   * add, delivered again by another topic, cannot bring it back. The removal's
   * echo moves the tombstone to the removal's own seq.
   *
   * `messageId` can't be inferred from `reaction_id` here, so callers MUST pass
   * it — it rides the `reactions_changed_conv:<conv>` emit as `{ messageId }`
   * so useMessages can patch just the affected message instead of re-querying
   * the whole window (incremental updates).
   */
  async deleteLocal(
    reactionId: string,
    messageId: string,
    conversationId: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE message_reactions SET removed = 1, client_status = 'PENDING'
        WHERE reaction_id = ? AND removed = 0`,
      [reactionId],
    );
    tx.emit(`reactions_changed_conv:${conversationId}`, { messageId });
    tx.emit(`reactions_changed_global`, { conversationId });
  }

  /**
   * `reaction.added` and the snapshot's reaction rows. Applies only when the
   * row has no seq or an older one: an add older than the row's state — a
   * removal, or a later emoji — changes nothing.
   */
  async upsertFromSync(row: ReactionRow, conversationId: string, tx: Tx): Promise<void> {
    // A synced reaction's id is a UUID (reaction-add refuses any other). Any
    // other id is not one the server keeps, and could be the derived id of a
    // removal this device holds (`deleteFromSync`): the insert would then fail
    // on the id and roll back the whole sync page, for good. It is named and not stored.
    if (!UUID.test(row.reaction_id)) {
      logger.warn("reaction.sync.id_not_uuid", { messageId: row.message_id });
      return;
    }
    // Vanish tombstone: never re-insert a purged user's reaction from a
    // replayed / catch-up delivery (same re-learn class as messages).
    if (await isUserPurged(tx, row.user_id)) return;
    if (await isConversationClosed(tx, conversationId)) return;
    // Conflict key is (message_id, user_id) only — emoji is part of the
    // VALUE that gets replaced on conflict, so a remote `reaction.added`
    // for a user who already has a reaction simply swaps the emoji and
    // reaction_id rather than producing a second row.
    await tx.execute(
      `INSERT INTO message_reactions
        (reaction_id, message_id, user_id, emoji, created_at, client_status, server_seq, removed)
       VALUES (?, ?, ?, ?, ?, 'SYNCED', ?, 0)
       ON CONFLICT(message_id, user_id) DO UPDATE SET
         reaction_id   = excluded.reaction_id,
         emoji         = excluded.emoji,
         created_at    = excluded.created_at,
         server_seq    = excluded.server_seq,
         client_status = 'SYNCED',
         removed       = 0
       WHERE message_reactions.server_seq IS NULL
          OR excluded.server_seq > message_reactions.server_seq`,
      [row.reaction_id, row.message_id, row.user_id, row.emoji, row.created_at, row.server_seq],
    );
    tx.emit(`reactions_changed_conv:${conversationId}`, { messageId: row.message_id });
    tx.emit(`reactions_changed_global`, { conversationId });
  }

  /**
   * `reaction.removed` — the user has no reaction on this message, as of
   * `serverSeq`. Leaves a tombstone at that seq, whether or not a row was here:
   * the add it removes may still be on its way by another topic, and must find
   * a newer row when it lands. A row whose seq is already newer (the user
   * reacted again after this removal) is left as it is.
   *
   * Matched on (message_id, user_id) only — the emoji on the local row may
   * differ from the one in the event if a concurrent change happened, but the
   * user-level intent is "no reaction on this message". A tombstone written
   * where no row was has no reaction of its own: its id is derived from the
   * key it holds, and it has no emoji and no creation time.
   */
  async deleteFromSync(
    messageId: string,
    userId: string,
    serverSeq: number,
    conversationId: string,
    tx: Tx,
  ): Promise<void> {
    // Same guards as the add: a tombstone is a row, and nothing is stored for a
    // purged user or a conversation erased from this device.
    if (await isUserPurged(tx, userId)) return;
    if (await isConversationClosed(tx, conversationId)) return;
    await tx.execute(
      `INSERT INTO message_reactions
        (reaction_id, message_id, user_id, emoji, created_at, client_status, server_seq, removed)
       VALUES (?, ?, ?, '', '', 'SYNCED', ?, 1)
       ON CONFLICT(message_id, user_id) DO UPDATE SET
         server_seq    = excluded.server_seq,
         client_status = 'SYNCED',
         removed       = 1
       WHERE message_reactions.server_seq IS NULL
          OR excluded.server_seq > message_reactions.server_seq`,
      [`removed:${messageId}:${userId}`, messageId, userId, serverSeq],
    );
    tx.emit(`reactions_changed_conv:${conversationId}`, { messageId });
    tx.emit(`reactions_changed_global`, { conversationId });
  }
}
