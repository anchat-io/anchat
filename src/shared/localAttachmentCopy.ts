/**
 * Whether this device holds a file for an attachment.
 *
 * Asked only of a row the network has released (`unpinned_at`): such a row is
 * shown when this device still has the file and draws the "no longer stored"
 * placeholder when it does not. It answers with the lookups the bubbles
 * themselves make, in their order — the sender's own original (`client_local_path`),
 * then the cache index, and for a voice memo its decrypted copy — so a row
 * counted as held is a row the bubble can open without the network.
 */
import * as FileSystem from "expo-file-system/legacy";
import type { AttachmentRow } from "@/data/repositories/AttachmentRepository";
import { getCachedAttachmentUri } from "@/shared/attachmentCache";
import { voiceMemoCacheKey } from "@/shared/mediaPaths";
import persistentCache from "@/shared/persistentCache";
import { sealedSizeOf } from "@/shared/plainMedia";

export type HeldAttachmentRow = Pick<
  AttachmentRow,
  | "message_id"
  | "attachment_type"
  | "file_name"
  | "encrypted_file_url"
  | "file_hash"
  | "file_size"
  | "client_local_path"
>;

export async function hasLocalCopy(row: HeldAttachmentRow): Promise<boolean> {
  if (row.client_local_path && (await FileSystem.getInfoAsync(row.client_local_path)).exists) {
    return true;
  }
  const cached = await getCachedAttachmentUri({
    message_id: row.message_id,
    attachment_type: row.attachment_type === "FILE" ? "DOCUMENT" : row.attachment_type,
    file_name: row.file_name ?? "",
    encrypted_file_url: row.encrypted_file_url,
    file_hash: row.file_hash ?? undefined,
    file_size: row.file_size ?? undefined,
  });
  if (cached) return true;
  if (row.attachment_type !== "AUDIO") return false;
  const memo = await persistentCache.get(voiceMemoCacheKey(row.message_id));
  // The entry's size is the envelope on disk; the row's is the memo's.
  return (
    memo !== null &&
    (!row.file_size || !memo.fileSize || memo.fileSize === sealedSizeOf(row.file_size))
  );
}

/** How many released rows' files are looked up at once (a profile's tabs). */
const LOCAL_COPY_BATCH = 8;

/**
 * The rows a bubble may draw: every row the network still holds, and a released
 * row only while this device holds its file. Order is kept. The released rows'
 * files are looked up in parallel batches; a row still held costs no lookup.
 */
export async function shownAttachmentRows<
  T extends HeldAttachmentRow & { unpinned_at: number | null },
>(rows: readonly T[]): Promise<T[]> {
  const held = new Array<boolean>(rows.length).fill(true);
  const released = rows.flatMap((row, i) => (typeof row.unpinned_at === "number" ? [i] : []));
  for (let start = 0; start < released.length; start += LOCAL_COPY_BATCH) {
    const batch = released.slice(start, start + LOCAL_COPY_BATCH);
    const answers = await Promise.all(batch.map(i => hasLocalCopy(rows[i])));
    batch.forEach((i, k) => {
      held[i] = answers[k];
    });
  }
  return rows.filter((_, i) => held[i]);
}
