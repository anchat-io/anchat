/**
 * AttachmentRepository — local persistence for media uploads/downloads.
 *
 */

import type { Tx } from "@/infrastructure/db";
import { storedFileIdOf } from "@/shared/storedFile";
import {
  listConversationAttachments,
  listMessageAttachmentsInConversation,
  type ConversationAttachment,
  type ConversationAttachmentCursor,
  type ConversationAttachmentPage,
} from "./conversationAttachments";

export type AttachmentType = "IMAGE" | "VIDEO" | "AUDIO" | "FILE";

type ClientUploadStatus =
  | "PENDING" // sealed on this phone, waiting for the outbox to upload it
  | "ENCRYPTING" // encrypting locally before upload
  | "UPLOADING" // the outbox is uploading it now
  | "UPLOADED" // stored: the CID is on the row
  | "FAILED" // upload failed; user must retry
  | "DOWNLOADING" // pulling from IPFS
  | "DOWNLOADED"; // local cached path available

export interface AttachmentRow {
  attachment_id: string;
  message_id: string;
  attachment_type: AttachmentType;
  file_name: string | null;
  encrypted_file_url: string; // the stored file's id once UPLOADED (migration 0309); "" before
  encryption_key: string | null; // base64-encoded per-file symmetric key
  file_size: number | null;
  mime_type: string | null;
  thumbnail_url: string | null;
  metadata: string | null; // JSON
  uploaded_at: string;
  file_hash: string | null;

  // Client-only columns (not synced)
  client_local_path: string | null;
  client_upload_status: ClientUploadStatus;
  client_upload_progress: number | null;
  server_seq: number | null;

  /**
   * When the storage network released its copy of this file (ms, the server's
   * `unpinned_at`); null while the network still holds it. The row is
   * KEPT after that: it is the only place this device records that the file it
   * may hold is the last copy there is.
   */
  unpinned_at: number | null;

  /**
   * The fetch caps this device downloads the file with, no credential
   * (migration 0251): `fetchCaps.ts` `encodeRowCaps` text, or null when it
   * holds none. Device-only; optional for the writers that never set it.
   */
  fetch_caps?: string | null;
}

/** The event raised when fresh fetch caps of `attachmentId` are kept. */
export const attachmentCapsArrived = (attachmentId: string): string =>
  `attachment_caps_arrived:${attachmentId}`;

/**
 * A row with a stored thumbnail landed with caps to read it, or got fresh ones (`{ attachmentId }`,
 * after the commit): the thumbnail is read now, while the caps are good (`prefetchThumbnail.ts`).
 */
export const ATTACHMENT_THUMBNAIL_READABLE = "attachment_thumbnail_readable";

export type {
  ConversationAttachment,
  ConversationAttachmentCursor,
  ConversationAttachmentPage,
} from "./conversationAttachments";

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class AttachmentRepository {
  constructor(private readonly db: DbHandle) {}

  // Pass `tx` when reading inside a runInTransaction apply loop (top-level reads
  // run on a separate read connection that can't see uncommitted same-batch rows).
  async findById(attachmentId: string, tx?: Tx): Promise<AttachmentRow | null> {
    return (tx ?? this.db).get<AttachmentRow>(
      `SELECT * FROM message_attachments WHERE attachment_id = ?`,
      [attachmentId],
    );
  }

  async listByMessage(messageId: string): Promise<AttachmentRow[]> {
    return this.db.getAll<AttachmentRow>(
      `SELECT * FROM message_attachments WHERE message_id = ? ORDER BY uploaded_at ASC`,
      [messageId],
    );
  }

  /**
   * Batched fetch for the enriched-read window — one round-trip for the whole
   * message window instead of N. Mirrors MessageReactionRepository.listByMessageIds;
   * the message bubble renders attachments from THESE rows (the single source of
   * truth), not from embedded message.metadata.
   */
  async listByMessageIds(messageIds: readonly string[]): Promise<AttachmentRow[]> {
    if (messageIds.length === 0) return [];
    const placeholders = messageIds.map(() => "?").join(",");
    return this.db.getAll<AttachmentRow>(
      `SELECT * FROM message_attachments
       WHERE message_id IN (${placeholders})
       ORDER BY message_id ASC, uploaded_at ASC`,
      messageIds as readonly unknown[],
    );
  }

  /** A profile's Media / Files tab, a page: `conversationAttachments.ts`. */
  listByConversation(
    conversationId: string,
    kinds: readonly AttachmentType[],
    opts: { before?: ConversationAttachmentCursor | null; limit: number },
  ): Promise<ConversationAttachmentPage> {
    return listConversationAttachments(this.db, conversationId, kinds, opts);
  }

  /** One message's rows in those tabs, for a patch of that message. */
  listByMessageInConversation(
    conversationId: string,
    messageId: string,
    kinds: readonly AttachmentType[],
  ): Promise<ConversationAttachment[]> {
    return listMessageAttachmentsInConversation(this.db, conversationId, messageId, kinds);
  }

  /**
   * Emit `messages_changed:<conv>` for the message that owns this attachment so
   * the enriched-read / patchOne pipeline re-renders the bubble (UPLOADING→media,
   * or a late receiver row). The old `attachments_changed:<messageId>` topic has
   * NO listeners; this is the one the chat read path actually subscribes to.
   */
  private async emitMessageChanged(messageId: string, tx: Tx): Promise<void> {
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row) tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
  }

  /**
   * `storage_changed`, post-commit, when `messageId` is a message `userId`
   * sent: its attachments are what the network-storage card counts, and a
   * release of one is a number that just moved. Only the sender's own — a
   * recipient's card has nothing to re-read, and a clear of thousands announces
   * thousands of releases.
   */
  async announceOwnRelease(messageId: string, userId: string | null, tx: Tx): Promise<void> {
    if (!userId) return;
    const row = await tx.get<{ sender_id: string }>(
      `SELECT sender_id FROM messages WHERE message_id = ?`,
      [messageId],
    );
    if (row?.sender_id === userId) tx.emit("storage_changed");
  }

  async insertLocal(
    row: Omit<AttachmentRow, "server_seq" | "client_upload_progress" | "unpinned_at"> & {
      client_upload_progress?: number | null;
    },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO message_attachments
        (attachment_id, message_id, attachment_type, file_name,
         encrypted_file_url, encryption_key, file_size, mime_type,
         thumbnail_url, metadata, uploaded_at, file_hash,
         client_local_path, client_upload_status, client_upload_progress)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(attachment_id) DO UPDATE SET
         encrypted_file_url = excluded.encrypted_file_url,
         client_upload_status = excluded.client_upload_status,
         client_upload_progress = excluded.client_upload_progress
       -- Only the message's own row: every writer of this table
       -- owes the rule the sync upsert does.
       WHERE message_attachments.message_id = excluded.message_id`,
      [
        row.attachment_id,
        row.message_id,
        row.attachment_type,
        row.file_name,
        row.encrypted_file_url,
        row.encryption_key,
        row.file_size,
        row.mime_type,
        row.thumbnail_url,
        row.metadata,
        row.uploaded_at,
        row.file_hash,
        row.client_local_path,
        row.client_upload_status,
        row.client_upload_progress ?? null,
      ],
    );
    await this.emitMessageChanged(row.message_id, tx);
  }

  async setStatus(
    attachmentId: string,
    status: ClientUploadStatus,
    progress: number | null,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE message_attachments
       SET client_upload_status = ?, client_upload_progress = ?
       WHERE attachment_id = ?`,
      [status, progress, attachmentId],
    );
    const row = await tx.get<{ message_id: string }>(
      `SELECT message_id FROM message_attachments WHERE attachment_id = ?`,
      [attachmentId],
    );
    if (row) await this.emitMessageChanged(row.message_id, tx);
  }

  /**
   * The outbox has taken this attachment's upload on: PENDING or
   * already UPLOADING becomes UPLOADING, with no progress — the upload is one
   * request and reports none, so a percentage would be invented. Only those two:
   * an UPLOADED attachment is never moved back, a FAILED one is not revived.
   */
  async markUploading(attachmentId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE message_attachments
       SET client_upload_status = 'UPLOADING', client_upload_progress = NULL
       WHERE attachment_id = ? AND client_upload_status IN ('PENDING', 'UPLOADING')`,
      [attachmentId],
    );
    if (res.rowsAffected > 0) await this.emitOwner(attachmentId, tx);
  }

  /**
   * How much of this attachment's file the upload has sent, in whole percent
   * (0-99; UPLOADED is the end). Only an upload in flight is moved, and only
   * forward: a late report never puts back what a later one wrote.
   */
  async markUploadProgress(attachmentId: string, percent: number, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE message_attachments SET client_upload_progress = ?
       WHERE attachment_id = ? AND client_upload_status = 'UPLOADING'
         AND (client_upload_progress IS NULL OR client_upload_progress < ?)`,
      [percent, attachmentId, percent],
    );
    if (res.rowsAffected > 0) await this.emitOwner(attachmentId, tx);
  }

  /**
   * This attachment's files are stored: its content ids land on the
   * row and it is UPLOADED. Returns whether the row was waiting for them — false
   * when it is gone (the message was taken back) or already settled.
   */
  async markUploaded(
    attachmentId: string,
    fileId: string,
    thumbnailFileId: string | null,
    tx: Tx,
  ): Promise<boolean> {
    const res = await tx.execute(
      `UPDATE message_attachments
       SET encrypted_file_url = ?, thumbnail_url = ?,
           client_upload_status = 'UPLOADED', client_upload_progress = 100
       WHERE attachment_id = ? AND client_upload_status IN ('PENDING', 'UPLOADING')`,
      [
        storedFileIdOf(fileId, attachmentId),
        thumbnailFileId ? storedFileIdOf(thumbnailFileId, attachmentId) : null,
        attachmentId,
      ],
    );
    if (res.rowsAffected === 0) return false;
    await this.emitOwner(attachmentId, tx);
    return true;
  }

  /**
   * An upload that did not finish and waits to be tried again: UPLOADING goes
   * back to PENDING, so a bubble does not spin for an upload nobody is running
   * (offline, backing off, the app restarted).
   */
  async releaseUploading(messageId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE message_attachments
       SET client_upload_status = 'PENDING', client_upload_progress = NULL
       WHERE message_id = ? AND client_upload_status = 'UPLOADING'`,
      [messageId],
    );
    if (res.rowsAffected > 0) await this.emitMessageChanged(messageId, tx);
  }

  /**
   * The message's upload was refused for good: what has not been stored is
   * FAILED, and says so on the bubble. Already-UPLOADED attachments keep their
   * state.
   */
  async markFailedOfMessage(messageId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(
      `UPDATE message_attachments
       SET client_upload_status = 'FAILED', client_upload_progress = NULL
       WHERE message_id = ? AND client_upload_status IN ('PENDING', 'UPLOADING')`,
      [messageId],
    );
    if (res.rowsAffected > 0) await this.emitMessageChanged(messageId, tx);
  }

  private async emitOwner(attachmentId: string, tx: Tx): Promise<void> {
    const row = await tx.get<{ message_id: string }>(
      `SELECT message_id FROM message_attachments WHERE attachment_id = ?`,
      [attachmentId],
    );
    if (row) await this.emitMessageChanged(row.message_id, tx);
  }

  /**
   * The storage network released this attachment's file (the sender's "Free up
   * space", tier retention, a lost owner): record WHEN, and keep the row. The row used to be deleted, which made "the network let go" and
   * "this device never had it" the same bytes — so nothing on the device could
   * tell that a file it still held had become the only copy. Readers now
   * answer by the row: unpinned with a local file → shown and protected from
   * the cache cleanup; unpinned without one → the "no longer stored" placeholder.
   *
   * Only that message's attachment: the id is the sender's choice, so
   * an `attachment.freed` naming it must not mark whichever message held it.
   * First word wins — a replay or a later snapshot never moves the time.
   * Returns whether the row changed: false when it was already unpinned, is
   * held by another message, or is not on this device.
   */
  /**
   * A DM's file the storage network answered 404 for: released,
   * on this device. A DM has no `attachment.freed` event — its file is the
   * uploader's claim alone, deleted at its expiry or by a release — so the
   * download's 404 is the fact. Only rows of DIRECT conversations, matched by
   * the stored file id the row carries, and only rows not marked yet. Returns
   * the messages whose rows it marked.
   */
  async markDirectFileReleased(fileId: string, releasedAt: number, tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ attachment_id: string; message_id: string }>(
      `SELECT a.attachment_id, a.message_id
         FROM message_attachments a
         JOIN messages m ON m.message_id = a.message_id
         JOIN conversations c ON c.conversation_id = m.conversation_id
        WHERE a.encrypted_file_url = ? AND a.unpinned_at IS NULL
          AND c.conversation_type = 'DIRECT'`,
      [storedFileIdOf(fileId)],
    );
    const marked: string[] = [];
    for (const r of rows) {
      if (await this.markUnpinnedOfMessage(r.attachment_id, r.message_id, releasedAt, tx)) {
        marked.push(r.message_id);
      }
    }
    return marked;
  }

  async markUnpinnedOfMessage(
    attachmentId: string,
    messageId: string,
    unpinnedAt: number,
    tx: Tx,
  ): Promise<boolean> {
    const marked = await tx.execute(
      `UPDATE message_attachments SET unpinned_at = ?
       WHERE attachment_id = ? AND message_id = ? AND unpinned_at IS NULL`,
      [unpinnedAt, attachmentId, messageId],
    );
    if (marked.rowsAffected === 0) return false;
    await this.emitMessageChanged(messageId, tx);
    return true;
  }

  /**
   * `held-by-another-message`: the id names an attachment of a DIFFERENT
   * message, which keeps it, untouched. `attachment_id` is chosen by
   * whoever sent the message that carries it, so a conflict on the id alone
   * let any member rewrite another member's attachment with their own file,
   * key and thumbnail — the other member's message then showed it. Ids are
   * minted fresh for every upload, so an honest one never names another
   * message's attachment.
   */
  async upsertFromSync(
    row: Omit<
      AttachmentRow,
      "client_local_path" | "client_upload_status" | "client_upload_progress" | "unpinned_at"
    >,
    tx: Tx,
  ): Promise<"written" | "held-by-another-message"> {
    const written = await tx.execute(
      `INSERT INTO message_attachments
        (attachment_id, message_id, attachment_type, file_name,
         encrypted_file_url, encryption_key, file_size, mime_type,
         thumbnail_url, metadata, uploaded_at, file_hash,
         client_upload_status, server_seq, fetch_caps)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'UPLOADED', ?, ?)
       ON CONFLICT(attachment_id) DO UPDATE SET
         -- COALESCE-preserving: whichever write has the non-null value wins,
         -- regardless of apply order. The keyless attachment.uploaded wake and
         -- the fully-keyed message.new embed can arrive in EITHER order (catch-up
         -- / backfill reorder); the encryption_key + metadata (which carry
         -- key_version + thumbnail_encryption_key) must never be nulled by the
         -- stub, or group media + video thumbnails become undecryptable.
         server_seq = COALESCE(excluded.server_seq, message_attachments.server_seq),
         encrypted_file_url = COALESCE(
           NULLIF(excluded.encrypted_file_url, ''), message_attachments.encrypted_file_url),
         encryption_key = COALESCE(excluded.encryption_key, message_attachments.encryption_key),
         metadata = COALESCE(excluded.metadata, message_attachments.metadata),
         thumbnail_url = COALESCE(excluded.thumbnail_url, message_attachments.thumbnail_url),
         file_size = COALESCE(excluded.file_size, message_attachments.file_size),
         mime_type = COALESCE(excluded.mime_type, message_attachments.mime_type),
         file_name = COALESCE(excluded.file_name, message_attachments.file_name),
         file_hash = COALESCE(excluded.file_hash, message_attachments.file_hash),
         -- A delivery that carries no caps (an edit sealed from the own copy, a
         -- keyless stub) keeps the ones held.
         fetch_caps = COALESCE(excluded.fetch_caps, message_attachments.fetch_caps)
       WHERE message_attachments.message_id = excluded.message_id`,
      [
        row.attachment_id,
        row.message_id,
        row.attachment_type,
        row.file_name,
        row.encrypted_file_url,
        row.encryption_key,
        row.file_size,
        row.mime_type,
        row.thumbnail_url,
        row.metadata,
        row.uploaded_at,
        row.file_hash,
        row.server_seq,
        row.fetch_caps ?? null,
      ],
    );
    // An update of the same message counts even when it changes nothing; zero
    // is only the WHERE above refusing another message's row.
    if (written.rowsAffected === 0) return "held-by-another-message";
    await this.emitMessageChanged(row.message_id, tx);
    if (row.thumbnail_url && row.fetch_caps) {
      tx.emit(ATTACHMENT_THUMBNAIL_READABLE, { attachmentId: row.attachment_id });
    }
    return "written";
  }

  /**
   * Fresh fetch caps for an attachment whose caps expired
   * (`FETCH_CAPS_WANTED`): the author's answer (`attachment.caps`) or the
   * server's for a public group (`attachment.fetch-caps`). Emits the message's
   * change, so the bubble that waited downloads with them. False when the row
   * is gone.
   */
  async setFetchCaps(attachmentId: string, fetchCaps: string, tx: Tx): Promise<boolean> {
    const row = await tx.get<{ message_id: string; thumbnail_url: string | null }>(
      `SELECT message_id, thumbnail_url FROM message_attachments WHERE attachment_id = ?`,
      [attachmentId],
    );
    if (!row) return false;
    await tx.execute(`UPDATE message_attachments SET fetch_caps = ? WHERE attachment_id = ?`, [
      fetchCaps,
      attachmentId,
    ]);
    await this.emitMessageChanged(row.message_id, tx);
    // A bubble that waited for them (`caps_wanted`) downloads now.
    tx.emit(attachmentCapsArrived(attachmentId), { attachmentId });
    if (row.thumbnail_url) tx.emit(ATTACHMENT_THUMBNAIL_READABLE, { attachmentId });
    return true;
  }

  /**
   * When the author last re-minted this file's caps for the whole group because an asker said its
   * caps were refused (local migration 0253): the bound on forced re-mints.
   */
  async setCapsForcedAt(attachmentId: string, atMs: number, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE message_attachments SET caps_forced_at_ms = ? WHERE attachment_id = ?`,
      [atMs, attachmentId],
    );
  }
}
