/**
 * "Taking" what was shared: when the person chooses a chat, each
 * shared file leaves the place the share sheet put it and becomes a pending
 * attachment of that chat's composer.
 *
 *   - It is MOVED (or copied, for a file that is not the share's to remove) to the
 *     account's staging directory (`stagedShareDirFor`): the documents directory,
 *     not the cache, excluded from backup, erased with the account. A move is a
 *     rename on one volume, so no bytes pass through memory and a 500 MB video
 *     does not briefly take twice its size.
 *   - What the share put in the App Group container (iOS) or in the app's share
 *     directory (Android) is deleted once taken; what it did not put there (a
 *     photo-library file Android handed over in place) is NEVER touched: moving
 *     it would delete the person's own photo.
 *   - Its real size is read from the staged file, never trusted from the sender:
 *     the cap is the tier's (`sendCapOf`), the same the pickers use. A size that
 *     cannot be read is a refusal, not a zero.
 *   - It is built by the pickers' own builders (`pendingFromMedia`,
 *     `pendingFromFile`): one idea of what an IMAGE, a VIDEO and a FILE is.
 *
 * Nothing here sends. The attachments are returned to the caller, which puts them
 * in the composer; the send is the person's tap, through the queued upload.
 *
 * The file system is injected so the whole decision runs under a spec without
 * one; `shareFileOps.ts` is the real one.
 */

import { stagedShareDirFor, stagedSharePathFor } from "@/shared/mediaPaths";
import { AttachmentNotSavedError } from "@/shared/attachmentErrors";
import {
  MAX_PENDING_ATTACHMENTS,
  pendingFromFile,
  pendingFromMedia,
} from "@/ui/ChatInput/pendingAttachments";
import type { PendingAttachment } from "@/ui/ChatInput/MultiAttachmentPreview";
import { sharedKindOf, type SharedFile } from "./shareIntake";

export interface ShareFileOps {
  ensureDir(dir: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
  /** `exists: false` for a file that is not there; `size` is the bytes it holds. */
  stat(path: string): Promise<{ exists: boolean; size: number }>;
  /** Delete, idempotent. */
  remove(path: string): Promise<void>;
  /** Whether the share itself put this file there, so taking it removes it. */
  owns(path: string): boolean;
  newId(): string;
}

/** Why a shared file was not added, as typed facts (worded in errorMessages). */
export type ShareRefusal =
  | { kind: "too_many"; count: number; limit: number }
  | { kind: "too_large"; count: number; capBytes: number }
  | { kind: "unreadable"; why: "missing" | "empty"; count: number };

export interface TakenShare {
  attachments: PendingAttachment[];
  refusals: ShareRefusal[];
}

/** Delete the share's own copies of `files` (a picker closed without a choice, a share replaced). */
export async function discardSharedSources(
  files: readonly SharedFile[],
  ops: Pick<ShareFileOps, "remove" | "owns">,
): Promise<void> {
  for (const file of files) {
    if (ops.owns(file.path)) await ops.remove(file.path);
  }
}

async function removeSource(file: SharedFile, ops: ShareFileOps): Promise<void> {
  if (ops.owns(file.path)) await ops.remove(file.path);
}

/** One entry per cause, counting the files it applies to: the person is told once, not per file. */
function addRefusal(
  refusals: ShareRefusal[],
  refusal: Exclude<ShareRefusal, { kind: "too_many" }>,
): void {
  const same = refusals.find(
    r =>
      r.kind === refusal.kind &&
      (r.kind !== "unreadable" || (refusal.kind === "unreadable" && r.why === refusal.why)),
  );
  if (same) same.count += 1;
  else refusals.push(refusal);
}

export async function takeSharedFiles(
  input: { accountId: string; files: readonly SharedFile[]; capBytes: number },
  ops: ShareFileOps,
): Promise<TakenShare> {
  const { accountId, files, capBytes } = input;
  const refusals: ShareRefusal[] = [];
  const attachments: PendingAttachment[] = [];

  // Nothing beyond what ANY composer holds is worth reading: the strip's own
  // limit (what is already in it) is applied by the composer, which alone knows it.
  const wanted = files.slice(0, MAX_PENDING_ATTACHMENTS);
  const overflow = files.slice(wanted.length);
  if (overflow.length > 0) {
    refusals.push({ kind: "too_many", count: overflow.length, limit: MAX_PENDING_ATTACHMENTS });
    for (const file of overflow) await removeSource(file, ops);
  }

  const staged: string[] = [];
  try {
    await ops.ensureDir(stagedShareDirFor(accountId));
    for (const file of wanted) {
      const id = ops.newId();
      const destination = stagedSharePathFor(accountId, id, file.fileName ?? "file");
      try {
        if (ops.owns(file.path)) await ops.move(file.path, destination);
        else await ops.copy(file.path, destination);
      } catch (err) {
        // Gone is a fact about the file; anything else is this phone failing to write.
        if (!(await ops.stat(file.path)).exists) {
          addRefusal(refusals, { kind: "unreadable", why: "missing", count: 1 });
          continue;
        }
        throw new AttachmentNotSavedError("moving a shared file into the account's directory", err);
      }
      staged.push(destination);

      const info = await ops.stat(destination);
      if (!info.exists) {
        addRefusal(refusals, { kind: "unreadable", why: "missing", count: 1 });
        continue;
      }
      if (info.size <= 0) {
        await ops.remove(destination);
        addRefusal(refusals, { kind: "unreadable", why: "empty", count: 1 });
        continue;
      }
      if (info.size > capBytes) {
        await ops.remove(destination);
        addRefusal(refusals, { kind: "too_large", count: 1, capBytes });
        continue;
      }

      const kind = sharedKindOf(file.mimeType);
      attachments.push(
        kind === "FILE"
          ? pendingFromFile({
              uri: destination,
              mimeType: file.mimeType,
              size: info.size,
              name: file.fileName,
            })
          : pendingFromMedia({
              uri: destination,
              isVideo: kind === "VIDEO",
              mimeType: file.mimeType,
              size: info.size,
              width: file.width,
              height: file.height,
              duration: file.duration,
            }),
      );
    }
  } catch (err) {
    // Whatever was staged for this take goes with it: nothing was handed over.
    for (const path of staged) await ops.remove(path);
    throw err;
  }
  return { attachments, refusals };
}
