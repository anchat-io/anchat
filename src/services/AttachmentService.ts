/**
 * Attachment Service: downloading what the storage network keeps for a
 * message, and a user's avatar. An attachment goes
 * from the network to a file and from that file to media at rest, file to file,
 * in the native core; an avatar, small by construction, is opened in memory.
 */

import { getClient } from "@/infrastructure/sdk/client";
import { decryptBytes, type SealedFileInfo } from "@/data/crypto/core/files";
import { readRelayedBytes, withDownloadedFile } from "@/data/attachments/relayedDownload";
import { adoptSealedFile, IN_MEMORY_MAX_BYTES } from "@/shared/plainMedia";
import { toStorageCid } from "@/shared/cid";
import { storedFileIdOf } from "@/shared/storedFile";
import { logger } from "@/infrastructure/logger";
import { ensureStorageReadSession } from "@/data/attachments/storageAuth";
import { FetchCapsWantedError } from "@/data/crypto/v2/fetchCaps";
import {
  capsRefused,
  fetchCapsFor,
  type FetchCapsDeps,
} from "@/core/use-cases/attachments/fetchCapsOf";
import { StorageSessionMissingError } from "@/auth/sessionMissing";
import { isTransportDown } from "@/shared/transportDown";
import {
  isStorageNotFound,
  markDirectFileReleased,
} from "@/core/use-cases/attachments/directFileReleased";
import { isStorageNotYetAvailable, retryWhileNotYetAvailable } from "@/shared/storageAvailability";

export interface AttachmentMetadata {
  attachment_id?: string;
  message_id: string;
  attachment_type: "IMAGE" | "VIDEO" | "AUDIO" | "DOCUMENT";
  file_name: string;
  encrypted_file_url: string; // the stored file's id (migration 0309)
  encryption_key?: string; // Hex-encoded encrypted key (nonce + encrypted_key)
  file_size?: number;
  mime_type?: string;
  thumbnail_url?: string; // the stored file id of the encrypted video thumbnail
  thumbnail_encryption_key?: string; // Hex-encoded encrypted thumbnail key (nonce + encrypted_key)
  metadata?: any;
  uploaded_at?: string;
  file_hash?: string;
  /**
   * The row's `client_upload_status` as the bubble reads it:
   * PENDING sealed and waiting, UPLOADING being uploaded, UPLOADED stored,
   * FAILED refused for good. COMPLETE is the older name of UPLOADED.
   */
  upload_status?: "PENDING" | "UPLOADING" | "UPLOADED" | "COMPLETE" | "FAILED";
  upload_progress?: number;
  local_uri?: string;
  /** When the storage network released the file; null/absent while it holds it. */
  unpinned_at?: number | null;
}

/** The account's stack, for the caps of a row; loaded when a download runs. */
async function capsDeps(): Promise<FetchCapsDeps> {
  const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
  const infra = getLocalFirstInfra();
  const { authStore } = await import("@/state/stores/authStore");
  return {
    db: infra.db,
    attachmentRepo: infra.attachmentRepo,
    rpc: infra.rpc,
    outbox: infra.outboxRepo,
    selfUserId: authStore.getState().userId,
    // The account's own files are minted under its session, as the
    // uploader mints them.
    mintCaps: async input => {
      const [{ withStorageAuthRetry }, { mintFileFetchCaps }] = await Promise.all([
        import("@/data/attachments/storageAuth"),
        import("@/data/attachments/storageTransfer"),
      ]);
      return withStorageAuthRetry(() => mintFileFetchCaps(input.fileId, input.count));
    },
    now: Date.now,
  };
}

/**
 * Download the attachment stored at `attachment.encrypted_file_url` and keep it
 * at `mediaPath` as media at rest, file to file: the download goes to
 * a file as it arrives, and the core opens it under the attachment's
 * `fileKeyHex` and seals it under the account's media key a chunk at a time.
 * The plaintext never reaches JS memory or the disk. A stored object that does
 * not open is `media.unseal_failed` with the core's reason (a truncated stream,
 * a swapped header, the retired envelope); a refusal of the storage is its
 * `SDKError`.
 *
 * RELAYED, WITH NO CREDENTIAL, BY FILE ID: one of the row's
 * fetch caps opens `/v1/storage/relayed/files/<file id>` (`fetchCapsFor`). Caps
 * that are absent or refused by the gateway are `FetchCapsWantedError`
 * (FETCH_CAPS_WANTED), after caps were asked for: the bubble waits for the row's
 * change. A row whose file is no stored file id (a content id an older build
 * sent) is `NotAStoredFileError` before anything is asked: nothing can read it.
 *
 * The key is the RAW file key: it came out of the message's own per-device
 * ciphertext (`resolveAttachmentKeys`), so nothing wraps it.
 *
 * @param onProgress - 0-100 while the bytes arrive; 100 once the file is kept.
 */
export async function downloadAttachmentInto(
  attachment: { attachment_id?: string; encrypted_file_url: string },
  fileKeyHex: string,
  mediaPath: string,
  onProgress?: (progress: number) => void,
): Promise<SealedFileInfo> {
  const fileId = storedFileIdOf(attachment.encrypted_file_url, attachment.attachment_id ?? null);
  const fileKey = hexToBytes(fileKeyHex);
  if (fileKey.length !== 32) {
    throw new Error(`Invalid attachment key length: ${fileKey.length}, expected 32 bytes`);
  }
  if (!attachment.attachment_id) {
    throw new Error("an attachment download names no attachment: its caps cannot be found");
  }
  const deps = await capsDeps();
  try {
    onProgress?.(0);
    const caps = await fetchCapsFor(attachment.attachment_id, "file", deps);
    // A file stored moments ago may not be served yet by the node asked: the same download, again, after a short wait. Every
    // kind of attachment comes through here, the voice memo's included.
    const kept = await retryWhileNotYetAvailable(
      () =>
        withDownloadedFile(
          fileId,
          caps,
          downloaded => adoptSealedFile(downloaded, fileKey, mediaPath),
          onProgress ? fraction => onProgress(Math.round(fraction * 90)) : undefined,
        ),
      { onWait: notYetAvailableWait(fileId) },
    );
    onProgress?.(100);
    return kept;
  } catch (error) {
    if (error instanceof FetchCapsWantedError) {
      if (error.why === "refused") await capsRefused(error.attachmentId, deps);
      logger.info("attachment.download_waits_for_caps", { why: error.why });
      throw error;
    }
    // logger, not console: `serializeError` digs the real code/httpStatus/body
    // out of an SDKError. These failures are PER-OBJECT, not per connection,
    // so the only useful question is which object, and why.
    //
    // A transfer the connection could not carry is not a failure of the object:
    // it is waited out by whoever asked, so it is info, and one fact has one
    // level for every caller (a grid of nine tiles offline logged nine errors a
    // turn).
    if (isTransportDown(error)) {
      logger.info("attachment.download_waiting_offline", { fileId });
    } else if (isStorageNotYetAvailable(error)) {
      // Still on its way after every wait: a failure the next open or a tap
      // tries again (`not_yet_available`), never the file's release.
      logger.warn("attachment.download_not_yet_available", { fileId, ...answerOf(error) });
    } else if (isStorageNotFound(error)) {
      // The network no longer holds the file: for a DM's file that is its
      // release, kept on the row so it is not asked for again.
      // Loaded here: the account's stack is not this module's to pull in.
      const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
      const infra = getLocalFirstInfra();
      await markDirectFileReleased(fileId, {
        db: infra.db,
        attachmentRepo: infra.attachmentRepo,
        now: Date.now,
      });
    } else {
      logger.error("attachment.download_failed", error, { fileId });
    }
    throw error;
  }
}

/**
 * The sealed bytes of an attachment's thumbnail (a 200-pixel frame, small by
 * construction), relayed with one of its thumbnail caps and no credential.
 * `FetchCapsWantedError` when there is none to use, after fresh ones were asked
 * for, as for the file.
 */
export async function downloadThumbnailBytes(attachment: {
  attachment_id?: string;
  thumbnail_url?: string | null;
}): Promise<Uint8Array> {
  if (!attachment.attachment_id || !attachment.thumbnail_url) {
    throw new Error("a thumbnail download names no attachment or no stored thumbnail");
  }
  const thumbnailFileId = storedFileIdOf(attachment.thumbnail_url, attachment.attachment_id);
  const deps = await capsDeps();
  try {
    const caps = await fetchCapsFor(attachment.attachment_id, "thumbnail", deps);
    // Stored with its file, so as new to the network as it is.
    return await retryWhileNotYetAvailable(() => readRelayedBytes(thumbnailFileId, caps), {
      onWait: notYetAvailableWait(thumbnailFileId),
    });
  } catch (error) {
    if (error instanceof FetchCapsWantedError && error.why === "refused") {
      await capsRefused(error.attachmentId, deps);
    }
    throw error;
  }
}

/** The status and code of a storage answer, for the log (never its body). */
function answerOf(error: unknown): { httpStatus?: unknown; code?: unknown } {
  const e = error as { httpStatus?: unknown; code?: unknown } | null;
  return { httpStatus: e?.httpStatus, code: e?.code };
}

/** Each wait of a download the storage answered with a wait, at info: not a failure yet. */
function notYetAvailableWait(fileId: string) {
  return (error: unknown, attempt: number, delayMs: number) =>
    logger.info("attachment.download_retry_not_yet_available", {
      fileId,
      attempt,
      delayMs,
      ...answerOf(error),
    });
}

/**
 * Helper: Convert hex string to Uint8Array
 */
function hexToBytes(hex: string): Uint8Array {
  if (!hex || hex.length % 2 !== 0) {
    throw new Error(`Invalid hex string: length must be even, got ${hex?.length || 0}`);
  }

  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
  }
  return bytes;
}

/**
 * Download and decrypt user avatar from IPFS
 * Unlike regular attachments, user avatars use a raw encryption key (not encrypted with conversation key)
 *
 * @param encryptedFileUrl - IPFS CID of encrypted avatar
 * @param rawEncryptionKey - Raw 32-byte encryption key, hex
 * @param onProgress - Optional callback for download progress (0-100)
 * @returns Decrypted avatar data as Uint8Array
 */
export async function downloadUserAvatar(
  encryptedFileUrl: string,
  rawEncryptionKey: string,
  onProgress?: (progress: number) => void,
): Promise<{ decryptedData: Uint8Array }> {
  try {
    if (onProgress) onProgress(0);

    // Step 1: Download encrypted file from IPFS (0-60% progress)
    console.log("[AttachmentService] Downloading user avatar from IPFS:", encryptedFileUrl);

    // Bind the resident user's real JWT before the read: /v1/storage/get is
    // JWT-gated, and with no session it throws instead of sending.
    await ensureStorageReadSession();

    const client = getClient();
    const response = await (client.storage as any).httpClient.getBinary(
      `/v1/storage/get/${toStorageCid(encryptedFileUrl)}`,
    );

    if (!response || !response.ok) {
      throw new Error(`Download failed with status ${response?.status || "unknown"}`);
    }

    // An avatar is a compressed picture; one past the in-memory bound is not
    // read into memory at all, whatever the stored object claims.
    const announced = Number(response.headers?.get?.("content-length") ?? NaN);
    if (Number.isFinite(announced) && announced > IN_MEMORY_MAX_BYTES) {
      throw new Error(`an avatar of ${announced} bytes is larger than any avatar this app sends`);
    }
    const data = await response.arrayBuffer();
    const encryptedData = new Uint8Array(data);
    if (encryptedData.length > IN_MEMORY_MAX_BYTES) {
      throw new Error(
        `an avatar of ${encryptedData.length} bytes is larger than any avatar this app sends`,
      );
    }

    console.log("[AttachmentService] Downloaded encrypted avatar:", encryptedData.length, "bytes");

    if (onProgress) onProgress(60);

    // Step 2: Parse the raw avatar key: 32 bytes (the nonce prefix is in the
    // sealed file's header).
    const attachmentKey = hexToBytes(rawEncryptionKey);
    if (attachmentKey.length !== 32) {
      throw new Error(`Invalid raw encryption key length: ${attachmentKey.length}, expected 32`);
    }

    // Step 3: Open the avatar (60-100% progress), in the core's file format.
    // Refused by name on any tampering (SealedFileError).
    const decryptedData = decryptBytes(attachmentKey, encryptedData);

    console.log("[AttachmentService] Decrypted user avatar:", decryptedData.length, "bytes");

    if (onProgress) onProgress(100);

    return { decryptedData };
  } catch (error) {
    // Nothing was sent because nobody is signed in (the account picker): not a
    // failure of the download, and the avatar view waits for the session rather
    // than retrying. Logged apart from the failures below so the log can tell
    // "waiting for a sign-in" from "the gateway let us down".
    if (error instanceof StorageSessionMissingError) {
      logger.debug("attachment.avatar_waiting_for_session", { reason: error.reason });
      throw error;
    }
    // Transient orama storage/IPFS failure on the avatar binary fetch — the
    // caller (avatar component) catches the re-throw and shows the fallback
    // initials, so this is expected noise during a degraded gateway window, not
    // a crash. Log at warn (structured), keeping ONLY fields that carry signal:
    // SDK rejections are often not Error instances and their .message can
    // itself be the useless "[object Object]" string, and the bare CID url is
    // noise — so log code/status (the actual WHY, e.g. HTTP_504) plus a
    // message only when it is a real one.
    const errObj = error as { message?: string; status?: number; code?: string | number };
    // The network no longer holds the avatar (the storage's final 404): not a failure of the
    // download and not one a retry changes. Said at info; the avatar view keeps the answer for
    // the process and asks no more (`loadUserAvatarFile`).
    // MUTATION: warned — a contact's reclaimed avatar is a warning on every launch, every mount.
    if (isStorageNotFound(error)) {
      logger.info("attachment.avatar_gone", { code: errObj?.code });
      throw error;
    }
    const message = error instanceof Error ? error.message : errObj?.message;
    logger.warn("attachment.avatar_download_failed", {
      code: errObj?.code,
      status: errObj?.status,
      ...(message && message !== "[object Object]" ? { message } : {}),
    });
    throw error;
  }
}
