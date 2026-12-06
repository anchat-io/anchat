/**
 * What loading one collage tile reads and does: the sender's own copy, then the
 * cache, then the download. It throws what failed and swallows nothing; what a
 * failure means is `TileLoads`'s to decide.
 */

import * as FileSystem from "expo-file-system/legacy";
import { downloadAttachmentInto, type AttachmentMetadata } from "@/services/AttachmentService";
import { cacheAttachment, getCachedAttachmentUri } from "@/shared/attachmentCache";
import { resolveAttachmentKeys } from "@/shared/attachmentKeys";
import { MediaKeyMissingError } from "@/shared/mediaLoadFailure";
import { toStorageCid } from "@/shared/cid";

/** Every input the load reads: a tile whose signature changed is loaded afresh. */
export function tileSignature(a: AttachmentMetadata): string {
  return [a.local_uri ?? "", a.encrypted_file_url ?? "", a.encryption_key ?? ""].join("|");
}

/** The storage id of a tile, for the log; null when it has none (absent, not empty). */
export function cidOf(attachments: AttachmentMetadata[], id: string): string | null {
  const url = attachments.find(a => a.attachment_id === id)?.encrypted_file_url;
  return url ? toStorageCid(url) : null;
}

/** The uri of the picture on this device, or null when there is nothing to load it from. */
export async function loadTileUri(
  attachment: AttachmentMetadata,
  conversationId: string,
  userId: string,
): Promise<string | null> {
  // Check local URI first
  if (attachment.local_uri) {
    const info = await FileSystem.getInfoAsync(attachment.local_uri);
    if (info.exists) return attachment.local_uri;
  }

  if (!attachment.encrypted_file_url) return null;

  // Check cache
  const cached = await getCachedAttachmentUri(attachment);
  if (cached) return cached;

  if (!attachment.encryption_key) return null;

  // One resolver for both eras: a wrapped group key, or a v2 direct
  // key sealed under this device's own key. See `attachmentKeys`.
  const keys = await resolveAttachmentKeys(attachment as any, conversationId, userId);
  // A key this device does not hold is a failure to name, not a tile that is
  // quietly empty (it was, before: the spinner just stopped).
  if (!keys) throw new MediaKeyMissingError((attachment as any).key_version);

  return cacheAttachment(attachment, path =>
    downloadAttachmentInto(attachment, keys.fileKey, path),
  );
}
