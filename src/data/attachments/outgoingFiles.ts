/**
 * The sealed files of attachments waiting to be uploaded, and the
 * one thing that removes them.
 *
 * Kept apart from `AttachmentManager` on purpose: removing a file needs the
 * file system and the naming functions and nothing else, and the take-back of a
 * message, the outbox's final refusal of an upload and the completion of one
 * all call it — none should have to load the image, video and storage libraries
 * the manager pulls in to do it.
 */

import * as FileSystem from "expo-file-system/legacy";
import {
  outgoingRootFor,
  outgoingFilePathFor,
  outgoingThumbnailPathFor,
  pendingAvatarCopyPathFor,
} from "@/shared/mediaPaths";
import { discardOwedOwnCopy } from "./owedOwnCopies";

/**
 * Delete the sealed file (and the sealed thumbnail) of each attachment of
 * `accountId` — the account that owns them, never "the active one": a flush can
 * run while another account is being switched in. Idempotent — gone is gone —
 * and a failure is the caller's to see: a file left behind is ciphertext nothing
 * names once its row is gone.
 */
export async function discardSealedFiles(
  attachmentIds: readonly string[],
  accountId: string,
): Promise<void> {
  for (const id of attachmentIds) {
    await FileSystem.deleteAsync(outgoingFilePathFor(accountId, id), { idempotent: true });
    await FileSystem.deleteAsync(outgoingThumbnailPathFor(accountId, id), { idempotent: true });
  }
}

/**
 * Everything a send that did not get written left on this phone: the sealed
 * files AND the sender's own copy that would have drawn the bubble. For a tap
 * whose message could not be stored — there is no row to name them, so the erase
 * of a conversation would never find them.
 */
export async function discardUnsentAttachments(
  attachments: ReadonlyArray<{ attachment_id: string; local_uri?: string | null }>,
  accountId: string,
): Promise<void> {
  await discardSealedFiles(
    attachments.map(a => a.attachment_id),
    accountId,
  );
  for (const a of attachments) {
    if (a.local_uri) await FileSystem.deleteAsync(a.local_uri, { idempotent: true });
    // An own copy owed for it (the vault was closed): its kept source too.
    await discardOwedOwnCopy(accountId, a.attachment_id);
  }
}

/**
 * Everything a pending avatar left on this phone: the sealed
 * upload and the sender's own copy that drew it. For a pick taken back, refused
 * for good or moot, and for the tap whose rows could not be written. Idempotent,
 * and a failure is the caller's to see.
 */
export async function discardPendingAvatarFiles(
  avatarId: string,
  accountId: string,
): Promise<void> {
  await FileSystem.deleteAsync(outgoingFilePathFor(accountId, avatarId), { idempotent: true });
  await FileSystem.deleteAsync(pendingAvatarCopyPathFor(accountId, avatarId), {
    idempotent: true,
  });
}

/**
 * A report's sealed file: written once before its row is queued, and
 * deleted once the server answered (or the queueing failed). Idempotent.
 */
export async function writeReportFile(
  accountId: string,
  fileKey: string,
  sealed: Uint8Array,
): Promise<void> {
  const { File, Directory } = await import("expo-file-system");
  const dir = new Directory(outgoingRootFor(accountId));
  if (!dir.exists) dir.create({ intermediates: true });
  const file = new File(outgoingFilePathFor(accountId, fileKey));
  if (file.exists) file.delete();
  file.create();
  file.write(sealed);
}

export async function discardReportFile(accountId: string, fileKey: string): Promise<void> {
  await FileSystem.deleteAsync(outgoingFilePathFor(accountId, fileKey), { idempotent: true });
}
