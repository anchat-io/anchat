/**
 * Attachment Cache Utility
 * Caches decrypted image/video attachments locally to avoid re-downloading
 * Uses PersistentCacheManager for cache persistence across app restarts
 */

import * as FileSystem from "expo-file-system/legacy";
import { toHex } from "@/data/crypto/utils/encoding";
import type { SealedFileInfo } from "@/data/crypto/core/files";
import { logger } from "@/infrastructure/logger";
import type { AttachmentMetadata } from "@/services/AttachmentService";
import persistentCache from "./persistentCache";
import {
  assertMediaAccountStill,
  decryptedAttachmentPath,
  ensureDir,
  mediaRootFor,
  requireMediaAccount,
} from "./mediaPaths";
import { sealedSizeOf } from "./plainMedia";
import { sha256 } from "@/data/crypto/core";

/**
 * The bound of the index's media pool (`persistentCache.prune`): attachments and
 * voice memos together, one bound for the one pool.
 */
export const MEDIA_CACHE_MAX_BYTES = 100 * 1024 * 1024;

/**
 * Whether a row on this device still names `path` — the attachment's own row,
 * or another that names the same file (a forward). Asked after a write: a
 * download outlives its row when a purge or an erase lands meanwhile, and the
 * file it then writes is named by nothing, so nothing would ever delete it
 * (seen on a phone). The database is not this module's: the composition
 * root registers the question.
 */
type StillNamed = (attachment: AttachmentMetadata, path: string) => Promise<boolean>;
let stillNamed: StillNamed | null = null;

export function setAttachmentStillNamed(fn: StillNamed | null): void {
  stillNamed = fn;
}

/**
 * For every writer of a file decrypted from a peer's attachment (the full file,
 * a thumbnail, a voice memo), after the write and its index entry: delete both
 * and throw when no row names the file any more. No one to ask (shut down, or
 * not yet up) is not a yes.
 */
export async function keepOnlyIfStillNamed(
  attachment: AttachmentMetadata,
  path: string,
  cacheKey?: string,
): Promise<void> {
  const check = stillNamed;
  const named = check ? await check(attachment, path) : null;
  if (named === true) return;
  await FileSystem.deleteAsync(path, { idempotent: true });
  if (cacheKey !== undefined) await persistentCache.delete(cacheKey, path);
  if (named === null) throw new Error("[attachmentCache] no row check registered");
  throw new AttachmentGoneError();
}

/**
 * The file's row went while it downloaded (a purge, an erase). Its own type: a
 * caller logging a failure must not log the ids of what was erased.
 */
export class AttachmentGoneError extends Error {
  constructor() {
    super("Attachment no longer exists on this device");
    this.name = "AttachmentGoneError";
  }
}

/**
 * Generate cache key from attachment metadata
 * Uses CID (encrypted_file_url) as primary key, falls back to file_hash if available
 */
function getCacheKey(attachment: AttachmentMetadata): string {
  // Use CID as primary key (most reliable)
  if (attachment.encrypted_file_url) {
    return attachment.encrypted_file_url;
  }
  // Fallback to file_hash if CID not available
  if (attachment.file_hash) {
    return attachment.file_hash;
  }
  // Last resort: use message_id + file_name (less reliable)
  return `${attachment.message_id}-${attachment.file_name}`;
}

/**
 * Generate filename for cached attachment
 */
/**
 * Where a decrypted attachment is (or would be) stored — the writer's path, so
 * the erase of a conversation deletes exactly what was written.
 */
export function decryptedAttachmentPathFor(attachment: AttachmentMetadata): string {
  return decryptedAttachmentPath(getCacheFilename(attachment));
}

/** The cache-index key of an attachment, for the same erase. */
export function attachmentCacheKey(attachment: AttachmentMetadata): string {
  return getCacheKey(attachment);
}

function getCacheFilename(attachment: AttachmentMetadata): string {
  const cacheKey = getCacheKey(attachment);
  // The file name is the sender's: its extension is kept to letters and digits,
  // so a `#`, `?` or `/` in it cannot make the name one an erase must refuse.
  const extension = (
    attachment.file_name?.split(".").pop() ||
    attachment.mime_type?.split("/")[1] ||
    "bin"
  ).replace(/[^a-zA-Z0-9]/g, "_");

  // Named by a digest of the WHOLE key. A prefix of it (the first 16
  // characters — nine of a CID, after `ipfs://`) let a CID crafted in one
  // conversation name another conversation's decrypted file: overwriting it
  // with other content, or keeping it alive past its own conversation's erase.
  const digest = toHex(sha256(new TextEncoder().encode(cacheKey)));
  return `attachment-${digest}.${extension}`;
}

/**
 * Get cached local URI for attachment, or null if not cached
 */
export async function getCachedAttachmentUri(
  attachment: AttachmentMetadata,
): Promise<string | null> {
  const cacheKey = getCacheKey(attachment);
  const cacheEntry = await persistentCache.get(cacheKey);

  if (!cacheEntry) {
    return null;
  }

  // Verify file size matches expected (only if both sizes are known)
  // Skip validation if file_size is null/undefined to avoid invalidating valid cache.
  // The entry holds the size ON DISK — a sealed file (`sealedSizeOf`) — while the attachment names the plaintext's.
  const expectedOnDisk = attachment.file_size ? sealedSizeOf(attachment.file_size) : null;
  if (expectedOnDisk && cacheEntry.fileSize && cacheEntry.fileSize !== expectedOnDisk) {
    console.warn("[attachmentCache] Cache size mismatch, removing stale entry:", {
      cached: cacheEntry.fileSize,
      expected: expectedOnDisk,
    });
    await persistentCache.delete(cacheKey);
    return null;
  }

  return cacheEntry.uri;
}

/**
 * Keep an attachment on this device: `writeSealed` writes it at the path this
 * module names for it — sealed under the account's media key, file to file
 * (`downloadAttachmentInto`) — and the file is indexed under the
 * attachment's cache key. Returns the local URI.
 *
 * The plaintext is never in memory here: the writer reports its size and its
 * SHA-256, computed by the core as it streamed through.
 */
export async function cacheAttachment(
  attachment: AttachmentMetadata,
  writeSealed: (localPath: string) => Promise<SealedFileInfo>,
  options?: {
    conversationId?: string;
    conversationType?: "DIRECT" | "GROUP" | "CHANNEL";
  },
): Promise<string> {
  const cacheKey = getCacheKey(attachment);
  // The account this download is for: the path below is resolved after awaits.
  const account = requireMediaAccount();

  // Prune cache if needed before adding new entry
  await persistentCache.prune(MEDIA_CACHE_MAX_BYTES, "media");

  // Under the open account's directory (mediaPaths). At rest it is sealed under
  // the account's media key: the plaintext is only ever put on
  // disk by the gate, for as long as it is shown.
  await ensureDir(mediaRootFor(account));
  assertMediaAccountStill(account);
  const localPath = decryptedAttachmentPathFor(attachment);
  const kept = await writeSealed(localPath);

  // The row's size and the file's are two facts: a sender's metadata that
  // disagrees with what it sent is said, and the file is what it is.
  if (attachment.file_size != null && kept.plainBytes !== attachment.file_size) {
    logger.warn("attachment.cache_size_differs", {
      declared: attachment.file_size,
      actual: kept.plainBytes,
    });
  }

  const fileInfo = await FileSystem.getInfoAsync(localPath);
  if (!fileInfo.exists || !("size" in fileInfo)) {
    throw new Error("File was not created");
  }
  const actualFileSize = fileInfo.size || 0;
  if (actualFileSize !== kept.sealedBytes) {
    throw new Error(
      `File write size mismatch: expected ${kept.sealedBytes}, got ${actualFileSize}`,
    );
  }

  // Determine attachment type
  const attachmentType: "image" | "video" | "audio" | "document" =
    attachment.attachment_type === "IMAGE"
      ? "image"
      : attachment.attachment_type === "VIDEO"
        ? "video"
        : attachment.attachment_type === "AUDIO"
          ? "audio"
          : "document";

  // Cache the URI with metadata (persists to the phone store). The hash is the
  // plaintext's SHA-256, the one the sender computed for `file_hash`.
  assertMediaAccountStill(account);
  await persistentCache.set(cacheKey, {
    uri: localPath,
    timestamp: Date.now(),
    fileSize: actualFileSize,
    fileHash: kept.plainSha256,
    cid: attachment.encrypted_file_url,
    type: attachmentType,
    conversationId: options?.conversationId,
    conversationType: options?.conversationType,
  });

  // After the index entry, so whichever runs last — this check or an erase —
  // finds both the file and its entry, and removes both.
  await keepOnlyIfStillNamed(attachment, localPath, cacheKey);

  return localPath;
}

/**
 * Clear cache entry for a specific attachment
 */
export async function clearCachedAttachment(attachment: AttachmentMetadata): Promise<void> {
  const cacheKey = getCacheKey(attachment);
  await persistentCache.delete(cacheKey);
}
