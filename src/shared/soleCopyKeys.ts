/**
 * Which cache-index keys an attachment row stands behind.
 *
 * The index holds four kinds of entry in one keyspace, and only one kind can be
 * the only copy of something:
 *
 *   - an attachment's decrypted file — keyed by the row's `encrypted_file_url`
 *     (`ipfs://<cid>`), by the bare CID for the sender's own original written by
 *     older builds, by `file_hash`, or by `<message_id>-<file_name>` for a row
 *     with neither (`attachmentCacheKey` is the one definition);
 *   - a received voice memo — keyed `audio:<message id>` (`voiceMemoCacheKey`);
 *   - an avatar (keyed by its URL), and a link preview's image (`linkpreview:`)
 *     that earlier builds cached (a preview's picture now travels in
 *     the message): no attachment row names them, a re-fetch costs nothing. Not
 *     mapped here, so never protected.
 *
 * An attachment's thumbnail (a video's) is released with its file, so its key
 * is protected the same way.
 */
import { attachmentCacheKey } from "@/shared/attachmentCache";
import { toIpfsUrl } from "@/shared/attachmentDescriptor";
import { toStorageCid } from "@/shared/cid";
import { voiceMemoCacheKey } from "@/shared/mediaPaths";

/** The columns of an unpinned `message_attachments` row the mapping reads. */
export interface UnpinnedAttachmentRef {
  message_id: string;
  file_name: string | null;
  encrypted_file_url: string | null;
  thumbnail_url: string | null;
  file_hash: string | null;
}

/** The SQL that lists them: what the network released, whatever this device holds. */
export const UNPINNED_ATTACHMENTS_SQL = `SELECT message_id, file_name, encrypted_file_url, thumbnail_url, file_hash
   FROM message_attachments
  WHERE unpinned_at IS NOT NULL`;

export function soleCopyKeysOf(rows: readonly UnpinnedAttachmentRef[]): Set<string> {
  const keys = new Set<string>();
  for (const row of rows) {
    keys.add(
      attachmentCacheKey({
        message_id: row.message_id,
        attachment_type: "DOCUMENT",
        file_name: row.file_name ?? "",
        encrypted_file_url: row.encrypted_file_url ?? "",
        file_hash: row.file_hash ?? undefined,
      }),
    );
    for (const url of [row.encrypted_file_url, row.thumbnail_url]) {
      if (!url) continue;
      keys.add(toIpfsUrl(url));
      keys.add(toStorageCid(url));
    }
    keys.add(voiceMemoCacheKey(row.message_id));
  }
  return keys;
}
