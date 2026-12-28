/**
 * THE THUMBNAIL IS READ ON RECEIPT.
 *
 * A file's fetch caps ride in its message and live 7 days (until Orama F2). A thumbnail read
 * only when the chat is opened is read with caps that may have expired by then, and the device
 * then asks the AUTHOR for fresh ones (`capsWant.ts`): a want that tells the author this device
 * opened an old message. So a video's thumbnail is read as soon as its row lands with caps
 * (`ATTACHMENT_THUMBNAIL_READABLE`, after the commit), and drawn from this device afterwards.
 * The file itself is not: it may be hundreds of megabytes, and is read when it is opened.
 *
 * Every way out is a named outcome; a failure is the caller's to log (the read's own error).
 */

import type { AttachmentRow } from "@/data/repositories/AttachmentRepository";
import { attachmentRowToDescriptor } from "@/shared/attachmentDescriptor";
import type { AttachmentMetadata } from "@/services/AttachmentService";
import { isStorageReleased } from "@/shared/storageAvailability";

export type ThumbnailPrefetch =
  /** The row is gone (erased, purged) before the read began. */
  | "gone"
  /** No stored thumbnail to read (an image, a document, a voice memo). */
  | "no-thumbnail"
  /** This device wrote it: its own copy is on the device. */
  | "own"
  /** On this device already. */
  | "held"
  /** Read, opened and kept. */
  | "fetched"
  /** The storage no longer holds the thumbnail (its final 404): nothing to read, now or later. */
  | "released";

export interface PrefetchThumbnailDeps {
  findById(attachmentId: string): Promise<AttachmentRow | null>;
  selfUserId: string;
  /** The message's author, or null when the message is gone. */
  authorOf(messageId: string): Promise<string | null>;
  held(thumbnailUrl: string): Promise<string | null>;
  load(attachment: AttachmentMetadata & { thumbnail_url: string }): Promise<string>;
}

export async function prefetchThumbnail(
  attachmentId: string,
  deps: PrefetchThumbnailDeps,
): Promise<ThumbnailPrefetch> {
  const row = await deps.findById(attachmentId);
  if (!row) return "gone";
  if (!row.thumbnail_url) return "no-thumbnail";
  const author = await deps.authorOf(row.message_id);
  if (author === null) return "gone";
  if (author === deps.selfUserId && row.client_local_path) return "own";
  if (await deps.held(row.thumbnail_url)) return "held";
  const descriptor = attachmentRowToDescriptor(row) as unknown as AttachmentMetadata;
  try {
    await deps.load({ ...descriptor, thumbnail_url: row.thumbnail_url });
  } catch (err) {
    // MUTATION: thrown — a thumbnail the network released is logged as an ERROR on every device.
    if (isStorageReleased(err)) return "released";
    throw err;
  }
  return "fetched";
}
