/**
 * A recorded voice memo's upload, sealed when the recording stops.
 *
 * The memo the account keeps is sealed under the media key (`adoptRecordedVoiceMemo`), so
 * sealing its upload at the send had to open it with that key: a memo sent and the phone locked
 * at once (or the app's background time over) could not go. When the recording stops the app is
 * in front and the recorder's plaintext is still there, so the upload is sealed from it straight
 * away under a fresh key of its own, as a picked photo's is at its send, and kept as ciphertext
 * in the account's `presealed/` directory. The send takes it (`takePresealedUpload`) and needs
 * no media key; the media-key memo stays the sender's own copy for playback.
 *
 * The key is held in memory only: a memo in the composer does not outlive the process, and a
 * blob whose key is gone is nothing anyone can open. So a blob this process does not know is a
 * leftover and the sweep deletes it (`sweepPresealedUploads`); a memo deleted from the composer
 * deletes its blob (`discardPresealedUpload`); every erase deletes the directory.
 */

import * as FileSystem from "expo-file-system/legacy";

import { logger } from "@/infrastructure/logger";
import { encryptFile, generateFileKey, type SealedFileInfo } from "@/data/crypto/core/files";
import { ensureDir, presealedUploadsDirFor, safeName } from "./mediaPaths";

export interface PresealedUpload {
  accountId: string;
  /** The sealed upload, ciphertext under `key`. */
  blobPath: string;
  key: Uint8Array;
  info: SealedFileInfo;
}

/** A presealed upload handed to a send: `settled` once its blob is moved (or given up). */
export interface TakenPresealedUpload extends PresealedUpload {
  settled(): void;
}

/** By the memo's path (what the composer sends). */
const byMemo = new Map<string, PresealedUpload>();
/** Blobs being written, or moved by a send: the sweep leaves them, and their partial files. */
const writing = new Set<string>();
/** Moves at each erase of an account's blobs: a write begun before one keeps nothing. */
const eraseGeneration = new Map<string, number>();
/** Moves at each close of the vault (a device lock, or the app behind): a sealing still in
 * flight at one keeps nothing. */
let closeGeneration = 0;

function blobPathFor(accountId: string, memoUri: string): string {
  const name = memoUri.split("/").pop() || `memo-${Date.now()}`;
  return `${presealedUploadsDirFor(accountId)}${safeName(name)}.bin`;
}

/**
 * Seal the upload of the memo about to be kept at `memoUri`, from the recorder's plaintext at
 * `plainUri` (before it is deleted), under a fresh file key. A failure is said and costs only
 * this: the send then seals it as it did before.
 */
export async function presealRecordedMemo(
  accountId: string,
  plainUri: string,
  memoUri: string,
): Promise<void> {
  const blobPath = blobPathFor(accountId, memoUri);
  const generation = eraseGeneration.get(accountId) ?? 0;
  const closedAt = closeGeneration;
  writing.add(blobPath);
  const key = generateFileKey();
  try {
    await ensureDir(presealedUploadsDirFor(accountId));
    const info = await encryptFile(plainUri, blobPath, key);
    // An erase that ran meanwhile wins: nothing it erased is written back.
    if ((eraseGeneration.get(accountId) ?? 0) !== generation) {
      key.fill(0);
      await FileSystem.deleteAsync(presealedUploadsDirFor(accountId), { idempotent: true });
      return;
    }
    // A close of the vault that came meanwhile dropped what no send had taken: this goes the
    // same way.
    if (closeGeneration !== closedAt) {
      key.fill(0);
      await FileSystem.deleteAsync(blobPath, { idempotent: true });
      return;
    }
    byMemo.set(memoUri, { accountId, blobPath, key, info });
  } catch (err) {
    key.fill(0);
    await FileSystem.deleteAsync(blobPath, { idempotent: true }).catch(() => undefined);
    logger.warn("voicememo.preseal_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    writing.delete(blobPath);
  }
}

/**
 * The memo's sealed upload, handed over once (the caller owns the blob and the key from here):
 * null when it has none (sealed before, or the recording stopped with the vault closed).
 */
export function takePresealedUpload(
  accountId: string,
  memoUri: string,
): TakenPresealedUpload | null {
  const pre = byMemo.get(memoUri);
  if (!pre || pre.accountId !== accountId) return null;
  byMemo.delete(memoUri);
  // Left alone by the sweep until the send has moved it.
  writing.add(pre.blobPath);
  return { ...pre, settled: () => writing.delete(pre.blobPath) };
}

/**
 * The vault closed (a device lock, or the app behind): every sealed upload no send has taken
 * goes, with its key. A memo still in the composer is sealed again by its send, the old way (the
 * app is in front and open then).
 */
export async function dropUntakenPresealedUploads(): Promise<void> {
  closeGeneration += 1;
  const untaken = [...byMemo.values()];
  byMemo.clear();
  for (const pre of untaken) {
    pre.key.fill(0);
    await FileSystem.deleteAsync(pre.blobPath, { idempotent: true }).catch(() => undefined);
  }
}

/** The memo left the composer unsent: its sealed upload goes, and its key. */
export async function discardPresealedUpload(memoUri: string): Promise<void> {
  const pre = byMemo.get(memoUri);
  if (!pre) return;
  byMemo.delete(memoUri);
  pre.key.fill(0);
  await FileSystem.deleteAsync(pre.blobPath, { idempotent: true });
}

/** Every sealed memo upload of `accountId`: every erase, and a logout. */
export async function erasePresealedUploads(accountId: string): Promise<void> {
  eraseGeneration.set(accountId, (eraseGeneration.get(accountId) ?? 0) + 1);
  for (const [memo, pre] of byMemo) {
    if (pre.accountId !== accountId) continue;
    pre.key.fill(0);
    byMemo.delete(memo);
  }
  if (!FileSystem.documentDirectory) return;
  await FileSystem.deleteAsync(presealedUploadsDirFor(accountId), { idempotent: true });
}

/** The core's partial file of `blobPath` while it writes it (`<target>.<pid>-<n>.part`). */
const isPartOf = (path: string, blobPath: string): boolean =>
  path.startsWith(`${blobPath}.`) && path.endsWith(".part");

// Asked at each entry, never once before the loop: a delete below is awaited, and a memo
// sealed meanwhile is held by then.
// MUTATION: asked once before the loop — a blob registered during a delete is swept.
const held = (path: string): boolean => {
  if (writing.has(path)) return true;
  for (const pre of byMemo.values()) if (pre.blobPath === path) return true;
  // MUTATION: the partial file not spared — a sealing in flight loses its file.
  for (const blobPath of writing) if (isPartOf(path, blobPath)) return true;
  return false;
};

/** Delete every blob of `accountId` this process holds no key for: no one can open it. */
export async function sweepPresealedUploads(accountId: string): Promise<number> {
  const dir = presealedUploadsDirFor(accountId);
  let names: string[];
  try {
    names = await FileSystem.readDirectoryAsync(dir);
  } catch {
    return 0;
  }
  let swept = 0;
  for (const name of names) {
    const path = `${dir}${name}`;
    if (held(path)) continue;
    await FileSystem.deleteAsync(path, { idempotent: true });
    swept += 1;
  }
  if (swept > 0) logger.info("voicememo.presealed_swept", { swept });
  return swept;
}

/**
 * Claim, at the tap and before anything waits, the sealed uploads of the memos a send carries:
 * a close of the vault (a device lock, or the app behind) that lands while the send prepares
 * (its tier, its quota, its compression) then finds them taken and leaves them
 * (`dropUntakenPresealedUploads`). The send hands each to its seal; one it does not reach is
 * released (`releaseTakenPresealedUpload`).
 */
export function claimPresealedUploads(
  accountId: string,
  memoUris: readonly string[],
): Map<string, TakenPresealedUpload> {
  const claimed = new Map<string, TakenPresealedUpload>();
  for (const uri of memoUris) {
    const taken = takePresealedUpload(accountId, uri);
    if (taken) claimed.set(uri, taken);
  }
  return claimed;
}

/** A claimed upload no seal took over: its blob and key go (a retry seals the memo again). */
export async function releaseTakenPresealedUpload(taken: TakenPresealedUpload): Promise<void> {
  taken.settled();
  taken.key.fill(0);
  await FileSystem.deleteAsync(taken.blobPath, { idempotent: true });
}
