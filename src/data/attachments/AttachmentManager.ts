/**
 * Attachment Manager
 * Handle images, voice messages, and files via IPFS with encryption
 *
 * Every file is sealed by the native core in the one file format (STREAM over XChaCha20-Poly1305), file to file: a picked
 * file, its upload and the sender's own copy are never read whole into JS.
 */

import { getClient } from "@/infrastructure/sdk/client";
import { logger } from "@/infrastructure/logger";
import {
  ensureDir,
  activeMediaAccount,
  isErasablePath,
  outgoingFilePathFor,
  outgoingRootFor,
  outgoingThumbnailPathFor,
  pendingAvatarCopyPathFor,
  avatarsDirFor,
  sentAttachmentsDir,
  sentAttachmentsDirFor,
  sentOriginalPathFor,
  sentThumbnailPathFor,
  sentThumbnailsDir,
  sentThumbnailsDirFor,
} from "@/shared/mediaPaths";
import { Buffer } from "buffer";
import { Directory, File } from "expo-file-system";
import * as FileSystem from "expo-file-system/legacy";
import { manipulateAsync, SaveFormat } from "expo-image-manipulator";
import * as VideoThumbnails from "expo-video-thumbnails";
import { Platform } from "react-native";
import { Video } from "react-native-compressor";
import { encryptFile, generateFileKey, SealedFileIoError } from "@/data/crypto/core/files";
import type { Tier } from "@/features/subscription/types";
import { generateUUID } from "@/shared/uuid";
import { storedFileIdOf } from "@/shared/storedFile";
import persistentCache from "@/shared/persistentCache";
import {
  isSealedMediaPath,
  adoptSealedFile,
  mediaKeyHeldFor,
  PlainMediaError,
  sealFileForUpload,
  sealMediaFile,
  sealPlaintextFile,
} from "@/shared/plainMedia";
import { discardOwedOwnCopy, oweOwnCopy, payOwedOwnCopies } from "./owedOwnCopies";
import {
  sweepPresealedUploads,
  takePresealedUpload,
  type TakenPresealedUpload,
} from "@/shared/presealedMemos";
import {
  deleteStoredFile,
  storedFileTransport,
  uploadFrameFor,
  uploadFramedFile,
} from "@/data/attachments/storageTransfer";
import { uploadStoredFile, type StoredFileSession } from "@/data/attachments/storedFileUpload";
import { discardPickedCopy } from "@/shared/pickedCopies";
import { AVATAR_MAX_BYTES, THUMBNAIL_MAX_BYTES } from "@/data/crypto/v2/wireSizes.gen";
import {
  encodeUnderCap,
  type CappedMediaKind,
  type Encoded,
  type EncodeStep,
} from "@/data/attachments/encodeUnderCap";
import { withStorageAuthRetry } from "@/data/attachments/storageAuth";
import {
  AttachmentAccountChangedError,
  AttachmentNotSavedError,
  AttachmentTooLargeError,
  AttachmentUnreadableError,
  OutgoingFileLostError,
} from "@/shared/attachmentErrors";

export type AttachmentType = "image" | "video" | "audio" | "file";

/** What `sealForUpload` is given: one file of one send. */
export interface SealOptions {
  /** The account whose send this is. */
  accountId: string;
  uri: string;
  type: AttachmentType;
  filename: string;
  mimeType?: string;
  /**
   * The tier of the account and the largest file it may send
   * (`MAX_FILE_BYTES`), checked before anything is sealed. The early
   * line: the server's TIER_GATE is the enforcement.
   */
  tier: Tier;
  maxFileBytes: number;
  abortSignal?: AbortSignal;
  /**
   * A recorded memo's sealed upload, claimed by the send at its tap (`claimPresealedUploads`):
   * this seal owns it from here. Absent, it is taken here.
   */
  presealed?: TakenPresealedUpload | null;
}

// Image compression settings
const IMAGE_COMPRESSION_SETTINGS = {
  maxWidth: 1920, // Max width for images
  maxHeight: 1920, // Max height for images
  quality: 0.8, // JPEG quality (0-1)
  targetFileSizeKB: 500, // Target file size in KB for aggressive compression
};

// Video compression settings
const VIDEO_COMPRESSION_SETTINGS = {
  compressionMethod: "auto" as const, // auto, manual
  maxSize: 720, // Max width/height (720p for faster uploads)
  bitrate: 1000000, // 1 Mbps (good quality for mobile, ~50% smaller files)
};

interface Attachment {
  id: string;
  type: AttachmentType;
  cid?: string; // IPFS CID (once uploaded)
  /**
   * The account's own copy of what was sent (`sentOriginalPath`), once written —
   * never the picked or compressed file it was made from: those are temporaries
   * outside the account's directory, which no erase reaches. Unset when the copy
   * could not be written.
   */
  localUri?: string;
  remoteUrl?: string; // IPFS gateway URL
  filename: string;
  mimeType: string;
  size: number;
  encryptedSize?: number; // Size after encryption
  /**
   * The file key. WRAPPED with the conversation key when one was supplied
   * (v1 / groups), RAW when it was not (v2 direct — the key travels inside the
   * per-device ciphertext instead; see `messageBody`).
   */
  encryptionKey?: string;
  fileHash?: string; // SHA256 hash for integrity
  width?: number; // For images/videos
  height?: number; // For images/videos
  duration?: number; // For audio/video (seconds)
  thumbnailCid?: string; // Thumbnail CID (for videos)
  thumbnailEncryptionKey?: string; // Encrypted thumbnail key (for videos)
  thumbnailUri?: string; // Local thumbnail path
  uploadProgress?: number; // 0-100
  downloadProgress?: number; // 0-100
  status:
    | "pending"
    | "encrypting"
    | "uploading"
    | "uploaded"
    | "downloading"
    | "downloaded"
    | "failed";
  error?: string;
}

/**
 * An attachment sealed on this phone and waiting for the outbox to upload it. Everything the message needs to describe the file except where it
 * is stored — that is learned when the upload lands.
 */
export interface SealedAttachment {
  id: string;
  type: AttachmentType;
  filename: string;
  mimeType: string;
  /** The plaintext size, as the quota counts it. */
  size: number;
  encryptedSize: number;
  /** The file key, RAW. The caller seals it before it is stored (sealAttachmentKey). */
  encryptionKey: string;
  fileHash: string;
  width?: number;
  height?: number;
  /** A video's thumbnail was sealed too, under `thumbnailEncryptionKey`. */
  hasThumbnail: boolean;
  /** The thumbnail's key, RAW, when there is a thumbnail. */
  thumbnailEncryptionKey?: string;
  /** The sender's own copy of the original, which draws the bubble. */
  localUri: string;
}

/**
 * AttachmentManager
 *
 * Responsibilities:
 * - Seal attachments on this phone, and upload the sealed files to IPFS when
 *   the outbox asks
 * - Generate thumbnails for images/videos
 * - Cache attachments locally
 * - Track upload/download progress
 *
 * Usage:
 * ```typescript
 * const manager = AttachmentManager.getInstance();
 *
 * // Seal (at the tap) — no network
 * const sealed = await manager.sealForUpload({
 *   uri: 'file:///...',
 *   type: 'image',
 *   filename: 'photo.jpg'
 * });
 *
 * ```
 */
export class AttachmentManager {
  private static instance: AttachmentManager | null = null;
  // Under the open account's directory (mediaPaths), resolved at each use:
  // this singleton outlives an account switch.
  private get attachmentDir(): string {
    return sentAttachmentsDir();
  }
  private get thumbnailDir(): string {
    return sentThumbnailsDir();
  }
  private downloadQueue: Map<string, Attachment> = new Map();

  private constructor() {
    // Directories are made at first write: no account may be open yet.
  }

  public static getInstance(): AttachmentManager {
    if (!AttachmentManager.instance) {
      AttachmentManager.instance = new AttachmentManager();
    }
    return AttachmentManager.instance;
  }

  /**
   * Seal an attachment for the outbox to upload: everything the tap
   * does with a file, and nothing that needs the network.
   *
   * The file is read, hashed, encrypted under a key of its own and written down
   * as CIPHERTEXT in this account's `outgoing/` directory, named from the
   * attachment id alone (`outgoingFilePathFor`). That sealed file is all the
   * outbox's upload ever reads: the plaintext is not kept for it. A video's
   * thumbnail is sealed under its own key the same way.
   *
   * What the account keeps in the clear is what it has always kept for its own
   * bubble — the original at `sentOriginalPathFor`, in its directory and named by
   * the attachment's row, so the erases find it. It is written HERE, before
   * anything is queued, because it is what the bubble paints from while the
   * upload waits; a write that fails is an error to the user, not a bubble that
   * stays empty until a download.
   *
   * FOR THE ACCOUNT THAT TAPPED (`accountId`, the hook's user). Every path is
   * built for it, and the open account is asked to still be it before each
   * write: an account switch mid-seal refuses the send
   * (`AttachmentAccountChangedError`) and removes what was written, instead of
   * putting A's ciphertext and own copy into B's directories.
   *
   * Resolves to null when `abortSignal` was raised (the user cancelled the
   * preparation): nothing is left behind.
   *
   * The file key is returned RAW: the caller seals it for this device
   * (`sealAttachmentKey`) before it is stored or shown to anything else, and the
   * message body carries it to the recipients.
   */
  public async sealForUpload(options: SealOptions): Promise<SealedAttachment | null> {
    // A recorded memo's upload was sealed when the recording stopped (`presealedMemos.ts`):
    // taken at the tap, before anything waits, so a lock that lands during the send cannot
    // take it back. One this send does not move (it stopped first) goes, with its key: a
    // retry seals the memo again the old way.
    const presealed: (TakenPresealedUpload & { moved?: boolean }) | null =
      options.presealed !== undefined
        ? options.presealed
        : options.type === "audio"
          ? takePresealedUpload(options.accountId, options.uri)
          : null;
    try {
      return await this.sealTaken(options, presealed);
    } finally {
      if (presealed && !presealed.moved) {
        presealed.settled();
        presealed.key.fill(0);
        await this.discard(presealed.blobPath);
      }
    }
  }

  private async sealTaken(
    options: SealOptions,
    presealed: (TakenPresealedUpload & { moved?: boolean }) | null,
  ): Promise<SealedAttachment | null> {
    const attachmentId = generateUUID();
    const { accountId } = options;
    // Asked before every write: the open account is the one that tapped.
    const stillOpen = () => {
      if (activeMediaAccount() !== accountId) throw new AttachmentAccountChangedError();
    };
    stillOpen();
    const size = await this.assertSendable(options.uri, options.tier, options.maxFileBytes);
    const mimeType = options.mimeType || this.guessMimeType(options.filename);
    const cancelled = () => options.abortSignal?.aborted === true;
    const sealed: SealedAttachment = {
      id: attachmentId,
      type: options.type,
      filename: options.filename,
      mimeType,
      size,
      encryptedSize: 0,
      encryptionKey: "",
      fileHash: "",
      hasThumbnail: false,
      localUri: sentOriginalPathFor(accountId, attachmentId, options.filename),
    };
    let thumbnailUri: string | undefined;
    try {
      if (options.type === "image") {
        const dimensions = await this.getImageDimensions(options.uri);
        sealed.width = dimensions.width;
        sealed.height = dimensions.height;
      }
      if (options.type === "image" || options.type === "video") {
        thumbnailUri = await this.thumbnailOrNothing(options.uri, options.type, accountId);
      }
      if (cancelled()) return await this.dropSealed(sealed, accountId, thumbnailUri);

      // The upload: sealed under a key of its own by the core, file to file, as
      // the stored file's bytes alone (storageTransfer: the outbox sends it in
      // parts, as it is). A picked file is read as it is; a recorded memo, sealed at
      // capture under the account's key, is opened on the way.
      // The key is raw here and travels inside the message's own per-device
      // ciphertext; nothing wraps it (see the callers). The plaintext's SHA-256
      // is computed by the core as it streams through.
      // The presealed upload taken at the tap needs no media key.
      const keyBytes = presealed?.key ?? generateFileKey();
      stillOpen();
      await this.ensureOutgoing(accountId);
      const upload = presealed
        ? await this.sealedOrNotSaved(async () => {
            try {
              await FileSystem.moveAsync({
                from: presealed.blobPath,
                to: outgoingFilePathFor(accountId, attachmentId),
              });
              presealed.moved = true;
            } finally {
              presealed.settled();
            }
            return presealed.info;
          })
        : await this.sealedOrNotSaved(() =>
            sealFileForUpload(options.uri, outgoingFilePathFor(accountId, attachmentId), keyBytes),
          );
      // The plaintext's size as the core read it: for a memo sealed at rest the
      // size on disk is a padded one (ANCHFILE v2) and says only an upper bound,
      // so its cap is judged here, on the true length.
      sealed.size = upload.plainBytes;
      this.assertWithinCap(sealed.size, options.tier, options.maxFileBytes);
      sealed.fileHash = upload.plainSha256;
      sealed.encryptionKey = Buffer.from(keyBytes).toString("hex");
      sealed.encryptedSize = upload.sealedBytes;
      if (cancelled()) return await this.dropSealed(sealed, accountId, thumbnailUri);
      if (thumbnailUri) {
        stillOpen();
        sealed.thumbnailEncryptionKey = await this.sealThumbnail(
          accountId,
          attachmentId,
          thumbnailUri,
        );
        sealed.hasThumbnail = sealed.thumbnailEncryptionKey !== undefined;
        // A video's bubble draws its thumbnail from the sender's own copy while
        // the upload waits, and after it: it was made here and then
        // only uploaded, so the sender's pending video showed a bare icon.
        // With the vault closed it is owed with the copy and made from the sealed thumbnail
        // uploaded beside it when the copy is paid (`owedOwnCopies.ts`).
        if (options.type === "video" && mediaKeyHeldFor(accountId)) {
          await this.keepOwnThumbnail(accountId, attachmentId, thumbnailUri);
        }
      }
      // The sender's own copy, sealed under the account's media key at rest, file to file from
      // the same source. The send never waits for it: with the vault closed (the phone locked
      // during the send, the app's background time over) the media key is not held, and the
      // copy is owed instead, written from a kept source at the next opening
      // (`owedOwnCopies.ts`). The upload above is sealed under the file's own key and goes as it is.
      stillOpen();
      await this.writeOrOweOwnCopy(accountId, sealed, options.uri);
      if (cancelled()) return await this.dropSealed(sealed, accountId, thumbnailUri);
      return sealed;
    } catch (err) {
      await this.dropSealed(sealed, accountId, thumbnailUri);
      throw err;
    } finally {
      // The plaintext thumbnail existed to be sealed; nothing reads it after.
      if (thumbnailUri) await this.discard(thumbnailUri);
    }
  }

  /**
   * Upload the sealed files of one queued attachment as STORED FILES and return
   * their file ids. The outbox's executor calls this; it is
   * the only place the storage is written to for a message's attachment.
   *
   * Each sealed file goes up in parts (`storedFileUpload.ts`): the file, then its
   * thumbnail, each a stored file of its own. `sessions` is what earlier runs of
   * the job began (by role), and `onSession` keeps a new one in the job before a
   * byte is sent, so a retry, a restart or a kill goes on from the parts the
   * gateway holds. `beforeEach` is the job's own stop, connection and session
   * check, asked before every request.
   *
   * A sealed file that is not there is `OutgoingFileLostError`, final. Wrapped
   * in `withStorageAuthRetry`: the user's real JWT is bound before the
   * requests and renewed once on a 401, and the requests are issued inside the
   * thunk so the retry sends them with the fresh token (the parts already stored
   * are not sent again).
   */
  public async uploadSealed(options: {
    /** The account that OWNS the job: its directory is read, not the active one's. */
    accountId: string;
    attachmentId: string;
    hasThumbnail: boolean;
    sessions: Partial<Record<"file" | "thumbnail", StoredFileSession>>;
    onSession: (role: "file" | "thumbnail", session: StoredFileSession) => Promise<void>;
    beforeEach: () => void | Promise<void>;
    abortSignal?: AbortSignal;
    /** The fraction of the file the gateway holds (the thumbnail is not counted). */
    onProgress: (fraction: number) => void;
  }): Promise<{ fileId: string; thumbnailFileId: string | null }> {
    const filePath = outgoingFilePathFor(options.accountId, options.attachmentId);
    const thumbPath = options.hasThumbnail
      ? outgoingThumbnailPathFor(options.accountId, options.attachmentId)
      : null;
    const sizeOf = async (path: string): Promise<number> => {
      const info = await FileSystem.getInfoAsync(path);
      if (!info.exists || !("size" in info) || typeof info.size !== "number") {
        throw new OutgoingFileLostError(options.attachmentId);
      }
      return info.size;
    };
    const fileSize = await sizeOf(filePath);
    const thumbSize = thumbPath ? await sizeOf(thumbPath) : null;
    // The sessions as this call knows them: a retry after a 401 resumes the one its
    // first attempt began, never a second one beside it.
    const sessions = { ...options.sessions };
    const upload = (
      role: "file" | "thumbnail",
      path: string,
      size: number,
      progress?: (f: number) => void,
    ) =>
      withStorageAuthRetry(() =>
        uploadStoredFile(
          {
            size,
            resume: sessions[role] ?? null,
            onSession: async session => {
              sessions[role] = session;
              await options.onSession(role, session);
            },
            onProgress: progress,
            beforeEach: options.beforeEach,
          },
          storedFileTransport(path, `${options.attachmentId}-${role}`, options.abortSignal),
        ),
      );
    const fileId = await upload("file", filePath, fileSize, options.onProgress);
    const thumbnailFileId =
      thumbPath && thumbSize !== null ? await upload("thumbnail", thumbPath, thumbSize) : null;
    return { fileId, thumbnailFileId };
  }

  /**
   * Upload a report's sealed file (reportJob.ts) as ONE stored file under
   * the resident session, resuming `resume`; answers its file id. The report's own
   * size is fixed (2 MiB): the server measures it again before it keeps the report.
   */
  public async uploadSealedReport(options: {
    accountId: string;
    fileKey: string;
    resume: StoredFileSession | null;
    onSession: (session: StoredFileSession) => Promise<void>;
  }): Promise<string> {
    const path = outgoingFilePathFor(options.accountId, options.fileKey);
    const info = await FileSystem.getInfoAsync(path);
    if (!info.exists || !("size" in info) || typeof info.size !== "number") {
      throw new OutgoingFileLostError(options.fileKey);
    }
    const size = info.size;
    let resume = options.resume;
    return withStorageAuthRetry(() =>
      uploadStoredFile(
        {
          size,
          resume,
          onSession: async session => {
            resume = session;
            await options.onSession(session);
          },
          beforeEach: () => undefined,
        },
        storedFileTransport(path, options.fileKey),
      ),
    );
  }

  /**
   * Delete stored files an upload job created for a message that ends unsent, one at a time, under the resident session (`withStorageAuthRetry`): the caller has
   * checked that it is the job's account. Resolves only when every one is gone
   * (`deleteStoredFile`); the first that is not throws as it came, and the job tries again.
   */
  public async deleteStoredFiles(fileIds: readonly string[]): Promise<void> {
    for (const fileId of fileIds) {
      const outcome = await withStorageAuthRetry(() => deleteStoredFile(fileId));
      logger.info("attachments.stored_file_deleted", { fileId, outcome });
    }
  }

  /**
   * Upload the sealed picture of one queued avatar and return its
   * content id. An avatar is not an attachment: it keeps the content-addressed
   * upload (`/v1/storage/upload`), its sealed file the body of that upload, its
   * multipart frame written around it by the seal (`sealAvatarForUpload`).
   */
  public async uploadSealedAvatar(options: {
    accountId: string;
    avatarId: string;
    abortSignal?: AbortSignal;
  }): Promise<{ cid: string }> {
    const filePath = outgoingFilePathFor(options.accountId, options.avatarId);
    if (!(await FileSystem.getInfoAsync(filePath)).exists) {
      throw new OutgoingFileLostError(options.avatarId);
    }
    const cid = await withStorageAuthRetry(() =>
      uploadFramedFile(
        filePath,
        uploadFrameFor(options.avatarId, "file").boundary,
        options.abortSignal,
      ),
    );
    return { cid };
  }

  /**
   * Index the sender's own copy of an uploaded file under its stored file id, so
   * the cache finds it as it finds a downloaded one (what `uploadAttachment` did
   * once the upload was over). Called by the outbox when the upload lands.
   *
   * ONE SPELLING: the bare file id, the one the rows carry and `attachmentCacheKey`
   * looks up by (`cid` of an entry is the same).
   */
  public async rememberSentCopy(input: {
    fileId: string;
    localPath: string;
    type: AttachmentType;
    fileHash?: string | null;
  }): Promise<void> {
    const info = await FileSystem.getInfoAsync(input.localPath);
    if (!info.exists) return;
    const key = storedFileIdOf(input.fileId);
    await persistentCache.set(key, {
      uri: input.localPath,
      timestamp: Date.now(),
      fileSize: "size" in info ? info.size : 0,
      fileHash: input.fileHash ?? undefined,
      cid: key,
      type: input.type === "file" ? "document" : input.type,
    });
  }

  /**
   * The file exists, is not empty and is within the tier's cap for one file
   * (any type); its size. Asked before anything is sealed, so the
   * message comes at the tap. A file this account sealed at rest (a recorded
   * memo) is padded on disk (ANCHFILE v2): its true size is known only once the
   * core has opened it, so its cap is judged after the seal (`assertWithinCap`)
   * and 0 is returned here.
   */
  private async assertSendable(uri: string, tier: Tier, maxFileBytes: number): Promise<number> {
    const info = await FileSystem.getInfoAsync(uri);
    if (!info.exists) throw new AttachmentUnreadableError("missing");
    if (isSealedMediaPath(uri)) return 0;
    const size = info.size || 0;
    this.assertWithinCap(size, tier, maxFileBytes);
    return size;
  }

  /** Within the tier's cap for one file and not empty. */
  private assertWithinCap(size: number, tier: Tier, maxFileBytes: number): void {
    if (size > maxFileBytes) {
      throw new AttachmentTooLargeError(tier, maxFileBytes, size);
    }
    if (size === 0) throw new AttachmentUnreadableError("empty");
  }

  /**
   * A thumbnail is not essential to a send — the bubble draws without one — so
   * a library that cannot make it costs the thumbnail, said in the log, and not
   * the message.
   */
  private async thumbnailOrNothing(
    uri: string,
    type: "image" | "video",
    accountId: string,
  ): Promise<string | undefined> {
    try {
      return await this.generateThumbnail(uri, type, accountId);
    } catch (err) {
      logger.warn("attachment.thumbnail_not_made", {
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /** Seal the thumbnail under a key of its own; its raw key, or undefined if it could not be sealed. */
  private async sealThumbnail(
    accountId: string,
    attachmentId: string,
    thumbnailUri: string,
  ): Promise<string | undefined> {
    try {
      // The thumbnail the library just made is plaintext (it is discarded once
      // sealed): sealed as it is, file to file, a stored file of its own.
      const thumbKey = generateFileKey();
      await this.ensureOutgoing(accountId);
      await encryptFile(thumbnailUri, outgoingThumbnailPathFor(accountId, attachmentId), thumbKey);
      return Buffer.from(thumbKey).toString("hex");
    } catch (err) {
      logger.warn("attachment.thumbnail_not_sealed", {
        error: err instanceof Error ? err.message : String(err),
      });
      await this.discard(outgoingThumbnailPathFor(accountId, attachmentId));
      return undefined;
    }
  }

  /**
   * The sender's own copy: written now when the media key is held, owed otherwise (and when the
   * vault closes between the check and the write). A write that fails for another reason is
   * `AttachmentNotSavedError`, as before.
   */
  private async writeOrOweOwnCopy(
    accountId: string,
    sealed: SealedAttachment,
    sourceUri: string,
  ): Promise<void> {
    // A recorded memo is itself sealed under this account's media key: its own copy is the same
    // ciphertext, copied, and needs no key. Asked first, and again when the vault closes during
    // the seal below.
    const sealedSource = isSealedMediaPath(sourceUri) && isErasablePath(sourceUri, accountId);
    const copyCiphertext = async () => {
      try {
        await ensureDir(sentAttachmentsDirFor(accountId));
        await FileSystem.copyAsync({ from: sourceUri, to: sealed.localUri });
      } catch (err) {
        throw new AttachmentNotSavedError("the sender's own copy could not be written", err);
      }
    };
    if (sealedSource && !mediaKeyHeldFor(accountId)) return copyCiphertext();
    if (mediaKeyHeldFor(accountId)) {
      try {
        await ensureDir(sentAttachmentsDirFor(accountId));
        await sealMediaFile(sourceUri, sealed.localUri, { now: true });
        return;
      } catch (err) {
        if (!(err instanceof PlainMediaError && err.code === "media.locked")) {
          throw new AttachmentNotSavedError("the sender's own copy could not be written", err);
        }
        await this.discard(sealed.localUri);
        if (sealedSource) return copyCiphertext();
      }
    }
    // Owed: from the sealed upload just written, never from the plaintext (`owedOwnCopies.ts`).
    try {
      const thumbnailKey = sealed.thumbnailEncryptionKey;
      await oweOwnCopy(
        accountId,
        { attachmentId: sealed.id, localUri: sealed.localUri, kind: sealed.type },
        {
          sealedPath: outgoingFilePathFor(accountId, sealed.id),
          fileKey: new Uint8Array(Buffer.from(sealed.encryptionKey, "hex")),
          ...(sealed.type === "video" && thumbnailKey
            ? {
                thumbnail: {
                  sealedPath: outgoingThumbnailPathFor(accountId, sealed.id),
                  fileKey: new Uint8Array(Buffer.from(thumbnailKey, "hex")),
                },
              }
            : {}),
        },
      );
    } catch (err) {
      // Not the send's to fail for: its own copy is lost, and the bubble draws the stored file.
      logger.warn("attachment.own_copy_not_owed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Pay what `accountId` owes of its own copies (`owedOwnCopies.ts`): at each opening of its
   * vault, and when a message is written. `attachmentHeld` says whether an attachment's message
   * is still held.
   */
  public payOwedOwnCopies(
    accountId: string,
    attachmentHeld: (attachmentId: string) => Promise<boolean>,
  ): Promise<number> {
    // The sealed memo uploads whose key this process does not hold go with the same sweep.
    void sweepPresealedUploads(accountId).catch(err =>
      logger.warn("voicememo.presealed_sweep_failed", { error: String(err) }),
    );
    const stillOpen = () => {
      if (activeMediaAccount() !== accountId) throw new AttachmentAccountChangedError();
    };
    return payOwedOwnCopies(accountId, {
      attachmentHeld,
      now: () => Date.now(),
      writeOwnCopy: async (fromUri, fileKey, localUri) => {
        stillOpen();
        await ensureDir(sentAttachmentsDirFor(accountId));
        await adoptSealedFile(fromUri, fileKey, localUri, { now: true });
      },
      writeOwnThumbnail: async (fromUri, fileKey, attachmentId) => {
        stillOpen();
        await ensureDir(sentThumbnailsDirFor(accountId));
        await adoptSealedFile(fromUri, fileKey, sentThumbnailPathFor(accountId, attachmentId), {
          now: true,
        });
      },
      removeOwnCopy: async (localUri, attachmentId) => {
        await this.discard(localUri);
        await this.discard(sentThumbnailPathFor(accountId, attachmentId));
      },
    });
  }

  /** The sender's own sealed thumbnail of a video; not essential, so a failure is said and costs it. */
  private async keepOwnThumbnail(
    accountId: string,
    attachmentId: string,
    thumbnailUri: string,
  ): Promise<void> {
    const path = sentThumbnailPathFor(accountId, attachmentId);
    try {
      await sealPlaintextFile(thumbnailUri, path, { now: true });
    } catch (err) {
      logger.warn("attachment.own_thumbnail_not_kept", {
        error: err instanceof Error ? err.message : String(err),
      });
      await this.discard(path);
    }
  }

  private async ensureOutgoing(accountId: string): Promise<void> {
    try {
      await ensureDir(outgoingRootFor(accountId));
    } catch (err) {
      throw new AttachmentNotSavedError("the sealed file could not be written", err);
    }
  }

  /**
   * A seal whose WRITE failed is `AttachmentNotSavedError` (a full disk, a
   * directory the system took back); a refusal of the source's bytes (a memo
   * that does not open) is what it is.
   */
  private async sealedOrNotSaved<T>(seal: () => Promise<T>): Promise<T> {
    try {
      return await seal();
    } catch (err) {
      if (err instanceof SealedFileIoError) {
        throw new AttachmentNotSavedError("the sealed file could not be written", err);
      }
      throw err;
    }
  }

  /** Remove everything a preparation wrote; always null, the cancelled result. */
  private async dropSealed(
    sealed: SealedAttachment,
    accountId: string,
    thumbnailUri?: string,
  ): Promise<null> {
    await this.discard(outgoingFilePathFor(accountId, sealed.id));
    await this.discard(outgoingThumbnailPathFor(accountId, sealed.id));
    await this.discard(sentThumbnailPathFor(accountId, sealed.id));
    await this.discard(sealed.localUri);
    try {
      await discardOwedOwnCopy(accountId, sealed.id);
    } catch (err) {
      logger.warn("attachment.owed_copy_discard_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (thumbnailUri) await this.discard(thumbnailUri);
    return null;
  }

  /**
   * Seal the chosen avatar on this phone: the seal for a
   * profile picture. The picture is compressed, sealed under a key of its own in
   * the frame of its upload, and written to the account's `outgoing/` directory
   * (documents, never the cache; ciphertext only), and the phone keeps its own
   * copy under the account's media key to draw it while the upload waits. No
   * network: the outbox's `avatar.upload` job sends the sealed file
   * (`uploadSealed`, the attachments' own upload, with an id of its own).
   *
   * Unlike a group avatar's, the key is returned raw, not wrapped with a
   * conversation key: a user avatar is intentionally decryptable by any
   * authenticated app user, and the profile publishes it.
   *
   * Everything a failed seal wrote is removed here, and the open account changing
   * under it is `AttachmentAccountChangedError`, as it is for an attachment.
   */
  public async sealAvatarForUpload(options: {
    /** The account the tap is for; the files are named from it, not from whichever is active later. */
    accountId: string;
    uri: string;
  }): Promise<{ avatarId: string; keyHex: string; copyPath: string }> {
    const { accountId } = options;
    const avatarId = generateUUID();
    const copyPath = pendingAvatarCopyPathFor(accountId, avatarId);
    let compressedUri: string | null = null;
    try {
      const compressed = await this.compressAvatar(options.uri);
      compressedUri = compressed.uri;
      if (activeMediaAccount() !== accountId) throw new AttachmentAccountChangedError();

      const keyBytes = generateFileKey();
      await this.ensureOutgoing(accountId);
      await this.sealedOrNotSaved(() =>
        encryptFile(
          compressed.uri,
          outgoingFilePathFor(accountId, avatarId),
          keyBytes,
          uploadFrameFor(avatarId, "file").frame,
        ),
      );
      try {
        await ensureDir(avatarsDirFor(accountId));
        await sealPlaintextFile(compressed.uri, copyPath);
      } catch (err) {
        throw new AttachmentNotSavedError(
          "the phone's own copy of the avatar could not be written",
          err,
        );
      }
      if (activeMediaAccount() !== accountId) throw new AttachmentAccountChangedError();
      return { avatarId, keyHex: Buffer.from(keyBytes).toString("hex"), copyPath };
    } catch (err) {
      await this.discard(outgoingFilePathFor(accountId, avatarId));
      await this.discard(copyPath);
      throw err;
    } finally {
      // The compressed picture is plaintext and existed to be sealed; the picked file is the user's.
      if (compressedUri && compressedUri !== options.uri) await this.discard(compressedUri);
    }
  }

  /**
   * Upload a fully unencrypted image to IPFS.
   *
   * Used for group avatars where the bytes are intentionally public — both
   * public groups (visible to anyone) and private groups (visible to
   * anyone the group has invited; messages remain E2EE). This is the
   * "stripped state" pattern: avatar is a UI hint that doesn't
   * leak any sensitive data, so the encryption overhead isn't worth it.
   *
   * No encryption key is generated or returned — the consumer just stores
   * the CID and renders it via the unencrypted IPFS path in `UserAvatar`.
   */
  public async uploadPublicImage(options: {
    uri: string;
    filename: string;
    onProgress?: (progress: number) => void;
    abortSignal?: AbortSignal;
  }): Promise<{ cid: string }> {
    let tempFile: string | null = null;

    try {
      if (options.onProgress) options.onProgress(5);

      // Step 1: Compress, within the avatar's cap (AVATAR_MAX_BYTES)
      const compressed = await this.compressAvatar(options.uri);
      const imageUri = compressed.uri;

      if (options.onProgress) options.onProgress(25);

      // Step 2: Stage as a file for upload. We re-use the compressed file
      // directly when possible; otherwise we copy bytes into a temp file in
      // the cache dir so the IPFS upload endpoint can stream from a stable
      // location regardless of platform quirks.
      const cacheDir = FileSystem.cacheDirectory || FileSystem.documentDirectory;
      if (!cacheDir) {
        throw new Error("Cache directory not available");
      }

      const base64Data = await FileSystem.readAsStringAsync(imageUri, {
        encoding: FileSystem.EncodingType.Base64,
      });

      tempFile = `${cacheDir}public-image-${Date.now()}-${Math.random()
        .toString(36)
        .substring(7)}.jpg`;
      await FileSystem.writeAsStringAsync(tempFile, base64Data, {
        encoding: FileSystem.EncodingType.Base64,
      });

      if (options.onProgress) options.onProgress(60);

      // Step 3: Upload to IPFS (no encryption — raw bytes)
      const client = getClient();

      const uploadUri =
        Platform.OS === "android" && !tempFile.startsWith("file://")
          ? `file://${tempFile}`
          : tempFile;

      const formData = new FormData();
      formData.append("file", {
        uri: uploadUri,
        name: options.filename,
        type: "image/jpeg",
      } as any);
      formData.append("pin", "true");

      // Bind the resident user's real JWT + retry once on 401.
      const result = await withStorageAuthRetry<{ cid?: string }>(() =>
        (client.storage as any).httpClient.uploadFile("/v1/storage/upload", formData, {
          timeout: 120000,
          signal: options.abortSignal, // Socket-level cancel
        }),
      );

      if (!result.cid) {
        throw new Error("Upload response missing CID");
      }

      if (options.onProgress) options.onProgress(95);

      // Cleanup temp file
      if (tempFile) {
        await FileSystem.deleteAsync(tempFile, { idempotent: true }).catch(() => {});
        tempFile = null;
      }

      if (options.onProgress) options.onProgress(100);

      console.log("[AttachmentManager] Public image uploaded:", result.cid);

      return { cid: result.cid };
    } catch (error) {
      if (tempFile) {
        await FileSystem.deleteAsync(tempFile, { idempotent: true }).catch(() => {});
      }
      console.error("[AttachmentManager] Public image upload error", error);
      throw error;
    }
  }

  /**
   * Delete the plaintext thumbnail an upload generated. A failure is logged and
   * left to the account erase: the upload's own outcome does not depend on it.
   */
  private async discardThumbnail(attachment: { thumbnailUri?: string }): Promise<void> {
    const uri = attachment.thumbnailUri;
    if (!uri) return;
    attachment.thumbnailUri = undefined;
    try {
      await FileSystem.deleteAsync(uri, { idempotent: true });
    } catch (err) {
      logger.warn("attachment.thumbnail_discard_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Generate thumbnail for image/video, within THUMBNAIL_MAX_BYTES: the server refuses a stored thumbnail past its cap, sealed, so
   * one the encoder made larger is encoded again here (`encodeUnderCap`), and
   * one no step brings under is `MediaOverCapError` — the send goes without it
   * (`thumbnailOrNothing`).
   */
  public async generateThumbnail(
    uri: string,
    type: "image" | "video",
    accountId?: string,
  ): Promise<string> {
    if (type === "image") {
      // Resize image to thumbnail
      const first = await manipulateAsync(uri, [{ resize: { width: 200 } }], {
        compress: 0.7,
        format: SaveFormat.JPEG,
      });
      // Again from the picked image: a step re-encodes the source, not the thumbnail.
      const capped = await this.withinCap("thumbnail", THUMBNAIL_MAX_BYTES, first, uri);
      if (capped !== first.uri) await this.discard(first.uri);
      return this.adoptThumbnail(capped, accountId);
    } else {
      // For videos, extract first frame using expo-video-thumbnails
      const first = await VideoThumbnails.getThumbnailAsync(uri, {
        time: 0, // Get thumbnail from the first frame
        quality: 0.7,
      });
      // The frame is full size: a step re-encodes it, smaller. It is the source,
      // so it is discarded only once the steps are done.
      let capped: string;
      try {
        capped = await this.withinCap("thumbnail", THUMBNAIL_MAX_BYTES, first, first.uri);
      } catch (err) {
        await this.discard(first.uri);
        throw err;
      }
      if (capped !== first.uri) await this.discard(first.uri);
      return this.adoptThumbnail(capped, accountId);
    }
  }

  /**
   * An image compressed for an avatar (`compressImage`), within AVATAR_MAX_BYTES:
   * encoded again from the picked image when the first encoding is over it, and
   * `MediaOverCapError` when nothing brings it under.
   */
  private async compressAvatar(uri: string): Promise<{ uri: string }> {
    const first = await this.compressImage(uri);
    const capped = await this.withinCap("avatar", AVATAR_MAX_BYTES, first, uri);
    if (capped !== first.uri) await this.discard(first.uri);
    return { uri: capped };
  }

  /**
   * `first`'s uri if it is within `capBytes`, else the uri of the encoding of
   * `source` that is (`encodeUnderCap`). `first` is the caller's to discard; a
   * refusal discards it here when it is not the source.
   */
  private async withinCap(
    kind: CappedMediaKind,
    capBytes: number,
    first: Encoded,
    source: string,
  ): Promise<string> {
    try {
      const capped = await encodeUnderCap(kind, capBytes, first, {
        reencode: (step: EncodeStep) =>
          manipulateAsync(source, [{ resize: { width: step.width, height: step.height } }], {
            compress: step.quality,
            format: SaveFormat.JPEG,
          }),
        sizeOf: measuredBytes,
        discard: u => this.discard(u),
      });
      if (capped.uri !== first.uri) {
        logger.info("attachment.reencoded_under_cap", { kind, bytes: capped.bytes, capBytes });
      }
      return capped.uri;
    } catch (err) {
      if (first.uri !== source) await this.discard(first.uri);
      throw err;
    }
  }

  /**
   * Move a thumbnail the library wrote in its shared folder into the account's
   * own. A copy left the library's file behind — a frame of what was sent, in
   * a folder no conversation erase reaches.
   */
  private async adoptThumbnail(libraryUri: string, accountId?: string): Promise<string> {
    // The account that tapped, when it is named (a seal): never the one that is
    // active by the time the library answers.
    const dir = accountId ? sentThumbnailsDirFor(accountId) : this.thumbnailDir;
    await ensureDir(dir);
    const thumbnailPath = `${dir}${generateUUID()}.jpg`;
    await FileSystem.moveAsync({ from: libraryUri, to: thumbnailPath });
    return thumbnailPath;
  }

  /**
   * Delete what `compressImage` / `compressVideo` wrote for this send, once its
   * upload is over (sent or not). Ours by provenance, wherever the library put
   * it — the video compressor writes to the cache root (Android) or the system
   * temp folder (iOS), which no erase reaches, not even the account's.
   */
  public async discardCompressed(compressedUri: string, pickedUri: string): Promise<void> {
    // A compressor that skipped hands back its input, sometimes re-spelt (iOS
    // percent-encodes, `/var` is `/private/var`): never the pick by another name.
    if (sameFile(compressedUri, pickedUri)) return;
    // Only where the compressors write: never a file elsewhere by that name.
    if (!isCompressorOutput(compressedUri, FileSystem.cacheDirectory)) {
      logger.warn("attachment.send_temporary_not_compressor_output", {});
      return;
    }
    try {
      // Through the current API, never the legacy `deleteAsync`: for a path
      // outside Caches and Documents (iOS `tmp/`, where the video compressor
      // writes) the legacy call asks whether `<file>/..` is writable, which a
      // file never is, and refuses every such delete (iPhone XR: "File '…/tmp/<name>.mp4/..' is not writable"). The current
      // API leaves such a path to the system's own permission check.
      const file = new File(compressedUri);
      if (file.exists) file.delete();
    } catch (err) {
      logger.warn("attachment.send_temporary_discard_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Delete the picker's copy of what was picked, once its message is sent. Only
   * a file this app wrote for the open account (`isErasablePath`): a
   * photo-library asset the user picked is theirs. The account keeps its own copy (`localUri`), which the
   * erases name.
   */
  public async discardPicked(pickedUri: string): Promise<void> {
    await discardPickedCopy(pickedUri);
  }

  private async discard(uri: string): Promise<void> {
    try {
      await FileSystem.deleteAsync(uri, { idempotent: true });
    } catch (err) {
      logger.warn("attachment.send_temporary_discard_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Compress an image to reduce file size before upload
   * Uses expo-image-manipulator to resize and compress
   */
  public async compressImage(uri: string): Promise<{
    uri: string;
    width: number;
    height: number;
    originalSize: number;
    compressedSize: number;
  }> {
    // Get original file info
    const originalInfo = await FileSystem.getInfoAsync(uri);
    const originalSize = originalInfo.exists && originalInfo.size ? originalInfo.size : 0;

    // Get original dimensions
    const originalDimensions = await this.getImageDimensions(uri);

    let { width, height } = originalDimensions;
    const actions: any[] = [];

    // Calculate scale factor if image is larger than max dimensions
    const maxWidth = IMAGE_COMPRESSION_SETTINGS.maxWidth;
    const maxHeight = IMAGE_COMPRESSION_SETTINGS.maxHeight;

    if (width > maxWidth || height > maxHeight) {
      const scaleX = maxWidth / width;
      const scaleY = maxHeight / height;
      const scale = Math.min(scaleX, scaleY);

      width = Math.round(width * scale);
      height = Math.round(height * scale);

      actions.push({ resize: { width, height } });
    }

    // Compress the image
    const result = await manipulateAsync(
      uri,
      actions.length > 0 ? actions : [], // Only resize if needed
      {
        compress: IMAGE_COMPRESSION_SETTINGS.quality,
        format: SaveFormat.JPEG,
      },
    );

    // Get compressed file info
    const compressedInfo = await FileSystem.getInfoAsync(result.uri);
    const compressedSize = compressedInfo.exists && compressedInfo.size ? compressedInfo.size : 0;

    // Kept even when larger than the source: the re-encode is what leaves the picked file's
    // metadata (EXIF, location) behind and makes HEIC, PNG or TIFF the JPEG the message declares.
    logger.info("attachment.image_reencoded", {
      from_bytes: originalSize,
      to_bytes: compressedSize,
    });

    return {
      uri: result.uri,
      width: result.width,
      height: result.height,
      originalSize,
      compressedSize,
    };
  }

  /**
   * Compress a video to reduce file size before upload
   * Uses react-native-compressor for hardware-accelerated compression
   */
  public async compressVideo(
    uri: string,
    onProgress?: (progress: number) => void,
  ): Promise<{
    uri: string;
    originalSize: number;
    compressedSize: number;
  }> {
    // Get original file info
    const originalInfo = await FileSystem.getInfoAsync(uri);
    const originalSize = originalInfo.exists && originalInfo.size ? originalInfo.size : 0;

    try {
      const compressedUri = await Video.compress(
        uri,
        {
          compressionMethod: VIDEO_COMPRESSION_SETTINGS.compressionMethod,
          maxSize: VIDEO_COMPRESSION_SETTINGS.maxSize,
          bitrate: VIDEO_COMPRESSION_SETTINGS.bitrate,
        },
        progress => {
          if (onProgress) {
            onProgress(progress);
          }
        },
      );

      // Get compressed file info
      const compressedInfo = await FileSystem.getInfoAsync(compressedUri);
      const compressedSize = compressedInfo.exists && compressedInfo.size ? compressedInfo.size : 0;

      const reductionPercent =
        originalSize > 0 ? Math.round((1 - compressedSize / originalSize) * 100) : 0;

      console.log(
        `[AttachmentManager] Video compressed: ${(originalSize / (1024 * 1024)).toFixed(1)}MB -> ${(compressedSize / (1024 * 1024)).toFixed(1)}MB (${reductionPercent}% reduction)`,
      );

      return {
        uri: compressedUri,
        originalSize,
        compressedSize,
      };
    } catch (error) {
      console.warn("[AttachmentManager] Video compression failed, using original:", error);
      return {
        uri,
        originalSize,
        compressedSize: originalSize,
      };
    }
  }

  /**
   * Clear cache
   */
  public async clearCache(): Promise<void> {
    try {
      // Use new expo-file-system API to delete directories
      const attachmentDir = new Directory(this.attachmentDir);
      const thumbnailDir = new Directory(this.thumbnailDir);

      // Delete directories if they exist
      try {
        await attachmentDir.delete();
      } catch (e) {
        // Ignore error if directory doesn't exist
        console.warn("[AttachmentManager] Attachment directory delete failed (may not exist):", e);
      }

      try {
        await thumbnailDir.delete();
      } catch (e) {
        // Ignore error if directory doesn't exist
        console.warn("[AttachmentManager] Thumbnail directory delete failed (may not exist):", e);
      }

      // Recreate directories
      await this.ensureDirectories();
    } catch (error) {
      console.error("[AttachmentManager] Clear cache error", error);
      throw error;
    }
  }

  /**
   * Get cache size
   */
  public async getCacheSize(): Promise<number> {
    try {
      const attachmentInfo = await FileSystem.getInfoAsync(this.attachmentDir);
      const thumbnailInfo = await FileSystem.getInfoAsync(this.thumbnailDir);

      const attachmentSize =
        attachmentInfo.exists && "size" in attachmentInfo ? attachmentInfo.size : 0;
      const thumbnailSize =
        thumbnailInfo.exists && "size" in thumbnailInfo ? thumbnailInfo.size : 0;

      return attachmentSize + thumbnailSize;
    } catch (error) {
      console.error("[AttachmentManager] Get cache size error", error);
      return 0;
    }
  }

  // ============================================================================
  // Private Helper Methods
  // ============================================================================

  private async ensureDirectories(): Promise<void> {
    try {
      const attachmentInfo = await FileSystem.getInfoAsync(this.attachmentDir);
      if (!attachmentInfo.exists) {
        await FileSystem.makeDirectoryAsync(this.attachmentDir, {
          intermediates: true,
        });
      }
    } catch (error) {
      console.warn("[AttachmentManager] Failed to ensure attachment directory:", error);
    }

    try {
      const thumbnailInfo = await FileSystem.getInfoAsync(this.thumbnailDir);
      if (!thumbnailInfo.exists) {
        await FileSystem.makeDirectoryAsync(this.thumbnailDir, {
          intermediates: true,
        });
      }
    } catch (error) {
      console.warn("[AttachmentManager] Failed to ensure thumbnail directory:", error);
    }
  }

  private guessMimeType(filename: string): string {
    const ext = filename.split(".").pop()?.toLowerCase();

    const mimeTypes: Record<string, string> = {
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      png: "image/png",
      gif: "image/gif",
      webp: "image/webp",
      mp4: "video/mp4",
      mov: "video/quicktime",
      mp3: "audio/mpeg",
      m4a: "audio/mp4",
      wav: "audio/wav",
      pdf: "application/pdf",
      doc: "application/msword",
      docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    };

    return mimeTypes[ext || ""] || "application/octet-stream";
  }

  private async getImageDimensions(uri: string): Promise<{ width: number; height: number }> {
    return new Promise(resolve => {
      const { Image } = require("react-native");
      Image.getSize(
        uri,
        (width: number, height: number) => {
          resolve({ width, height });
        },
        (error: Error) => {
          console.warn("[AttachmentManager] Failed to get image dimensions:", error);
          resolve({ width: 0, height: 0 });
        },
      );
    });
  }

  private base64ToBlob(base64: string, mimeType: string): Blob {
    const byteCharacters = atob(base64);
    const byteNumbers = new Array(byteCharacters.length);

    for (let i = 0; i < byteCharacters.length; i++) {
      byteNumbers[i] = byteCharacters.charCodeAt(i);
    }

    const byteArray = new Uint8Array(byteNumbers);
    return new Blob([byteArray], { type: mimeType });
  }

  /**
   * Convert hex string to Uint8Array
   */
  private hexToBytes(hex: string): Uint8Array {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = parseInt(hex.substr(i, 2), 16);
    }
    return bytes;
  }

  /**
   * Convert Uint8Array or Buffer to hex string
   */
  private bytesToHex(bytes: Uint8Array | Buffer): string {
    return Buffer.from(bytes).toString("hex");
  }
}

// Export singleton getter
export const getAttachmentManager = () => AttachmentManager.getInstance();

/** Two spellings of one file: scheme, percent-encoding and iOS's `/private` aside. */
/**
 * A file URI as the path it names: decoded, and with iOS's `/private/var`
 * spelt `/var` (the compressor answers in one spelling, the directories are
 * named in the other). Null for malformed escapes.
 */
function plainPath(uri: string): string | null {
  let path = uri.replace(/^file:\/\//, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  return path.replace(/^\/private(?=\/var\/)/, "");
}

function sameFile(a: string, b: string): boolean {
  // Malformed escapes: compared as written.
  return (plainPath(a) ?? a) === (plainPath(b) ?? b);
}

/**
 * Whether `uri` is a file the send compressors wrote: one in the app's cache
 * directory (the image manipulator's `ImageManipulator/`, Android's video
 * compressor at its root) or, on iOS, in the app's `tmp/` beside
 * `Library/Caches/` (the video compressor's NSTemporaryDirectory). A path that
 * steps out of them (`..`, `.`) or that the native side would cut short (`#`,
 * `?`, read as a URL) is none of them.
 */
export function isCompressorOutput(uri: string, cacheDirectory: string | null): boolean {
  const path = plainPath(uri);
  if (!path || !cacheDirectory || /[#?\\]/.test(path)) return false;
  if (path.split("/").some(segment => segment === ".." || segment === ".")) return false;
  const ios = cacheDirectory.match(/^(.*\/)Library\/Caches\/$/);
  const dirs = ios ? [cacheDirectory, `${ios[1]}tmp/`] : [cacheDirectory];
  return dirs.some(dir => {
    const root = plainPath(dir);
    return !!root && path.startsWith(root) && path.length > root.length;
  });
}

/**
 * A file's length in bytes. A file that does not exist or reports no size is
 * no measurement: it throws, never 0 (an absent measurement never reads as a
 * file within its cap).
 */
async function measuredBytes(uri: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists || typeof info.size !== "number") {
    throw new Error(
      `the encoded file could not be measured: ${info.exists ? "no size" : "missing"}`,
    );
  }
  return info.size;
}
