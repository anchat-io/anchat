/**
 * The file of one attachment on this phone: the one it holds, or downloaded now.
 *
 * ONE step for every place that opens an attachment's file on a tap — the chat's
 * document bubble, the chat's video bubble, and a profile's Media and Files tabs. It was written twice, in `DocumentBubble.handlePress` and
 * `AttachmentBubble.downloadAndPlayVideo`, and a third copy in the tabs is what
 * this file exists to prevent.
 *
 * The order: the sender's own original (`local_uri`, when the file is there), the
 * cache index, then the download — kept sealed under the account's media key,
 * file to file (`cacheAttachment` + `downloadAttachmentInto`). Every
 * failure is thrown as it came, so `classifyMediaLoadFailure` names it as the
 * bubbles always did (the locked history, included). Three facts
 * this step finds itself have their own names:
 *
 *  - `StorageNotReadyError`: a download is needed and the storage client is not up
 *    yet. Nothing was tried; a tap a moment later downloads.
 *  - `AttachmentReleasedError`: the storage network released the file and
 *    this phone holds no copy. There is nothing to download.
 *  - `AttachmentNotFetchableError`: no copy here and the row names no stored file or
 *    no key to open one.
 *
 * A key this phone does not hold is `MediaKeyMissingError` (`missing_key`).
 */

import * as FileSystem from "expo-file-system/legacy";

import { type AttachmentMetadata, downloadAttachmentInto } from "@/services/AttachmentService";
import { cacheAttachment, getCachedAttachmentUri } from "@/shared/attachmentCache";
import { resolveAttachmentKeys } from "@/shared/attachmentKeys";
import { MediaKeyMissingError } from "@/shared/mediaLoadFailure";

/** A download is needed and the storage client does not exist yet. */
export class StorageNotReadyError extends Error {
  constructor() {
    super("the storage client is not ready");
    this.name = "StorageNotReadyError";
  }
}

/** The network released the file and this phone holds no copy of it. */
export class AttachmentReleasedError extends Error {
  constructor() {
    super("the file is no longer stored on the network and this phone holds no copy");
    this.name = "AttachmentReleasedError";
  }
}

/** No copy here, and the row names no stored file or no key to open one. */
export class AttachmentNotFetchableError extends Error {
  constructor() {
    super("Could not access the file");
    this.name = "AttachmentNotFetchableError";
  }
}

/** What the "not ready" case tells a person: they tapped a moment too early. */
export const STORAGE_NOT_READY_ALERT = {
  title: "Just a moment",
  message: "Still connecting — tap to open again in a moment.",
} as const;

/**
 * How far a fetch is, as it goes:
 *  - `keys`: a download is needed; the file's key is being opened;
 *  - `download`: the bytes arrive, `percent` 0-100 (0 as it starts);
 *  - `done`: the downloaded file is kept.
 * A file this phone already holds reports nothing.
 */
export type AttachmentFetchStep =
  | { phase: "keys" }
  | { phase: "download"; percent: number }
  | { phase: "done" };

export interface FetchAttachmentFileInput {
  attachment: AttachmentMetadata;
  conversationId: string;
  userId: string;
  /**
   * `useStorageReadyGate().ready`: whether a download may be tried now. The chat's
   * video bubble never asked it (its download goes and fails or not on its own, and
   * a reconnect re-arms it): `"not_asked"`, so its behaviour stays as it was.
   */
  storageReady: boolean | "not_asked";
  onProgress: (step: AttachmentFetchStep) => void;
}

/**
 * The file this phone already holds for an attachment, by the lookups a bubble
 * makes: the sender's own original while it exists, then the cache index. Null:
 * this phone holds no copy. A lookup that fails throws.
 */
export async function heldAttachmentFile(attachment: AttachmentMetadata): Promise<string | null> {
  if (attachment.local_uri) {
    const info = await FileSystem.getInfoAsync(attachment.local_uri);
    if (info.exists) return attachment.local_uri;
  }
  if (attachment.encrypted_file_url) {
    return getCachedAttachmentUri(attachment);
  }
  return null;
}

/** The media path of the attachment's file, held or downloaded now; throws otherwise. */
export async function fetchAttachmentFile({
  attachment,
  conversationId,
  userId,
  storageReady,
  onProgress,
}: FetchAttachmentFileInput): Promise<string> {
  const held = await heldAttachmentFile(attachment);
  if (held) return held;

  if (!attachment.encrypted_file_url || !attachment.encryption_key) {
    throw new AttachmentNotFetchableError();
  }
  if (typeof attachment.unpinned_at === "number") throw new AttachmentReleasedError();
  if (storageReady === false) throw new StorageNotReadyError();

  onProgress({ phase: "keys" });
  // One resolver for both eras — see `attachmentKeys`.
  const keys = await resolveAttachmentKeys(attachment as any, conversationId, userId);
  if (!keys) throw new MediaKeyMissingError((attachment as any).key_version);

  onProgress({ phase: "download", percent: 0 });
  const path = await cacheAttachment(attachment, mediaPath =>
    downloadAttachmentInto(attachment, keys.fileKey, mediaPath, percent =>
      onProgress({ phase: "download", percent }),
    ),
  );
  onProgress({ phase: "done" });
  return path;
}
