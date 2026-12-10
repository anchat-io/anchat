/**
 * The sender's own copy of an attachment, owed when it could not be written at the send.
 *
 * The send never depends on it. The upload is sealed under the file's own key and goes to the
 * recipients whatever the vault does; the own copy (what draws the sender's bubble from this
 * device) is sealed under the account's media key, which is gone while the vault is closed (the
 * phone locked during the send, or the app's background time ran out). Then the copy is OWED:
 * the file it is to be sealed from is kept in the account's `owed/` directory with a record of
 * where the copy goes, and every opening of the vault pays what is owed, then deletes both.
 *
 * Kept on disk, not in memory, so a restart owes it still. Erased with the account (the
 * directory is under `outgoingRootFor`, which every erase deletes) and at a logout
 * (`eraseOwedOwnCopies`). A record whose attachment is no longer held, past `OWED_MAX_AGE_MS`,
 * is deleted with its file unpaid; so is a file no record names, past the same age.
 *
 * Until it is paid the bubble draws as it does before an own copy exists (`isOwnCopyOwed`).
 */

import * as FileSystem from "expo-file-system/legacy";

import { logger } from "@/infrastructure/logger";
import { ensureDir, owedOwnCopiesDirFor, owedOwnCopyPathsFor } from "@/shared/mediaPaths";

/** A leftover owed file older than this, whose message is gone, is deleted. */
export const OWED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type OwedKind = "image" | "video" | "audio" | "file";

export interface OwedOwnCopy {
  attachmentId: string;
  /** Where the own copy goes (`sentOriginalPathFor`). */
  localUri: string;
  kind: OwedKind;
  /** When it was owed (ms since the epoch). */
  owedAt: number;
}

export interface PayDeps {
  /** Whether the attachment is still held (its message not gone). */
  attachmentHeld: (attachmentId: string) => Promise<boolean>;
  /** Seal `fromUri` into `localUri` under the media key held NOW (`media.locked` otherwise). */
  sealOwnCopy: (fromUri: string, localUri: string) => Promise<void>;
  /** A video's own thumbnail, from its source: optional, a failure costs only the thumbnail. */
  ownVideoThumbnail?: (fromUri: string, attachmentId: string) => Promise<void>;
  now: () => number;
}

const sourcePath = (accountId: string, id: string) => owedOwnCopyPathsFor(accountId, id)[0];
const recordPath = (accountId: string, id: string) => owedOwnCopyPathsFor(accountId, id)[1];

/** The owed attachment ids by account, as this process knows them (for the bubbles). */
const owedIds = new Map<string, Set<string>>();
let owedEpoch = 0;
const owedListeners = new Set<() => void>();

function changed(): void {
  owedEpoch += 1;
  for (const cb of [...owedListeners]) cb();
}

/** Whether the sender's own copy of `attachmentId` is owed (not written yet). */
export function isOwnCopyOwed(attachmentId: string | null | undefined): boolean {
  if (!attachmentId) return false;
  for (const ids of owedIds.values()) if (ids.has(attachmentId)) return true;
  return false;
}

/** Moves when what is owed changes (a copy owed or paid): a bubble draws again. */
export function owedOwnCopiesEpoch(): number {
  return owedEpoch;
}

export function onOwedOwnCopiesChanged(cb: () => void): () => void {
  owedListeners.add(cb);
  return () => {
    owedListeners.delete(cb);
  };
}

/**
 * Owe the own copy of `attachmentId`: its source is copied into the account's `owed/`
 * directory (the picker's and the compressor's copies are spent after the send) and its record
 * written after it, so a record always names a source that is there.
 */
export async function oweOwnCopy(
  accountId: string,
  copy: Omit<OwedOwnCopy, "owedAt">,
  fromUri: string,
  now: number = Date.now(),
): Promise<void> {
  await ensureDir(owedOwnCopiesDirFor(accountId));
  await FileSystem.copyAsync({ from: fromUri, to: sourcePath(accountId, copy.attachmentId) });
  const record: OwedOwnCopy = { ...copy, owedAt: now };
  await FileSystem.writeAsStringAsync(
    recordPath(accountId, copy.attachmentId),
    JSON.stringify(record),
  );
  let ids = owedIds.get(accountId);
  if (!ids) owedIds.set(accountId, (ids = new Set()));
  // Known before this pass and not on disk any more (erased with their message): not owed.
  const knownBefore = new Set(ids);
  const onDisk = new Set<string>();
  ids.add(copy.attachmentId);
  logger.info("attachment.own_copy_owed", { kind: copy.kind });
  changed();
}

/** Drop what is owed for `attachmentId` (its send was not written, or was cancelled). */
export async function discardOwedOwnCopy(accountId: string, attachmentId: string): Promise<void> {
  await FileSystem.deleteAsync(sourcePath(accountId, attachmentId), { idempotent: true });
  await FileSystem.deleteAsync(recordPath(accountId, attachmentId), { idempotent: true });
  if (owedIds.get(accountId)?.delete(attachmentId)) changed();
}

/** Everything owed by `accountId`, its plaintext sources included: every erase, and a logout. */
export async function eraseOwedOwnCopies(accountId: string): Promise<void> {
  // No documents directory (a platform without one): nothing was ever owed there.
  if (!FileSystem.documentDirectory) return;
  await FileSystem.deleteAsync(owedOwnCopiesDirFor(accountId), { idempotent: true });
  if (owedIds.delete(accountId)) changed();
}

async function readRecord(path: string): Promise<OwedOwnCopy | null> {
  try {
    const parsed = JSON.parse(await FileSystem.readAsStringAsync(path)) as OwedOwnCopy;
    return typeof parsed?.attachmentId === "string" && typeof parsed.localUri === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

const paying = new Map<string, Promise<number>>();

/**
 * Write every own copy `accountId` owes, from its kept source, then delete both; answers how
 * many were paid. Run at each opening of the account's vault (the media key held). A copy that
 * cannot be written now stays owed for the next opening. Single flight per account.
 */
export function payOwedOwnCopies(accountId: string, deps: PayDeps): Promise<number> {
  const inFlight = paying.get(accountId);
  if (inFlight) return inFlight;
  const run = payAll(accountId, deps).finally(() => paying.delete(accountId));
  paying.set(accountId, run);
  return run;
}

async function payAll(accountId: string, deps: PayDeps): Promise<number> {
  const dir = owedOwnCopiesDirFor(accountId);
  let names: string[];
  try {
    names = await FileSystem.readDirectoryAsync(dir);
  } catch {
    // Nothing owed (the directory is gone with its account, or never made).
    if (owedIds.get(accountId)?.size) {
      owedIds.delete(accountId);
      changed();
    }
    return 0;
  }
  let ids = owedIds.get(accountId);
  if (!ids) owedIds.set(accountId, (ids = new Set()));
  // Known before this pass and not on disk any more (erased with their message): not owed.
  const knownBefore = new Set(ids);
  const onDisk = new Set<string>();
  let paid = 0;
  const named = new Set<string>();
  for (const name of names.filter(n => n.endsWith(".json"))) {
    const record = await readRecord(`${dir}${name}`);
    if (!record) {
      await FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true });
      continue;
    }
    const src = sourcePath(accountId, record.attachmentId);
    named.add(src);
    onDisk.add(record.attachmentId);
    const old = deps.now() - record.owedAt > OWED_MAX_AGE_MS;
    if (!(await deps.attachmentHeld(record.attachmentId))) {
      // Its message is gone: past the bound the leftover goes (younger, its row may still be
      // on its way: the send writes the message after the seal).
      if (old) {
        await discardOwedOwnCopy(accountId, record.attachmentId);
        logger.info("attachment.own_copy_dropped", { reason: "message_gone" });
      } else {
        ids.add(record.attachmentId);
      }
      continue;
    }
    try {
      await deps.sealOwnCopy(src, record.localUri);
    } catch (err) {
      ids.add(record.attachmentId);
      logger.info("attachment.own_copy_still_owed", {
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (record.kind === "video" && deps.ownVideoThumbnail) {
      await deps.ownVideoThumbnail(src, record.attachmentId).catch(err =>
        logger.warn("attachment.own_thumbnail_not_kept", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    await discardOwedOwnCopy(accountId, record.attachmentId);
    paid += 1;
  }
  // A source no record names (a crash between the copy and its record), past the bound.
  for (const name of names.filter(n => n.endsWith(".src"))) {
    const path = `${dir}${name}`;
    if (named.has(path)) continue;
    const info = await FileSystem.getInfoAsync(path);
    const modified = info.exists && "modificationTime" in info ? info.modificationTime * 1000 : 0;
    if (deps.now() - modified > OWED_MAX_AGE_MS) {
      await FileSystem.deleteAsync(path, { idempotent: true });
    }
  }
  for (const id of knownBefore) if (!onDisk.has(id)) ids.delete(id);
  if (paid > 0) logger.info("attachment.own_copies_paid", { paid, still_owed: ids.size });
  changed();
  return paid;
}
