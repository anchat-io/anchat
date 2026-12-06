/**
 * attachmentDescriptor — maps a persisted `message_attachments` row (the SINGLE
 * source of truth for attachment render) to the descriptor shape the message
 * bubbles read (AttachmentBubble / DocumentBubble / VoiceMemoBubble).
 *
 * Linchpin: `key_version` + `thumbnail_encryption_key` are REQUIRED by the
 * bubbles (group-key-rotation decryption + encrypted video thumbnails) but have
 * NO dedicated columns — they ride inside the row's `metadata` JSON and are
 * re-hydrated to the descriptor TOP LEVEL here. The bubbles read them as
 * `(attachment as any).key_version` / `.thumbnail_encryption_key`, and the
 * display fields as `attachment.metadata.{width,height,duration,filename}`.
 *
 * Field remaps: client_local_path → local_uri; client_upload_status →
 * upload_status; client_upload_progress (0..100) → upload_progress (0..1).
 */
import type { AttachmentRow } from "@/data/repositories/AttachmentRepository";

interface AttachmentDescriptor {
  attachment_id: string;
  message_id: string;
  attachment_type: string;
  encrypted_file_url: string;
  encryption_key: string | null;
  file_name: string | null;
  file_size: number | null;
  mime_type: string | null;
  thumbnail_url: string | null;
  local_uri: string | null;
  upload_status: string;
  upload_progress: number | undefined;
  key_version?: number;
  thumbnail_encryption_key?: string;
  /**
   * When the storage network released this file; null while it holds
   * it. A bubble that shows a released attachment is showing the only copy.
   */
  unpinned_at: number | null;
  metadata: Record<string, unknown>;
}

function safeParseMeta(metadata: string | null): Record<string, unknown> {
  if (!metadata) return {};
  try {
    const parsed = JSON.parse(metadata);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Normalize a CID to the `ipfs://<cid>` URI stored in
 * `message_attachments.encrypted_file_url`. Idempotent. Empty in → empty out.
 * The inverse (bare CID for the gateway path) is `@/shared/cid` toStorageCid.
 */
export function toIpfsUrl(cid: string | null | undefined): string {
  const c = String(cid ?? "");
  if (!c) return "";
  return c.startsWith("ipfs://") ? c : `ipfs://${c}`;
}

/**
 * Pack the attachment row `metadata` JSON — the SINGLE place that decides which
 * fields ride inside the JSON column. `key_version` + `thumbnail_encryption_key`
 * have no dedicated columns but are REQUIRED by the bubbles (group-key rotation +
 * encrypted video thumbnails), so they live here alongside the display fields
 * (width/height/duration/filename). Every writer (sendTextMessage,
 * registerAttachment, applyMessageNew) MUST build the metadata through this so a
 * new must-survive field is added in ONE place, never silently dropped by one of
 * three hand-rolled copies. `attachmentRowToDescriptor` re-hydrates the inverse.
 */
export function packAttachmentMetadata(
  display: Record<string, unknown> | null | undefined,
  keyVersion: unknown,
  thumbnailEncryptionKey: unknown,
): string {
  return JSON.stringify({
    ...(display ?? {}),
    key_version: keyVersion,
    thumbnail_encryption_key: thumbnailEncryptionKey,
  });
}

export function attachmentRowToDescriptor(row: AttachmentRow): AttachmentDescriptor {
  // `metadata` JSON carries the display fields (width/height/duration/filename)
  // AND the two crypto fields with no column (key_version, thumbnail_encryption_key).
  const meta = safeParseMeta(row.metadata);
  return {
    attachment_id: row.attachment_id,
    message_id: row.message_id,
    attachment_type: row.attachment_type,
    encrypted_file_url: row.encrypted_file_url,
    encryption_key: row.encryption_key,
    file_name: row.file_name,
    file_size: row.file_size,
    mime_type: row.mime_type,
    thumbnail_url: row.thumbnail_url,
    local_uri: row.client_local_path,
    upload_status: row.client_upload_status,
    upload_progress:
      row.client_upload_progress == null ? undefined : row.client_upload_progress / 100,
    key_version: typeof meta.key_version === "number" ? meta.key_version : undefined,
    thumbnail_encryption_key:
      typeof meta.thumbnail_encryption_key === "string" ? meta.thumbnail_encryption_key : undefined,
    unpinned_at: row.unpinned_at,
    // The bubble reads attachment.metadata.{width,height,duration,filename}.
    metadata: meta,
  };
}
