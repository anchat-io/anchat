/**
 * The sender's own copy of an attachment, owed when it could not be written at the send.
 *
 * The send never depends on it. The upload is sealed under the file's own key and goes to the
 * recipients whatever the vault does; the own copy (what draws the sender's bubble from this
 * device) is sealed under the account's media key, which is gone while the vault is closed (the
 * phone locked during the send, or the app's background time ran out). Then the copy is OWED.
 *
 * NO PLAINTEXT IS KEPT FOR IT. What is kept is the attachment's sealed upload (a copy of the
 * outbox's ciphertext, and a video's sealed thumbnail), and the file key that opens it is kept
 * sealed in the account's history (`HistoryVault.seal`: the inbox form while the vault is
 * closed, which only the open vault reads). A locked phone holds nothing here it can read. Every
 * opening of the vault pays what is owed: the key is opened, the ciphertext re-sealed under the
 * media key file to file (`adoptSealedFile`), then everything kept for it is deleted.
 *
 * Kept on disk, so a restart owes it still. Erased with its message (`filesOfAttachment` names
 * its files), with the account (the directory is under `outgoingRootFor`) and at the start of
 * every teardown (`eraseOwedOwnCopies`). Bounded: a copy that keeps failing for a reason other
 * than the lock (`OWED_MAX_FAILURES`), or that is older than `OWED_MAX_AGE_MS`, is given up (the
 * bubble then draws the stored file, as any other device does); a file no record names goes at
 * the same age.
 *
 * Until it is paid the bubble draws as it does before an own copy exists (`isOwnCopyOwed`).
 */

import * as FileSystem from "expo-file-system/legacy";

import { logger } from "@/infrastructure/logger";
import { ensureDir, owedOwnCopiesDirFor, owedOwnCopyPathsFor } from "@/shared/mediaPaths";

/** A record older than this is given up; so is a leftover file no record names. */
export const OWED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Writes that failed for a reason other than the lock before a copy is given up. */
export const OWED_MAX_FAILURES = 5;

export type OwedKind = "image" | "video" | "audio" | "file";

export interface OwedOwnCopy {
  attachmentId: string;
  /** Where the own copy goes (`sentOriginalPathFor`). */
  localUri: string;
  kind: OwedKind;
  /** When it was owed (ms since the epoch). */
  owedAt: number;
  /** The file key the kept ciphertext opens with, sealed in the account's history. */
  sealedKey: string;
  /** A video's sealed thumbnail's key, sealed the same way (the thumbnail kept beside it). */
  thumbSealedKey?: string;
  /** Writes that failed for a reason other than the lock. */
  failures?: number;
}

/** The account's history, as an owed copy's keys are kept in it. */
export interface OwedKeyVault {
  /** The inbox form while the vault is closed: readable only once it opens. */
  seal(bytes: Uint8Array): string;
  /** `HistoryLockedError` while closed. */
  open(sealed: string): Uint8Array;
}

export interface PayDeps {
  /** Whether the attachment is still held (its message not gone). */
  attachmentHeld: (attachmentId: string) => Promise<boolean>;
  /** Re-seal the kept ciphertext (under `fileKey`) into `localUri` under the media key. */
  writeOwnCopy: (fromUri: string, fileKey: Uint8Array, localUri: string) => Promise<void>;
  /** A video's own thumbnail, from its kept sealed thumbnail. */
  writeOwnThumbnail?: (fromUri: string, fileKey: Uint8Array, attachmentId: string) => Promise<void>;
  /** The own copy (and thumbnail) written for a message deleted meanwhile: deleted again. */
  removeOwnCopy: (localUri: string, attachmentId: string) => Promise<void>;
  now: () => number;
}

interface Registration {
  vault: OwedKeyVault;
  /** Run a payment now (the composition root's, with its `PayDeps`). */
  pay: () => void;
  /** A copy is owed (one recorded, or one a payment left): the vault's next opening pays it. */
  owed?: () => void;
}

const registered = new Map<string, Registration>();

/** The open account's history and its payment: a copy can be owed only with them. */
export function registerOwedOwnCopies(accountId: string, registration: Registration): () => void {
  registered.set(accountId, registration);
  return () => {
    if (registered.get(accountId) === registration) registered.delete(accountId);
  };
}

/** Ask for a payment now (a message just written, a debt that arrived during a pass). */
export function requestOwedPay(accountId: string): void {
  registered.get(accountId)?.pay();
}

const paths = (accountId: string, id: string) => owedOwnCopyPathsFor(accountId, id);

/** The owed attachment ids by account, as this process knows them (for the bubbles). */
const owedIds = new Map<string, Set<string>>();
let owedEpoch = 0;
const owedListeners = new Set<() => void>();
/** Moves at each erase of an account's owed copies: a write begun before one keeps nothing. */
const eraseGeneration = new Map<string, number>();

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

/** What a copy is owed from: the attachment's sealed upload and its file key, a video's thumbnail. */
export interface OwedSource {
  sealedPath: string;
  fileKey: Uint8Array;
  thumbnail?: { sealedPath: string; fileKey: Uint8Array };
}

/**
 * Owe the own copy of `attachmentId`: its sealed upload (and a video's sealed thumbnail) is
 * copied into the account's `owed/` directory, as ciphertext, and its record written after it
 * with the file keys sealed in the account's history. A record always names a source that is
 * there. Throws when the account's history is not registered (no stack): nothing is owed then.
 */
export async function oweOwnCopy(
  accountId: string,
  copy: Pick<OwedOwnCopy, "attachmentId" | "localUri" | "kind">,
  source: OwedSource,
  now: number = Date.now(),
): Promise<void> {
  const registration = registered.get(accountId);
  if (!registration) throw new Error("the account's history is not open on this phone");
  const generation = eraseGeneration.get(accountId) ?? 0;
  const erased = () => (eraseGeneration.get(accountId) ?? 0) !== generation;
  const [src, record, thumb] = paths(accountId, copy.attachmentId);
  for (const path of [src, record, thumb]) owing.add(path);
  await ensureDir(owedOwnCopiesDirFor(accountId));
  try {
    if (erased()) throw new OwedErasedError();
    await FileSystem.copyAsync({ from: source.sealedPath, to: src });
    if (source.thumbnail) {
      await FileSystem.copyAsync({ from: source.thumbnail.sealedPath, to: thumb });
    }
    const owed: OwedOwnCopy = {
      ...copy,
      owedAt: now,
      sealedKey: registration.vault.seal(source.fileKey),
      ...(source.thumbnail
        ? { thumbSealedKey: registration.vault.seal(source.thumbnail.fileKey) }
        : {}),
    };
    if (erased()) throw new OwedErasedError();
    await FileSystem.writeAsStringAsync(record, JSON.stringify(owed));
    // An erase that ran meanwhile wins: nothing it erased is written back.
    if (erased()) throw new OwedErasedError();
  } catch (err) {
    for (const path of [src, record, thumb]) {
      await FileSystem.deleteAsync(path, { idempotent: true }).catch(() => undefined);
    }
    if (erased()) {
      await FileSystem.deleteAsync(owedOwnCopiesDirFor(accountId), { idempotent: true }).catch(
        () => undefined,
      );
    }
    throw err;
  } finally {
    for (const path of [src, record, thumb]) owing.delete(path);
  }
  let ids = owedIds.get(accountId);
  if (!ids) owedIds.set(accountId, (ids = new Set()));
  ids.add(copy.attachmentId);
  logger.info("attachment.own_copy_owed", { kind: copy.kind });
  registration.owed?.();
  changed();
  // Owed during a payment: that payment runs once more.
  if (paying.has(accountId)) payAgain.add(accountId);
}

/** The account's owed copies were erased while one was being owed: it keeps nothing. */
export class OwedErasedError extends Error {
  constructor() {
    super("the account's owed copies were erased while this one was being owed");
    this.name = "OwedErasedError";
  }
}

/** Drop what is owed for `attachmentId` (its send was not written, or was cancelled). */
export async function discardOwedOwnCopy(accountId: string, attachmentId: string): Promise<void> {
  for (const path of paths(accountId, attachmentId)) {
    await FileSystem.deleteAsync(path, { idempotent: true });
  }
  if (owedIds.get(accountId)?.delete(attachmentId)) changed();
}

/** Everything owed by `accountId`: every erase, and every teardown, first. */
export async function eraseOwedOwnCopies(accountId: string): Promise<void> {
  eraseGeneration.set(accountId, (eraseGeneration.get(accountId) ?? 0) + 1);
  if (owedIds.delete(accountId)) changed();
  // No documents directory (a platform without one): nothing was ever owed there.
  if (!FileSystem.documentDirectory) return;
  await FileSystem.deleteAsync(owedOwnCopiesDirFor(accountId), { idempotent: true });
}

async function readRecord(path: string): Promise<OwedOwnCopy | null> {
  try {
    const parsed = JSON.parse(await FileSystem.readAsStringAsync(path)) as OwedOwnCopy;
    return typeof parsed?.attachmentId === "string" &&
      typeof parsed.localUri === "string" &&
      typeof parsed.sealedKey === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

function isWait(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  const name = (err as { name?: unknown } | null)?.name;
  return (
    code === "media.locked" ||
    code === "media.key_unavailable" ||
    name === "AttachmentAccountChangedError"
  );
}

async function exists(path: string): Promise<boolean> {
  return (await FileSystem.getInfoAsync(path)).exists;
}

/** The files of copies being owed right now: the sweep leaves them. */
const owing = new Set<string>();
function owingPaths(): Set<string> {
  return owing;
}

const paying = new Map<string, Promise<number>>();
/** Accounts owed a copy during their payment: paid once more after it. */
const payAgain = new Set<string>();

/**
 * Write every own copy `accountId` owes, then delete what was kept for it; answers how many were
 * paid. Run at each opening of the account's vault, after a message is written, and again when a
 * copy is owed during a payment. A copy that cannot be written now stays owed. Single flight per
 * account.
 */
export function payOwedOwnCopies(accountId: string, deps: PayDeps): Promise<number> {
  const inFlight = paying.get(accountId);
  if (inFlight) {
    payAgain.add(accountId);
    return inFlight;
  }
  const run = (async () => {
    let paid = 0;
    do {
      payAgain.delete(accountId);
      paid += await payAll(accountId, deps);
    } while (payAgain.has(accountId));
    // What this payment could not write (the vault closed, its message not written yet) is
    // still owed: the next opening pays it.
    if (owedIds.get(accountId)?.size) registered.get(accountId)?.owed?.();
    return paid;
  })().finally(() => paying.delete(accountId));
  paying.set(accountId, run);
  return run;
}

function giveUp(accountId: string, record: OwedOwnCopy, reason: string): Promise<void> {
  logger.warn("attachment.own_copy_given_up", { reason, kind: record.kind });
  return discardOwedOwnCopy(accountId, record.attachmentId);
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
  const registration = registered.get(accountId);
  let ids = owedIds.get(accountId);
  if (!ids) owedIds.set(accountId, (ids = new Set()));
  // Known before this pass and not on disk any more (erased with their message): not owed.
  const knownBefore = new Set(ids);
  const onDisk = new Set<string>();
  const named = new Set<string>();
  let paid = 0;
  for (const name of names.filter(n => n.endsWith(".json"))) {
    const record = await readRecord(`${dir}${name}`);
    if (!record) {
      await FileSystem.deleteAsync(`${dir}${name}`, { idempotent: true });
      continue;
    }
    const [src, recordPath, thumb] = paths(accountId, record.attachmentId);
    named.add(src);
    named.add(thumb);
    onDisk.add(record.attachmentId);
    if (deps.now() - record.owedAt > OWED_MAX_AGE_MS) {
      await giveUp(accountId, record, "too_old");
      continue;
    }
    if (!(await deps.attachmentHeld(record.attachmentId))) {
      // Its row may still be on its way (the send writes the message after the seal): it waits,
      // within the age bound.
      ids.add(record.attachmentId);
      continue;
    }
    // The keys open only with the vault: closed, it stays owed, and no attempt is spent.
    let fileKey: Uint8Array;
    let thumbKey: Uint8Array | null = null;
    try {
      if (!registration) throw new Error("not registered");
      fileKey = registration.vault.open(record.sealedKey);
      if (record.thumbSealedKey) thumbKey = registration.vault.open(record.thumbSealedKey);
    } catch {
      ids.add(record.attachmentId);
      continue;
    }
    try {
      await deps.writeOwnCopy(src, fileKey, record.localUri);
    } catch (err) {
      fileKey.fill(0);
      thumbKey?.fill(0);
      // A wait, not a failure: the vault closed during the write, or the account is not the
      // open one (a switch), or its media key is not held yet.
      if (isWait(err)) {
        ids.add(record.attachmentId);
        continue;
      }
      // Gone meanwhile (its message deleted, its record erased): nothing to write back.
      if (!(await deps.attachmentHeld(record.attachmentId)) || !(await exists(recordPath))) {
        await discardOwedOwnCopy(accountId, record.attachmentId);
        continue;
      }
      const failures = (record.failures ?? 0) + 1;
      logger.info("attachment.own_copy_still_owed", {
        failures,
        error: err instanceof Error ? err.message : String(err),
      });
      if (failures >= OWED_MAX_FAILURES) {
        await giveUp(accountId, record, "failures");
        continue;
      }
      ids.add(record.attachmentId);
      await FileSystem.writeAsStringAsync(recordPath, JSON.stringify({ ...record, failures }));
      continue;
    }
    fileKey.fill(0);
    if (thumbKey && deps.writeOwnThumbnail) {
      await deps.writeOwnThumbnail(thumb, thumbKey, record.attachmentId).catch(err =>
        logger.warn("attachment.own_thumbnail_not_kept", {
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
    thumbKey?.fill(0);
    // Its message deleted while the copy was written: the copy goes again (the erase that
    // removed the message named it before it existed).
    if (!(await deps.attachmentHeld(record.attachmentId))) {
      await deps.removeOwnCopy(record.localUri, record.attachmentId);
      logger.info("attachment.own_copy_dropped", { reason: "message_gone" });
    } else {
      paid += 1;
    }
    await discardOwedOwnCopy(accountId, record.attachmentId);
  }
  // Any file no valid record names (a crash between the copy and its record, an earlier build's
  // `.src`) goes now; only a copy being owed right now is left to its owing.
  for (const name of names.filter(n => !n.endsWith(".json"))) {
    const path = `${dir}${name}`;
    if (named.has(path) || owingPaths().has(path)) continue;
    await FileSystem.deleteAsync(path, { idempotent: true });
  }
  for (const id of knownBefore) if (!onDisk.has(id)) ids.delete(id);
  if (paid > 0) logger.info("attachment.own_copies_paid", { paid, still_owed: ids.size });
  changed();
  return paid;
}
