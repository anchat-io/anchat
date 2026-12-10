/**
 * Where every decrypted or derived file of an account lives, named in ONE place.
 *
 * Everything this app writes from a conversation — decrypted attachments, voice
 * memos received and recorded, thumbnails, document previews, sent originals —
 * goes under one directory per account, AS CIPHERTEXT (an envelope under the
 * account's media key; `plainMedia.ts` is the only code that puts a
 * plaintext copy on disk, under `plain/`, and only while it is shown):
 *
 *   ${cacheDirectory}accounts/<accountId>/
 *
 * so erasing an account is deleting one directory, with no index that has to
 * survive to say what to delete. A conversation's own files are named from its
 * rows by the functions below — the same functions the writers use — so the
 * erase of one conversation (2.1) finds exactly what was written for it.
 *
 * The account is the one whose database is open (`accountId` = user id, as for
 * `profiles/<accountId>/`), set by the composition root. A write with no account
 * set throws: a file written to a shared place is a file no erase will find.
 */

import * as FileSystem from "expo-file-system/legacy";

const ACCOUNTS_SEGMENT = "accounts";

let activeAccountId: string | null = null;

/**
 * The account whose files are being written — set when its database opens. The
 * account it replaces has its in-memory path stores dropped (`onMediaAccountReleased`):
 * an in-place switch never calls `releaseMediaAccount` for the outgoing account.
 */
export function setMediaAccount(accountId: string | null): void {
  const outgoing = activeAccountId;
  activeAccountId = accountId;
  if (outgoing !== null && outgoing !== accountId) releaseAccountMemory(outgoing);
}

/**
 * Stop writing files for `accountId` — when its stack shuts down. Only if it is
 * still the one set: a stack closing after the next account's opened must not
 * unset that one. A late write for the closed account then throws instead of
 * recreating the directory its erase just removed.
 */
export function releaseMediaAccount(accountId: string | null): void {
  if (accountId !== null && activeAccountId === accountId) {
    activeAccountId = null;
    releaseAccountMemory(accountId);
  }
}

const releaseListeners = new Set<(accountId: string) => void>();

/**
 * Run `listener` when an account's media is released, so a module-level store
 * of that account's file paths frees them (`accountScopedMap.ts`). Memory only:
 * what a store holds is already unreachable from another account, because it is
 * keyed by the open account. Returns the unsubscribe.
 */
export function onMediaAccountReleased(listener: (accountId: string) => void): () => void {
  releaseListeners.add(listener);
  return () => releaseListeners.delete(listener);
}

/**
 * Tell every in-memory path store to drop `accountId`'s entries. Fired when the
 * account is released, replaced by the next one (`setMediaAccount`) and erased
 * (`eraseAccountFiles`): the files those entries name are gone or no longer
 * this device's to show.
 */
export function releaseAccountMemory(accountId: string): void {
  for (const listener of releaseListeners) listener(accountId);
}

function cacheDir(): string {
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error("[mediaPaths] cacheDirectory unavailable on this platform");
  return dir;
}

/** The directory holding every account's files: `${cacheDirectory}accounts/`. */
export function mediaAccountsDir(): string {
  return `${cacheDir()}${ACCOUNTS_SEGMENT}/`;
}

/** One account's directory, whether or not it is the active one. */
export function mediaRootFor(accountId: string): string {
  if (!accountId) throw new Error("[mediaPaths] an account id is required");
  return `${mediaAccountsDir()}${accountId}/`;
}

/** The active account's directory. Throws when no account is open. */
export function mediaRoot(): string {
  if (!activeAccountId) {
    throw new Error("[mediaPaths] no account is open — refusing to write outside one");
  }
  return mediaRootFor(activeAccountId);
}

/** Make sure a directory exists before writing into it. */
export async function ensureDir(dir: string): Promise<void> {
  const info = await FileSystem.getInfoAsync(dir);
  if (info.exists && info.isDirectory) return;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
}

// ---------------------------------------------------------------------------
// Names, one function per kind — used by the writer AND by the erase.
// ---------------------------------------------------------------------------

/** A decrypted image, video, audio or document: `attachment-<sha256 of its key>.<ext>`. */
export function decryptedAttachmentPath(filename: string): string {
  return `${mediaRoot()}${filename}`;
}

/** A received voice memo, decrypted for playback. */
export function receivedVoiceMemoPath(messageId: string): string {
  // The message id is the sender's to choose: kept to the characters an id
  // has, so the name cannot reach past this file. A UUID passes unchanged.
  const safe = messageId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${mediaRoot()}audio-${safe}.m4a`;
}

/**
 * The cache-index key of a received voice memo — in its own namespace. The
 * index holds attachment CIDs, link previews and voice memos in one keyspace;
 * a bare message id (the sender's to choose) could otherwise name another
 * entry, and an erase dropping it would take that entry's file.
 */
export function voiceMemoCacheKey(messageId: string): string {
  return `audio:${messageId}`;
}

/** A decrypted video thumbnail. */
export function videoThumbnailPath(thumbnailUrl: string): string {
  const safe = thumbnailUrl.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${mediaRoot()}thumbnail-${safe}.jpg`;
}

/** The directory of rendered document thumbnails. */
export function documentThumbnailDir(): string {
  return `${mediaRoot()}.docthumbs/`;
}

/** A rendered document thumbnail, one per CID. */
export function documentThumbnailPath(cid: string): string {
  const safeCid = cid.replace(/^ipfs:\/\//, "").replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${documentThumbnailDir()}${safeCid}.png`;
}

/**
 * The sender's file name, made safe to be a path's last part — and still the
 * name a previewer shows (the hand-off copies of `plainMedia` are named with it). A copy DELETES its target first, so a name that is
 * not exactly one file would delete something else:
 *   - `/` or a backslash would reach another directory;
 *   - `#` or `?` end the path natively (it is parsed as a URL), and `%` makes
 *     an escape of what follows — `#x` names the whole directory;
 *   - a name of only dots — `..` — IS the parent.
 */
export function previewFileName(fileName: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = fileName.replace(/[/\\#?%\u0000-\u001f]/g, "_").trim();
  return cleaned === "" || /^\.+$/.test(cleaned) ? "document" : cleaned;
}

/** Originals this device sent, kept so its own bubbles render. */
export function sentAttachmentsDir(): string {
  return `${mediaRoot()}attachments/`;
}

/**
 * A fetched (still encrypted) blob, kept beside the sent originals and named by
 * its storage CID — so the erase of a conversation finds it from the row.
 */
export function fetchedAttachmentPath(cid: string, filename: string): string {
  // CID and file name are the sender's to choose: kept to safe characters, as
  // `documentThumbnailPath` does, so the name names exactly this file.
  return `${sentAttachmentsDir()}${safeName(cid)}_${safeName(filename)}`;
}

/** `sentAttachmentsDir` for `accountId`, whether or not it is the open one. */
export function sentAttachmentsDirFor(accountId: string): string {
  return `${mediaRootFor(accountId)}attachments/`;
}

/** `sentThumbnailsDir` for `accountId`, whether or not it is the open one. */
export function sentThumbnailsDirFor(accountId: string): string {
  return `${mediaRootFor(accountId)}thumbnails/`;
}

/**
 * The sender's own sealed copy of a video's thumbnail: what its
 * bubble draws while the upload waits, and after it, with no download of its own
 * thumbnail. Named from the attachment id alone, like the outgoing files.
 */
export function sentThumbnailPathFor(accountId: string, attachmentId: string): string {
  return `${sentThumbnailsDirFor(accountId)}own-${safeName(attachmentId)}.jpg`;
}

/** `sentThumbnailPathFor` the open account. */
export function sentThumbnailPath(attachmentId: string): string {
  return `${sentThumbnailsDir()}own-${safeName(attachmentId)}.jpg`;
}

/**
 * `sentOriginalPath` for `accountId`: the tap names its own account, never
 * whichever is active when it writes (an account switch mid-seal).
 */
export function sentOriginalPathFor(
  accountId: string,
  attachmentId: string,
  filename: string,
): string {
  return `${sentAttachmentsDirFor(accountId)}${safeName(attachmentId)}_${safeName(filename)}`;
}

/**
 * Where this device keeps the original of what it sent. The file name is kept
 * to safe characters: a name with `#` or `?` ("Invoice #12.pdf") would be one
 * the erase of its conversation must refuse to delete, and stay behind.
 */
export function sentOriginalPath(attachmentId: string, filename: string): string {
  return `${sentAttachmentsDir()}${safeName(attachmentId)}_${safeName(filename)}`;
}

/**
 * A file-name part kept to letters, digits, `.`, `_` and `-`. Exported for the
 * launch sweep, which compares directory NAMES — `safeName(accountId)` for the
 * sealed files' directories — with the accounts it keeps.
 */
export function safeName(part: string): string {
  return part.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Avatars this account decrypted or fetched (avatarCache) — under the account,
 * so they go with it, as every other file of it does.
 */
export function avatarsDir(): string {
  return `${mediaRoot()}avatars/`;
}

/** An account's avatars directory, named for an erase (not only the open one). */
export function avatarsDirFor(accountId: string): string {
  return `${mediaRootFor(accountId)}avatars/`;
}

/**
 * Whether `uri` is a file in an account's avatars directory: the cache index's
 * avatar pool, which `persistentCache.prune` bounds apart from everything else.
 */
export function isAvatarFilePath(uri: string): boolean {
  const root = mediaAccountsDir();
  if (!uri.startsWith(root)) return false;
  const rest = uri.slice(root.length);
  const slash = rest.indexOf("/");
  return slash > 0 && rest.startsWith("avatars/", slash + 1);
}

/**
 * This phone's own copy of an avatar chosen and not yet uploaded,
 * sealed under the account's media key like every picture at rest: it draws the
 * person's own avatar while the upload waits, and once the upload has landed the
 * avatar cache is indexed to it under the content id, so nothing is downloaded
 * for a picture this phone already holds. Named from the pending avatar's id, as
 * the sealed upload is (`outgoingFilePathFor`); under `avatarsDirFor`, so it goes
 * with the account.
 */
export function pendingAvatarCopyPathFor(accountId: string, avatarId: string): string {
  return `${avatarsDirFor(accountId)}own-${safeName(avatarId)}.jpg`;
}

/** Thumbnails this device generated for what it sent. */
export function sentThumbnailsDir(): string {
  return `${mediaRoot()}thumbnails/`;
}

/** Voice memos this device recorded, moved here from the recorder at capture. */
export function recordedVoiceMemoDir(): string {
  return `${mediaRoot()}voice/`;
}

/**
 * Attachments sealed at the tap and waiting for the outbox to upload them: ONLY ciphertext, one file per attachment (and one for a video's
 * thumbnail), named from the attachment id alone. The upload job carries the
 * ids and not the paths, so a path that changes with the app's container (an
 * update, a restore) cannot strand a queued upload — and the erase of a
 * conversation names these files from the rows it already reads.
 *
 * IN THE DOCUMENTS DIRECTORY, NOT THE CACHE. A message can wait days offline,
 * and the operating system may clear the cache directory at any time; a sealed
 * file lost that way cannot be made again (the plaintext was not kept for it, and
 * the key never leaves the message), so the message would fail for good. The
 * documents directory is not purged. It is still the ACCOUNT's: one directory per
 * account, erased with it (`eraseAccountFiles`, the launch sweep) and named by
 * `isErasablePath` like the account's other files.
 *
 * Named for the account that owns the job, never "the active one": a flush can
 * run while another account is being switched in (`outgoingFilePathFor`).
 *
 * NOT IN A BACKUP. The documents directory is excluded from iCloud / iTunes
 * backup (`plugins/withExcludeDbFromBackup.js`, sets
 * NSURLIsExcludedFromBackupKey on `Documents/`, and the key covers everything
 * created under it, as it covers `profiles/<account>/db.sqlite`) and Android's
 * `allowBackup` is false for the whole app. The sealed files are covered by both,
 * with no plugin change.
 */
function documentsDir(): string {
  const dir = FileSystem.documentDirectory;
  if (!dir) throw new Error("[mediaPaths] documentDirectory unavailable on this platform");
  return dir;
}

/** Every account's sealed files: `${documentDirectory}outgoing/`. */
export function outgoingAccountsDir(): string {
  return `${documentsDir()}outgoing/`;
}

/** One account's sealed files, whether or not it is the active one. */
export function outgoingRootFor(accountId: string): string {
  if (!accountId) throw new Error("[mediaPaths] an account id is required");
  return `${outgoingAccountsDir()}${safeName(accountId)}/`;
}

/** The sealed file of one queued attachment of `accountId`. */
export function outgoingFilePathFor(accountId: string, attachmentId: string): string {
  return `${outgoingRootFor(accountId)}${safeName(attachmentId)}.bin`;
}

/** The sealed thumbnail of one queued attachment of `accountId` (a video's). */
export function outgoingThumbnailPathFor(accountId: string, attachmentId: string): string {
  return `${outgoingRootFor(accountId)}${safeName(attachmentId)}.thumb.bin`;
}

/**
 * What was shared INTO the app and waits in the composer for its caption and its
 * tap: the plaintext of each file, one directory per account, named
 * from the attachment id alone.
 *
 * Under the sealed uploads' root and for the same reasons: the documents
 * directory (the OS may clear the cache while a share waits in the picker or the
 * composer, and a share must never be written to the cache), excluded from
 * backup, the ACCOUNT's (erased with it, `isErasablePath` names it), and gone at
 * the next launch (`sweepStagedShares`: nothing in a composer survives a
 * process, so a file here at launch is one nobody holds).
 *
 * NOT under `outgoing/<account>/` directly: that directory is the outbox's sealed
 * files, ciphertext only. A plaintext file beside them would be taken for one.
 */
export function stagedShareDirFor(accountId: string): string {
  return `${outgoingRootFor(accountId)}share/`;
}

/**
 * The sender's own copies of attachments that could not be written when they were sent (the
 * vault closed: `owedOwnCopies.ts`): what each copy is to be made from, and its record, until
 * the next opening of the vault pays it. CIPHERTEXT only — the attachment's sealed upload, kept
 * under its own file key, whose key the record keeps sealed in the account's history — so a
 * locked phone holds nothing here it can read. The documents directory (it must survive a
 * restart and the OS's cache clearing), excluded from backup, the ACCOUNT's (erased with it by
 * `outgoingRootFor`), and never directly under `outgoing/<account>/`, whose files are the
 * outbox's own.
 */
export function owedOwnCopiesDirFor(accountId: string): string {
  return `${outgoingRootFor(accountId)}owed/`;
}

/**
 * The files an owed own copy of `attachmentId` keeps: its sealed source, its record, and a
 * video's sealed thumbnail. Named with the attachment's other files when its message is deleted
 * (`filesOfAttachment`), so they go in the same erase, not at the leftover sweep.
 */
export function owedOwnCopyPathsFor(
  accountId: string,
  attachmentId: string,
): [source: string, record: string, thumbnail: string] {
  const base = `${owedOwnCopiesDirFor(accountId)}${safeName(attachmentId)}`;
  return [`${base}.bin`, `${base}.json`, `${base}.thumb.bin`];
}

/**
 * The uploads of recorded voice memos, sealed under their own file keys the moment the
 * recording stopped (`presealedMemos.ts`): ciphertext only, so sending the memo later needs no
 * media key. Beside the owed copies, erased with the account (`outgoingRootFor`).
 */
export function presealedUploadsDirFor(accountId: string): string {
  return `${outgoingRootFor(accountId)}presealed/`;
}

/** One staged shared file of `accountId`: the attachment id, then the file's own name. */
export function stagedSharePathFor(accountId: string, attachmentId: string, name: string): string {
  return `${stagedShareDirFor(accountId)}${safeName(attachmentId)}_${safeName(name)}`;
}

/**
 * The copy of each device account's avatar the login picker draws.
 *
 * Nobody is signed in on the picker, so it has no session to download with, no
 * open account (`mediaRoot` throws) and no account cache index (`persistentCache`
 * is bound to the open account). What it can read is a file this device already
 * holds, found from the device-account record alone: one directory per ROOT id
 * (the record's key, and what Forget and Vanish erase by), holding the image of
 * that account's CURRENT avatar — an ENVELOPE under the root's own media key, derived from the root's history key, which the
 * device holds with nobody signed in (and releases while it is unlocked, as it is
 * whenever the picker is on screen), so the picker opens it through the same gate
 * as every other media file.
 *
 * IN THE DOCUMENTS DIRECTORY, NOT THE CACHE, for the same reason as the sealed
 * uploads above: the operating system may clear the cache at any time, and the
 * picker would then draw initials for an account whose avatar the device has
 * every right to show — the very state this exists to end. The documents
 * directory is excluded from backup (`plugins/withExcludeDbFromBackup.js`), so
 * an avatar never leaves the phone in one.
 *
 * Not under `accounts/<userId>/`: that tree is erased by user id and swept by
 * the launch sweep as an account's own files, and the picker must find these
 * from a record that may not hold a user id at all. They are erased by
 * `purgeWalletArtifacts` (rootId), and swept at launch against the registry's
 * root ids (`sweepPickerAvatarsOfUnknownAccounts`).
 */
export function pickerAvatarsDir(): string {
  return `${documentsDir()}picker-avatars/`;
}

/**
 * One device account's picker avatar directory, named from its root id alone —
 * and the root id is read back from the name (`pickerRootIdOf`), which is only
 * possible for an id `safeName` leaves as it is (a root id is hex by
 * construction). One it would change cannot be named back and is refused.
 */
export function pickerAvatarDirFor(rootId: string): string {
  if (!rootId) throw new Error("[mediaPaths] a root id is required");
  if (safeName(rootId) !== rootId) {
    throw new Error("[mediaPaths] a root id must survive safeName: its picker path names it");
  }
  return `${pickerAvatarsDir()}${rootId}/`;
}

/**
 * The root id a picker avatar path belongs to, or null for any other path. The
 * directory name IS the root id (`pickerAvatarDirFor`): the gate opens the file
 * with that root's key.
 */
export function pickerRootIdOf(path: string): string | null {
  // No documents directory (a platform without one): no path is a picker path.
  const documents = FileSystem.documentDirectory;
  if (!documents) return null;
  const base = `${documents}picker-avatars/`;
  if (!path.startsWith(base)) return null;
  const segment = path.slice(base.length).split("/")[0];
  return segment === "" ? null : segment;
}

function activeAccountOrThrow(): string {
  if (!activeAccountId) {
    throw new Error("[mediaPaths] no account is open — refusing to write outside one");
  }
  return activeAccountId;
}

/** The sealed file of one of the OPEN account's attachments (the tap's). */
export function outgoingFilePath(attachmentId: string): string {
  return outgoingFilePathFor(activeAccountOrThrow(), attachmentId);
}

/** The sealed thumbnail of one of the OPEN account's attachments (the tap's). */
export function outgoingThumbnailPath(attachmentId: string): string {
  return outgoingThumbnailPathFor(activeAccountOrThrow(), attachmentId);
}

/**
 * Whether a path is one this app wrote — under an account's directory, or a
 * picker/compressor copy in the app's own cache — the only kind an erase may
 * delete. A message row can name a file elsewhere (a photo-library asset the
 * user picked); that is the user's, not ours.
 */
export function isOwnMediaPath(path: string): boolean {
  return (
    staysPut(path) &&
    (path.startsWith(mediaAccountsDir()) || libraryMediaDirs().some(dir => path.startsWith(dir)))
  );
}

/**
 * Whether an erase of `accountId`'s conversation may delete `path`: one this
 * app wrote for THAT account (its directory) or a picker/compressor copy —
 * and a path that resolves where it reads. Paths are built from rows, and rows
 * carry values a SENDER chose (a file name, a CID, a message id): a `..` or a
 * percent-encoded one would otherwise walk an erase out of the directory, as
 * far as another account's database.
 */
export function isErasablePath(path: string, accountId: string): boolean {
  return (
    staysPut(path) &&
    (path.startsWith(mediaRootFor(accountId)) ||
      // The sealed files of its queued uploads live in the documents directory.
      (!!FileSystem.documentDirectory && path.startsWith(outgoingRootFor(accountId))) ||
      libraryMediaDirs().some(dir => path.startsWith(dir)))
  );
}

/**
 * The path names exactly the file it reads: no segment, decoded, moves up or
 * stays put; no backslash; and no `#` or `?`, raw or decoded — the native side
 * parses the path as a URL, where everything from either one on is not the
 * path, so `attachments/#_x` would delete the whole `attachments/` directory.
 */
function staysPut(path: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false; // malformed escapes: not a path this app wrote
  }
  for (const form of [path, decoded]) {
    if (form.includes("\\") || form.includes("#") || form.includes("?")) return false;
  }
  return !decoded.split("/").some(segment => segment === ".." || segment === ".");
}

/**
 * Whether `uri` is a file of the OPEN account: under its media root, and naming
 * exactly the file it reads. The one question every reader of a stored local path
 * asks before it hands the path on (`foreignAccountPath.ts`): a path another
 * account wrote is sealed under that account's key and cannot be opened here.
 * False when no account is open.
 *
 * The login picker's own copies (`pickerAvatarDirFor`) are NOT the open
 * account's and are not asked this: the picker hands them to `SealedImage`
 * directly, before any account is open, and opens them under their root's key.
 */
export function isOpenAccountFile(uri: string): boolean {
  if (!activeAccountId) return false;
  return staysPut(uri) && uri.startsWith(mediaRootFor(activeAccountId));
}

/**
 * The library directories the media index may name a file in: the kinds a sent
 * or picked file is indexed at before it is adopted into an account. The erase
 * set (`libraryMediaDirs`) is wider: it also holds `VideoThumbnails/`, which
 * nothing indexes, because `adoptThumbnail` moves a thumbnail into the account's
 * directory.
 */
function indexableLibraryDirs(): string[] {
  const dir = cacheDir();
  return [
    // A photo the user picked, indexed as the sent copy of what was sent.
    `${dir}ImagePicker/`,
    // The compressor's output for that photo or video, indexed the same way.
    `${dir}ImageManipulator/`,
    // A document the user picked, indexed as the sent copy.
    `${dir}DocumentPicker/`,
  ];
}

/** Whether `path` is in a directory the media index may name (`indexableLibraryDirs`). */
export function isLibraryMediaPath(path: string): boolean {
  return staysPut(path) && indexableLibraryDirs().some(dir => path.startsWith(dir));
}

/**
 * Whether the media index of `accountId` (`persistentCache`) may name `path`: a
 * file under that account's own directory, or one of the library kinds
 * (`libraryMediaDirs`: ImagePicker, ImageManipulator, DocumentPicker,
 * VideoThumbnails) that a sent copy or a picked file is indexed at. Never
 * another account's directory.
 */
export function isIndexableFor(accountId: string, path: string): boolean {
  return (staysPut(path) && path.startsWith(mediaRootFor(accountId))) || isLibraryMediaPath(path);
}

/** Whether a path is in this app's own storage (its cache or documents). */
export function isInAppStorage(path: string): boolean {
  const roots = [FileSystem.cacheDirectory, FileSystem.documentDirectory].filter(
    (r): r is string => !!r,
  );
  return roots.some(root => path.startsWith(root));
}

/**
 * The open account, or a throw: for a writer that must name its account before
 * its first await (see `assertMediaAccountStill`).
 */
export function requireMediaAccount(): string {
  return activeAccountOrThrow();
}

/**
 * A writer that resolves a path or an index entry AFTER an await is for the
 * account it began under. Called right before the write: if another account is
 * open by then the bytes (sealed under the open account's key) would land in
 * its directory or its index, so the write is refused.
 */
export function assertMediaAccountStill(account: string): void {
  if (activeAccountId !== account) {
    throw new Error("[mediaPaths] the media account changed during the write");
  }
}

/** The account whose files are being written now, or null when none is. */
export function activeMediaAccount(): string | null {
  return activeAccountId;
}

/**
 * Directories third-party libraries write picked or processed media into, under
 * the shared cache: image picker results, compressed images, picked documents,
 * extracted video frames, files shared in from another app (Android).
 * Not per account — cleared whole on Forget, Vanish and destruct.
 */
export function libraryMediaDirs(): string[] {
  const dir = cacheDir();
  return [
    `${dir}ImagePicker/`,
    `${dir}ImageManipulator/`,
    `${dir}DocumentPicker/`,
    `${dir}VideoThumbnails/`,
    // Android's copy of a file shared into the app: the share module
    // writes the content it was handed here (patches/expo-share-intent), before the
    // person has chosen a chat. A Forget, a Vanish or a destruct takes it too.
    `${dir}ShareIntent/`,
  ];
}
