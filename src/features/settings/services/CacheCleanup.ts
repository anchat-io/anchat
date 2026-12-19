/**
 * CacheCleanup
 * Handles cache cleanup operations based on user settings
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import persistentCache, { type CacheEntry } from "@/shared/persistentCache";
import {
  type StorageSettings,
  STORAGE_SETTINGS_KEY,
  DEFAULT_SETTINGS,
} from "../hooks/useStorageSettings";
import { logger } from "@/infrastructure/logger";
import { readSoleCopyKeys } from "@/shared/soleCopyGuard";

export interface CleanupResult {
  freedBytes: number;
  deletedItems: number;
  breakdown: {
    image: number;
    video: number;
    audio: number;
    document: number;
  };
  /**
   * Entries the cleanup would have deleted and did not, because the storage
   * network no longer holds a copy and the file on this device is the only one. Its own field: "nothing old enough" and "kept on purpose" are two
   * facts, and a screen that reports bytes freed must be able to say which.
   * `files` names them for a "Delete anyway"; they are never logged.
   */
  keptSoleCopies: { items: number; bytes: number; files: KeptFile[] };
}

type Breakdown = CleanupResult["breakdown"];

/** Sole copies a run kept, by cache key → the kept file: an entry kept twice is one entry. */
type KeptSoleCopies = Map<string, KeptFile>;

/**
 * One kept file: its cache key and the file the clear judged under it, so a
 * later "Delete anyway" deletes that file and no other. Never logged.
 */
export interface KeptFile {
  key: string;
  uri: string;
  bytes: number;
}

const emptyBreakdown = (): Breakdown => ({ image: 0, video: 0, audio: 0, document: 0 });

function resultOf(
  freedBytes: number,
  deletedItems: number,
  breakdown: Breakdown,
  kept: KeptSoleCopies,
): CleanupResult {
  let bytes = 0;
  for (const file of kept.values()) bytes += file.bytes;
  return {
    freedBytes,
    deletedItems,
    breakdown,
    keptSoleCopies: { items: kept.size, bytes, files: [...kept.values()] },
  };
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Delete `keys` from the cache except the sole copies, recording those in
 * `kept`. The one place a cleanup deletes: every path below goes through it, so
 * none can forget to ask. The sole copies are read once per call, and only when
 * there is something to delete — a pass that finds nothing old costs no read.
 */
async function deleteUnlessSoleCopy(
  entries: ReadonlyMap<string, CacheEntry>,
  keys: readonly string[],
  kept: KeptSoleCopies,
): Promise<CleanupResult> {
  const breakdown = emptyBreakdown();
  let freedBytes = 0;
  let deletedItems = 0;
  if (keys.length > 0) {
    const soleCopies = await readSoleCopyKeys();
    for (const key of keys) {
      const entry = entries.get(key);
      if (!entry) continue;
      if (soleCopies.has(key)) {
        kept.set(key, { key, uri: entry.uri, bytes: entry.fileSize });
        continue;
      }
      await persistentCache.delete(key);
      freedBytes += entry.fileSize;
      deletedItems++;
      breakdown[entry.type]++;
    }
  }
  return resultOf(freedBytes, deletedItems, breakdown, kept);
}

function logKeptSoleCopies(pass: string, result: CleanupResult): void {
  if (result.keptSoleCopies.items > 0) {
    logger.info("[CacheCleanup] kept files the network no longer holds", {
      pass,
      items: result.keptSoleCopies.items,
      bytes: result.keptSoleCopies.bytes,
    });
  }
}

async function retentionPass(
  settings: StorageSettings,
  kept: KeptSoleCopies,
): Promise<CleanupResult> {
  const allEntries = await persistentCache.getAll();
  const now = Date.now();
  const expired: string[] = [];

  for (const [key, entry] of allEntries.entries()) {
    const keepDays = getKeepDaysForEntry(entry, settings);
    if (keepDays === -1) continue; // Forever
    if (entry.timestamp < now - keepDays * MS_PER_DAY) expired.push(key);
  }

  const result = await deleteUnlessSoleCopy(allEntries, expired, kept);
  if (result.deletedItems > 0) {
    logger.info("[CacheCleanup] retention cleanup", {
      deletedItems: result.deletedItems,
      freedBytes: result.freedBytes,
    });
  }
  return result;
}

async function sizePass(maxBytes: number, kept: KeptSoleCopies): Promise<CleanupResult> {
  const unchanged = () => resultOf(0, 0, emptyBreakdown(), kept);
  if (maxBytes === -1 || maxBytes === Infinity) return unchanged();

  const totalSize = await persistentCache.getTotalSize();
  if (totalSize <= maxBytes) return unchanged();

  const allEntries = await persistentCache.getAll();
  const sorted = Array.from(allEntries.entries()).sort((a, b) => a[1].timestamp - b[1].timestamp);
  const soleCopies = await readSoleCopyKeys();

  let currentSize = totalSize;
  const targetSize = maxBytes * 0.8; // Prune to 80%
  let freedBytes = 0;
  let deletedItems = 0;
  const breakdown = emptyBreakdown();

  for (const [key, entry] of sorted) {
    if (currentSize <= targetSize) break;
    if (soleCopies.has(key)) {
      kept.set(key, { key, uri: entry.uri, bytes: entry.fileSize });
      continue;
    }
    await persistentCache.delete(key);
    currentSize -= entry.fileSize;
    freedBytes += entry.fileSize;
    deletedItems++;
    breakdown[entry.type]++;
  }

  if (deletedItems > 0) {
    logger.info("[CacheCleanup] size cleanup", { deletedItems, freedBytes });
  }
  return resultOf(freedBytes, deletedItems, breakdown, kept);
}

/**
 * Clear cache based on retention settings (time-based)
 */
export async function cleanupByRetention(settings: StorageSettings): Promise<CleanupResult> {
  const result = await retentionPass(settings, new Map());
  logKeptSoleCopies("retention", result);
  return result;
}

/**
 * Clear cache to stay under max size (LRU eviction)
 */
export async function cleanupBySize(maxBytes: number): Promise<CleanupResult> {
  const result = await sizePass(maxBytes, new Map());
  logKeptSoleCopies("size", result);
  return result;
}

/**
 * Clear cache for a specific conversation
 */
export async function clearConversation(conversationId: string): Promise<CleanupResult> {
  const entries = await persistentCache.getEntriesByConversation(conversationId);
  const result = await deleteUnlessSoleCopy(entries, [...entries.keys()], new Map());
  logKeptSoleCopies("clear-conversation", result);
  return result;
}

/**
 * Clear cache for a specific media type
 */
export async function clearMediaType(type: CacheEntry["type"]): Promise<CleanupResult> {
  const entries = await persistentCache.getEntriesByType(type);
  const result = await deleteUnlessSoleCopy(entries, [...entries.keys()], new Map());
  logKeptSoleCopies("clear-type", result);
  return result;
}

/**
 * Clear all cached media — except the files the network no longer holds, which
 * are not a cache any more: the index names them, the only copy is
 * the file. The user's explicit "clear" is a request for a cache to be emptied.
 */
export async function clearAll(): Promise<CleanupResult> {
  const entries = await persistentCache.getAll();
  const result = await deleteUnlessSoleCopy(entries, [...entries.keys()], new Map());

  // Also free the IN-MEMORY message caches (decrypted plaintext + warm window +
  // decrypted link previews). Clear-cache previously only dropped the file/disk
  // cache, so these JS-runtime singletons survived.
  // Dynamic import mirrors useSettingsFlow's logout path (avoids a static
  // services→hooks dependency).
  const { clearMessageCaches } = await import("@/presentation/hooks/useMessages");
  clearMessageCaches();

  logKeptSoleCopies("clear-all", result);
  return result;
}

/**
 * Delete the sole copies a clear kept (its keptSoleCopies.files), on the
 * person's own word after being told they can't be had again: the one path
 * that deletes a file the network no longer holds. Each only while its key
 * still names the file the clear judged (a key stored again since names
 * another); only from this device; nothing is sent anywhere and no message
 * changes.
 */
export async function deleteKeptSoleCopies(files: readonly KeptFile[]): Promise<CleanupResult> {
  const entries = await persistentCache.getAll();
  const breakdown = emptyBreakdown();
  let freedBytes = 0;
  let deletedItems = 0;
  for (const file of files) {
    const entry = entries.get(file.key);
    if (!entry || entry.uri !== file.uri) continue;
    await persistentCache.delete(file.key, file.uri);
    freedBytes += entry.fileSize;
    deletedItems++;
    breakdown[entry.type]++;
  }
  logger.info("[CacheCleanup] deleted kept files on request", {
    items: deletedItems,
    bytes: freedBytes,
  });
  return resultOf(freedBytes, deletedItems, breakdown, new Map());
}

/**
 * Run automatic cleanup based on settings
 */
export async function autoCleanup(settings: StorageSettings): Promise<CleanupResult> {
  const kept: KeptSoleCopies = new Map();
  // First, cleanup by retention
  const retentionResult = await retentionPass(settings, kept);

  // Then, cleanup by size
  const maxBytes = settings.maxStorageMB === -1 ? Infinity : settings.maxStorageMB * 1024 * 1024;
  const sizeResult = await sizePass(maxBytes, kept);

  const result = resultOf(
    retentionResult.freedBytes + sizeResult.freedBytes,
    retentionResult.deletedItems + sizeResult.deletedItems,
    {
      image: retentionResult.breakdown.image + sizeResult.breakdown.image,
      video: retentionResult.breakdown.video + sizeResult.breakdown.video,
      audio: retentionResult.breakdown.audio + sizeResult.breakdown.audio,
      document: retentionResult.breakdown.document + sizeResult.breakdown.document,
    },
    kept,
  );
  logKeptSoleCopies("auto", result);
  return result;
}

// Helper to get keep days based on conversation type
function getKeepDaysForEntry(entry: CacheEntry, settings: StorageSettings): number {
  switch (entry.conversationType) {
    case "DIRECT":
      return settings.keepMedia.privateChats;
    // Groups and rooms share one retention bucket. Rooms are persisted with
    // conversation_type "CHANNEL" (a group sub-conversation) — to the user
    // they're part of the group, so they follow the group setting.
    case "GROUP":
    case "CHANNEL":
      return settings.keepMedia.groups;
    default:
      // For unknown, use the most permissive setting
      return Math.max(settings.keepMedia.privateChats, settings.keepMedia.groups);
  }
}

/**
 * Boot-time auto-cleanup: loads the user's persisted storage settings and runs
 * autoCleanup (retention sweep + LRU-to-80%) so the configured limits are
 * enforced automatically, not only when the user taps "Smart Cleanup".
 *
 * Fire-and-forget from app boot (see useStorageAutoCleanup). Local-only — never
 * touches the network. Reads the SAME AsyncStorage key as useStorageSettings.
 */
export async function runStorageAutoCleanup(): Promise<CleanupResult | null> {
  let settings: StorageSettings = DEFAULT_SETTINGS;
  try {
    const stored = await AsyncStorage.getItem(STORAGE_SETTINGS_KEY);
    if (stored) {
      settings = { ...DEFAULT_SETTINGS, ...(JSON.parse(stored) as StorageSettings) };
    }
  } catch (err) {
    logger.warn("[CacheCleanup] failed to read storage settings; using defaults", {
      err: String(err),
    });
  }

  const result = await autoCleanup(settings);
  if (result.deletedItems > 0) {
    logger.info("[CacheCleanup] boot auto-cleanup freed cache", {
      freedBytes: result.freedBytes,
      deletedItems: result.deletedItems,
    });
  }
  return result;
}
