/**
 * MessageRepository — local-first reads + writes for the messages table.
 *
 * Note: assumes the schema has the additive `client_status`, `client_failed_reason`,
 * and `server_seq` / `server_timestamp` columns from migration 004 (added at
 * flag-flip time). Repositories ARE the only place that writes to these columns.
 */

import { conversationClosedIn, type DepositStanding, userPurgedIn } from "./depositStanding";
import { eraseDeletedMessage } from "./deletedMessageErase";
import { claimHeldPosition, claimMessageRange, releaseMessageSeqs } from "./messageRanges";
import type { Tx } from "@/infrastructure/db";
import { pastReadPositionSql } from "@/data/sql/unreadMessages";
import { ensureUserStubs } from "./userStub";
import type { ReactionRow } from "./MessageReactionRepository";
import type { AttachmentRow } from "./AttachmentRepository";
import type { MessageOpenState } from "./MessageOpenStateRepository";
import type { User } from "@/db/types";
import { logger } from "@/infrastructure/logger";
import { editIdempotencyKey, type EditState } from "@/shared/editState";
import { ERASURE_CHECKPOINT_OWED } from "@/infrastructure/db/erasureCheckpoint";
import { HELD_BY_SUSPENSION, type SendHold } from "@/shared/suspensionOps";

/**
 * Past this, the read is worth explaining.
 *
 * Raised from 400 once the ordinary mount read came down to ~300ms (room
 * pre-warm removed, duplicate reads merged). At 400 it had started firing on
 * the NORMAL path, which is how a warning stops being read at all — the exact
 * failure this codebase was cleaning up two days earlier, repeated by the same
 * hand. A threshold is a claim about what is abnormal, and it has to be moved
 * when that changes.
 */
const SLOW_ENRICHED_READ_MS = 700;

type ClientStatus = "PENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" | "PARKED";

/**
 * Messages bundled with their reactions + sender in a single fetch.
 *
 * Industry-standard local-first pattern: when the
 * chat screen reads its message window, EVERYTHING needed to render arrives
 * atomically — no separate hook chain that loads reactions after messages
 * after senders after avatars, each triggering a visible re-paint. Reactions
 * land with the message they belong to; sender rows land alongside.
 *
 * Use `listByConversationEnriched()` from chat read paths. Other call sites
 * (single-message lookups, write paths) use the lighter `listByConversation`
 * which doesn't pay the join cost.
 */
export interface EnrichedMessageRow extends MessageRow {
  reactions: ReactionRow[];
  sender: User | null;
  // User rows for every reactor on this message, keyed by user_id. Bundled
  // here so MessageReactions can render reactor avatars synchronously on
  // first commit — no separate SQL fetch, no async gap that shows "?"
  // while the lookup resolves.
  reactionUsers: Record<string, User>;
  // Attachment rows from message_attachments — the SINGLE source of truth for
  // attachment render (replaces the legacy embedded message.metadata path).
  // Bundled atomically like reactions so the bubble paints media on first commit.
  attachments: AttachmentRow[];
  /**
   * Why this row is not open yet, or never will be (migration 0060) —
   * null for a row that opened, or one no reader has judged. The screen draws
   * from THIS, never from a guess about the bytes.
   */
  open_state: MessageOpenState | null;
  /** This device's retry for the version the row holds, or null. */
  retry: { state: string; outcome: string | null } | null;
  /**
   * Why this message of ours waits on this device, or null: its
   * send (`message.create`) is a write the account's suspension holds. Read
   * from the outbox row and the suspension row as they stand now — the lift, or
   * `until` passing, frees it without a write to the message.
   */
  send_hold: SendHold | null;
}

export interface MessageRow {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  encrypted_content: string;
  content_type: string; // TEXT | IMAGE | VIDEO | AUDIO | FILE | SYSTEM
  content_hash: string | null;
  reply_to_message_id: string | null;
  is_forwarded: number;
  forwarded_from_message_id: string | null;
  metadata: string | null;
  encryption_version: number;
  sent_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  is_edited: number;
  client_status: ClientStatus;
  client_failed_reason: string | null;
  server_seq: number | null;
  /**
   * Where the message stands in its conversation: the conversation topic's seq
   * at which the server created it (migration 0067). Written once, never moved —
   * unlike `server_seq`, the row's version, which every edit and delete bumps.
   * Read cursors and unread counts compare THIS; `sent_at` is display only.
   * NULL until the server has placed the message (this device's own pending
   * send), and on rows from events that predate it.
   */
  created_seq: number | null;
  server_timestamp: number | null;
  /** The version this row holds (migration 0114) — read through `versionOf`. */
  version_id: string | null;
  /**
   * This device's own edit of the version the row shows, while the server has
   * not settled it (migration 0192): PENDING, PARKED, or FAILED
   * (refused, the row back on the server's version). Null: the row shows the
   * server's version.
   */
  edit_state: EditState | null;
  /** Why the edit was refused, machine-readable (`editFailureNote` words it). */
  edit_failed_reason: string | null;
  /**
   * A private group's message: the log rev it was first sealed at (migration 0352), written
   * once by the send's plan or the message's arrival, never by an edit. NULL: this device
   * cannot prove it, and the message is not editable here (`canEditMessage`).
   */
  log_rev: number | null;
}

/** What in-chat search reads of a row: enough to open it and to say where it is. */
export type MessageSearchCandidate = Pick<
  MessageRow,
  "message_id" | "sender_id" | "encrypted_content" | "sent_at" | "version_id" | "created_seq"
>;

/**
 * Where a search page ends, in the chat's order: a row this device has
 * not placed (no position, its own unsent message) by its time and id, a placed
 * one by its position.
 */
export type SearchCursor =
  { placed: false; sentAt: string; messageId: string } | { placed: true; createdSeq: number };

/**
 * A message deleted for everyone keeps its row (a tombstone), so the side
 * tables' cascade never fires: what it remembered to answer a retry goes here,
 * with the delete the server confirmed. A deleted message is never resent; its key and
 * its addressed devices have nothing left to answer.
 */
async function forgetRetryRecords(messageId: string, tx: Tx): Promise<void> {
  await tx.execute(`DELETE FROM group_message_keys WHERE message_id = ?`, [messageId]);
  await tx.execute(`DELETE FROM message_addressed_devices WHERE message_id = ?`, [messageId]);
}

/**
 * Which version a row holds: the one name for it. Null for a row
 * stored before versions were named, which nothing can be bound to.
 */
export function versionOf(row: { version_id: string | null }): string | null {
  return row.version_id;
}

interface NewMessageInput {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  encrypted_content: string;
  content_type: string;
  reply_to_message_id?: string | null;
  is_forwarded?: boolean;
  forwarded_from_message_id?: string | null;
  metadata?: string | null;
  encryption_version: number;
  sent_at: string;
  /**
   * The version this row holds: random, 32 hex, minted by its sender
   * per version. Identity, apart from `edited_at` (display time) — read only
   * through `versionOf`. Null only for a delivery that names none — a message
   * from before versions were named.
   */
  version_id: string | null;
}

export interface ServerMessageInput extends NewMessageInput {
  edited_at?: string | null;
  deleted_at?: string | null;
  is_edited?: boolean;
  server_seq: number;
  /**
   * The message's position (see `MessageRow.created_seq`). Required of every
   * writer so none can forget it; NULL only where the payload truly lacks it.
   */
  created_seq: number | null;
  server_timestamp: number;
  /**
   * A private group's message: the log rev its body says it was first sealed at
   * (`MessageBody.logAt`). Only the message's own arrival names it; an edit never does.
   */
  log_rev?: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /**
   * Through the WRITE connection, for a read that must observe a write which
   * just landed. The ordinary read connection lags behind the write stream, which is fine for a render and wrong for a patch.
   */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /**
   * Write-stream activity, for attributing a slow read. Optional because the
   * test doubles have no write stream to report — and a measurement that
   * forces every fake to implement it stops being worth its cost.
   */
  writeActivity?: () => { completed: number; active: boolean };
  /**
   * Read-connection queue depth, for the same attribution. Optional for the
   * same reason.
   */
  readActivity?: () => { inFlight: number; started: number; coalesced: number };
  /** Per-table arrival counts, to name what a slow read waited behind. */
  readTally?: () => Record<string, number>;
}

/**
 * What arrived on the read connection between two snapshots, biggest first.
 *
 * Trimmed to four: the question is which query dominates, and a full listing of
 * everything touched once turns the answer back into something to squint at.
 */
function diffTally(
  before: Record<string, number>,
  after: Record<string, number> | undefined,
): Record<string, number> | null {
  if (!after) return null;
  const out: Array<[string, number]> = [];
  for (const [query, n] of Object.entries(after)) {
    const delta = n - (before[query] ?? 0);
    if (delta > 0) out.push([query, delta]);
  }
  out.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(out.slice(0, 4));
}

/**
 * One window of a chat, by position (`created_seq`): [lo, hi], or the live
 * edge when `hi` is null — everything at or above `lo`, with this device's
 * unplaced sends.
 */
export interface MessageWindow {
  lo: number;
  hi: number | null;
}

/** A message stored UNOPENED, with everything reopening it has to write back. */
export interface UnopenedMessageRow {
  message_id: string;
  conversation_id: string;
  /**
   * Who wrote it. For a public group's row waiting on its key, the one member
   * certain to hold that key — the want is sent to them.
   */
  sender_id: string;
  encrypted_content: string;
  metadata: string | null;
  sent_at: string;
  server_seq: number | null;
  server_timestamp: number | null;
  /** The version the row holds — what its body must be bound to. */
  version_id: string | null;
  /** The edit's time, for an edited row: the time the body binds. */
  edited_at: string | null;
}

/** A group row stored unopened, and why (`listUnopenedGroupVerdicts`). */
export interface UnopenedGroupVerdict {
  message_id: string;
  encrypted_content: string;
  /** Null when no verdict was recorded for it. */
  state: MessageOpenState | null;
  /** The reader's own refusal, as recorded; null when none was. */
  reason: string | null;
}

/** The row shows an edit of this device the server has not settled. */
const EDIT_UNSETTLED = `messages.edit_state IN ('PENDING', 'PARKED')`;
/** ... and the version arriving is another one: the server's, kept beside the edit. */
const EDIT_BEHIND = `${EDIT_UNSETTLED} AND excluded.version_id IS NOT messages.version_id`;

/** What a writer compares an incoming version of a message against. */
export interface StoredVersion {
  encrypted_content: string;
  edited_at: string | null;
  /** The version held — identity; `edited_at` is its display time. */
  version_id: string | null;
  server_seq: number | null;
  client_status: string;
  /** This device's own edit of the version shown, unsettled or refused. */
  edit_state: EditState | null;
}

/** A message row as a retry is answered from (`findForAnswer`). */
export interface AnswerableMessage {
  message_id: string;
  conversation_id: string;
  sender_id: string;
  encrypted_content: string;
  sent_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  version_id: string | null;
}

/** This device's retry for the version each row holds — the list's read and one row's. */
const RETRY_OF_HELD_VERSION_SQL = (placeholders: string) =>
  `SELECT r.message_id, r.state, r.outcome
     FROM message_retries r
     JOIN messages m ON m.message_id = r.message_id AND m.version_id = r.version_id
    WHERE r.message_id IN (${placeholders})`;

/**
 * The messages among `placeholders` whose send the account's suspension holds: a PENDING `message.create` row (keyed by the message id) that
 * `HELD_BY_SUSPENSION` names. A DM's and a private group's sends are deposits,
 * never held, so only a server group's message is ever named here.
 */
const SEND_HELD_BY_SUSPENSION_SQL = (placeholders: string) =>
  `SELECT o.idempotency_key AS message_id
     FROM outbox o
    WHERE o.op = 'message.create' AND o.idempotency_key IN (${placeholders})
      AND o.status = 'PENDING' AND ${HELD_BY_SUSPENSION("o")}`;

export class MessageRepository {
  constructor(private readonly db: DbHandle) {}

  // ---------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------

  /**
   * Under a `tx`, the row as that transaction sees it (its own earlier writes
   * included); without one, the read connection's committed view. A caller
   * INSIDE a transaction owes the `tx`: the plain read cannot see what the
   * transaction has written so far.
   */
  async findById(messageId: string, tx?: Tx): Promise<MessageRow | null> {
    const sql = `SELECT * FROM messages WHERE message_id = ?`;
    return tx ? tx.get<MessageRow>(sql, [messageId]) : this.db.get<MessageRow>(sql, [messageId]);
  }

  /**
   * The stored version of one message, read INSIDE a transaction.
   *
   * `findById` goes through the read connection, which only sees committed
   * rows — correct for a render, useless for an apply handler asking "have I
   * already processed this?" about a row its own transaction may have just
   * written.
   *
   * `edited_at` comes back with the content because the id alone does not
   * identify a VERSION: an edit reuses the message id and changes the text, so
   * a caller comparing ids only would mistake a new version for a repeat
   * delivery and keep the old one.
   */
  async findVersionById(messageId: string, tx: Tx): Promise<StoredVersion | null> {
    return tx.get<StoredVersion>(
      `SELECT encrypted_content, edited_at, version_id, server_seq, client_status, edit_state
         FROM messages WHERE message_id = ?`,
      [messageId],
    );
  }

  /**
   * Whether `versionId` is an edit THIS device made of the message:
   * its own `message.edit` job names it. What tells this device's own edit,
   * coming back as an event, from another device's version of the same message
   * — the first is never opened here (it was sealed for others, and this device
   * keeps its own copy), the second is the server's version and is kept.
   */
  async isOwnEditVersion(messageId: string, versionId: string, tx: Tx): Promise<boolean> {
    const row = await tx.get<{ n: number }>(
      `SELECT 1 AS n FROM outbox WHERE op = 'message.edit' AND idempotency_key = ?`,
      [editIdempotencyKey(messageId, versionId)],
    );
    return row !== null;
  }

  /** A row as an answer to a retry lands on it, through the landing's transaction. */
  async findForLanding(
    messageId: string,
    tx: Tx,
  ): Promise<(UnopenedMessageRow & { deleted_at: string | null }) | null> {
    return tx.get(
      `SELECT message_id, conversation_id, sender_id, encrypted_content, metadata, sent_at,
              server_seq, server_timestamp, version_id, edited_at, deleted_at
         FROM messages WHERE message_id = ?`,
      [messageId],
    );
  }

  /**
   * Move a row this device holds opened to a newer version it was sent again, ahead of `writeReopenedRow` writing that version's text: only
   * from the version it holds, so a row that moved meanwhile is not touched.
   */
  async advanceToResentVersion(
    v: {
      messageId: string;
      fromVersionId: string;
      toVersionId: string;
      editedAt: string;
      seq: number;
    },
    tx: Tx,
  ): Promise<boolean> {
    // Only forward: a version the live apply landed since, at or past this
    // one's place in the server's order, stays.
    const result = await tx.execute(
      `UPDATE messages
          SET version_id = ?, edited_at = ?, is_edited = 1, server_seq = ?
        WHERE message_id = ? AND version_id = ? AND COALESCE(server_seq, -1) < ?`,
      [v.toVersionId, v.editedAt, v.seq, v.messageId, v.fromVersionId, v.seq],
    );
    if (result.rowsAffected === 0) return false;
    await tx.execute(`DELETE FROM message_pending_versions WHERE message_id = ?`, [v.messageId]);
    return true;
  }

  /**
   * What a retry is answered from: the version held, where and by
   * whom it was sent, when, and whether it still stands. Through the caller's
   * transaction — the answer is decided and sealed against exactly this row.
   */
  async findForAnswer(messageId: string, tx: Tx): Promise<AnswerableMessage | null> {
    return tx.get<AnswerableMessage>(
      `SELECT message_id, conversation_id, sender_id, encrypted_content, sent_at, edited_at,
              deleted_at, version_id
         FROM messages WHERE message_id = ?`,
      [messageId],
    );
  }

  /**
   * The server accepted an edit of this device's: the row takes the
   * edit's `server_seq`, never lowering it, so a later delivery of an EARLIER
   * version is known for older by the server's order and not by a clock.
   *
   * The edit is settled only if it is still the version the row shows: an edit made after it is still waiting for its own answer.
   * Then the version acknowledged is what the SERVER holds, so it becomes the
   * row's held version — the one a refusal of the newer edit puts back — from
   * the copy this device sealed for itself (`ownCopy`; null for a row sealed by
   * an older build, which keeps none). Not over a version the
   * server committed after it, which the row already holds.
   */
  async markEditSynced(
    messageId: string,
    versionId: string,
    serverSeq: number,
    ownCopy: string | null,
    editedAt: string,
    tx: Tx,
  ): Promise<void> {
    // The edit acknowledged is named by its version, never by its
    // time: two edits in one millisecond are two versions, and the first's ack
    // must not settle the second.
    const behind = `edit_state IN ('PENDING', 'PARKED') AND ? IS NOT NULL
                    AND COALESCE(server_seq, 0) <= ?`;
    const res = await tx.execute(
      `UPDATE messages
          SET held_content = CASE WHEN version_id = ? THEN NULL
                                  WHEN ${behind} THEN ? ELSE held_content END,
              held_version_id = CASE WHEN version_id = ? THEN NULL
                                     WHEN ${behind} THEN ? ELSE held_version_id END,
              held_edited_at = CASE WHEN version_id = ? THEN NULL
                                    WHEN ${behind} THEN ? ELSE held_edited_at END,
              held_is_edited = CASE WHEN version_id = ? THEN NULL
                                    WHEN ${behind} THEN 1 ELSE held_is_edited END,
              edit_state = CASE WHEN version_id = ? THEN NULL ELSE edit_state END,
              edit_failed_reason = CASE WHEN version_id = ? THEN NULL ELSE edit_failed_reason END,
              server_seq = MAX(COALESCE(server_seq, 0), ?)
        WHERE message_id = ?`,
      [
        versionId,
        ownCopy,
        serverSeq,
        ownCopy,
        versionId,
        ownCopy,
        serverSeq,
        versionId,
        versionId,
        ownCopy,
        serverSeq,
        editedAt,
        versionId,
        ownCopy,
        serverSeq,
        versionId,
        versionId,
        serverSeq,
        messageId,
      ],
    );
    if (res.rowsAffected > 0) await this.emitChanged(messageId, tx);
  }

  /**
   * This device's edit `versionId` ran out of attempts: drawn
   * PARKED while it is the version shown. Nothing is undone — the server never
   * refused it, and the next start sends it again (`reviveParked`).
   */
  async markEditParked(messageId: string, versionId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE messages SET edit_state = 'PARKED'
        WHERE message_id = ? AND version_id = ? AND edit_state = 'PENDING'`,
      [messageId, versionId],
    );
    if (res.rowsAffected > 0) await this.emitChanged(messageId, tx);
  }

  /**
   * This device's edit `versionId` was refused for good: the row
   * goes back to the version the server holds and says why (`edit_state`
   * FAILED, `reason`). Only while it is the version shown — a refused edit a
   * newer one already replaced on screen leaves the newer one on its way — and
   * only once. Returns whether the row was put back.
   */
  async refuseEdit(messageId: string, versionId: string, reason: string, tx: Tx): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE messages
          SET encrypted_content = held_content,
              version_id = held_version_id,
              edited_at = held_edited_at,
              is_edited = held_is_edited,
              held_content = NULL,
              held_version_id = NULL,
              held_edited_at = NULL,
              held_is_edited = NULL,
              edit_state = 'FAILED',
              edit_failed_reason = ?
        WHERE message_id = ? AND version_id = ? AND edit_state IN ('PENDING', 'PARKED')`,
      [reason, messageId, versionId],
    );
    if (res.rowsAffected === 0) return false;
    await this.emitChanged(messageId, tx);
    return true;
  }

  private async emitChanged(messageId: string, tx: Tx): Promise<void> {
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  /**
   * Group messages stored but never opened — the ones whose key had not
   * arrived yet.
   *
   * They are kept exactly as they arrived, so the test is the content itself:
   * an opened message was RESEALED for this device and carries the sealed
   * prefix, while one still holding its group envelope did not. That is a
   * fact about the row rather than a flag someone has to remember to clear.
   */
  async listAwaitingGroupKey(
    conversationId: string,
    encryptionVersion: number,
    sealedPrefix: string,
  ): Promise<UnopenedMessageRow[]> {
    // Everything reopening writes back (`writeReopenedRow`), not only what it
    // opens: the attachment descriptors live in `metadata`, and a reopen that
    // could not see them left every late-keyed image "missing key".
    return this.db.getAll(
      `SELECT message_id, conversation_id, sender_id, encrypted_content, metadata, sent_at,
              server_seq, server_timestamp, version_id, edited_at
         FROM messages
        WHERE conversation_id = ?
          AND encryption_version = ?
          AND encrypted_content NOT LIKE ? || '%'
          AND deleted_at IS NULL
          -- A message this device sent and holds no copy of is not waiting
          -- for anything: no key will ever open it here.
          AND NOT EXISTS (
            SELECT 1 FROM message_open_state s
             WHERE s.message_id = messages.message_id AND s.state = 'sent-here-not-kept')
        ORDER BY sent_at ASC`,
      [conversationId, encryptionVersion, sealedPrefix],
    );
  }

  /**
   * Every group message of one conversation stored unopened, with the verdict
   * recorded for it (null: none yet) — what a retired peer epoch may still be
   * needed for (`prunePeerEpochs`). The same rows `listAwaitingGroupKey`
   * reopens, read in the caller's transaction so the delete that follows is
   * judged on exactly these.
   */
  async listUnopenedGroupVerdicts(
    conversationId: string,
    encryptionVersion: number,
    sealedPrefix: string,
    tx: Tx,
  ): Promise<UnopenedGroupVerdict[]> {
    return tx.getAll<UnopenedGroupVerdict>(
      `SELECT m.message_id, m.encrypted_content, os.state, os.reason
         FROM messages m
         LEFT JOIN message_open_state os ON os.message_id = m.message_id
        WHERE m.conversation_id = ?
          AND m.encryption_version = ?
          AND m.encrypted_content NOT LIKE ? || '%'
          AND m.deleted_at IS NULL`,
      [conversationId, encryptionVersion, sealedPrefix],
    );
  }

  /**
   * Every conversation holding a group or archive row that may still open —
   * not opened, and not judged never-openable or refused. What a key
   * request that could not be made earlier has to go back for.
   */
  /**
   * Whether any message of this format the SERVER holds is stored for the
   * conversation, deleted or not — a deleted one was still written with a key.
   * What tells an archive key hand-over "no key here YET" from "nothing was
   * ever written", and a room's first send "wait for the key" from
   * "make it".
   *
   * Only a row the server placed (`server_seq`): this device's OWN unsent row
   * was written with no key at all — it waits for one — and counted here it
   * told the room's creator that a key existed, so its first message waited
   * for ever for a key nobody had made.
   */
  async hasMessageOfVersion(conversationId: string, encryptionVersion: number): Promise<boolean> {
    const row = await this.db.get<{ found: number }>(
      `SELECT 1 AS found FROM messages
        WHERE conversation_id = ? AND encryption_version = ? AND server_seq IS NOT NULL
        LIMIT 1`,
      [conversationId, encryptionVersion],
    );
    return row !== null;
  }

  /**
   * Every conversation holding a row whose recorded verdict is `awaiting-key`
   * — what a boot and a reconnect queue a reopen for.
   * The owed reopen is the rows' own state, never a queue in memory: a row the
   * post-update sweep put back to waiting has its key already, so no arrival
   * will reopen it, and a pass lost to a kill or to an offline boot is asked
   * again here. One read by the state index (migration 0281).
   */
  async listConversationsWithRowsAwaitingKey(): Promise<string[]> {
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT DISTINCT m.conversation_id
         FROM message_open_state os
         JOIN messages m ON m.message_id = os.message_id
        WHERE os.state = 'awaiting-key'
          AND m.deleted_at IS NULL`,
    );
    return rows.map(r => r.conversation_id);
  }

  async listConversationsAwaitingGroupKey(
    encryptionVersions: readonly number[],
    sealedPrefix: string,
  ): Promise<string[]> {
    if (encryptionVersions.length === 0) return [];
    const rows = await this.db.getAll<{ conversation_id: string }>(
      `SELECT DISTINCT m.conversation_id
         FROM messages m
         LEFT JOIN message_open_state os ON os.message_id = m.message_id
        WHERE m.encryption_version IN (${encryptionVersions.map(() => "?").join(", ")})
          AND m.encrypted_content NOT LIKE ? || '%'
          AND m.deleted_at IS NULL
          AND (os.state IS NULL OR os.state IN ('awaiting-key', 'awaiting-sender'))`,
      [...encryptionVersions, sealedPrefix],
    );
    return rows.map(r => r.conversation_id);
  }

  /**
   * Write the text a message just opened to on the row already stored for
   * that SAME version of it — same conversation, same `edited_at`.
   *
   * `upsertFromSync` is last-writer-wins on `server_seq`, and a later delivery
   * of the same event carries the same seq, so it cannot write the opened
   * text over the row an earlier delivery stored unopened. The open itself has
   * committed by then — the one-time prekey spent, the session saved — so a
   * message lost there can never be opened again.
   */
  async landOpenedContent(
    messageId: string,
    conversationId: string,
    versionId: string,
    encryptedContent: string,
    tx: Tx,
  ): Promise<void> {
    // On THAT version only: its id names it, never the edit's clock.
    await tx.execute(
      `UPDATE messages SET encrypted_content = ?
        WHERE message_id = ? AND conversation_id = ? AND version_id = ?`,
      [encryptedContent, messageId, conversationId, versionId],
    );
  }

  /**
   * Replace a message's stored content with the copy this device can read — on
   * the version that was opened, and only if the row still holds it. False when
   * an edit landed in between: the text opened belongs to a version this row
   * no longer is, and writing it would show the old words under the new edit.
   */
  async replaceContent(
    messageId: string,
    versionId: string,
    encryptedContent: string,
    tx: Tx,
  ): Promise<boolean> {
    const result = await tx.execute(
      `UPDATE messages SET encrypted_content = ? WHERE message_id = ? AND version_id = ?`,
      [encryptedContent, messageId, versionId],
    );
    return result.rowsAffected > 0;
  }

  /**
   * The rows of one window of the chat: every undeleted message whose
   * position lies in [lo, hi], or — at the live edge (`hi` null) — at or above
   * `lo`, together with the messages that have no position yet (this device's
   * own unsent ones). Newest first, by POSITION: the order a range is defined
   * on, and the one the read cursor and the unread counts compare.
   *
   * Bounded by positions, never by a count. The window used to be "the newest
   * N", which a message N+1 back cannot be in: a jump target fell out of it the
   * moment the gap above it filled.
   */
  async listWindow(conversationId: string, window: MessageWindow): Promise<MessageRow[]> {
    if (window.hi === null) {
      return this.db.getAll<MessageRow>(
        `SELECT * FROM messages
         WHERE conversation_id = ? AND deleted_at IS NULL
           AND (created_seq >= ? OR created_seq IS NULL)
         ORDER BY (created_seq IS NULL) DESC, created_seq DESC, sent_at DESC, message_id DESC`,
        [conversationId, window.lo],
      );
    }
    return this.db.getAll<MessageRow>(
      `SELECT * FROM messages
       WHERE conversation_id = ? AND deleted_at IS NULL
         AND created_seq >= ? AND created_seq <= ?
       ORDER BY created_seq DESC, sent_at DESC, message_id DESC`,
      [conversationId, window.lo, window.hi],
    );
  }

  /**
   * The position of the first undeleted message from someone other than
   * `userId` placed after `seq` — the first unread one past a read cursor at
   * `seq`; null when only `userId`'s own follow.
   */
  async firstIncomingAfter(
    conversationId: string,
    seq: number,
    userId: string,
  ): Promise<number | null> {
    const row = await this.db.getFresh<{ created_seq: number }>(
      `SELECT created_seq FROM messages
       WHERE conversation_id = ? AND deleted_at IS NULL
         AND created_seq > ? AND sender_id != ?
       ORDER BY created_seq ASC
       LIMIT 1`,
      [conversationId, seq, userId],
    );
    return row?.created_seq ?? null;
  }

  /**
   * Where a message stands in its conversation, for a jump: null when this
   * device does not hold it, `deleted` when it holds its tombstone.
   */
  async placementOf(
    conversationId: string,
    messageId: string,
  ): Promise<{ created_seq: number | null; deleted: boolean } | null> {
    const row = await this.db.getFresh<{ created_seq: number | null; deleted_at: string | null }>(
      `SELECT created_seq, deleted_at FROM messages WHERE message_id = ? AND conversation_id = ?`,
      [messageId, conversationId],
    );
    return row ? { created_seq: row.created_seq, deleted: row.deleted_at != null } : null;
  }

  /**
   * One page of a conversation's rows for in-chat search, in the
   * chat's own order — the order the window is read in
   * (`listWindow`): this device's unplaced messages first, newest by time, then
   * every placed one newest by POSITION — strictly after `after`. On the READ
   * connection: a scan of the whole local history must never wait behind, or
   * hold up, the sync's writes.
   *
   * Every row the device holds, in every part of the history, whatever window
   * the chat has open. Only what opening and matching need is read. A deleted
   * message has no text left to find; a SYSTEM row is a notice the app draws,
   * not something anyone wrote, and a server notice has no ciphertext at all.
   *
   * Keyset, never an OFFSET walk: the unplaced rows on their own partial index
   * (`idx_messages_conv_unplaced_sent`, migration 0176), the placed ones a seek
   * on `idx_messages_conversation_created_seq`. A page that begins among the
   * unplaced rows reads both halves in ONE statement, so the boundary between
   * them is one snapshot.
   */
  async listSearchPage(
    conversationId: string,
    after: SearchCursor | null,
    limit: number,
  ): Promise<MessageSearchCandidate[]> {
    // SQL known from the code (db:lint): three statements, written out.
    if (after?.placed) {
      return this.db.getAll<MessageSearchCandidate>(
        `SELECT message_id, sender_id, encrypted_content, sent_at, version_id, created_seq
           FROM messages
          WHERE conversation_id = ? AND deleted_at IS NULL AND content_type != 'SYSTEM'
            AND created_seq IS NOT NULL AND created_seq < ?
          ORDER BY created_seq DESC
          LIMIT ?`,
        [conversationId, after.createdSeq, limit],
      );
    }
    if (after) {
      return this.db.getAll<MessageSearchCandidate>(
        `SELECT * FROM (
           SELECT * FROM (
             SELECT message_id, sender_id, encrypted_content, sent_at, version_id, created_seq
               FROM messages
              WHERE conversation_id = ? AND deleted_at IS NULL AND content_type != 'SYSTEM'
                AND created_seq IS NULL
                AND (sent_at < ? OR (sent_at = ? AND message_id < ?))
              ORDER BY sent_at DESC, message_id DESC
              LIMIT ?)
           UNION ALL
           SELECT * FROM (
             SELECT message_id, sender_id, encrypted_content, sent_at, version_id, created_seq
               FROM messages
              WHERE conversation_id = ? AND deleted_at IS NULL AND content_type != 'SYSTEM'
                AND created_seq IS NOT NULL
              ORDER BY created_seq DESC
              LIMIT ?))
         ORDER BY (created_seq IS NULL) DESC, created_seq DESC, sent_at DESC, message_id DESC
         LIMIT ?`,
        [
          conversationId,
          after.sentAt,
          after.sentAt,
          after.messageId,
          limit,
          conversationId,
          limit,
          limit,
        ],
      );
    }
    return this.db.getAll<MessageSearchCandidate>(
      `SELECT * FROM (
         SELECT * FROM (
           SELECT message_id, sender_id, encrypted_content, sent_at, version_id, created_seq
             FROM messages
            WHERE conversation_id = ? AND deleted_at IS NULL AND content_type != 'SYSTEM'
              AND created_seq IS NULL
            ORDER BY sent_at DESC, message_id DESC
            LIMIT ?)
         UNION ALL
         SELECT * FROM (
           SELECT message_id, sender_id, encrypted_content, sent_at, version_id, created_seq
             FROM messages
            WHERE conversation_id = ? AND deleted_at IS NULL AND content_type != 'SYSTEM'
              AND created_seq IS NOT NULL
            ORDER BY created_seq DESC
            LIMIT ?))
       ORDER BY (created_seq IS NULL) DESC, created_seq DESC, sent_at DESC, message_id DESC
       LIMIT ?`,
      [conversationId, limit, conversationId, limit, limit],
    );
  }

  /**
   * `listWindow`, with each row's reactions, sender, attachments, open state
   * and retry bundled.
   *
   * Four queries, each awaited in turn after the message fetch returns, then
   * indexed in memory. Single atomic delivery to React — no cascading hook
   * chain. Returns empty array on no messages without firing the secondary
   * queries.
   *
   * The user fetch is widened to cover BOTH message senders AND reaction
   * authors so MessageReactions can render its mini-avatars without a
   * second async SQL roundtrip (which was the "avatars flash on chat
   * re-enter" UX bug — UserAvatar got empty props on first mount,
   * computed the wrong cacheKey, and missed the session cache).
   *
   * Cost: three sequential stages — messages, then reactions ∥ attachments in
   * parallel, then the users those name. ~10-15ms locally; under a cold start
   * or a sync catch-up it is dominated by how long each await waits to be
   * scheduled, not by SQL, which is why the stage breakdown below exists.
   */
  async listByConversationEnriched(
    conversationId: string,
    window: MessageWindow,
  ): Promise<EnrichedMessageRow[]> {
    const t0 = performance.now();
    // Sampled BEFORE, so the report can say how many writes ran DURING this
    // read rather than whether one happened to be running when it ended.
    const writesAtStart = this.db.writeActivity?.().completed;
    // Depth on arrival, and the arrival counter to subtract from later — the
    // second one is what catches a contender that starts after this read does.
    const readAtStart = this.db.readActivity?.();
    const readsAhead = readAtStart ? readAtStart.inFlight : null;
    const readsStartedAtStart = readAtStart?.started;
    const readsCoalescedAtStart = readAtStart?.coalesced;
    const tallyAtStart = this.db.readTally?.();
    const rows = await this.listWindow(conversationId, window);
    if (rows.length === 0) return [];
    const tMessages = performance.now();

    const messageIds = rows.map(r => r.message_id);
    const senderIds = new Set(rows.map(r => r.sender_id).filter(Boolean));

    const reactionPlaceholders = messageIds.map(() => "?").join(",");

    // Reactions and attachments in PARALLEL. Neither depends on the other, and
    // the cost here is not SQL — these are keyed lookups over a handful of rows.
    // It is the ROUND TRIP: every await is a JS microtask, and during a sync
    // catch-up or a cold start the thread is busy enough that each one waits to
    // be scheduled. A single enriched read has been measured at 9.5s on a
    // one-row conversation with a warm decrypt cache, which is scheduling
    // latency and nothing else. Four sequential stages become three.
    //
    // The user query still has to follow, because which users to fetch is only
    // known once the reaction rows name their authors.
    const [reactionRows, attachmentRows, openStateRows, retryRows, heldRows] = await Promise.all([
      this.db.getAll<ReactionRow>(
        `SELECT * FROM message_reactions
         WHERE message_id IN (${reactionPlaceholders}) AND removed = 0
         ORDER BY message_id ASC, created_at ASC`,
        messageIds,
      ),
      // Attachments for the window — the single source of truth for media render.
      this.db.getAll<AttachmentRow>(
        `SELECT * FROM message_attachments
         WHERE message_id IN (${reactionPlaceholders})
         ORDER BY message_id ASC, uploaded_at ASC`,
        messageIds,
      ),
      this.db.getAll<{ message_id: string; state: MessageOpenState }>(
        `SELECT message_id, state FROM message_open_state WHERE message_id IN (${reactionPlaceholders})`,
        messageIds,
      ),
      this.db.getAll<{ message_id: string; state: string; outcome: string | null }>(
        RETRY_OF_HELD_VERSION_SQL(reactionPlaceholders),
        messageIds,
      ),
      this.db.getAll<{ message_id: string }>(
        SEND_HELD_BY_SUSPENSION_SQL(reactionPlaceholders),
        messageIds,
      ),
    ]);
    const heldBySuspension = new Set(heldRows.map(r => r.message_id));
    const openStateByMessage = new Map(openStateRows.map(r => [r.message_id, r.state]));
    const retryByMessage = new Map(
      retryRows.map(r => [r.message_id, { state: r.state, outcome: r.outcome }]),
    );

    // Union of message senders + reaction authors so MessageReactions
    // can read reactor User rows synchronously from the bundled data.
    const allUserIds = new Set<string>(senderIds);
    for (const r of reactionRows) {
      if (r.user_id) allUserIds.add(r.user_id);
    }

    const tEnrich = performance.now();

    const userIdList = Array.from(allUserIds);
    const userPlaceholders = userIdList.map(() => "?").join(",");
    const userRows =
      userIdList.length > 0
        ? await this.db.getAll<User>(
            `SELECT * FROM users WHERE user_id IN (${userPlaceholders})`,
            userIdList,
          )
        : [];

    // ATTRIBUTION, not a metric. `messages.window_read` reports one number for
    // the whole read, so a slow one could be the SQL, the decrypt, or the JS
    // thread being busy — and the three have nothing in common as fixes. Logged
    // only past the threshold, so the ordinary case costs two clock reads.
    const tUsers = performance.now();
    if (tUsers - t0 > SLOW_ENRICHED_READ_MS) {
      // AND SAY WHETHER THE THREAD WAS EVEN FREE TO RUN.
      //
      // Every stage here is measured around an `await`, so each number is SQL
      // time PLUS however long the continuation waited to be scheduled. When
      // the JS thread is saturated — a sync catch-up applying events, a
      // reconcile doing key agreement — all three stages inflate together and
      // the breakdown says "everything was slow", which points at nothing.
      //
      // The observed shape was exactly that: 900ms across three rows with a
      // 340ms users query that touches four rows by primary key. No index
      // explains that; a busy thread does.
      //
      // So the report carries a reading of the loop itself: a zero-delay timer
      // measures how late the runtime gets back to us. Large means these
      // numbers are scheduling, not storage, and the fix is upstream of this
      // query. Small means the SQL really was slow and the stage breakdown is
      // worth reading. One extra macrotask, only on the path that was already
      // slow enough to report.
      const tLag = performance.now();
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      const loopLagMs = Math.round(performance.now() - tLag);

      // READ IT AS AN AFTERWARDS. The timer above runs once the read has already
      // returned, so it says how busy the loop is NOW, not how busy it was while
      // the query waited. A comment here used to claim it had "ruled out the JS
      // thread"; it had ruled out nothing, and it stayed up long enough to send
      // two investigations past the answer. A low value is weak evidence, never
      // proof.
      //
      // AND WHO ELSE WAS USING THE TWO CONNECTIONS.
      //
      // The read connection exists to be isolated from the write stream, so
      // `writes_during` checks whether it actually is — a count rather than a
      // flag, because a write can start and finish inside one slow read.
      // MEASURED across ~16 slow reads on a Pixel: zero, every time. The
      // isolation holds; the write stream is not the cost.
      //
      // What WAS the cost lived on the read connection itself, and the first
      // version of this report could not see it. `reads_ahead` samples depth at
      // t0 — the queue already formed — and read 0 against a contender that
      // arrived a moment LATER: ChatScreen's room pre-warm, three concurrent
      // 30-row reads fired from a mount effect onto a connection that serializes.
      // Never ahead, always alongside. Hence `reads_started_during`, which counts
      // arrivals across the interval and therefore catches them.
      //
      // It INCLUDES this read's own 3-4 queries, deliberately: subtracting a
      // hardcoded count would rot the moment someone adds a stage here. Anything
      // meaningfully above four is somebody else.
      // NULL WHEN UNWIRED, NEVER ZERO. These gauges are optional so test doubles
      // need not implement them, and the first version defaulted a missing one
      // to 0 — which is also what a quiet one reports. The composition root's
      // DbHandle did not pass them, so every field below read zero, and three
      // rounds of diagnosis concluded "not contention" from an instrument that
      // was never connected. An absent measurement must be able to say so.
      const writeNow = this.db.writeActivity?.();
      const readNow = this.db.readActivity?.();

      logger.warn("messages.enriched_read_slow", {
        conversationId,
        rows: rows.length,
        total_ms: Math.round(tUsers - t0),
        messages_ms: Math.round(tMessages - t0),
        enrich_ms: Math.round(tEnrich - tMessages),
        users_ms: Math.round(tUsers - tEnrich),
        loop_lag_ms: loopLagMs,
        writes_during: writeNow ? writeNow.completed - (writesAtStart ?? 0) : null,
        writing_at_end: writeNow ? writeNow.active : null,
        reads_ahead: readsAhead,
        reads_started_during: readNow ? readNow.started - (readsStartedAtStart ?? 0) : null,
        // Duplicates that never reached the connection. This is what the
        // single-flight actually removed, so it belongs next to what is left.
        reads_coalesced_during: readNow ? readNow.coalesced - (readsCoalescedAtStart ?? 0) : null,
        // WHOSE. The count alone sent the last round looking at the room
        // pre-warm — real, but three of thirty. The table alone got as far as
        // "conversation_participants, and not ours", which three call sites can
        // equally claim. This is the query text: it greps to one line.
        reads_by_query: tallyAtStart ? diffTally(tallyAtStart, this.db.readTally?.()) : null,
      });
    }

    const reactionsByMessage = new Map<string, ReactionRow[]>();
    for (const r of reactionRows) {
      let arr = reactionsByMessage.get(r.message_id);
      if (!arr) {
        arr = [];
        reactionsByMessage.set(r.message_id, arr);
      }
      arr.push(r);
    }
    const userById = new Map<string, User>();
    for (const u of userRows) {
      if (u.user_id) userById.set(u.user_id, u);
    }
    const attachmentsByMessage = new Map<string, AttachmentRow[]>();
    for (const a of attachmentRows) {
      let arr = attachmentsByMessage.get(a.message_id);
      if (!arr) {
        arr = [];
        attachmentsByMessage.set(a.message_id, arr);
      }
      arr.push(a);
    }

    return rows.map(row => {
      const msgReactions = reactionsByMessage.get(row.message_id) ?? [];
      const reactionUsers: Record<string, User> = {};
      for (const r of msgReactions) {
        const u = userById.get(r.user_id);
        if (u) reactionUsers[r.user_id] = u;
      }
      return {
        ...row,
        reactions: msgReactions,
        sender: userById.get(row.sender_id) ?? null,
        reactionUsers,
        attachments: attachmentsByMessage.get(row.message_id) ?? [],
        open_state: openStateByMessage.get(row.message_id) ?? null,
        retry: retryByMessage.get(row.message_id) ?? null,
        send_hold: heldBySuspension.has(row.message_id) ? "SUSPENDED" : null,
      };
    });
  }

  /**
   * Single-row counterpart to `listByConversationEnriched` — base row + its
   * reactions + sender + reactor user rows, identically shaped so a patched
   * item in the in-memory list is byte-for-byte what a full re-query would
   * produce (no drift between the incremental path and the safety-net path).
   *
   * Powers incremental list updates: on a `messages_changed:<conv>`
   * carrying `{ messageId }`, the hook patches just that one row (~2-5ms, 3
   * single-key reads) instead of re-querying + re-decrypting the whole window.
   * Returns null when the row doesn't exist (caller drops it from the list).
   */
  /**
   * READ THROUGH THE WRITE CONNECTION. This exists to observe a change that
   * just landed, and the read connection lags behind the write stream — the same hazard the outbox already logs as
   * `mark_failed_not_visible`.
   *
   * It cost a message that was already fixed. The sender-key reconcile opened
   * a waiting group message, resealed the row and emitted; this read answered
   * with the PREVIOUS content, the decrypt failed a second time, and the
   * spinner stayed on a message sitting readable in the database. Leaving the
   * screen and coming back showed it, because by then the read connection had
   * caught up — which is exactly the shape of a stale read and nothing else.
   */
  async findByIdEnriched(messageId: string): Promise<EnrichedMessageRow | null> {
    const row = await this.db.getFresh<MessageRow>(`SELECT * FROM messages WHERE message_id = ?`, [
      messageId,
    ]);
    if (!row) return null;

    // ORDER BY kept identical to listByConversationEnriched so a patched row's
    // reaction order matches a re-queried one exactly (the `message_id ASC`
    // tiebreak is a no-op for one id, but identical SQL removes all doubt).
    const reactionRows = await this.db.getAll<ReactionRow>(
      `SELECT * FROM message_reactions
        WHERE message_id = ? AND removed = 0
        ORDER BY message_id ASC, created_at ASC`,
      [messageId],
    );
    const attachmentRows = await this.db.getAll<AttachmentRow>(
      `SELECT * FROM message_attachments WHERE message_id = ? ORDER BY uploaded_at ASC`,
      [messageId],
    );
    // Fresh, like the row: this read follows the write that opened the message
    // and cleared its verdict, and a stale verdict would draw it shut again.
    const openState = await this.db.getFresh<{ state: MessageOpenState }>(
      `SELECT state FROM message_open_state WHERE message_id = ?`,
      [messageId],
    );
    // The same read as the list's, for one row: identically shaped.
    const retry = await this.db.getFresh<{ state: string; outcome: string | null }>(
      RETRY_OF_HELD_VERSION_SQL("?"),
      [messageId],
    );
    // The same read as the list's, for one row; fresh, as the row it follows.
    const held = await this.db.getFresh<{ message_id: string }>(SEND_HELD_BY_SUSPENSION_SQL("?"), [
      messageId,
    ]);

    const userIds = new Set<string>();
    if (row.sender_id) userIds.add(row.sender_id);
    for (const r of reactionRows) {
      if (r.user_id) userIds.add(r.user_id);
    }
    const userIdList = Array.from(userIds);
    const userRows =
      userIdList.length > 0
        ? await this.db.getAll<User>(
            `SELECT * FROM users WHERE user_id IN (${userIdList.map(() => "?").join(",")})`,
            userIdList,
          )
        : [];
    const userById = new Map<string, User>();
    for (const u of userRows) {
      if (u.user_id) userById.set(u.user_id, u);
    }

    const reactionUsers: Record<string, User> = {};
    for (const r of reactionRows) {
      const u = userById.get(r.user_id);
      if (u) reactionUsers[r.user_id] = u;
    }

    return {
      ...row,
      reactions: reactionRows,
      sender: userById.get(row.sender_id) ?? null,
      reactionUsers,
      attachments: attachmentRows,
      open_state: openState?.state ?? null,
      retry: retry ? { state: retry.state, outcome: retry.outcome } : null,
      send_hold: held ? "SUSPENDED" : null,
    };
  }

  /**
   * The newest non-deleted message in a conversation FROM SOMEONE OTHER THAN
   * `userId`, with its position in the conversation (`created_seq`, the axis
   * the unread counts and the divider compare — migration 0067).
   *
   * This is the cursor target for `markAsRead`. By POSITION, not by `sent_at`:
   * a message written offline yesterday and delivered today stands AFTER
   * everything delivered since, though its `sent_at` says otherwise. Taking the
   * newest by `sent_at` would put the cursor on an older position and leave
   * that message unread after the chat was open in front of the user.
   *
   * It excludes the caller's own messages: they are never counted or
   * dividered, so the cursor never needs to stand on one — and a pending own
   * send has no position yet.
   *
   * Only placed messages: a row with no position (from an event that predates
   * 0067) cannot be a cursor, because the cursor would carry no position.
   *
   * The position is written once and never moved (a placed row keeps it), so a
   * caller may carry it into a later transaction: it cannot have gone stale.
   *
   * Returns null when there is nothing from others to mark read.
   */
  async getNewestIncoming(
    conversationId: string,
    userId: string,
  ): Promise<{ message_id: string; created_seq: number } | null> {
    const row = await this.db.get<{ message_id: string; created_seq: number }>(
      `SELECT message_id, created_seq FROM messages
       WHERE conversation_id = ? AND sender_id != ? AND deleted_at IS NULL
         AND created_seq IS NOT NULL
       ORDER BY created_seq DESC
       LIMIT 1`,
      [conversationId, userId],
    );
    return row ?? null;
  }

  async getTotalUnreadCount(userId: string): Promise<number> {
    // MUST agree with `useSummaries` per-conversation `unread_count` summed
    // across visible non-muted conversations. If the two SQL queries use
    // different cursor logic or different filters, the user sees a stale
    // icon badge (total) that doesn't match the per-conv badges visible in
    // the chats list — a bug seen in the field.
    //
    // Source-of-truth alignment with useSummaries:
    //   - same cursor mechanism: the cursor's position `last_read_seq` against
    //     each message's `created_seq` (migrations 0067/0068) — NOT `sent_at`,
    //     which the sender chooses; NOT `last_read_at`, which can desync from
    //     the cursor; NOT a lookup of the cursor message, which a new device
    //     does not hold
    //   - same conversation visibility filter (left_at IS NULL +
    //     acceptance_status='ACCEPTED' or NULL)
    //   - same message filters (sender != self, not deleted, placed past the
    //     member's join floor: created_seq > join_seq — positions, never the
    //     sender's sent_at against the server's joined_at)
    //
    // Mute exclusion added on top (badge specific — muted convs still show
    // their unread in per-conv UI but DON'T contribute to the global badge —
    // the standard muted-conversation badge behaviour).
    //
    // `notifications_enabled` is NOT a filter here — per-conv disable means
    // "don't ring me" but unread still appears in the chat list, so it must
    // also appear in the total (otherwise per-conv-sum and total disagree).
    //
    // CHANNEL (group rooms) are EXCLUDED — only GROUP + DIRECT count. The chats
    // list (`useChatListFlow`) renders GROUP|DIRECT only; a room is a child
    // CHANNEL conversation that has no top-level chats entry. Counting room
    // unread here produced an icon badge the user could NOT clear or even
    // locate (a room with stale unread the chats list never surfaces — the
    // "phantom badge" bug). Aligning to GROUP|DIRECT restores this query's
    // stated invariant (total == sum of chats-list-visible per-conv unread).
    // Room unread surfacing (rolling room unread into the parent
    // group's chats entry) is planned; once that ships, room unread is counted via the
    // parent GROUP's own unread — still consistent with the chats list.
    const rows = await this.db.getAll<{ total_unread: number }>(
      `SELECT COALESCE(SUM(per_conv.unread), 0) AS total_unread
       FROM (
         SELECT (
           SELECT COUNT(*)
           FROM messages m2
           WHERE m2.conversation_id = cp.conversation_id
             AND m2.sender_id != ?
             AND m2.deleted_at IS NULL
             AND m2.created_seq > cp.join_seq
             AND ${pastReadPositionSql("m2", "cp")}
         ) AS unread
         FROM conversation_participants cp
         JOIN conversations c ON c.conversation_id = cp.conversation_id
         WHERE cp.user_id = ?
           AND cp.left_at IS NULL
           AND (cp.acceptance_status IS NULL OR cp.acceptance_status = 'ACCEPTED')
           AND c.conversation_type IN ('GROUP', 'DIRECT')
           -- Exclude soft-deleted conversations. When an owner deletes a group,
           -- markDeletedLocal sets conversations.deleted_at + status='DELETED' on
           -- EVERY member's device, but does NOT set the member's cp.left_at — so
           -- without this filter the badge keeps counting a deleted group's unread
           -- forever (a phantom the chats list, which filters status, never shows
           -- and the user can't open to clear). Mirrors useSummaries' status gate.
           AND c.deleted_at IS NULL
           AND (c.status IS NULL OR c.status = 'ACTIVE')
           AND NOT EXISTS (
             SELECT 1 FROM conversation_mutes cm
             WHERE cm.conversation_id = cp.conversation_id
               AND cm.user_id = cp.user_id
               AND (cm.muted_until IS NULL
                    OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
           )
       ) AS per_conv`,
      [userId, userId],
    );
    const base = rows[0]?.total_unread ?? 0;

    // Room (CHANNEL) unread rolls into the icon badge VIA the parent
    // GROUP — never by re-adding CHANNEL to the GROUP|DIRECT filter above (that
    // reintroduced a phantom-badge bug). Count unread from
    // non-muted child rooms whose PARENT group is itself badge-eligible: active,
    // joined, and NON-MUTED. The parent-non-muted requirement mirrors the base
    // query's own mute exclusion, so a muted group contributes nothing to the
    // app-icon badge — neither its own unread nor its rooms'. (The chats-list
    // per-row count in useSummaries deliberately still shows a muted group's
    // rolled-up unread, exactly as a muted DIRECT still shows its own unread in
    // the list — so the two are NOT identical on the mute dimension by design.)
    const childRows = await this.db.getAll<{ child_unread: number }>(
      `SELECT COALESCE(SUM(room_unread), 0) AS child_unread FROM (
         SELECT (
           SELECT COUNT(*)
           FROM messages m
           WHERE m.conversation_id = gr.conversation_id
             AND m.sender_id != ?
             AND m.deleted_at IS NULL
             AND m.created_seq > cpr.join_seq
             AND ${pastReadPositionSql("m", "cpr")}
         ) AS room_unread
         FROM group_rooms gr
         JOIN conversations rc ON rc.conversation_id = gr.conversation_id
         JOIN conversation_participants cpr
           ON cpr.conversation_id = gr.conversation_id AND cpr.user_id = ? AND cpr.left_at IS NULL
         JOIN conversations pc ON pc.conversation_id = gr.parent_group_id
         JOIN conversation_participants cpp
           ON cpp.conversation_id = gr.parent_group_id AND cpp.user_id = ? AND cpp.left_at IS NULL
         WHERE (rc.status IS NULL OR rc.status = 'ACTIVE') AND rc.deleted_at IS NULL
           AND (pc.status IS NULL OR pc.status = 'ACTIVE') AND pc.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM conversation_mutes cm
             WHERE cm.conversation_id = gr.conversation_id AND cm.user_id = cpr.user_id
               AND (cm.muted_until IS NULL OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
           )
           AND NOT EXISTS (
             SELECT 1 FROM conversation_mutes cm2
             WHERE cm2.conversation_id = gr.parent_group_id AND cm2.user_id = cpp.user_id
               AND (cm2.muted_until IS NULL OR cm2.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
           )
       )`,
      [userId, userId, userId],
    );
    return base + (childRows[0]?.child_unread ?? 0);
  }

  /**
   * Unread per PARENT GROUP rolled up from its child rooms (CHANNELs),
   * for the chats-list per-row indicator. Counts non-muted child rooms the user
   * belongs to (a muted room never lights up its parent). Keyed by the parent
   * group's conversation_id; useSummaries adds this to each GROUP row's own unread
   * so the chats entry shows a rolled-up child-channel badge. NOTE: this deliberately
   * does NOT filter on the PARENT group's mute — a muted group still shows its
   * rolled-up room count on its own list row (matching how a muted DIRECT still
   * shows unread in the list). The app-icon badge (getTotalUnreadCount) DOES
   * exclude muted parents, so the two differ on the mute dimension by design.
   */
  async getChildRoomUnreadByParentGroup(userId: string): Promise<Record<string, number>> {
    const rows = await this.db.getAll<{ parent_id: string; unread: number }>(
      `SELECT parent_id, COALESCE(SUM(room_unread), 0) AS unread FROM (
         SELECT gr.parent_group_id AS parent_id, (
           SELECT COUNT(*)
           FROM messages m
           WHERE m.conversation_id = gr.conversation_id
             AND m.sender_id != ?
             AND m.deleted_at IS NULL
             AND m.created_seq > cpr.join_seq
             AND ${pastReadPositionSql("m", "cpr")}
         ) AS room_unread
         FROM group_rooms gr
         JOIN conversations rc ON rc.conversation_id = gr.conversation_id
         JOIN conversation_participants cpr
           ON cpr.conversation_id = gr.conversation_id AND cpr.user_id = ? AND cpr.left_at IS NULL
         WHERE (rc.status IS NULL OR rc.status = 'ACTIVE') AND rc.deleted_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM conversation_mutes cm
             WHERE cm.conversation_id = gr.conversation_id AND cm.user_id = cpr.user_id
               AND (cm.muted_until IS NULL OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
           )
       ) GROUP BY parent_id`,
      [userId, userId],
    );
    const out: Record<string, number> = {};
    for (const r of rows) {
      if (r.parent_id && r.unread > 0) out[r.parent_id] = r.unread;
    }
    return out;
  }

  /**
   * Unread REACTION + MENTION counts per PARENT GROUP rolled up from its
   * child rooms (CHANNELs), for the chats-list per-row reaction/mention badges
   * (ChatListItem renders `unreadReactionCount` / `unreadMentionCount`). Mirrors
   * getChildRoomUnreadByParentGroup (message unread): the chats list shows the
   * GROUP|DIRECT row, never the child CHANNEL, so a like or @-mention that lands
   * in a room never lit up the parent group's entry — room reactions/mentions
   * were invisible on the list. Same watermark semantics as the in-room
   * counts (last_seen_reaction_at / last_seen_mention_at per room-conv), and the
   * same room-own-mute exclusion as the unread rollup (a muted room never lights
   * up its parent). Keyed by the parent group's conversation_id; useSummaries
   * adds these to each GROUP row's own reaction/mention counts.
   */
  async getChildRoomReactionMentionByParentGroup(
    userId: string,
  ): Promise<Record<string, { reactions: number; mentions: number }>> {
    // Reactions BY OTHERS on MY messages inside a child room, after my per-room
    // last_seen_reaction_at. Mirrors the per-conv reaction query in useSummaries,
    // scoped to child rooms and grouped by parent group.
    const reactionRows = await this.db.getAll<{ parent_id: string; cnt: number }>(
      `SELECT gr.parent_group_id AS parent_id, COUNT(*) AS cnt
         FROM group_rooms gr
         JOIN conversations rc ON rc.conversation_id = gr.conversation_id
         JOIN conversation_participants cpr
           ON cpr.conversation_id = gr.conversation_id AND cpr.user_id = ? AND cpr.left_at IS NULL
         JOIN messages m_r
           ON m_r.conversation_id = gr.conversation_id AND m_r.sender_id = ?
              -- A deleted message never renders, so a reaction on one is a
              -- badge that cannot be cleared: the parent group lights up, you
              -- open it, and there is nothing to see or tap. rc.deleted_at
              -- below is the ROOM's, not the message's — a different thing.
              -- The mention roll-up ten lines down already filters this.
              AND m_r.deleted_at IS NULL
         JOIN message_reactions r_u
           ON r_u.message_id = m_r.message_id AND r_u.user_id != ? AND r_u.removed = 0
        WHERE (rc.status IS NULL OR rc.status = 'ACTIVE') AND rc.deleted_at IS NULL
          -- Same normalisation the mention roll-up below uses: a
          -- space-separated created_at sorts below a T-separated cursor, which
          -- would mark it seen forever and hide the badge.
          AND (cpr.last_seen_reaction_at IS NULL
               OR REPLACE(r_u.created_at, ' ', 'T') > cpr.last_seen_reaction_at)
          AND NOT EXISTS (
            SELECT 1 FROM conversation_mutes cm
            WHERE cm.conversation_id = gr.conversation_id AND cm.user_id = cpr.user_id
              AND (cm.muted_until IS NULL OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
          )
        GROUP BY gr.parent_group_id`,
      [userId, userId, userId],
    );
    // Mentions of ME by OTHERS inside a child room, after my per-room
    // last_seen_mention_at. Mirrors the per-conv mention query in useSummaries.
    const mentionRows = await this.db.getAll<{ parent_id: string; cnt: number }>(
      `SELECT gr.parent_group_id AS parent_id, COUNT(*) AS cnt
         FROM group_rooms gr
         JOIN conversations rc ON rc.conversation_id = gr.conversation_id
         JOIN conversation_participants cpr
           ON cpr.conversation_id = gr.conversation_id AND cpr.user_id = ? AND cpr.left_at IS NULL
         JOIN messages m_m
           ON m_m.conversation_id = gr.conversation_id AND m_m.sender_id != ?
              AND m_m.deleted_at IS NULL
              AND m_m.metadata IS NOT NULL
              AND m_m.metadata LIKE '%mentioned_user_ids%'
        WHERE (rc.status IS NULL OR rc.status = 'ACTIVE') AND rc.deleted_at IS NULL
          AND EXISTS (
            SELECT 1
            FROM json_each(json_extract(m_m.metadata, '$.mentioned_user_ids'))
            WHERE value = ?
          )
          AND (cpr.last_seen_mention_at IS NULL
               OR REPLACE(m_m.sent_at, ' ', 'T') > cpr.last_seen_mention_at)
          AND NOT EXISTS (
            SELECT 1 FROM conversation_mutes cm
            WHERE cm.conversation_id = gr.conversation_id AND cm.user_id = cpr.user_id
              AND (cm.muted_until IS NULL OR cm.muted_until > strftime('%Y-%m-%dT%H:%M:%fZ','now'))
          )
        GROUP BY gr.parent_group_id`,
      [userId, userId, userId],
    );
    const out: Record<string, { reactions: number; mentions: number }> = {};
    for (const r of reactionRows) {
      if (!r.parent_id || r.cnt <= 0) continue;
      (out[r.parent_id] ??= { reactions: 0, mentions: 0 }).reactions = r.cnt;
    }
    for (const r of mentionRows) {
      if (!r.parent_id || r.cnt <= 0) continue;
      (out[r.parent_id] ??= { reactions: 0, mentions: 0 }).mentions = r.cnt;
    }
    return out;
  }

  /**
   * The newest non-deleted message per PARENT GROUP across its child rooms
   * (CHANNELs), so a group's chats-list preview + sort reflect the latest room
   * activity — not just the parent/general conversation. The chats list renders
   * the GROUP row (never the child CHANNEL), and messages live in the child-room
   * conversations, so without this the preview text + list position stayed on the
   * parent's own last message.
   *
   * Efficient: the inner lookup is `WHERE conversation_id = gr.conversation_id …
   * ORDER BY sent_at DESC LIMIT 1`, which uses the (conversation_id, sent_at)
   * index — one indexed seek per room the user is in, NOT a full scan. Returns
   * one row per room (its latest message); the caller reduces to the newest per
   * parent in JS. (An OR/IN subquery folded into the main summary query instead
   * broke the index → full messages scan on every reload → chat-list jank.)
   */
  async getChildRoomLastMessageByParentGroup(userId: string): Promise<
    Record<
      string,
      {
        message_id: string;
        conversation_id: string;
        encrypted_content: string;
        sent_at: string;
        sender_id: string;
        encryption_version: number;
        content_type: string;
        metadata: string | null;
        edited_at: string | null;
        version_id: string | null;
      }
    >
  > {
    const rows = await this.db.getAll<{
      parent_id: string;
      message_id: string;
      conversation_id: string;
      encrypted_content: string;
      sent_at: string;
      sender_id: string;
      encryption_version: number;
      content_type: string;
      metadata: string | null;
      edited_at: string | null;
      version_id: string | null;
    }>(
      `SELECT gr.parent_group_id AS parent_id,
              m.message_id, m.conversation_id, m.encrypted_content,
              m.sent_at, m.sender_id, m.encryption_version,
              m.content_type, m.metadata, m.edited_at, m.version_id
         FROM group_rooms gr
         JOIN conversations rc ON rc.conversation_id = gr.conversation_id
         JOIN conversation_participants cpr
           ON cpr.conversation_id = gr.conversation_id AND cpr.user_id = ? AND cpr.left_at IS NULL
         JOIN messages m ON m.message_id = (
           SELECT message_id FROM messages
           WHERE conversation_id = gr.conversation_id AND deleted_at IS NULL
           ORDER BY sent_at DESC, message_id DESC LIMIT 1
         )
        WHERE (rc.status IS NULL OR rc.status = 'ACTIVE') AND rc.deleted_at IS NULL`,
      [userId],
    );
    // Reduce to the newest message per parent group (max sent_at across rooms).
    const out: Record<
      string,
      {
        message_id: string;
        conversation_id: string;
        encrypted_content: string;
        sent_at: string;
        sender_id: string;
        encryption_version: number;
        content_type: string;
        metadata: string | null;
        edited_at: string | null;
        version_id: string | null;
      }
    > = {};
    for (const r of rows) {
      if (!r.parent_id) continue;
      const existing = out[r.parent_id];
      if (!existing || r.sent_at > existing.sent_at) {
        out[r.parent_id] = {
          message_id: r.message_id,
          conversation_id: r.conversation_id,
          encrypted_content: r.encrypted_content,
          sent_at: r.sent_at,
          sender_id: r.sender_id,
          encryption_version: r.encryption_version,
          content_type: r.content_type,
          metadata: r.metadata,
          edited_at: r.edited_at,
          version_id: r.version_id,
        };
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Writes (use cases)
  // ---------------------------------------------------------------------------

  async insertLocal(msg: NewMessageInput, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO messages (
        message_id, conversation_id, sender_id,
        encrypted_content, content_type, content_hash,
        reply_to_message_id, is_forwarded, forwarded_from_message_id,
        metadata, encryption_version, sent_at,
        client_status, version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)`,
      [
        msg.message_id,
        msg.conversation_id,
        msg.sender_id,
        msg.encrypted_content,
        msg.content_type,
        null,
        msg.reply_to_message_id ?? null,
        msg.is_forwarded ? 1 : 0,
        msg.forwarded_from_message_id ?? null,
        msg.metadata ?? null,
        msg.encryption_version,
        msg.sent_at,
        msg.version_id,
      ],
    );
    tx.emit(`messages_changed:${msg.conversation_id}`, { messageId: msg.message_id });
    tx.emit("messages_changed_global", { conversationId: msg.conversation_id });
  }

  async markSent(
    messageId: string,
    serverSeq: number,
    createdSeq: number | null,
    serverTimestamp: number,
    tx: Tx,
  ): Promise<void> {
    // `created_seq` only if not yet known: it never changes once placed.
    //
    // The create's state only: an edit made before the create was answered has
    // its own (`edit_state`), settled by its own ack. Nor is the
    // seq lowered: an edit answered first may already have raised it.
    await tx.execute(
      `UPDATE messages
       SET client_status = 'SENT',
           client_failed_reason = NULL,
           server_seq = MAX(COALESCE(server_seq, 0), ?),
           created_seq = COALESCE(created_seq, ?),
           server_timestamp = ?
       WHERE message_id = ?`,
      [serverSeq, createdSeq, serverTimestamp, messageId],
    );
    const row = await tx.get<{ conversation_id: string; created_seq: number | null }>(
      `SELECT conversation_id, created_seq FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      // The ack placed the message: its position is held from now
      // on, in the transaction that placed it. A row placed before this keeps
      // the position it had; `created_seq` never moves.
      if (row.created_seq != null) {
        await claimHeldPosition(tx, row.conversation_id, row.created_seq);
      }
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  /**
   * A message of a conversation in the AUTHOR's order placed
   * where this device's clock put it, at the plan step of its deposits: its
   * position is `created_seq` (written once, never moved) and its version's
   * `server_seq`. Held from 0 to the position: a DM's only source is the
   * mailbox, which holds everything this device will ever receive of it, so
   * every interval below a placed position is as proven as it can ever be.
   */
  async placeAuthorPosition(messageId: string, position: number, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE messages
          SET created_seq = ?,
              server_seq = MAX(COALESCE(server_seq, 0), ?)
        WHERE message_id = ? AND created_seq IS NULL`,
      [position, position, messageId],
    );
    const row = await tx.get<{ conversation_id: string; created_seq: number | null }>(
      `SELECT conversation_id, created_seq FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (!row || row.created_seq === null) return;
    await claimHeldPosition(tx, row.conversation_id, row.created_seq);
    await claimMessageRange(tx, row.conversation_id, 0, row.created_seq);
    tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
    tx.emit("messages_changed_global", { conversationId: row.conversation_id });
  }

  /**
   * The log rev this device's own private-group message is first sealed at, from its send's
   * plan. Once: a plan run again, or a re-address (which seals at the first send's head), finds
   * it written and leaves it.
   */
  async placeLogRev(messageId: string, logRev: number, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE messages SET log_rev = ? WHERE message_id = ? AND log_rev IS NULL`, [
      logRev,
      messageId,
    ]);
  }

  /**
   * A DM of ours reached its recipient's mailboxes: every peer
   * deposit settled and at least one landed. SENT — the deposit, not a server
   * row, is what "sent" means now. Only a message still on its way; one
   * already settled is not touched again.
   */
  async markDmSent(messageId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE messages SET client_status = 'SENT', client_failed_reason = NULL
        WHERE message_id = ? AND client_status IN ('PENDING', 'PARKED')`,
      [messageId],
    );
    if (res.rowsAffected > 0) await this.emitChanged(messageId, tx);
  }

  /**
   * Rewrite the metadata of a message of ours that has not been accepted yet: its attachments' content ids, learned when their upload lands,
   * go into the descriptors the server and the recipients are sent. Only a
   * message still PENDING — one the server has accepted keeps what it was told,
   * and a row that is gone changes nothing. Returns whether it changed one.
   */
  async setMetadataOfPending(messageId: string, metadata: string, tx: Tx): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE messages SET metadata = ? WHERE message_id = ? AND client_status = 'PENDING'`,
      [metadata, messageId],
    );
    if (res.rowsAffected === 0) return false;
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
    return true;
  }

  /**
   * A message of ours whose send ran out of attempts: it was TRIED the
   * whole of the budget and nothing sends it again until the next boot
   * (`isParkedRow`). Not PENDING — that is a message on its way, a clock — and
   * not FAILED, which is the server's final no and which boot does not revive.
   * Only a PENDING message can be parked; one the server has since accepted is
   * not undone. Boot puts it back to PENDING (`rehydrateInflightOnBoot`), and a
   * delivery of it settles it like any other (`markSent`, `upsertFromSync`).
   */
  async markParked(messageId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE messages SET client_status = 'PARKED'
       WHERE message_id = ? AND client_status = 'PENDING'`,
      [messageId],
    );
    if (res.rowsAffected === 0) return;
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  /**
   * A message of ours the outbox gave up on for good. Only a message
   * still PENDING can become FAILED: one the server has since accepted (SENT) is
   * not undone by a late refusal, and a second call changes nothing. Nothing is
   * emitted when nothing changed.
   */
  async markFailed(messageId: string, reason: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE messages
       SET client_status = 'FAILED', client_failed_reason = ?
       WHERE message_id = ? AND client_status = 'PENDING'`,
      [reason, messageId],
    );
    if (res.rowsAffected === 0) return;
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  /**
   * Take a message this device wrote and never sent off the device entirely: no tombstone, because the server never heard of it. Its
   * receipts, pins, attachments, reactions and open state go with it.
   */
  async removeUndelivered(messageId: string, tx: Tx): Promise<void> {
    const row = await tx.get<{ conversation_id: string; created_seq: number | null }>(
      `SELECT conversation_id, created_seq FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (!row) return;
    // Never placed, so it holds no position — unless a delivery placed it
    // first, in which case the range around it no longer holds it.
    await releaseMessageSeqs(tx, [row]);
    // One statement per table, written out: SQL is known from the code (db:lint).
    await tx.execute(`DELETE FROM message_receipts WHERE message_id = ?`, [messageId]);
    await tx.execute(`DELETE FROM message_pins WHERE message_id = ?`, [messageId]);
    await tx.execute(`DELETE FROM message_attachments WHERE message_id = ?`, [messageId]);
    await tx.execute(`DELETE FROM message_reactions WHERE message_id = ?`, [messageId]);
    await tx.execute(`DELETE FROM message_open_state WHERE message_id = ?`, [messageId]);
    await tx.execute(`DELETE FROM messages WHERE message_id = ?`, [messageId]);
    // Its body's earlier page images stay in the WAL until a checkpoint: owed by this commit, durably.
    tx.emit(ERASURE_CHECKPOINT_OWED);
    tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
    tx.emit("messages_changed_global", { conversationId: row.conversation_id });
  }

  /**
   * This device's edit, written at its tap: the row shows the new
   * version (`selfSealed`, the text sealed for this device) with the edit
   * PENDING, and keeps the version the server holds beside it — the one shown
   * until now, unless an earlier edit of this device is still unsettled, in which
   * case the server's is already kept and stays. The message's own state (its
   * create's) is not touched: a delivered message is not "pending" again.
   */
  async editLocal(
    messageId: string,
    selfSealed: string,
    editedAt: string,
    versionId: string,
    tx: Tx,
  ): Promise<void> {
    const unsettled = `edit_state IN ('PENDING', 'PARKED')`;
    await tx.execute(
      `UPDATE messages
       SET held_content = CASE WHEN ${unsettled} THEN held_content ELSE encrypted_content END,
           held_version_id = CASE WHEN ${unsettled} THEN held_version_id ELSE version_id END,
           held_edited_at = CASE WHEN ${unsettled} THEN held_edited_at ELSE edited_at END,
           held_is_edited = CASE WHEN ${unsettled} THEN held_is_edited ELSE is_edited END,
           encrypted_content = ?,
           edited_at = ?,
           version_id = ?,
           is_edited = 1,
           edit_state = 'PENDING',
           edit_failed_reason = NULL
       WHERE message_id = ?`,
      [selfSealed, editedAt, versionId, messageId],
    );
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  async deleteLocal(messageId: string, deletedAt: string, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE messages
       SET deleted_at = ?, client_status = 'PENDING'
       WHERE message_id = ?`,
      [deletedAt, messageId],
    );
    // Retry records are forgotten when the server CONFIRMS the delete
    // (`deleteFromSync`): one it refuses is restored (`restoreLocal`), and must
    // still be answerable.
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  /**
   * Undo an optimistic `deleteLocal` the server did not honour.
   *
   * A delete is written locally first and shipped afterwards. When the server
   * confirms FEWER messages than were removed (a permission the client thought
   * it had and does not, a message already deleted by someone else), the extra
   * rows are tombstoned here while still alive on the server and for everyone
   * else — invisible locally, present in every other client, and resurrected on
   * the next fresh sync. Restoring them keeps the local DB an honest projection
   * of the server rather than silently hiding a message.
   *
   * Safe because `deleteLocal` only sets `deleted_at` + `client_status`; it does
   * NOT clear `encrypted_content` (the server does that on its own copy), so the
   * row is fully intact. `SENT` is the correct status: these rows exist on the
   * server, which is exactly what a rejected delete proves.
   *
   * A row whose delete was CONFIRMED has been erased (`eraseDeletedMessage`): its body is gone, and a delete that was confirmed was not
   * refused. Such a row is never brought back as an empty message; it is named
   * (`message.restore_of_erased_refused`), because a refusal naming it means the
   * two answers disagree.
   */
  async restoreLocal(messageIds: string[], tx: Tx): Promise<void> {
    if (messageIds.length === 0) return;
    const placeholders = messageIds.map(() => "?").join(",");
    const erased = await tx.getAll<{ message_id: string }>(
      `SELECT message_id FROM messages
        WHERE message_id IN (${placeholders}) AND deleted_at IS NOT NULL
          AND encrypted_content = ''`,
      messageIds,
    );
    if (erased.length > 0) {
      logger.error("message.restore_of_erased_refused", undefined, {
        count: erased.length,
        messageIds: erased.map(r => r.message_id),
      });
    }
    await tx.execute(
      `UPDATE messages
       SET deleted_at = NULL, client_status = 'SENT'
       WHERE message_id IN (${placeholders})
         AND NOT (deleted_at IS NOT NULL AND encrypted_content = '')`,
      messageIds,
    );
    const rows = await tx.getAll<{ message_id: string; conversation_id: string }>(
      `SELECT message_id, conversation_id FROM messages WHERE message_id IN (${placeholders})`,
      messageIds,
    );
    for (const row of rows) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId: row.message_id });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  // ---------------------------------------------------------------------------
  // Sync apply (SyncEngine — inbound from server)
  // ---------------------------------------------------------------------------

  /**
   * Idempotent UPSERT for incoming server-side state. LWW by server_seq:
   * a row's existing server_seq must be < incoming for fields to overwrite.
   *
   * Status transition: PENDING → SENT (own send acked), FAILED → SENT (other
   * device retried), other states preserved.
   */
  async upsertFromSync(
    row: ServerMessageInput,
    tx: Tx,
    /**
     * The facts the deposit's transaction already read (`DepositStanding`, bound to `tx`):
     * asked through it, never read a second time in the same transaction.
     */
    standing?: DepositStanding,
  ): Promise<void> {
    // Vanish tombstone: never re-insert a purged user's message from a
    // replayed / catch-up delivery. This is the group re-learn we hit — a device
    // that was BACKGROUND during the vanish misses the sender's messages, then on
    // catch-up delivers them AFTER the purge, re-materialising them in the group
    // (DMs are hidden by the tombstoned conversation, so only groups showed it).
    if (await userPurgedIn(tx, row.sender_id, standing)) return;
    // Tombstone: nothing is stored for a conversation erased from
    // this device — whichever writer (live apply, backfill) brings it.
    if (await conversationClosedIn(tx, row.conversation_id, standing)) return;
    // The sender is an account this device now knows: a message's sender owes the stub as a
    // participant row does (userStub.ts). A public group's history holds messages of members who
    // have left, and a device that joined later never gets their participant rows (the server's
    // snapshot lists current members only), so without it the bubble's sender is no row at all:
    // no name line, an empty avatar slot. The stub draws the group's placeholder.
    // No profile is asked for here: a sender with no participant row is no relation (a former
    // member is not contacted), and a sender who has one was asked for by that row's writer
    // (`ensureParticipantUser`), whichever of the two landed first.
    // `purgeChecked`: the purge was read for this sender at the top, and returned on.
    const stubbed = row.sender_id
      ? await ensureUserStubs(tx, [row.sender_id], row.sent_at, { purgeChecked: true })
      : [];
    if (stubbed.length > 0) tx.emit("users_changed", { userId: row.sender_id });
    const written = await tx.execute(
      `INSERT INTO messages (
        message_id, conversation_id, sender_id,
        encrypted_content, content_type, content_hash,
        reply_to_message_id, is_forwarded, forwarded_from_message_id,
        metadata, encryption_version, sent_at,
        edited_at, deleted_at, is_edited,
        client_status, server_seq, created_seq, server_timestamp, version_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SENT', ?, ?, ?, ?)
      ON CONFLICT(message_id) DO UPDATE SET
        -- WHILE AN EDIT OF THIS DEVICE IS UNSETTLED the row shows
        -- that edit, and the server's version is kept beside it (held_*): a
        -- newer version another device made lands there, and is what a refusal
        -- of the edit puts back. The edit's own version coming back settles it.
        encrypted_content = CASE WHEN ${EDIT_UNSETTLED} THEN messages.encrypted_content
                                 ELSE excluded.encrypted_content END,
        edited_at = CASE WHEN ${EDIT_UNSETTLED} THEN messages.edited_at ELSE excluded.edited_at END,
        version_id = CASE WHEN ${EDIT_UNSETTLED} THEN messages.version_id
                          ELSE excluded.version_id END,
        is_edited = CASE WHEN ${EDIT_UNSETTLED} THEN messages.is_edited ELSE excluded.is_edited END,
        held_content = CASE WHEN ${EDIT_BEHIND} THEN excluded.encrypted_content ELSE NULL END,
        held_version_id = CASE WHEN ${EDIT_BEHIND} THEN excluded.version_id ELSE NULL END,
        held_edited_at = CASE WHEN ${EDIT_BEHIND} THEN excluded.edited_at ELSE NULL END,
        held_is_edited = CASE WHEN ${EDIT_BEHIND} THEN excluded.is_edited ELSE NULL END,
        -- Settled by its own version arriving; a refused edit's mark goes with
        -- a newer version of the message.
        edit_state = CASE WHEN ${EDIT_BEHIND} THEN messages.edit_state ELSE NULL END,
        edit_failed_reason = CASE WHEN ${EDIT_BEHIND} THEN messages.edit_failed_reason
                                  ELSE NULL END,
        deleted_at = excluded.deleted_at,
        metadata = excluded.metadata,
        server_seq = excluded.server_seq,
        server_timestamp = excluded.server_timestamp,
        -- A message that goes SENT no longer carries why it was given up on
        -- (every SET expression reads the row as it was BEFORE this update).
        client_failed_reason = CASE
          WHEN client_status IN ('PENDING', 'PARKED', 'FAILED') THEN NULL
          ELSE client_failed_reason
        END,
        client_status = CASE
          WHEN client_status = 'PENDING' THEN 'SENT'
          WHEN client_status = 'PARKED' THEN 'SENT'
          WHEN client_status = 'FAILED' THEN 'SENT'
          ELSE client_status
        END
      -- The same MESSAGE, not only the same id: a delivery naming another
      -- conversation is a different message under a reused id, and must never
      -- overwrite this one (security review of 1A; message-create now refuses
      -- the reuse, this holds the line on the device too).
      WHERE messages.conversation_id = excluded.conversation_id
        AND (excluded.server_seq IS NULL
             OR messages.server_seq IS NULL
             OR excluded.server_seq > messages.server_seq)`,
      [
        row.message_id,
        row.conversation_id,
        row.sender_id,
        row.encrypted_content,
        row.content_type,
        null,
        row.reply_to_message_id ?? null,
        row.is_forwarded ? 1 : 0,
        row.forwarded_from_message_id ?? null,
        row.metadata ?? null,
        row.encryption_version,
        row.sent_at,
        row.edited_at ?? null,
        row.deleted_at ?? null,
        row.is_edited ? 1 : 0,
        row.server_seq,
        row.created_seq,
        row.server_timestamp,
        row.version_id,
      ],
    );
    // The log position, like the position below: written once, outside the version gate, so
    // whichever arrival of the message carries it first sets it and nothing later moves it.
    // MUTATION: overwritten on every arrival — an edit's head would widen who its next edit reaches.
    if (row.log_rev != null) {
      await tx.execute(
        `UPDATE messages SET log_rev = ?
          WHERE message_id = ? AND conversation_id = ? AND log_rev IS NULL`,
        [row.log_rev, row.message_id, row.conversation_id],
      );
    }
    // The position is written ONCE and outside the version gate above: it does
    // not change with the message, so a stale delivery that loses on
    // `server_seq` still knows where the message stands — and a row inserted
    // before its position was known (this device's own send, or an event that
    // predates 0067) learns it from whichever delivery carries it first.
    if (row.created_seq != null) {
      const placed = await tx.execute(
        `UPDATE messages SET created_seq = ?
          WHERE message_id = ? AND conversation_id = ? AND created_seq IS NULL`,
        [row.created_seq, row.message_id, row.conversation_id],
      );
      // HELD, AT ITS POSITION: every writer of a row claims the
      // row's own position in the row's transaction, so no held row is ever
      // outside a range. Only when this call wrote the row or placed it — a
      // delivery naming another conversation under a reused id wrote neither,
      // and must not claim a position there. A stale delivery that lost on
      // `server_seq` changed nothing a range says.
      if (written.rowsAffected > 0 || placed.rowsAffected > 0) {
        await claimHeldPosition(tx, row.conversation_id, row.created_seq);
      }
    }
    // A message that arrives deleted (a snapshot, a history page, the owed queue)
    // is stored as the tombstone a delete leaves, never with its body or files: the writer that deletes owes it, so every writer does.
    if (row.deleted_at != null) await eraseDeletedMessage(tx, row.message_id);
    tx.emit(`messages_changed:${row.conversation_id}`, { messageId: row.message_id });
    tx.emit("messages_changed_global", { conversationId: row.conversation_id });
  }

  /**
   * The server confirmed this device's own delete of a public group's messages in its
   * answer (`message.delete` / `message.delete-bulk`): each row keeps
   * its tombstone and nothing of the message, as at `deleteFromSync`, in the ack's
   * transaction. The server's `message.deleted` that follows by sync finds the row erased
   * and changes only its version (`eraseDeletedMessage` is idempotent). A row not deleted
   * here (`deleted_at` unset: a restore won) is not touched.
   */
  async eraseConfirmedDeletes(messageIds: readonly string[], tx: Tx): Promise<void> {
    for (const messageId of messageIds) {
      const row = await tx.get<{ conversation_id: string }>(
        `SELECT conversation_id FROM messages WHERE message_id = ? AND deleted_at IS NOT NULL`,
        [messageId],
      );
      if (!row) continue;
      await forgetRetryRecords(messageId, tx);
      await eraseDeletedMessage(tx, messageId);
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }

  async deleteFromSync(
    messageId: string,
    deletedAt: string,
    serverSeq: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE messages
       SET deleted_at = ?, server_seq = ?, client_status = 'SENT'
       WHERE message_id = ?
         AND (server_seq IS NULL OR server_seq < ?)`,
      [deletedAt, serverSeq, messageId, serverSeq],
    );
    await forgetRetryRecords(messageId, tx);
    // The delete is confirmed (or another member's or device's): the row keeps
    // its tombstone and nothing of the message. A delivery that
    // lost the version compare above still names a message the server deleted;
    // a row it left live (a newer version) is not touched.
    await eraseDeletedMessage(tx, messageId);
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) {
      tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
      tx.emit("messages_changed_global", { conversationId: row.conversation_id });
    }
  }
}
