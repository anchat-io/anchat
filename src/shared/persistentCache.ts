/**
 * Persistent Cache Manager
 * Manages in-memory cache with phone-store persistence
 * Used for caching decrypted attachments (images, videos, audio)
 */

import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { Buffer } from "buffer";
import * as FileSystem from "expo-file-system/legacy";
import { readSoleCopyKeys } from "./soleCopyGuard";
import { indexedFileOrMiss } from "./foreignAccountPath";
import { isAvatarFilePath, isIndexableFor, isLibraryMediaPath } from "./mediaPaths";
import { openAccountBytes, PlainMediaError, sealAccountBytes } from "./plainMedia";
import { logger } from "@/infrastructure/logger";

// PER-ACCOUNT cache index (bug: storage was device-global while the DB is
// per-account at profiles/{accountId}/ — the per-account isolation). The attachment
// media cache index is now keyed by accountId so StorageScreen reflects the
// CURRENT account's usage only, switching accounts isolates, and forgetting one
// account cannot wipe another's cache. `setAccount()` is called from
// CompositionRoot.createLocalFirstInfra (the same per-account boundary as the DB).
const CACHE_KEY_PREFIX = "@anchat:attachment_cache";
const LEGACY_GLOBAL_KEY = "@anchat:attachment_cache"; // pre-isolation merged index
const cacheKeyForAccount = (accountId: string | null): string =>
  accountId ? `${CACHE_KEY_PREFIX}:${accountId}` : `${CACHE_KEY_PREFIX}:_unscoped`;
const CACHE_VERSION = 1;

/**
 * An account's index is stored SEALED under its media key: it
 * names every attachment the account cached — its content id, kind, size, time,
 * and the conversation it came from — and the phone store's key is the phone's,
 * not the account's: sealed under the account's own key, the index reads only
 * while that key exists, and goes with the account's erase. A stored value with this prefix is the
 * sealed index; one that starts with `{` was written before and is read once,
 * then written back sealed. The index of no account (`_unscoped`, library media
 * only) has no key to be sealed under: it keeps no conversation.
 */
const SEALED_PREFIX = "sealed1:";

/** The stored form of an index: sealed for an account, plain (without conversations) for none. */
function encodeIndex(accountId: string | null, data: CacheData): string {
  if (accountId === null) {
    const entries: Record<string, CacheEntry> = {};
    for (const [key, entry] of Object.entries(data.entries)) {
      const { conversationId: _c, conversationType: _t, ...rest } = entry;
      entries[key] = rest;
    }
    return JSON.stringify({ version: data.version, entries });
  }
  const sealed = sealAccountBytes(accountId, new TextEncoder().encode(JSON.stringify(data)));
  return `${SEALED_PREFIX}${Buffer.from(sealed).toString("base64")}`;
}

/** The index a stored value holds, and whether it was stored in the clear (to be sealed now). */
function decodeIndex(
  accountId: string | null,
  stored: string,
): { data: CacheData; clear: boolean } {
  if (!stored.startsWith(SEALED_PREFIX))
    return { data: JSON.parse(stored), clear: accountId !== null };
  if (accountId === null) throw new Error("[PersistentCache] a sealed index with no account");
  const bytes = openAccountBytes(
    accountId,
    new Uint8Array(Buffer.from(stored.slice(SEALED_PREFIX.length), "base64")),
  );
  return { data: JSON.parse(new TextDecoder().decode(bytes)), clear: false };
}

/** The parts of the index bounded apart (`prune`): an account's avatars, and every other file. */
export type CachePool = "avatars" | "media";

export interface CacheEntry {
  uri: string;
  timestamp: number;
  fileSize: number;
  fileHash?: string;
  cid: string;
  type: "image" | "video" | "audio" | "document";
  conversationId?: string;
  conversationType?: "DIRECT" | "GROUP" | "CHANNEL";
}

interface CacheData {
  version: number;
  entries: Record<string, CacheEntry>;
}

/** A file the cache deleted: its index key and the path that no longer holds a file. */
export type CacheRemoval = { key: string; uri: string };

class PersistentCacheManager {
  private readonly removalListeners = new Set<(removed: CacheRemoval) => void>();
  private cache: Map<string, CacheEntry> = new Map();
  private initialized = false;
  private initializing: Promise<void> | null = null;
  /**
   * Counts the binds. An init is current only while the count is the one it
   * started under: comparing the account key would take an A to B to A switch
   * inside one init window for no switch at all, and the old init would then
   * overwrite the new A's map.
   */
  private bindToken = 0;
  private accountId: string | null = null;

  /**
   * Hear every file this cache deletes (an entry forgotten, evicted, cleared). A holder of the
   * PATH in memory (the avatar session map) must drop it when the file goes: a path the index
   * deleted and a map still hands out is a file that "does not exist" when it is opened
   * (`media.plain_open_failed`). Returns the disposer.
   */
  onRemoved(listener: (removed: CacheRemoval) => void): () => void {
    this.removalListeners.add(listener);
    return () => {
      this.removalListeners.delete(listener);
    };
  }

  private announceRemoved(key: string, uri: string): void {
    for (const listener of this.removalListeners) listener({ key, uri });
  }

  /** Phone-store key for the CURRENT account's cache index. */
  private storageKey(): string {
    return cacheKeyForAccount(this.accountId);
  }

  /**
   * Bind the cache to an account (called at the per-account infra boundary in
   * CompositionRoot, the same place the per-account SQLite DB is opened). On a
   * real account change, the in-memory index is dropped and re-loaded from the
   * new account's key on next access — so StorageScreen / StorageAnalytics only
   * ever see the current account's cached media. Idempotent for the same id.
   *
   * THE SWAP IS SYNCHRONOUS: everything up to the first `await` runs
   * in the caller's turn, so the index is the new account's the moment this is
   * called, beside `setMediaAccount`. It used to flush the outgoing index first
   * and swap after, and a reader running in that gap was answered from the
   * outgoing account's index. The returned promise is only the flush of the
   * outgoing index, written under ITS key from a snapshot taken before the swap.
   */
  setAccount(accountId: string | null): Promise<void> {
    if (accountId === this.accountId) return Promise.resolve();
    // Sealed NOW, while the outgoing account's media key is the one held.
    let outgoing: { key: string; json: string } | null = null;
    if (this.initialized) {
      try {
        outgoing = this.snapshotForPersist();
      } catch (err) {
        // Every `set` and `delete` persisted already: what is lost is at most the
        // last change's write, and the files it named are still on disk.
        logger.warn("media.cache_index_unsealed_on_switch", { error: String(err) });
      }
    }
    this.accountId = accountId;
    this.bindToken++;
    this.cache.clear();
    this.initialized = false;
    this.initializing = null;
    return outgoing ? this.writeSnapshot(outgoing) : Promise.resolve();
  }

  /**
   * Initialize cache by loading from the phone store
   */
  async initialize(): Promise<void> {
    if (this.initialized) return;
    if (this.initializing) return this.initializing;

    const init = this._doInitialize();
    this.initializing = init;
    try {
      await init;
    } finally {
      // By identity: an init that resumes after `setAccount` swapped the account
      // must not clear the pending init of the account now bound.
      if (this.initializing === init) this.initializing = null;
    }
  }

  /** The storage key now, once the index is loaded for it; throws if the account moved meanwhile. */
  private async ready(): Promise<string> {
    const key = this.storageKey();
    await this.initialize();
    this.assertStillKey(key);
    return key;
  }

  /**
   * A write that outlives an `await` is for the account that began it. If the
   * index was bound to another account meanwhile the in-memory map is that
   * account's, and writing or persisting it would put one account's state under
   * the other's key.
   */
  private assertStillKey(key: string): void {
    if (this.storageKey() !== key) {
      throw new Error("[PersistentCache] the account changed during the operation");
    }
  }

  /** Whether the index of `account` may name `uri` (never another account's file). */
  private static mayIndex(account: string | null, uri: string): boolean {
    return account === null ? isLibraryMediaPath(uri) : isIndexableFor(account, uri);
  }

  private async _doInitialize(): Promise<void> {
    // Capture the account this init is FOR. The entries are read into a LOCAL map
    // and assigned only if the account is still the same: this resumes across
    // awaits, and a write into `this.cache` after `setAccount` swapped it would
    // fill (or, on the version/error branches, clear) the next account's index
    // and persist a truncated one over its key.
    const initKey = this.storageKey();
    const initAccount = this.accountId;
    const token = this.bindToken;
    const stale = () => this.bindToken !== token;
    const settle = (entries: Map<string, CacheEntry>): boolean => {
      if (stale()) return false;
      this.cache = entries;
      this.initialized = true;
      return true;
    };
    try {
      // One-time cleanup: the pre-isolation merged index lived at the bare
      // LEGACY_GLOBAL_KEY. Now that the index is per-account it would otherwise
      // sit orphaned in the phone store forever (and mis-attribute another account's
      // cached media). Drop it on first per-account init — the OS-managed
      // cacheDirectory files re-cache on demand. Guard against the unscoped
      // bucket whose key equals the legacy key prefix is impossible (suffix ":").
      if (initAccount) {
        phoneStorage.removeItem(LEGACY_GLOBAL_KEY).catch(() => {});
      }

      const stored = await phoneStorage.getItem(initKey);
      if (stale()) return; // account switched mid-load — abort, don't poison
      if (!stored) {
        console.log("[PersistentCache] No cached data found, starting fresh");
        settle(new Map());
        return;
      }

      const decoded = decodeIndex(initAccount, stored);
      const data = decoded.data;

      if (data.version !== CACHE_VERSION) {
        console.log("[PersistentCache] Cache version mismatch, clearing cache");
        await phoneStorage.removeItem(initKey);
        settle(new Map());
        return;
      }

      const { loaded, removedCount } = await this.loadEntries(data, initAccount);

      // Account switched while we were loading — discard; the bound account's
      // own init runs on its next access.
      if (!settle(loaded)) return;

      // If we removed any entries, persist the updated cache — and an index
      // stored in the clear is written back sealed, once.
      if (removedCount > 0 || decoded.clear) {
        await this._persist();
        if (decoded.clear) logger.info("media.cache_index_sealed", { entries: loaded.size });
      }
    } catch (err) {
      // The index is there and cannot be opened now (the account's media key is
      // not held yet, or another's is): NOT an empty index. Nothing is settled, so
      // nothing is written over it; the next access tries again.
      if (err instanceof PlainMediaError && err.code === "media.key_unavailable") {
        logger.warn("media.cache_index_key_unavailable", {});
        throw err;
      }
      // The device is locked: the index opens after the unlock.
      // Not empty, and never written over.
      if (err instanceof PlainMediaError && err.code === "media.locked") {
        logger.info("media.cache_index_locked", {});
        throw err;
      }
      console.error("[PersistentCache] Error initializing cache:", err);
      // Start with empty cache on error
      settle(new Map());
    }
  }

  /**
   * The entries of a stored index whose files are still there. An entry naming
   * a file outside the account's directory is dropped from the index and its file
   * left alone: it is not this account's to delete.
   */
  private async loadEntries(
    data: CacheData,
    account: string | null,
  ): Promise<{ loaded: Map<string, CacheEntry>; removedCount: number }> {
    const loaded = new Map<string, CacheEntry>();
    let removedCount = 0;
    for (const [key, entry] of Object.entries(data.entries)) {
      if (!PersistentCacheManager.mayIndex(account, entry.uri)) {
        removedCount++;
        continue;
      }
      try {
        const fileInfo = await FileSystem.getInfoAsync(entry.uri);
        if (fileInfo.exists && "size" in fileInfo && fileInfo.size === entry.fileSize) {
          loaded.set(key, entry);
        } else {
          // File doesn't exist or size mismatch - skip it
          removedCount++;
          try {
            await FileSystem.deleteAsync(entry.uri, { idempotent: true });
          } catch {
            // Ignore deletion errors
          }
        }
      } catch (err) {
        console.warn(`[PersistentCache] Error checking cache entry ${key}:`, err);
        removedCount++;
      }
    }
    console.log(
      `[PersistentCache] Loaded ${loaded.size} cached files, removed ${removedCount} stale entries`,
    );
    return { loaded, removedCount };
  }

  /**
   * Persist cache to the phone store
   */
  private async _persist(): Promise<void> {
    let snapshot: { key: string; json: string };
    try {
      snapshot = this.snapshotForPersist();
    } catch (err) {
      // Not sealed (the key is not held): nothing is written, the index stored
      // stays as it was — never written in the clear instead. With the phone
      // locked that is the designed state: the next write after the unlock
      // carries the whole index.
      if (err instanceof PlainMediaError && err.code === "media.locked") {
        logger.info("media.cache_index_held_until_unlock", {});
        return;
      }
      logger.error("media.cache_index_not_sealed", err, {});
      return;
    }
    await this.writeSnapshot(snapshot);
  }

  /** The index as it stands, in its stored form, with the storage key it belongs to. */
  private snapshotForPersist(): { key: string; json: string } {
    const data: CacheData = {
      version: CACHE_VERSION,
      entries: Object.fromEntries(this.cache.entries()),
    };
    return { key: this.storageKey(), json: encodeIndex(this.accountId, data) };
  }

  private async writeSnapshot(snapshot: { key: string; json: string }): Promise<void> {
    try {
      await phoneStorage.setItem(snapshot.key, snapshot.json);
    } catch (err) {
      console.error("[PersistentCache] Error persisting cache:", err);
    }
  }

  /**
   * The entry for a key as indexed — no file check, nothing removed. For a
   * caller that decides what to delete (the conversation erase) and must not
   * have `get`'s own repair delete a file it has not judged.
   */
  async peek(key: string): Promise<CacheEntry | null> {
    await this.initialize();
    return this.cache.get(key) ?? null;
  }

  /**
   * Get cache entry by key
   */
  async get(key: string): Promise<CacheEntry | null> {
    // The account this read is FOR, taken before the first await: a read that
    // outlives a switch answers nothing (A's path is never returned to B) and
    // deletes nothing of B's.
    const opKey = this.storageKey();
    await this.initialize();
    if (this.storageKey() !== opKey) return null;

    const entry = this.cache.get(key);
    if (!entry) return null;

    // THE ONE PLACE a cached path is handed out (attachments, voice memos,
    // documents, avatars, link previews all read through `get`): never a file of
    // another account. The index only holds the bound account's files
    // (`set` and the load enforce it); this holds even when the media account is
    // not the one the index is bound to.
    if (!indexedFileOrMiss("persistentCache", entry.uri)) return null;

    // Verify file still exists
    try {
      const fileInfo = await FileSystem.getInfoAsync(entry.uri);
      if (this.storageKey() !== opKey) return null;
      if (!fileInfo.exists) {
        // File was deleted, remove from cache — the entry judged, in the index
        // judged, if it is still that one.
        await this.deleteFor(opKey, key, entry.uri);
        return null;
      }
      return entry;
    } catch (err) {
      console.warn(`[PersistentCache] Error checking file for key ${key}:`, err);
      if (this.storageKey() !== opKey) return null;
      await this.deleteFor(opKey, key, entry.uri);
      return null;
    }
  }

  /**
   * Set cache entry
   */
  async set(key: string, entry: CacheEntry): Promise<void> {
    await this.ready();
    // The index is the bound account's: an entry naming another account's file
    // would be handed to it by the next `get`. The kinds outside an account's
    // directory are the library ones (`libraryMediaDirs`).
    if (!PersistentCacheManager.mayIndex(this.accountId, entry.uri)) {
      throw new Error(`[PersistentCache] refusing to index a file outside the account: ${key}`);
    }
    this.cache.set(key, entry);
    await this._persist();
  }

  /**
   * Delete cache entry
   */
  async delete(key: string, expectedUri?: string): Promise<void> {
    await this.deleteFor(this.storageKey(), key, expectedUri);
  }

  /**
   * Delete for the index `opKey` names. The account this delete is FOR is taken
   * before the first await, as `_doInitialize` does: if setAccount() swaps the
   * account while the file delete is in flight, the in-memory map is the next
   * account's (cleared) — touching and persisting it would write an empty index
   * over that account's. A delete begun for an index that is no longer the bound
   * one does nothing at all, not even to the file.
   */
  private async deleteFor(opKey: string, key: string, expectedUri?: string): Promise<void> {
    await this.initialize();
    if (this.storageKey() !== opKey) return;
    const entry = this.cache.get(key);
    // `expectedUri`: delete only the entry a caller judged — a `set` of the
    // same key since then names another file, which is not the one judged.
    if (entry && (expectedUri === undefined || entry.uri === expectedUri)) {
      try {
        await FileSystem.deleteAsync(entry.uri, { idempotent: true });
      } catch (err) {
        console.warn(`[PersistentCache] Error deleting file for key ${key}:`, err);
      }
      if (this.storageKey() !== opKey) return;
      this.cache.delete(key);
      this.announceRemoved(key, entry.uri);
      await this._persist();
    }
  }

  /**
   * Get all cache entries
   */
  async getAll(): Promise<Map<string, CacheEntry>> {
    await this.initialize();
    return new Map(this.cache);
  }

  /**
   * Get total cache size in bytes
   */
  async getTotalSize(): Promise<number> {
    await this.initialize();
    return this.sizeOnDisk(this.cache.values());
  }

  private async sizeOnDisk(entries: Iterable<CacheEntry>): Promise<number> {
    let totalSize = 0;
    for (const entry of entries) {
      try {
        const fileInfo = await FileSystem.getInfoAsync(entry.uri);
        if (fileInfo.exists && "size" in fileInfo) {
          totalSize += fileInfo.size || 0;
        }
      } catch {
        // Skip files that can't be checked
      }
    }
    return totalSize;
  }

  /**
   * Keep one POOL of the index under `maxSize` bytes, oldest first.
   *
   * Two pools, each with its own bound: the avatars (files in an account's
   * avatars directory) and the media (attachments, voice memos, everything
   * else). The index is one keyspace, and a bound used to be applied to all of
   * it: an avatar download held the WHOLE index to the avatars' 50 MB, so once
   * the attachments passed that, every avatar fetched evicted the oldest files
   * of any kind — the avatars of the chat being opened among them, deleted
   * while they were being opened (`media.plain_open_failed`, "No such file",
   * on a Pixel) — and the attachments' 100 MB evicted avatars the same way.
   * A pool's bound is judged on its own files and evicts only them.
   */
  async prune(maxSize: number, pool: CachePool): Promise<void> {
    const opKey = await this.ready();

    const inPool = ([, entry]: [string, CacheEntry]) =>
      isAvatarFilePath(entry.uri) === (pool === "avatars");
    const poolEntries = Array.from(this.cache.entries()).filter(inPool);
    const totalSize = await this.sizeOnDisk(poolEntries.map(([, entry]) => entry));
    // The size is the bound account's at the moment it was read: judge it only
    // for the account this prune began for.
    this.assertStillKey(opKey);
    if (totalSize <= maxSize) return;

    // Sort entries by timestamp (oldest first)
    const entries = poolEntries.sort((a, b) => a[1].timestamp - b[1].timestamp);

    // A file the storage network no longer holds is the only copy there is,
    // and eviction is a delete. An index bound to no account holds no
    // account's attachments, so there is nothing to ask for.
    const soleCopies = this.accountId ? await readSoleCopyKeys() : new Set<string>();
    this.assertStillKey(opKey);

    let currentSize = totalSize;
    const targetSize = maxSize * 0.8; // Prune to 80% of max

    for (const [key, entry] of entries) {
      if (currentSize <= targetSize) break;
      if (soleCopies.has(key)) continue;

      try {
        await FileSystem.deleteAsync(entry.uri, { idempotent: true });
      } catch (err) {
        console.warn(`[PersistentCache] Error pruning entry ${key}:`, err);
        continue;
      }
      // The delete was awaited: the map may be the next account's by now.
      this.assertStillKey(opKey);
      this.cache.delete(key);
      this.announceRemoved(key, entry.uri);
      currentSize -= entry.fileSize;
    }

    await this._persist();
    console.log(
      `[PersistentCache] Pruned the ${pool} pool from ${totalSize} to ${currentSize} bytes`,
    );
  }

  /**
   * Get entries filtered by media type
   */
  async getEntriesByType(type: CacheEntry["type"]): Promise<Map<string, CacheEntry>> {
    await this.initialize();
    const filtered = new Map<string, CacheEntry>();
    for (const [key, entry] of this.cache.entries()) {
      if (entry.type === type) {
        filtered.set(key, entry);
      }
    }
    return filtered;
  }

  /**
   * Get entries filtered by conversation
   */
  async getEntriesByConversation(conversationId: string): Promise<Map<string, CacheEntry>> {
    await this.initialize();
    const filtered = new Map<string, CacheEntry>();
    for (const [key, entry] of this.cache.entries()) {
      if (entry.conversationId === conversationId) {
        filtered.set(key, entry);
      }
    }
    return filtered;
  }

  /**
   * Get size breakdown by media type
   */
  async getSizeByType(): Promise<Record<CacheEntry["type"], number>> {
    await this.initialize();
    const breakdown: Record<CacheEntry["type"], number> = {
      image: 0,
      video: 0,
      audio: 0,
      document: 0,
    };
    for (const entry of this.cache.values()) {
      breakdown[entry.type] += entry.fileSize;
    }
    return breakdown;
  }

  /**
   * Get count breakdown by media type
   */
  async getCountByType(): Promise<Record<CacheEntry["type"], number>> {
    await this.initialize();
    const counts: Record<CacheEntry["type"], number> = {
      image: 0,
      video: 0,
      audio: 0,
      document: 0,
    };
    for (const entry of this.cache.values()) {
      counts[entry.type] += 1;
    }
    return counts;
  }

  /**
   * Get size breakdown by conversation
   */
  async getSizeByConversation(): Promise<Map<string, { size: number; count: number }>> {
    await this.initialize();
    const breakdown = new Map<string, { size: number; count: number }>();
    for (const entry of this.cache.values()) {
      const convId = entry.conversationId || "unknown";
      const current = breakdown.get(convId) || { size: 0, count: 0 };
      current.size += entry.fileSize;
      current.count += 1;
      breakdown.set(convId, current);
    }
    return breakdown;
  }

  /**
   * Get count of cached items
   */
  async getCount(): Promise<number> {
    await this.initialize();
    return this.cache.size;
  }

  /**
   * Clear all cached entries for the CURRENT account only. (Per-account index:
   * this can never touch another account's cache — the per-account isolation.)
   *
   * EVERYTHING, files the storage network no longer holds included:
   * for erasing an account or an index (teardown, vanish, a version mismatch).
   * The user's "clear cache" is `CacheCleanup.clearAll`, which keeps those.
   */
  async clearAll(): Promise<void> {
    const opKey = await this.ready();

    const entries = Array.from(this.cache.entries());
    for (const [key, entry] of entries) {
      try {
        await FileSystem.deleteAsync(entry.uri, { idempotent: true });
      } catch {
        // Ignore deletion errors
      }
      this.announceRemoved(key, entry.uri);
    }

    // The deletes were awaited: clearing the map and removing the key now would
    // be the next account's if the index was bound to it meanwhile.
    this.assertStillKey(opKey);
    this.cache.clear();
    await phoneStorage.removeItem(opKey);
    console.log("[PersistentCache] Cleared current-account cache");
  }

  /**
   * Clear a SPECIFIC account's cache index (used by Forget Account, which can
   * target a non-current account). When the target is the current account this
   * delegates to clearAll (which also deletes the cached files). For a
   * non-current account we only drop its index key — its files live in the OS
   * cacheDirectory and are reclaimed by the OS / next prune; we cannot resolve
   * them without loading that account's index, and Forget is best-effort here.
   */
  async clearForAccount(accountId: string): Promise<void> {
    if (accountId === this.accountId) {
      await this.clearAll();
      return;
    }
    try {
      await phoneStorage.removeItem(cacheKeyForAccount(accountId));
    } catch {
      /* best-effort */
    }
  }

  /**
   * Check if cache is initialized
   */
  isInitialized(): boolean {
    return this.initialized;
  }
}

// Singleton instance
const cacheManager = new PersistentCacheManager();

export default cacheManager;
