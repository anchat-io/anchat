/**
 * Avatar Cache Utility
 * Persistent caching for user profile pictures (avatars)
 * Saves downloaded avatars to disk and tracks them in the phone store
 */

import * as FileSystem from "expo-file-system/legacy";
import { toHex } from "@/data/crypto/utils/encoding";
import persistentCache from "./persistentCache";
import {
  assertMediaAccountStill,
  avatarsDirFor,
  ensureDir,
  requireMediaAccount,
} from "./mediaPaths";
import { writeSealedMediaBase64 } from "./plainMedia";
import { sha256 } from "@/data/crypto/core";

// Maximum cache size for avatars (in bytes) - 50MB
const MAX_AVATAR_CACHE_SIZE = 50 * 1024 * 1024;

/**
 * Generate cache key from avatar URL
 */
function getCacheKey(url: string): string {
  // Use URL as cache key (normalized)
  return url.trim();
}

/**
 * Generate filename for cached avatar
 */
function getCacheFilename(url: string): string {
  // A digest of the WHOLE key: a 32-bit hash let two keys share one file, so
  // forgetting one avatar deleted another's.
  const hash = toHex(sha256(new TextEncoder().encode(url)));

  // Extract extension from URL or default to jpg
  let extension = "jpg";
  try {
    const urlPath = url.split("?")[0]; // Remove query params
    const match = urlPath.match(/\.(jpg|jpeg|png|gif|webp)$/i);
    if (match) {
      extension = match[1].toLowerCase();
    }
  } catch {
    // Use default extension
  }

  return `avatar-${hash}.${extension}`;
}

/**
 * Get cached avatar URI, or null if not cached
 */
export async function getCachedAvatarUri(url: string): Promise<string | null> {
  if (!url) return null;

  const cacheKey = getCacheKey(url);
  const cacheEntry = await persistentCache.get(cacheKey);

  if (!cacheEntry) {
    return null;
  }

  // Verify file still exists
  try {
    const fileInfo = await FileSystem.getInfoAsync(cacheEntry.uri);
    if (!fileInfo.exists) {
      await persistentCache.delete(cacheKey);
      return null;
    }
    return cacheEntry.uri;
  } catch (err) {
    console.warn("[avatarCache] Error checking cached file:", err);
    await persistentCache.delete(cacheKey);
    return null;
  }
}

/**
 * Cache avatar from data URI (base64)
 * Returns the local file URI
 */
export async function cacheAvatarFromDataUri(url: string, dataUri: string): Promise<string> {
  const cacheKey = getCacheKey(url);

  // Extract base64 data from data URI
  const base64Match = dataUri.match(/^data:([^;]+);base64,(.+)$/);
  if (!base64Match) {
    throw new Error("Invalid data URI format");
  }

  const base64Data = base64Match[2];

  // The account this download is for. Everything below is awaited, and a
  // download that settles after an account switch must not write A's picture
  // into B's directory or B's index: it is refused before each write.
  const account = requireMediaAccount();

  // Prune cache if needed before adding new entry
  await persistentCache.prune(MAX_AVATAR_CACHE_SIZE, "avatars");

  // Under the account's directory (mediaPaths): it goes with the account, and an
  // erase that owes it finds it there.
  const cacheDir = avatarsDirFor(account);
  await ensureDir(cacheDir);

  // Generate filename
  const filename = getCacheFilename(url);
  const localPath = `${cacheDir}${filename}`;

  // Write the picture as an envelope under the account's media key; UserAvatar / AvatarViewer show it through the gate.
  assertMediaAccountStill(account);
  const sealedLength = await writeSealedMediaBase64(localPath, base64Data);

  // Verify file was written correctly
  const fileInfo = await FileSystem.getInfoAsync(localPath);
  if (!fileInfo.exists || !("size" in fileInfo) || fileInfo.size !== sealedLength) {
    throw new Error("File was not created");
  }

  const fileSize = fileInfo.size || 0;

  // Compute file hash for integrity
  let fileHash: string | undefined;
  try {
    fileHash = toHex(sha256(new TextEncoder().encode(base64Data)));
  } catch (err) {
    console.warn("[avatarCache] Failed to compute hash:", err);
  }

  // Cache the URI with metadata (persists to the phone store)
  assertMediaAccountStill(account);
  await persistentCache.set(cacheKey, {
    uri: localPath,
    timestamp: Date.now(),
    fileSize,
    fileHash,
    cid: url, // Store original URL as CID for tracking
    type: "image",
  });

  return localPath;
}

/**
 * The cache key an own, raw-key avatar is looked up under: `userAvatarCacheKey`
 * (UserAvatar's and the avatar viewer's reads) and the picker mirror's key. One
 * spelling; `tests/specs/own-avatar-upload.test.ts` holds the three equal.
 */
export function ownAvatarCacheKey(userId: string, cid: string): string {
  return `user_avatar_${userId}_${cid}`;
}

/**
 * Index the phone's own copy of an avatar it uploaded under the avatar's content
 * id, so UserAvatar and the picker mirror find the file the tap
 * already sealed instead of downloading the picture back. The copy is the
 * envelope `cacheAvatarFromDataUri` would write (sealed under the account's
 * media key). The file is not there: THROWS, and the caller says it — the index
 * is only a shortcut, and a download finds the picture by its content id.
 */
export async function rememberOwnAvatarCopy(input: {
  userId: string;
  cid: string;
  localPath: string;
}): Promise<void> {
  const info = await FileSystem.getInfoAsync(input.localPath);
  if (!info.exists || !("size" in info)) {
    throw new Error(`[avatarCache] the own avatar copy ${input.localPath} is not on this phone`);
  }
  const key = getCacheKey(ownAvatarCacheKey(input.userId, input.cid));
  await persistentCache.set(key, {
    uri: input.localPath,
    timestamp: Date.now(),
    fileSize: info.size ?? 0,
    cid: key,
    type: "image",
  });
}

/**
 * Clear cached avatar for a specific URL
 */
export async function clearCachedAvatar(url: string): Promise<void> {
  if (!url) return;

  const cacheKey = getCacheKey(url);
  await persistentCache.delete(cacheKey);
}

/**
 * Clear all cached avatars
 */
export async function clearAllCachedAvatars(): Promise<void> {
  // Get all cache entries
  const allEntries = await persistentCache.getAll();

  // Delete only avatar entries (type === 'image' and cid starts with http or ipfs)
  for (const [key, entry] of allEntries.entries()) {
    if (
      entry.type === "image" &&
      (entry.cid.startsWith("http") || entry.cid.startsWith("ipfs://"))
    ) {
      await persistentCache.delete(key);
    }
  }
}
