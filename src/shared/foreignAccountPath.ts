/**
 * The guard at every hand-out of a stored local file path.
 *
 * A path a cache remembers can name a file of another account: sealed under that
 * account's key, so the account asking cannot open it (`media.unseal_failed`),
 * and a file it has no business reading. A reader that is about to hand a path on
 * asks here first; a path outside the open account's media root is a MISS, and
 * the cache's name is logged once so the writer that stored it can be found.
 */

import { logger } from "@/infrastructure/logger";
import { isLibraryMediaPath, isOpenAccountFile } from "./mediaPaths";

const reported = new Set<string>();

/** `uri` when it is a file of the open account, otherwise null (a miss). */
export function openAccountFileOrMiss(cacheName: string, uri: string): string | null {
  if (isOpenAccountFile(uri)) return uri;
  if (!reported.has(cacheName)) {
    reported.add(cacheName);
    // The path itself is not logged: it names an account's directory.
    logger.warn("media.foreign_account_path", { cache: cacheName });
  }
  return null;
}

/**
 * `uri` when the media index may hand it to the open account: one of its own
 * files, or a library kind (`isLibraryMediaPath`). Otherwise a logged miss.
 */
export function indexedFileOrMiss(cacheName: string, uri: string): string | null {
  return isLibraryMediaPath(uri) ? uri : openAccountFileOrMiss(cacheName, uri);
}

/** Forget which caches were named, so a spec can see the log again. */
export function resetForeignAccountPathLog(): void {
  reported.clear();
}
