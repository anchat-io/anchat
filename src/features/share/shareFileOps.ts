/**
 * The real file system under the share: where the share sheet puts
 * what it receives, who owns it, and the sweeps that remove what nobody took.
 *
 * WHERE THE SHARE SHEET PUTS A FILE
 *   iOS     the Share Extension copies it (a file copy, never read into memory)
 *           into the App Group container's ROOT as `<uuid>.<ext>`, and records the
 *           list in the group's UserDefaults. The group is the notification
 *           directory's (plugins/notifyIds.js), whose files live in a SUBDIRECTORY
 *           of the same container: the share's are the regular, non-hidden files at
 *           the root, and nothing else is ever written there.
 *   Android the module copies the content it was handed into
 *           `<cache>/ShareIntent/` (patches/expo-share-intent), or, for a
 *           MediaStore file it can read in place, names that file: not ours.
 * Only the first two are the share's to delete.
 *
 * Nothing is written to the OS cache by this app for a share: the files are moved
 * into the account's staging directory (mediaPaths `stagedShareDirFor`).
 */

import Constants from "expo-constants";
import { Directory, File, Paths } from "expo-file-system";
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";
import { ensureDir, stagedShareDirFor } from "@/shared/mediaPaths";
import { comparablePath, isInside, type SharedFile } from "./shareIntake";
import type { ShareFileOps } from "./takeSharedFiles";

/**
 * The App Group the share extension writes to: the notification directory's,
 * named once in plugins/notifyIds.js and handed to the JS through the Expo config
 * (`extra.shareAppGroup`). iOS only; a missing value is a broken build.
 */
function shareAppGroup(): string {
  const group = Constants.expoConfig?.extra?.shareAppGroup;
  if (typeof group !== "string" || group === "") {
    throw new Error(
      "[share] app.config.js extra.shareAppGroup is missing: this build cannot share",
    );
  }
  return group;
}

/** The directory the share sheet writes into, as a `file://` URI. */
export function shareSourceRoot(): string {
  if (Platform.OS === "ios") {
    const group = shareAppGroup();
    const container = Paths.appleSharedContainers[group];
    if (!container) {
      throw new Error(
        `[share] the App Group container ${group} is not available: the app's entitlements lack it`,
      );
    }
    // A directory's URI may or may not end in a slash: the callers append a name.
    return container.uri.replace(/\/*$/, "/");
  }
  const cache = FileSystem.cacheDirectory;
  if (!cache) throw new Error("[share] cacheDirectory unavailable on this platform");
  return `${cache}ShareIntent/`;
}

function newId(): string {
  return `share_${Date.now()}_${Math.random().toString(36).substring(2)}`;
}

/** The real file operations the staging uses. */
export const shareFileOps: ShareFileOps = {
  ensureDir,
  move: (from, to) => FileSystem.moveAsync({ from, to }),
  copy: (from, to) => FileSystem.copyAsync({ from, to }),
  stat: async path => {
    const info = await FileSystem.getInfoAsync(path);
    return { exists: info.exists, size: info.exists ? info.size : 0 };
  },
  remove: path => FileSystem.deleteAsync(path, { idempotent: true }),
  owns: path => isInside(shareSourceRoot(), path),
  newId,
};

/**
 * Delete what the share sheet left that nobody holds: every share file in the
 * source directory except those of the payload being held (`keep`). Called at
 * launch (nothing is held then) and whenever a payload arrives (only it is held).
 * Returns how many it deleted.
 *
 * On iOS only regular, non-hidden files at the container root are the share's;
 * the notification directory is a subdirectory and the container's own metadata
 * file is hidden — both are left alone.
 */
export async function sweepShareInbox(keep: readonly SharedFile[]): Promise<number> {
  const root = shareSourceRoot();
  const kept = new Set(keep.map(file => comparablePath(file.path)));
  const deleted =
    Platform.OS === "ios" ? sweepAppGroupInbox(root, kept) : await sweepCacheInbox(root, kept);
  if (deleted > 0) logger.info("share.inbox_swept", { deleted });
  return deleted;
}

/**
 * iOS, through the current file-system API. The legacy API refuses to delete
 * here: it allows writes only under the directories it knows as the app's, and
 * it knows the App Group container by its `/private/var/...` path, while the
 * container URI the app is handed reads `/var/...` (the same place, through the
 * `/var` link). Every delete under that URI was refused as not writable. The
 * current API leaves a path outside the app's own directories to the system,
 * which lets the app write its own App Group container.
 */
function sweepAppGroupInbox(root: string, kept: ReadonlySet<string>): number {
  const inbox = new Directory(root);
  if (!inbox.exists) return 0;
  let deleted = 0;
  for (const entry of inbox.list()) {
    // A subdirectory (the notification directory) is never the share's.
    if (!(entry instanceof File)) continue;
    if (entry.name.startsWith(".")) continue;
    // Named under the root, as the payload's paths are: however the system
    // spells a listed file's URL, the comparison is the same one.
    if (kept.has(comparablePath(`${root}${entry.name}`))) continue;
    // Absent, or in fact a directory: a file reads as not existing, so it is
    // never deleted and never counted.
    if (!entry.exists) continue;
    try {
      entry.delete();
    } catch (err) {
      // Gone in the meantime is what the sweep wanted; anything else is a failure.
      if (entry.exists) throw err;
      continue;
    }
    deleted += 1;
  }
  return deleted;
}

/** Android: the module's own directory in the app's cache, which the legacy API may write. */
async function sweepCacheInbox(root: string, kept: ReadonlySet<string>): Promise<number> {
  const info = await FileSystem.getInfoAsync(root);
  if (!info.exists) return 0;
  const names = await FileSystem.readDirectoryAsync(root);
  let deleted = 0;
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const path = `${root}${name}`;
    if (kept.has(comparablePath(path))) continue;
    await FileSystem.deleteAsync(path, { idempotent: true });
    deleted += 1;
  }
  return deleted;
}

/**
 * At launch for the signed-in account: nothing in a composer survives a process,
 * so a staged shared file found here is one nobody holds. Idempotent.
 */
export async function sweepStagedShares(accountId: string): Promise<void> {
  await FileSystem.deleteAsync(stagedShareDirFor(accountId), { idempotent: true });
}
