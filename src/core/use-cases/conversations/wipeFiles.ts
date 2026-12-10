/**
 * The files written for one attachment, named by the WRITERS' own path
 * functions (shared/mediaPaths, shared/attachmentCache) — so the erase of a
 * conversation deletes exactly what was written for it, and a writer that
 * changes its naming changes the erase with it.
 */

import type { AttachmentMetadata } from "@/services/AttachmentService";
import { attachmentCacheKey, decryptedAttachmentPathFor } from "@/shared/attachmentCache";
import { isContentId, toStorageCid } from "@/shared/cid";
import {
  documentThumbnailPath,
  fetchedAttachmentPath,
  isErasablePath,
  isInAppStorage,
  outgoingFilePathFor,
  outgoingThumbnailPathFor,
  owedOwnCopyPathsFor,
  receivedVoiceMemoPath,
  sentThumbnailPathFor,
  voiceMemoCacheKey,
  videoThumbnailPath,
} from "@/shared/mediaPaths";
import type { WipeAttachmentRow } from "./wipeConversation";

/**
 * The files of one attachment row, split by what owns them:
 *
 *   - `blob`: named by the content (CID) — the decrypted copy, the fetched
 *     blob, thumbnails, and the cache entries keyed by CID. Another
 *     conversation holding the same blob (a forward) holds these too.
 *   - `message`: this message's alone — a received voice memo (named by message
 *     id) and the copy this device sent or recorded.
 *
 * Only paths `isErasablePath` allows for `accountId` are returned: the rows
 * carry values a sender chose, and a path that would leave this account's
 * directory is not deleted, whatever the row says.
 */
export function filesOfAttachment(row: WipeAttachmentRow, accountId: string): AttachmentFiles {
  const meta: AttachmentMetadata = {
    message_id: row.message_id,
    attachment_type: row.attachment_type as AttachmentMetadata["attachment_type"],
    file_name: row.file_name ?? "",
    encrypted_file_url: row.encrypted_file_url ?? "",
    mime_type: row.mime_type ?? undefined,
    file_hash: row.file_hash ?? undefined,
  };
  const blobPaths = [decryptedAttachmentPathFor(meta)];
  const cacheKeys = [attachmentCacheKey(meta)];
  // The blob and thumbnail by CID, in both spellings: the row keeps
  // `ipfs://<cid>`, while the sender's own original is indexed by the bare CID
  // (AttachmentManager) — the index entry is what names that file, and
  // dropping it deletes it.
  for (const url of [row.encrypted_file_url, row.thumbnail_url]) {
    if (!url) continue;
    cacheKeys.push(url, toStorageCid(url));
  }
  if (row.encrypted_file_url && row.file_name) {
    blobPaths.push(fetchedAttachmentPath(toStorageCid(row.encrypted_file_url), row.file_name));
  }
  if (row.thumbnail_url) blobPaths.push(videoThumbnailPath(row.thumbnail_url));
  // A document's rendered thumbnail — named for every row with a CID, not by
  // attachment type: the bubble shown for a row is chosen by the message's
  // content type too, and documents are stored as FILE, so the row's own type
  // does not say whether one was rendered. A delete of one never made is free.
  if (row.encrypted_file_url) {
    blobPaths.push(documentThumbnailPath(row.encrypted_file_url));
  }

  const messagePaths: string[] = [];
  const messageKeys: string[] = [];
  // Voice memos decrypt to their own name, indexed by message id — named for
  // every row: the memo player is chosen by the message's content type, and a
  // received row with no type is stored as FILE. A delete of one never made is
  // free; a late write asking whether it is named must not be told no.
  messagePaths.push(receivedVoiceMemoPath(row.message_id));
  messageKeys.push(voiceMemoCacheKey(row.message_id));
  // What this device sent or recorded: its own copy. A photo-library asset the
  // user picked is the user's, not ours to delete — the path check refuses it.
  if (row.client_local_path) messagePaths.push(row.client_local_path);
  // The sealed file a queued upload still holds, named from the id
  // alone — the same function the writer and the upload use. Named for every
  // row that has an id: a delete of one never made is free.
  if (row.attachment_id) {
    messagePaths.push(
      outgoingFilePathFor(accountId, row.attachment_id),
      outgoingThumbnailPathFor(accountId, row.attachment_id),
      // The sender's own thumbnail of a video.
      sentThumbnailPathFor(accountId, row.attachment_id),
      // An own copy still owed (the vault was closed at the send): its sealed source, its
      // record and a video's sealed thumbnail go with the message, not at the leftover sweep.
      ...owedOwnCopyPathsFor(accountId, row.attachment_id),
    );
  }

  const erasable = (path: string) => isErasablePath(path, accountId);
  return {
    // Only keys shaped like a content address: the index's keyspace also
    // holds link previews (`linkpreview:`) and voice memos (`audio:`), and a
    // row's fields are the sender's to fill — a key of another shape names
    // nothing this row wrote.
    blob: {
      paths: blobPaths.filter(erasable),
      cacheKeys: cacheKeys.filter(k => isContentId(k) || k === fallbackKey(row)),
    },
    message: { paths: messagePaths.filter(erasable), cacheKeys: messageKeys },
    // In this app's storage yet refused: a name that would not reach exactly
    // its file, or another account's. A photo-library asset the user picked
    // is not in it, and is not counted — leaving it is not a refusal.
    refused: [...blobPaths, ...messagePaths].filter(p => isInAppStorage(p) && !erasable(p)).length,
  };
}

/**
 * Whether any of these rows names `path` — the question a late writer asks
 * after its download lands (`keepOnlyIfStillNamed`), answered with the erase's
 * own naming so the two never disagree.
 */
export function rowsNamePath(
  rows: readonly WipeAttachmentRow[],
  accountId: string,
  path: string,
): boolean {
  return rows.some(row => {
    const files = filesOfAttachment(row, accountId);
    return [...files.blob.paths, ...files.message.paths].includes(path);
  });
}

export interface AttachmentFiles {
  blob: { paths: string[]; cacheKeys: string[] };
  message: { paths: string[]; cacheKeys: string[] };
  /** Paths the row named that may not be erased. */
  refused: number;
}

/**
 * The key `attachmentCacheKey` falls back to for a row with neither a CID nor
 * a hash (`<message_id>-<file_name>`) — accepted only when the message id is
 * shaped like an id, so the key cannot begin like another namespace's
 * (`linkpreview:`, `audio:`).
 */
function fallbackKey(row: WipeAttachmentRow): string | null {
  if (row.encrypted_file_url || row.file_hash) return null;
  if (!/^[A-Za-z0-9-]+$/.test(row.message_id)) return null;
  return `${row.message_id}-${row.file_name ?? ""}`;
}

/** The cache index as the erase uses it. */
interface CacheIndex {
  get(key: string): Promise<{ uri: string } | null>;
  /** Delete the entry — only if it still names `expectedUri`. */
  delete(key: string, expectedUri: string): Promise<void>;
}

/**
 * Drop cache-index entries for an erase — only an entry whose file is one this
 * account's erase may delete (`isErasablePath`). Dropping an entry deletes its
 * file, and the keys come from rows a sender filled: a CID pointed at a group's
 * public avatar, cached outside the account's directory, would otherwise take
 * that file with it. An entry refused is left and counted.
 *
 * `stillOurs` runs before every key and throws when the account changed under
 * the erase — the next account's stack binds the index to itself.
 */
export async function forgetOwnCacheEntries(
  cache: CacheIndex,
  keys: readonly string[],
  accountId: string,
  stillOurs: () => void,
): Promise<{ dropped: number; kept: number }> {
  let dropped = 0;
  let kept = 0;
  for (const key of keys) {
    stillOurs();
    const entry = await cache.get(key);
    if (!entry) continue;
    if (!isErasablePath(entry.uri, accountId)) {
      kept += 1;
      continue;
    }
    stillOurs();
    await cache.delete(key, entry.uri);
    dropped += 1;
  }
  return { dropped, kept };
}
