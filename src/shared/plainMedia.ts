/**
 * plainMedia — the ONE gate between media at rest and anything that shows it.
 *
 * AT REST, MEDIA IS CIPHERTEXT. Every file an account decrypts or keeps for
 * itself — received attachments, voice memos, thumbnails, document renderings,
 * avatars, the sender's own originals — is written in the
 * core's one file format (STREAM over
 * XChaCha20-Poly1305, 64 KiB chunks, a fresh nonce prefix per file) under the
 * account's media key, `HKDF(historyKey, "anchat-media-key-v2")`. The history key
 * is readable only while the device is unlocked (`historyVault.ts`),
 * so a locked phone — even to a tool that reads the Keychain / Keystore — holds no
 * picture, memo or document it can read; the media dies with every erase that
 * destroys the key (Forget, Vanish, duress, removal).
 *
 * A PLAINTEXT FILE EXISTS ONLY WHILE IT IS SHOWN. Players and viewers need a
 * FILE path (expo-image, expo-video, expo-audio, Quick Look, the share sheet,
 * the media library), so something has to be decrypted to disk. This module is
 * the only place that does it, and it does it under three rules:
 *
 *   1. into `${cacheDirectory}plain/` only — a private directory that is app
 *      storage on Android and is given `NSFileProtectionComplete` on iOS (the
 *      directory and every file in it, `protectPath`);
 *   2. for as long as a consumer holds the handle (`openPlainMedia` →
 *      `release`, or the `usePlainMedia` hook for the life of a mounted
 *      component), and no longer: the last release deletes the file;
 *   3. never past the process: `sweepPlainMedia` empties the directory at launch
 *      and whenever the user returns to the app, sparing only the files a mounted
 *      consumer still holds;
 *   4. never past the vault (Android): when the history vaults close (the screen
 *      off, a lock, the user leaving) every copy goes with them
 *      (`plainMediaVaultsClosed`), and a held excursion, which keeps the vault
 *      open, keeps them too.
 *
 * Every consumer goes through here. `tests/specs/plain-media-gate.test.ts` scans
 * the source for one that reads a media path directly.
 *
 * WHAT IS A "MEDIA PATH". A path under `${cacheDirectory}accounts/` — the
 * directory `mediaPaths.ts` names every writer's file in — or under
 * `${documentDirectory}picker-avatars/<root id>/`, the login picker's copies,
 * which belong to a ROOT and are opened with that root's media key while nobody
 * is signed in (`keyFor`). Anything else (a
 * remote URL, a data URI, a bundled asset, a picture the user just picked from
 * the library) is not ours to have sealed and passes through the gate unchanged.
 * A media path that does not open is an ERROR (`media.unseal_failed`, with the
 * core's name for why), never "show the raw bytes": a file in that directory
 * that is not a sealed file is not something this build wrote. The retired
 * AES-GCM envelope is refused by name (`LegacyEnvelope`): nothing reads it.
 *
 * FILE TO FILE. A file is sealed, opened and re-sealed by the native core from
 * one path to another, a 64 KiB chunk at a time: a video or a document never
 * sits whole in JS memory. Only what is ALREADY in memory (a rendered thumbnail,
 * a fetched avatar) is sealed from bytes, and only a file
 * of at most `IN_MEMORY_MAX_BYTES` is ever opened into memory.
 *
 * HAND-OFFS. A file given to ANOTHER app (the share sheet, an Android VIEW
 * intent) must stay readable after the call returns, and the app is never told
 * when the other side is done. A hand-off copy (`handOffCopy`) is OWNED by its
 * caller from the moment it is made: no sweep takes it while its
 * caller may still be handing it over (Quick Look open, a share sheet up, the
 * gallery copying). The caller ends it with `discard()` where it knows the work
 * is complete (Quick Look's dismissal, the library save, a share sheet's return),
 * or gives it up with `leaveToSweep()` where it never will know (an Android VIEW
 * intent, a link opened in another app): only then does the next
 * background-return sweep end it.
 */

import * as FileSystem from "expo-file-system/legacy";
import { Buffer } from "buffer";
import { Platform } from "react-native";
import { protectPath, whenProtectedDataAvailable } from "anchat-quick-look";

import {
  deriveHistoryMediaKey,
  findHistoryVault,
  HistoryLockedError,
} from "@/data/crypto/v2/historyVault";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { logger } from "@/infrastructure/logger";
import {
  decryptBytes,
  decryptFile,
  encryptBytes,
  encryptFile,
  reencryptFile,
  sealedFileSize,
  SealedFileError,
  SealedFileIoError,
  type FileFrame,
  type SealedFileInfo,
} from "@/data/crypto/core/files";
import {
  type SuiteRefusal,
  suiteRefusalVerdict,
  unhandledSuiteRefusal,
} from "@/data/crypto/v2/cipherSuite";
import { randomBytes, sha256 } from "@/data/crypto/core";
import { toHex as bytesToHex } from "@/data/crypto/utils/encoding";
import {
  activeMediaAccount,
  ensureDir,
  mediaAccountsDir,
  pickerRootIdOf,
  previewFileName,
  recordedVoiceMemoDir,
  safeName,
} from "./mediaPaths";
import { presealRecordedMemo } from "./presealedMemos";

/**
 * The largest sealed file opened into memory (`readSealedMedia`): an avatar or a
 * preview image is far below it; a video is a file, opened file to file.
 */
export const IN_MEMORY_MAX_BYTES = 16 * 1024 * 1024;

export type PlainMediaFailure =
  | "media.key_unavailable"
  /** A key of all zeros reached a seal or an open: a defect, refused before any byte is written. */
  | "media.key_zeroed"
  /** The account's history vault is closed: the device is locked. */
  | "media.locked"
  | "media.unseal_failed"
  /**
   * The sealed file is not on this device: its path was handed out (a cache index entry,
   * a held path) and the file had gone (an eviction, the OS reclaiming its cache). Not a
   * file that would not open: the holder fetches it again.
   */
  | "media.file_missing"
  | "media.not_a_media_path"
  | "media.too_large_for_memory";

/**
 * Why the core refused the bytes of a `media.unseal_failed`: its own name for the
 * refusal (`SealedFileRefusal`, e.g. `LegacyEnvelope` for the retired AES-GCM
 * envelope) or the suite error's. Carried as a field, not only in the message:
 * a file sent by an older build is a fact the screen names and never retries,
 * apart from a damaged file, a missing key or a lost connection.
 */
export type UnsealReason =
  | SealedFileError["kind"]
  | "MissingSuiteError"
  | "UnsupportedSuiteError"
  | "SuiteMismatchError"
  | "SuiteScopeError";

/** A named failure of the gate. Never carries a key or a file's content. */
export class PlainMediaError extends Error {
  readonly code: PlainMediaFailure;
  /** The core's reason for a `media.unseal_failed`; null for every other code. */
  readonly reason: UnsealReason | null;
  constructor(code: PlainMediaFailure, message: string, reason: UnsealReason | null = null) {
    super(`${code}: ${message}`);
    this.name = "PlainMediaError";
    this.code = code;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// The key
// ---------------------------------------------------------------------------

/**
 * The media key of an account, from its HISTORY key (`historyVault.ts` `deriveHistoryMediaKey`): media at rest is history, readable
 * only while the device is unlocked.
 */
export function deriveMediaKey(historyKey: Uint8Array): Uint8Array {
  return deriveHistoryMediaKey(historyKey);
}

/**
 * The held key: bytes, or "locked" (the account's vault is closed: never "absent").
 *
 * KEY OWNERSHIP. The held bytes are this module's own copy, zeroed when they are
 * replaced (a new key, the lock, the stack's shutdown); every seal and open takes a
 * COPY of them (`mediaKey`, `keyFor`) and zeroes the copy when it is done. So a lock
 * that lands between taking a key and using it never leaves a seal under zeros or an
 * open that reads as a damaged file: the operation in flight finishes under the key it
 * took, and the next one is refused `media.locked`.
 */
/**
 * "reopening": the vault closed because the app left the foreground (`historyDrain.ts`), and has
 * not been read again yet. A seal or an open WAITS for it (`heldMediaKey`), rather than failing: a
 * photo picked or a file shared comes back before the app is in front again (an Android picker's
 * result lands before the app's return), and its work finishes once the key is held. The device's
 * lock ends the wait as "locked".
 */
type HeldState = Uint8Array | "locked" | "reopening";

let heldKey: { accountId: string; key: HeldState } | null = null;

/** Waiters for the held key to change (`heldMediaKey`): woken by every change. */
const heldChangeWaiters = new Set<() => void>();

function replaceHeld(next: { accountId: string; key: HeldState } | null): void {
  const previous = heldKey;
  heldKey = next;
  if (previous && typeof previous.key !== "string" && previous.key !== next?.key) {
    previous.key.fill(0);
  }
  if (next && typeof next.key !== "string") {
    keyHeldEpoch++;
    for (const listener of [...keyHeldListeners]) listener();
  }
  for (const wake of [...heldChangeWaiters]) wake();
}

/**
 * Moves each time a media key is held (the account's history opened): a holder that
 * was refused `media.locked` opens its file again (`usePlainMediaState` keys on it).
 */
let keyHeldEpoch = 0;
const keyHeldListeners = new Set<() => void>();

export function mediaKeyHeldEpoch(): number {
  return keyHeldEpoch;
}

/** Hear a media key being held (an unlock). Returns the disposer. */
export function onMediaKeyHeld(listener: () => void): () => void {
  keyHeldListeners.add(listener);
  return () => {
    keyHeldListeners.delete(listener);
  };
}

// A root with no vault became readable (`historyKeySettle.ts`: the login picker's avatar, read
// in the moment the Keystore lagged the unlock): its copies refused `media.locked` open again.
// A vault's own opening moves the epoch where its media key is held.
onHistoryVaultUnlocked(rootId => {
  if (findHistoryVault(rootId)) return;
  keyHeldEpoch++;
  for (const listener of [...keyHeldListeners]) listener();
});

/**
 * Hold the media key of the account whose files are being written, derived from
 * its history key. One account at a time, like the media directory.
 */
export function holdMediaKey(accountId: string, historyKey: Uint8Array): void {
  replaceHeld({ accountId, key: deriveMediaKey(historyKey) });
}

/**
 * Hold an already-derived media key (the history vault's, `wireHistoryVault`). The
 * bytes become this module's: the caller hands over a copy it no longer uses
 * (`HistoryVault.mediaKey` answers one).
 */
export function holdDerivedMediaKey(accountId: string, mediaKey: Uint8Array): void {
  replaceHeld({ accountId, key: mediaKey });
}

/**
 * The account's vault is closed (the device is locked): every seal and open of
 * its media refuses `media.locked` until the unlock holds the key again. The held
 * bytes are zeroed; copies already taken finish their operation.
 */
export function holdMediaKeyLocked(
  accountId: string,
  state: "locked" | "reopening" = "locked",
): void {
  replaceHeld({ accountId, key: state });
}

/** Forget the key when its account's stack shuts down (only if it is still the held one). */
export function dropMediaKey(accountId: string | null): void {
  if (accountId !== null && heldKey?.accountId === accountId) replaceHeld(null);
}

/** A key of all zeros is a defect (a zeroed array still in use): refused by name. */
function requireLiveKey(key: Uint8Array): Uint8Array {
  let any = 0;
  for (let i = 0; i < key.length; i++) any |= key[i];
  if (key.length === 0 || any === 0) {
    throw new PlainMediaError(
      "media.key_zeroed",
      "a media key of all zeros reached a seal or an open; nothing was written or read",
    );
  }
  return key;
}

/** Run `run` with a key of this module's handing out, and zero that copy when it settles. */
async function withKey<T>(key: Uint8Array, run: (key: Uint8Array) => Promise<T> | T): Promise<T> {
  try {
    return await run(requireLiveKey(key));
  } finally {
    key.fill(0);
  }
}

/** A COPY of the held key of the open account (the caller zeroes it). */
function mediaKey(): Uint8Array {
  const active = activeMediaAccount();
  if (!heldKey || active === null || heldKey.accountId !== active) {
    throw new PlainMediaError(
      "media.key_unavailable",
      "no media key is held for the open account (its stack is not up, or is shutting down)",
    );
  }
  if (typeof heldKey.key === "string") {
    throw new PlainMediaError(
      "media.locked",
      "the device is locked: the account's media opens after the unlock",
    );
  }
  return heldKey.key.slice();
}

/**
 * `now`: the key held at this moment or `media.locked`, never a wait for the vault's reopening
 * (the sender's own copy of an attachment, owed instead: `owedOwnCopies.ts`).
 */
export interface NowOrWait {
  now?: boolean;
}

/** Whether the open account `accountId`'s media key is held now (its vault is open). */
export function mediaKeyHeldFor(accountId: string): boolean {
  return (
    heldKey !== null &&
    heldKey.accountId === accountId &&
    activeMediaAccount() === accountId &&
    typeof heldKey.key !== "string"
  );
}

/**
 * A COPY of the held key, as `mediaKey`, waiting while the vault is only reopening (the app out
 * of the foreground): what was set going then finishes when the app is back, never refused for
 * it. Ends as `mediaKey` answers once the state changes (held, locked, or the stack gone).
 */
async function heldMediaKey(): Promise<Uint8Array> {
  while (heldKey?.key === "reopening" && heldKey.accountId === activeMediaAccount()) {
    await new Promise<void>(resolve => {
      const wake = () => {
        heldChangeWaiters.delete(wake);
        resolve();
      };
      heldChangeWaiters.add(wake);
    });
  }
  return mediaKey();
}

/**
 * Seal bytes under the media key of `accountId`, which must be the open account
 * whose key is held — for what an account keeps about its media outside the
 * database (the cache index). Throws `media.key_unavailable`
 * otherwise: never sealed under another account's key.
 */
export function sealAccountBytes(accountId: string, plaintext: Uint8Array): Uint8Array {
  const key = mediaKey();
  try {
    if (heldKey?.accountId !== accountId) {
      throw new PlainMediaError("media.key_unavailable", "the held media key is another account's");
    }
    return encryptBytes(requireLiveKey(key), plaintext);
  } finally {
    key.fill(0);
  }
}

/** Open what `sealAccountBytes` sealed for `accountId`. Throws as `sealAccountBytes`, or `media.unseal_failed`. */
export function openAccountBytes(accountId: string, sealed: Uint8Array): Uint8Array {
  const key = mediaKey();
  try {
    if (heldKey?.accountId !== accountId) {
      throw new PlainMediaError("media.key_unavailable", "the held media key is another account's");
    }
    const live = requireLiveKey(key);
    try {
      return decryptBytes(live, sealed);
    } catch (err) {
      throw unsealFailure(err);
    }
  } finally {
    key.fill(0);
  }
}

/**
 * The key a media path is sealed under. A file under `accounts/` belongs to the
 * OPEN account (the key its stack holds). A login-picker avatar copy belongs to a
 * ROOT, named by its directory, and is opened with nobody signed in: that root's
 * history key is read from the device on the spot (the picker only ever runs
 * unlocked). It is never minted: a root with no history key has no key for a
 * picture (`media.key_unavailable`); a locked device is `media.locked`. Always a
 * fresh array the caller owns: every caller goes through `withKey`, which zeroes it.
 */
async function keyFor(path: string, opts: NowOrWait = {}): Promise<Uint8Array> {
  const root = pickerRootIdOf(path);
  if (root === null) return opts.now ? mediaKey() : heldMediaKey();
  let historyKey: Uint8Array | null;
  try {
    historyKey = await nativeHistoryKeySource.read(root);
  } catch (err) {
    if (err instanceof HistoryLockedError) {
      throw new PlainMediaError(
        "media.locked",
        "the device is locked: the picture opens after the unlock",
      );
    }
    throw err;
  }
  if (historyKey === null) {
    throw new PlainMediaError(
      "media.key_unavailable",
      "this root has no history key to open a picture with",
    );
  }
  try {
    return deriveMediaKey(historyKey);
  } finally {
    historyKey.fill(0);
  }
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/**
 * Whether `uri` is a file this build wrote as an envelope: under `accounts/`, or
 * a login-picker avatar copy (`picker-avatars/<root id>/`).
 */
export function isSealedMediaPath(uri: string): boolean {
  return uri.startsWith(mediaAccountsDir()) || pickerRootIdOf(uri) !== null;
}

/**
 * Which kind of file a media path is, for a log that must name it and never carry an id or a
 * path: the directory under the account's folder (`avatars`, `attachments`, …), `picker-avatars`
 * for the login picker's copies, null for a path that is not a media path.
 */
export function mediaAreaOf(path: string): string | null {
  if (pickerRootIdOf(path) !== null) return "picker-avatars";
  const root = mediaAccountsDir();
  if (!path.startsWith(root)) return null;
  const parts = path.slice(root.length).split("/");
  // `<account id>/<area>/<file>`: a file straight under the account has no area.
  return parts.length >= 3 && parts[1] !== "" ? parts[1] : "account-root";
}

function requireMediaPath(path: string): void {
  if (!isSealedMediaPath(path)) {
    throw new PlainMediaError(
      "media.not_a_media_path",
      "an envelope is written under accounts/ or picker-avatars/ only, where the gate opens it",
    );
  }
}

function plainDirectory(): string {
  const dir = FileSystem.cacheDirectory;
  if (!dir) throw new Error("[plainMedia] cacheDirectory unavailable on this platform");
  return `${dir}plain/`;
}

function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot) : "";
}

/** The size on disk of the sealed file of `plainBytes` of content. */
export function sealedSizeOf(plainBytes: number): number {
  return sealedFileSize(plainBytes);
}

/**
 * The gate's failure for bytes the core refused: the core's name for why (a
 * truncated stream, the wrong key, the retired envelope), never the bytes. A
 * failure of the disk passes as it is.
 */
function unsealFailure(err: unknown): unknown {
  if (err instanceof SealedFileError) {
    return new PlainMediaError(
      "media.unseal_failed",
      `the file is not one this account sealed (${err.kind})`,
      err.kind,
    );
  }
  const refusal = suiteRefusalVerdict(err);
  if (refusal !== null) {
    const reason = unsealReasonOf(refusal.kind);
    return new PlainMediaError(
      "media.unseal_failed",
      `the file is not one this account sealed (${reason})`,
      reason,
    );
  }
  return err;
}

// ---------------------------------------------------------------------------
// Writers: ciphertext at rest
// ---------------------------------------------------------------------------

/**
 * Write `bytes` — content ALREADY in memory, small — at `path`, sealed under the
 * open account's media key. Resolves with the size the file has on disk
 * (`sealedSizeOf(bytes.length)`). A file on disk is sealed with `sealMediaFile`.
 */
export async function writeSealedMedia(path: string, bytes: Uint8Array): Promise<number> {
  requireMediaPath(path);
  const sealed = await withKey(await keyFor(path), key => encryptBytes(key, bytes));
  await FileSystem.writeAsStringAsync(path, Buffer.from(sealed).toString("base64"), {
    encoding: FileSystem.EncodingType.Base64,
  });
  return sealed.length;
}

/** `writeSealedMedia` for a writer that already holds base64 (a data URI, a fetch). */
export function writeSealedMediaBase64(path: string, base64: string): Promise<number> {
  return writeSealedMedia(path, new Uint8Array(Buffer.from(base64, "base64")));
}

/**
 * `writeSealedMediaBase64` that a reader never meets half-written: the envelope
 * goes beside `path` first, is checked to be there, and is moved into place. The
 * login picker reads its avatar copy while another launch of the same code may be
 * writing it.
 */
export async function writeSealedMediaAtomic(path: string, base64: string): Promise<number> {
  const partial = `${path}.part`;
  await FileSystem.deleteAsync(partial, { idempotent: true });
  const size = await writeSealedMediaBase64(partial, base64);
  const written = await FileSystem.getInfoAsync(partial);
  if (!written.exists || !("size" in written) || written.size !== size) {
    throw new Error("[plainMedia] the sealed file was not written");
  }
  await FileSystem.deleteAsync(path, { idempotent: true });
  await FileSystem.moveAsync({ from: partial, to: path });
  return size;
}

/**
 * Seal the file at `fromUri` into `mediaPath` under that path's key, file to
 * file. A source that is itself a media path is opened under ITS key and sealed
 * again (the plaintext is never written); any other file is read as it is. The
 * result carries the plaintext's size and SHA-256.
 */
export async function sealMediaFile(
  fromUri: string,
  mediaPath: string,
  opts: NowOrWait = {},
): Promise<SealedFileInfo> {
  requireMediaPath(mediaPath);
  return withKey(await keyFor(mediaPath, opts), async to => {
    try {
      return isSealedMediaPath(fromUri)
        ? await withKey(await keyFor(fromUri, opts), from =>
            reencryptFile(fromUri, mediaPath, from, to),
          )
        : await encryptFile(fromUri, mediaPath, to);
    } catch (err) {
      throw unsealFailure(err);
    }
  });
}

/**
 * Seal a file KNOWN to be plaintext into `mediaPath`, wherever it lies. For the
 * thumbnail library's output, which the attachment manager adopts under the
 * account's directory before it seals it (`sealMediaFile` would take a file
 * there for an envelope and refuse it). File to file; the source is left to its
 * writer, which deletes it.
 */
export async function sealPlaintextFile(
  plainUri: string,
  mediaPath: string,
  opts: NowOrWait = {},
): Promise<number> {
  requireMediaPath(mediaPath);
  const sealed = await withKey(await keyFor(mediaPath, opts), key =>
    encryptFile(plainUri, mediaPath, key),
  );
  return sealed.sealedBytes;
}

/**
 * Seal the file at `fromUri` for the storage network into `outUri` under the
 * attachment's own `fileKey` (inside `frame` when given), file to file: a
 * recorded memo (a media path) is opened under the account's key on the way, any
 * other file is read as it is.
 */
export async function sealFileForUpload(
  fromUri: string,
  outUri: string,
  fileKey: Uint8Array,
  frame?: FileFrame,
): Promise<SealedFileInfo> {
  try {
    return isSealedMediaPath(fromUri)
      ? await withKey(await keyFor(fromUri), from =>
          reencryptFile(fromUri, outUri, from, fileKey, frame),
        )
      : await encryptFile(fromUri, outUri, fileKey, frame);
  } catch (err) {
    throw unsealFailure(err);
  }
}

/**
 * Make a sealed file that arrived under another key (a downloaded attachment,
 * under its file key) media at rest at `mediaPath`, file to file: opened under
 * `fileKey`, sealed under the account's. The plaintext is never written. A file
 * that does not open is `media.unseal_failed` with the core's reason.
 */
export async function adoptSealedFile(
  fromUri: string,
  fileKey: Uint8Array,
  mediaPath: string,
  opts: NowOrWait = {},
): Promise<SealedFileInfo> {
  requireMediaPath(mediaPath);
  return withKey(await keyFor(mediaPath, opts), async to => {
    try {
      return await reencryptFile(fromUri, mediaPath, fileKey, to);
    } catch (err) {
      throw unsealFailure(err);
    }
  });
}

/**
 * Move a file the app did not write sealed (the recorder's output, a picker
 * copy) to `sealedPath`, sealed, and delete the original. If the seal fails the
 * original is left where it is and the error goes up: the caller decides, and
 * nothing is half-moved (the core writes beside its target and renames).
 */
export async function sealFileInto(plainUri: string, sealedPath: string): Promise<number> {
  const sealed = await sealMediaFile(plainUri, sealedPath);
  await FileSystem.deleteAsync(plainUri, { idempotent: true });
  return sealed.sealedBytes;
}

/**
 * Move a just-recorded voice memo out of the recorder's shared folder into the
 * open account's directory, so it goes with the account (and its conversation)
 * instead of outliving every erase. The recording is SEALED on the way in: the
 * recorder's plaintext file is deleted, and what the account keeps is an
 * envelope the preview and the sender's bubble play through the gate. Returns
 * the new path.
 */
export async function adoptRecordedVoiceMemo(recorderUri: string): Promise<string> {
  // Asked as the recording stops: the vault is open then (the app is in front).
  const account = activeMediaAccount();
  const vaultOpen = account !== null && mediaKeyHeldFor(account);
  const dir = recordedVoiceMemoDir();
  await ensureDir(dir);
  const name = recorderUri.split("/").pop() || `memo-${Date.now()}.m4a`;
  const to = `${dir}${name}`;
  // Its upload too, from the plaintext before it goes, under a key of its own: the send then
  // needs no media key (`presealedMemos.ts`). With the vault closed (not expected in front) the
  // send seals it as before, and that is said.
  if (account !== null && vaultOpen) {
    await presealRecordedMemo(account, recorderUri, to);
  } else {
    logger.warn("voicememo.preseal_skipped", { reason: "vault_closed" });
  }
  await sealFileInto(recorderUri, to);
  return to;
}

// ---------------------------------------------------------------------------
// Readers: into memory
// ---------------------------------------------------------------------------

/**
 * Open the sealed file at `path` into memory — a small one (an avatar, a preview
 * image): one over `IN_MEMORY_MAX_BYTES` is refused `media.too_large_for_memory`
 * before it is read. Throws `media.unseal_failed` with the core's reason.
 */
export async function readSealedMedia(path: string): Promise<Uint8Array> {
  requireMediaPath(path);
  // The key is taken at the use, not before the file is read: a lock while the file is
  // read is "locked", never a file that does not open.
  const info = await FileSystem.getInfoAsync(path);
  if (
    info.exists &&
    "size" in info &&
    typeof info.size === "number" &&
    info.size > IN_MEMORY_MAX_BYTES
  ) {
    throw new PlainMediaError(
      "media.too_large_for_memory",
      `a sealed file of ${info.size} bytes is opened file to file, not into memory`,
    );
  }
  const base64 = await FileSystem.readAsStringAsync(path, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return withKey(await keyFor(path), key => {
    try {
      return decryptBytes(key, new Uint8Array(Buffer.from(base64, "base64")));
    } catch (err) {
      throw unsealFailure(err);
    }
  });
}

/**
 * The bytes behind a small media URI: a sealed file is opened (`readSealedMedia`,
 * bounded), any other file is read as it is. For code that needs a small file's
 * bytes in memory (the login picker's avatar copy) and must not care which kind
 * it was handed.
 */
export async function readMediaBytes(uri: string): Promise<Uint8Array> {
  if (isSealedMediaPath(uri)) return readSealedMedia(uri);
  const base64 = await FileSystem.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return new Uint8Array(Buffer.from(base64, "base64"));
}

// ---------------------------------------------------------------------------
// The gate: plaintext on disk while it is shown
// ---------------------------------------------------------------------------

/** A decrypted file on disk for as long as the holder has not released it. */
export interface PlainMedia {
  /** What the player or viewer is given. For a non-media URI, the URI itself. */
  uri: string;
  /** Let go. The last release of a file deletes it. Idempotent. */
  release: () => Promise<void>;
}

interface LiveFile {
  plain: string;
  refs: number;
  ready: Promise<void>;
  /**
   * A holder shows it while the app is in the background (a call's picture-in-picture
   * window): the background sweep spares it.
   */
  shownInBackground: boolean;
  /**
   * Holders playing it now (a voice memo heard with the screen locked): the background sweep spares it while this is above zero, and only then —
   * unlike `shownInBackground`, it ends when the playback ends.
   */
  playingHolds: number;
  /**
   * Taken by the background sweep: its file is deleted (or will be, once a decrypt still
   * writing it ends), and its holders open it again when the app returns.
   */
  evicted: boolean;
}

/** Sealed path → the plaintext file shown for it, shared by everyone showing it. */
const live = new Map<string, LiveFile>();
let fileCounter = 0;

/**
 * The hand-off directories (`plain/handoff/<id>/`, by id) whose caller has not
 * yet discarded or left them: the sweep spares them.
 */
const ownedHandOffs = new Set<string>();

/** The directory hand-off copies live in, one sub-directory each. */
const HANDOFF_DIR = "handoff";

/**
 * Whether `name`, an entry of `plain/`, is the file a decrypt is still WRITING
 * for the live file `liveName`. The core writes beside its target and
 * renames onto it when done (`PartFile` in native/crypto-core/src/stream.rs:
 * `<target>.<pid>-<n>.part`), so while a decrypt runs the target is not there yet
 * and its partial file is. The live entry is registered under its target's name
 * BEFORE the decrypt starts (`openPlainMedia`), so the sweep knows the target; a
 * partial file is one that names that target, a dot, anything, and `.part`.
 * Nothing else the sweep meets is spared on its name.
 */
export function isPartialOf(name: string, liveName: string): boolean {
  if (!name.startsWith(`${liveName}.`)) return false;
  const rest = name.slice(liveName.length + 1);
  return rest.length > ".part".length && rest.endsWith(".part");
}

async function ensurePlainDirectory(): Promise<string> {
  const dir = plainDirectory();
  const info = await FileSystem.getInfoAsync(dir);
  if (info.exists && info.isDirectory) return dir;
  await ensureDir(dir);
  await protectPath(dir);
  return dir;
}

/** Open a sealed media file into `plain`, file to file, under its key. */
async function openInto(sealed: string, plain: string): Promise<void> {
  requireMediaPath(sealed);
  await withKey(await keyFor(sealed), async key => {
    try {
      await decryptFile(sealed, plain, key);
    } catch (err) {
      throw await missingOrUnsealFailure(err, sealed);
    }
  });
}

/**
 * A core I/O failure on a sealed file that is not on disk is `media.file_missing`,
 * judged by asking the disk after the failure, never by the error's text; any other
 * failure is `unsealFailure`'s.
 */
async function missingOrUnsealFailure(err: unknown, sealed: string): Promise<unknown> {
  if (err instanceof SealedFileIoError) {
    const info = await FileSystem.getInfoAsync(sealed);
    if (!info.exists) {
      return new PlainMediaError("media.file_missing", "the sealed file is not on this device");
    }
  }
  return unsealFailure(err);
}

async function writeProtectedPlain(sealed: string, plain: string): Promise<void> {
  // A locked iPhone (a ring woke the app) refuses a new file in `plain/`, whose
  // class is `complete`: the copy is made at the unlock, not failed.
  await whenProtectedDataAvailable();
  await ensurePlainDirectory();
  await openInto(sealed, plain);
  await protectPath(plain);
}

function plainNameFor(sealed: string): string {
  const digest = bytesToHex(sha256(new TextEncoder().encode(sealed))).slice(0, 16);
  fileCounter += 1;
  // A new name per materialisation: a release that is still deleting the last
  // one can never delete the file a later open has just written.
  return `${digest}-${fileCounter}${safeName(extensionOf(sealed))}`;
}

async function releaseLive(sealed: string, file: LiveFile): Promise<void> {
  file.refs -= 1;
  if (file.refs > 0) return;
  if (live.get(sealed) === file) live.delete(sealed);
  await FileSystem.deleteAsync(file.plain, { idempotent: true });
}

/**
 * The file to show for `uri`. For a media path: the decrypted copy under
 * `plain/` (made now, or the one another consumer already holds), counted until
 * `release`. For anything else: `uri`, untouched.
 */
export async function openPlainMedia(
  uri: string,
  opts: { shownInBackground?: boolean } = {},
): Promise<PlainMedia> {
  if (!isSealedMediaPath(uri)) return { uri, release: async () => {} };
  let file = live.get(uri);
  if (!file) {
    const plain = `${plainDirectory()}${plainNameFor(uri)}`;
    file = {
      plain,
      refs: 0,
      ready: Promise.resolve(),
      shownInBackground: false,
      playingHolds: 0,
      evicted: false,
    };
    live.set(uri, file);
    file.ready = writeProtectedPlain(uri, plain);
    // Said ONCE, here, for the one open every holder of this path shares: a chat shows the
    // same avatar in several places, and each holder used to log the same missing file as
    // an error. The holders' own retry fetches it again (UserAvatar), nothing else.
    file.ready.catch(err => {
      if (err instanceof PlainMediaError && err.code === "media.file_missing") {
        logger.warn("media.plain_file_missing", { area: mediaAreaOf(uri) });
      }
    });
  }
  if (opts.shownInBackground) file.shownInBackground = true;
  file.refs += 1;
  const held = file;
  try {
    await held.ready;
  } catch (err) {
    // Whatever the write left (a partial file) goes with the last holder.
    await releaseLive(uri, held).catch(deleteErr =>
      logger.warn("media.plain_delete_failed", { error: String(deleteErr) }),
    );
    throw err;
  }
  let released = false;
  return {
    uri: held.plain,
    release: async () => {
      if (released) return;
      released = true;
      await releaseLive(uri, held);
    },
  };
}

/** Show `uri` to `work` and release it, whatever `work` does. */
export async function withPlainMedia<T>(
  uri: string,
  work: (plainUri: string) => Promise<T>,
): Promise<T> {
  const media = await openPlainMedia(uri);
  try {
    return await work(media.uri);
  } finally {
    await media.release();
  }
}

// ---------------------------------------------------------------------------
// Hand-offs: a copy another app or the system reads
// ---------------------------------------------------------------------------

/** A decrypted copy under a name of the caller's choosing, for something outside the app. */
export interface HandOffCopy {
  uri: string;
  /** Delete it now — for a caller that knows the other side is done. Idempotent. */
  discard: () => Promise<void>;
  /**
   * Give it up without deleting it — for a caller that handed it to another app
   * and will never be told when that app is done (an Android VIEW intent): the
   * next background-return sweep ends it. Until this or `discard`, no sweep does.
   */
  leaveToSweep: () => void;
}

/**
 * A decrypted copy of `uri` named `fileName`, for the share sheet, the media
 * library, Quick Look or another app. Its own directory under `plain/handoff/`
 * (a name can repeat; the previewer shows it as the title, so it must be the
 * human one), made safe to be exactly one path segment (`previewFileName`).
 *
 * Owned by the caller until it `discard`s or `leaveToSweep`s it: the
 * sweep on a return from the background used to take every hand-off, so a
 * document open in Quick Look, or a file the share sheet was still handing over
 * when the app came back, lost its file under the reader. A source that is not a
 * media path (a file the user just picked) is copied the same way, so what leaves
 * the app always leaves from `plain/`.
 */
export async function handOffCopy(uri: string, fileName: string): Promise<HandOffCopy> {
  const id = bytesToHex(randomBytes(8));
  // Owned before the directory exists: a sweep between the mkdir and the copy
  // must not take it.
  ownedHandOffs.add(id);
  const dir = `${await ensurePlainDirectory()}${HANDOFF_DIR}/${id}/`;
  const discard = async () => {
    await FileSystem.deleteAsync(dir, { idempotent: true });
    ownedHandOffs.delete(id);
  };
  try {
    await ensureDir(dir);
    await protectPath(dir);
    const target = `${dir}${previewFileName(fileName)}`;
    if (isSealedMediaPath(uri)) {
      await openInto(uri, target);
    } else {
      await FileSystem.copyAsync({ from: uri, to: target });
    }
    await protectPath(target);
    return {
      uri: target,
      discard,
      leaveToSweep: () => {
        ownedHandOffs.delete(id);
      },
    };
  } catch (err) {
    // Whatever the copy left goes now; the error goes up.
    await discard().catch(deleteErr =>
      logger.warn("media.handoff_delete_failed", { error: String(deleteErr) }),
    );
    throw err;
  }
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

/**
 * Empty `plain/` of everything nobody holds. At launch nothing is held, so it
 * empties the directory; when the app returns from the background it spares
 * exactly what is held: the files on screen, the partial file of a decrypt still
 * writing one of them (`isPartialOf`), and every hand-off copy its
 * caller has not discarded or left (`handOffCopy`). Resolves with how many
 * entries it removed (a hand-off directory counts as one).
 *
 * `takeOwnedHandOffs`: an ERASE (Forget, Vanish, duress) ends the hand-offs too.
 * A plaintext copy of the erased account's file must not outlive the erase
 * because a previewer was still open on it; the reader keeps what it already
 * opened, and its caller's later `discard` finds nothing to delete.
 *
 * An entry that cannot be deleted THROWS after the rest were tried: a leftover
 * plaintext file is the thing this module exists to prevent, and the next sweep
 * finds it again.
 */
export async function sweepPlainMedia(opts: { takeOwnedHandOffs?: boolean } = {}): Promise<number> {
  const dir = plainDirectory();
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) return 0;
  // Asked of the live copies at each entry, not of a list taken before the directory was read:
  // a copy opened while the sweep awaits the disk is live by the time its name is reached, and
  // a list taken earlier would delete it from under the image that was just handed it.
  // MUTATION: the live names read once, before the listing — a copy opened meanwhile is deleted.
  const spared = (name: string) =>
    Array.from(live.values()).some(file => {
      const liveName = file.plain.slice(dir.length);
      return name === liveName || isPartialOf(name, liveName);
    });
  let removed = 0;
  let failed: unknown = null;
  const remove = async (path: string) => {
    try {
      await FileSystem.deleteAsync(path, { idempotent: true });
      removed += 1;
    } catch (err) {
      failed = err;
    }
  };
  for (const name of await FileSystem.readDirectoryAsync(dir)) {
    if (spared(name)) continue;
    if (name === HANDOFF_DIR && !opts.takeOwnedHandOffs && ownedHandOffs.size > 0) {
      // Only the copies nobody owns any more; the directory stays for the rest.
      const handoffs = `${dir}${HANDOFF_DIR}/`;
      for (const id of await FileSystem.readDirectoryAsync(handoffs)) {
        if (!ownedHandOffs.has(id)) await remove(`${handoffs}${id}`);
      }
      continue;
    }
    await remove(`${dir}${name}`);
  }
  if (opts.takeOwnedHandOffs) ownedHandOffs.clear();
  if (failed !== null) throw failed;
  return removed;
}

// ---------------------------------------------------------------------------
// Into the background
// ---------------------------------------------------------------------------

/**
 * Moves each time the app comes back with files the background sweep took from their
 * holders: a holder that showed one opens it again (`usePlainMediaState` keys on it).
 */
let returnEpoch = 0;
let evictedSinceReturn = false;
const returnListeners = new Set<() => void>();

/** The epoch the mounted holders read (`useSyncExternalStore`). */
export function plainMediaReturnEpoch(): number {
  return returnEpoch;
}

/** Hear the app come back after the background sweep took held files. Returns the disposer. */
export function onPlainMediaReturn(listener: () => void): () => void {
  returnListeners.add(listener);
  return () => {
    returnListeners.delete(listener);
  };
}

/**
 * The app is back in front: if the background sweep took files their holders still
 * showed, the holders are told to open them again. Nothing when it took none.
 */
export function plainMediaReturned(): void {
  if (!evictedSinceReturn) return;
  evictedSinceReturn = false;
  returnEpoch += 1;
  for (const listener of returnListeners) listener();
}

/**
 * Keep the decrypted copy of `uri` through the background sweep while it PLAYS
 * (a voice memo heard with the screen locked): without it the lock deleted the file
 * under the player, and the memo stopped. The release ends it;
 * a release while the app is still in the background is the caller's cue to sweep
 * again, so the file goes as soon as nothing plays it. A path with no decrypted copy
 * held now is nothing to keep (the release is then a no-op).
 */
export function keepPlainMediaWhilePlaying(uri: string): () => void {
  const file = live.get(uri);
  if (!file) return () => {};
  // Also a holder (a ref): a view re-opening its copy at the return releases its
  // own ref first, and the file must not reach zero holders under the player.
  file.playingHolds += 1;
  file.refs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    file.playingHolds = Math.max(0, file.playingHolds - 1);
    void releaseLive(uri, file).catch(err =>
      logger.warn("media.plain_delete_failed", { error: String(err) }),
    );
  };
}

/**
 * Whether the gate holds any decrypted copy now (one a sweep has not taken): a close with no
 * vault open still sweeps then (`historyDrain.ts`), so a sweep that failed or was deferred is
 * tried again at the next close.
 */
export function plainCopiesHeld(): boolean {
  return live.size > 0;
}

/**
 * Whether the decrypted copy at `plain` is still the live, unevicted one for `uri`:
 * a copy the background sweep kept (it was playing, or shown in the background) is
 * still valid at the return and need not look "loading" while it is opened again.
 */
export function plainCopyStillLive(uri: string, plain: string): boolean {
  const file = live.get(uri);
  return !!file && !file.evicted && file.plain === plain;
}

/** What the background sweep did, for its log line. */
export interface BackgroundSweepResult {
  /** Entries of `plain/` removed: loose files and the files held on screen. */
  removed: number;
  /** Held files taken from their holders (they open again on return). */
  evicted: number;
  /** Held files a decrypt is still writing: deleted when it ends. */
  deferred: number;
  /** Held files shown or played while in the background (a call's picture-in-picture, a memo playing): kept. */
  keptShownInBackground: number;
}

/**
 * The vaults closed (`plainMediaVaultsClosed`), or a memo stopped playing behind: empty
 * `plain/` of everything that is not shown there.
 *
 * On Android `plain/` has no protection class: a decrypted picture left on disk is
 * readable from a copy of the app's data while the phone is locked.
 * The foreground sweep spares what a mounted view holds, because it is on screen; in
 * the background nothing is, so those files go too. Their holders keep a path that no
 * longer exists until the app returns, when `plainMediaReturned` has them open it
 * again. Spared: a file a holder shows in the background (`shownInBackground`, the
 * picture-in-picture window), and `handoff/` — a copy another app may be reading now
 * (the share sheet, an Android VIEW intent), which the next return's sweep ends once
 * its caller gave it up. A decrypt still writing a held file is not interrupted: its
 * file is deleted when it ends.
 *
 * Throws after trying every entry if one could not be deleted (the next sweep finds it).
 */
export async function sweepPlainMediaForBackground(): Promise<BackgroundSweepResult> {
  const result: BackgroundSweepResult = {
    removed: 0,
    evicted: 0,
    deferred: 0,
    keptShownInBackground: 0,
  };
  const dir = plainDirectory();
  const kept: string[] = [];
  const writing: string[] = [];
  const judged = new Set<LiveFile>();
  // One rule for every held copy, whenever the sweep meets it: kept while it is shown or played
  // in the background, otherwise taken from its holders (and, still being written, deleted when
  // the write ends).
  const judge = async (sealed: string, file: LiveFile): Promise<void> => {
    if (judged.has(file)) return;
    judged.add(file);
    const name = file.plain.slice(dir.length);
    if (file.shownInBackground || file.playingHolds > 0) {
      kept.push(name);
      result.keptShownInBackground += 1;
      return;
    }
    // Taken from the map: the next open makes a new file under a new name, and the
    // holders' releases find nothing of theirs to delete but their own path.
    if (live.get(sealed) === file) live.delete(sealed);
    file.evicted = true;
    evictedSinceReturn = true;
    result.evicted += 1;
    let settled = false;
    file.ready.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    // A microtask turn: a decrypt that already ended has settled by now.
    await Promise.resolve();
    if (!settled) {
      result.deferred += 1;
      writing.push(name);
      const plain = file.plain;
      void file.ready
        .catch(() => undefined)
        .then(() => FileSystem.deleteAsync(plain, { idempotent: true }))
        .catch(err => logger.warn("media.plain_delete_failed", { error: String(err) }));
    }
  };
  for (const [sealed, file] of Array.from(live.entries())) await judge(sealed, file);
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) return result;
  const spared = (name: string) =>
    name === HANDOFF_DIR ||
    kept.some(k => name === k || isPartialOf(name, k)) ||
    writing.some(w => name === w || isPartialOf(name, w));
  let failed: unknown = null;
  for (const name of await FileSystem.readDirectoryAsync(dir)) {
    // A copy opened while the sweep awaited the disk is judged by the same rule before its file
    // is touched: deleted from under a holder that still has it in the map, a failed read of it
    // would be taken for a bad sealed file (the copy is "live") and its cache cleared.
    // MUTATION: the held copies read once, before the awaits — a copy opened meanwhile is
    // deleted while it is still the live one.
    for (const [sealed, file] of Array.from(live.entries())) {
      const liveName = file.plain.slice(dir.length);
      if (name === liveName || isPartialOf(name, liveName)) await judge(sealed, file);
    }
    if (spared(name)) continue;
    try {
      await FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true });
      result.removed += 1;
    } catch (err) {
      failed = err;
    }
  }
  if (failed !== null) throw failed;
  return result;
}

/**
 * The history vaults closed (the screen off, a lock, the user leaving; `historyDrain.ts`), or the
 * user left with no vault wired (the login picker; `usePlainMediaSweep.ts`): the
 * decrypted copies go with them, at once, so a copy lives exactly as long as the key that opened
 * it is held. On Android `plain/` has no protection class: a picture left on disk is readable from
 * a copy of the app's data while the phone is locked. A held excursion (a photo picker) keeps the
 * vault open, and with it the copies on screen: nothing to open again on the way back. Spared,
 * as in `sweepPlainMediaForBackground`: a picture shown in the background and a memo playing.
 *
 * iOS keeps them: every file there is `NSFileProtectionComplete`, unreadable once the phone is
 * locked, and the background is where an iPhone rings and plays.
 * MUTATION: swept on every move to the background — the picker's return finds every picture gone.
 */
export function plainMediaVaultsClosed(reason: "device" | "background"): void {
  if (Platform.OS !== "android") return;
  sweepPlainMediaForBackground().then(
    result => logger.info("media.plain_background_sweep", { ...result, reason }),
    err => logger.warn("media.plain_sweep_failed", { when: "vault_closed", error: String(err) }),
  );
}

/** The registry's refusal by the name a `media.unseal_failed` carries (`UnsealReason`). */
function unsealReasonOf(kind: SuiteRefusal["kind"]): UnsealReason {
  switch (kind) {
    case "missing":
      return "MissingSuiteError";
    case "unsupported":
      return "UnsupportedSuiteError";
    case "wrong-scope":
      return "SuiteScopeError";
    case "mismatch":
      return "SuiteMismatchError";
    default:
      return unhandledSuiteRefusal(kind);
  }
}
