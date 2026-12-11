/**
 * useSendWithAttachments Hook
 *
 * Prepares attachments for a message and hands the message to the local-first
 * send. NOTHING HERE TOUCHES THE NETWORK: each file is compressed
 * (images, videos), sealed on this phone — ciphertext in app storage, the
 * sender's own copy beside it — and the message is written with its attachment
 * rows and the outbox jobs that upload them and then send it. The outbox uploads
 * when it can; offline, the bubble waits with its clock and goes when the
 * connection is back, as a text does.
 *
 * `isUploading` / `uploadProgress` / `cancelUpload` describe the PREPARATION —
 * the seconds between the tap and the message being written, which can be long
 * for a video — and cancelling stops it before anything is queued. Once the
 * message is written it is taken back by deleting it.
 */

import { releaseTapCapsules } from "@/shared/sendCapsules";
import { claimPresealedUploads, releaseTakenPresealedUpload } from "@/shared/presealedMemos";
import { requestOwedPay } from "@/data/attachments/owedOwnCopies";
import { useCallback, useRef, useState } from "react";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { getAttachmentManager, type SealedAttachment } from "@/data/attachments/AttachmentManager";
import type { ContentType, Message } from "@/db/types";
import type { PendingAttachment } from "@/ui/ChatInput/MultiAttachmentPreview";
import { subscriptionService } from "@/features/subscription";
import { maxFileBytes } from "@/features/subscription/gates";
import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { assertWithinStorageQuota } from "@/core/use-cases/attachments/storageQuota";
import { discardUnsentAttachments } from "@/data/attachments/outgoingFiles";
import { logger } from "@/infrastructure/logger";

interface SendWithAttachmentsOptions {
  /**
   * DIRECT sends the file key inside the message's own per-device ciphertext
   * (v2); GROUP/CHANNEL do the same through the sender chain or archive key.
   */
  conversationType?: "DIRECT" | "GROUP" | "CHANNEL";
  /**
   * Writes the chat message (and, with it, the attachment rows and the jobs that
   * upload them) and returns the message so a failure to write one can be told
   * from a message that was never meant to be written. `undefined` is "not
   * written".
   */
  sendMessage: (
    content: string,
    type?: ContentType,
    metadata?: any,
  ) => Promise<Message | undefined | void>;
  // Vestigial — attachments no longer paint their own early optimistic bubble
  // (sendMessage's optimistic paint + atomic attachment-row insert cover it).
  // Kept optional so existing callers compile unchanged.
  addLocalOptimisticMessage?: (content: string, type?: ContentType, metadata?: any) => any;
  updateOptimisticMessage?: (
    messageId: string,
    updates: { metadata?: Record<string, any> },
  ) => void;
  removeOptimisticMessage?: (messageId: string) => void;
  conversationId: string;
  userId: string;
}

export type AttachmentContentType = "AUDIO" | "IMAGE" | "VIDEO" | "FILE";

interface SendWithAttachmentsReturn {
  sendMessageWithAttachment: (
    uri: string,
    type: AttachmentContentType,
    metadata?: any,
  ) => Promise<void>;
  /**
   * `handedOver` is called in the same tick as the message's first paint, once
   * every file is prepared: the composer takes the preview away in that render,
   * so the list moves once (it rose with the bubble, then fell
   * when the preview left after the write).
   */
  sendMultipleAttachments: (
    attachments: PendingAttachment[],
    caption: string | undefined,
    metadata: any,
    handedOver: () => void,
  ) => Promise<void>;
  cancelUpload: () => void;
  /** True while the attachments are being prepared on this phone. */
  isUploading: boolean;
  /** 0–100, by attachments prepared. */
  uploadProgress: number;
  error: string | null;
}

/** One file to send: where it is, what it is, and what the input knew of it. */
interface SendItem {
  uri: string;
  type: AttachmentContentType;
  filename: string;
  /** The name the user knows the file by, for the text of a captionless document. */
  label?: string;
  mimeType: string;
  width?: number;
  height?: number;
  duration?: number;
}

/** What `sendTextMessage` takes for one attachment (see its `attachments`). */
type SendDescriptor = Record<string, unknown> & { attachment_id: string; local_uri: string };

const KIND_OF: Record<AttachmentContentType, "image" | "video" | "audio" | "file"> = {
  IMAGE: "image",
  VIDEO: "video",
  AUDIO: "audio",
  FILE: "file",
};

/** The text a message with no caption carries. */
function placeholderText(items: readonly SendItem[]): string {
  if (items.length > 1) return `📎 ${items.length} attachments`;
  const [item] = items;
  switch (item.type) {
    case "AUDIO":
      return "🎤 Voice memo";
    case "IMAGE":
      return "📷 Image";
    case "VIDEO":
      return "📹 Video";
    default:
      return `[File: ${item.label || "Document"}]`;
  }
}

/**
 * How much of one item's share of the preparation its compression is: the rest is the seal.
 * The preview's percent moved only when a whole item was done, so a single video stood at 0%
 * through all of its compression (107 MB, ~10 s at 0%).
 */
const COMPRESS_SHARE = 0.8;

/**
 * A picked image could not be re-encoded: it is not sent. The re-encode is what leaves the
 * picked file's metadata (EXIF, the location) behind and turns HEIC, PNG or TIFF into the JPEG
 * the message declares, so the picked file is never the fallback.
 */
export class ImageReencodeFailedError extends Error {
  constructor(readonly cause: unknown) {
    super("image re-encode refused");
    this.name = "ImageReencodeFailedError";
  }
}

/**
 * The name a re-encoded image is sent under: the picked name with `.jpg` for its extension (a
 * document pick names the asset as it was, `IMG_0001.HEIC`).
 */
function jpegNameOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return `${dot > 0 ? filename.slice(0, dot) : filename}.jpg`;
}

/**
 * Compress an image or video before it is sealed. An image is sent only as the JPEG it was
 * re-encoded to, whatever its size against the picked file, and declared as one; when it cannot
 * be re-encoded the send is refused (`ImageReencodeFailedError`). A video the compressor cannot
 * take goes as picked; a voice memo or a file is never re-encoded.
 */
async function compressed(
  item: SendItem,
  onFraction: (fraction: number) => void,
): Promise<{
  uri: string;
  width?: number;
  height?: number;
  mimeType?: string;
  filename?: string;
}> {
  const manager = getAttachmentManager();
  if (item.type === "IMAGE") {
    try {
      const out = await manager.compressImage(item.uri);
      return {
        uri: out.uri,
        width: out.width,
        height: out.height,
        mimeType: "image/jpeg",
        filename: jpegNameOf(item.filename),
      };
    } catch (err) {
      logger.warn("attachment.image_reencode_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw new ImageReencodeFailedError(err);
    }
  }
  try {
    if (item.type === "VIDEO") {
      return { uri: (await manager.compressVideo(item.uri, onFraction)).uri };
    }
  } catch (err) {
    // Compression only makes the file smaller; the original is a valid send.
    logger.warn("attachment.compression_failed", {
      type: item.type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return { uri: item.uri };
}

/**
 * The descriptor `sendTextMessage` takes: the sealed file as the message will
 * carry it. The file key is sealed for THIS device here, at the only point that
 * holds the raw one, so every consumer downstream — the optimistic bubble, the
 * row, the thumbnail — sees one representation; `sendTextMessage` unseals it into
 * the message body, which is where a raw key belongs.
 */
async function descriptorOf(
  sealed: SealedAttachment,
  item: SendItem,
  size: { width?: number; height?: number },
  heldKeys: string[],
): Promise<SendDescriptor> {
  const { directCrypto } = getLocalFirstInfra();
  // The raw keys are this send's: the message is written from them, not from the vault, and the
  // upload reads them until it settles (`sendCapsules.ts`, by the attachment's id).
  const forSend = { tag: sealed.id, tap: true };
  const sealedKey = await directCrypto.sealAttachmentKey(sealed.encryptionKey, forSend);
  heldKeys.push(sealedKey);
  let sealedThumbKey: string | undefined;
  if (sealed.thumbnailEncryptionKey) {
    sealedThumbKey = await directCrypto.sealAttachmentKey(sealed.thumbnailEncryptionKey, forSend);
    heldKeys.push(sealedThumbKey);
  }
  return {
    attachment_type: item.type,
    attachment_id: sealed.id,
    // The sender's own copy: draws the bubble now, offline, before any upload.
    local_uri: sealed.localUri,
    upload_status: "PENDING",
    has_thumbnail: sealed.hasThumbnail,
    encryption_key: sealedKey,
    file_size: sealed.size,
    file_hash: sealed.fileHash,
    mime_type: sealed.mimeType,
    thumbnail_encryption_key: sealedThumbKey,
    metadata: {
      width: size.width || sealed.width,
      height: size.height || sealed.height,
      duration: item.duration,
      filename: sealed.filename,
    },
  };
}

/**
 * Releases the upload's keep-awake. Since SDK 57 the release is a promise, refused when no
 * activity is left to clear the flag on (the app left, a restart): nothing is held then, and
 * the refusal is said by name instead of surfacing unhandled.
 */
function releaseUploadKeepAwake(): void {
  deactivateKeepAwake("attachment-upload").catch(err => {
    logger.warn("attachment.keep_awake_release_failed", { err: String(err) });
  });
}

export function useSendWithAttachments({
  sendMessage,
  conversationId,
  userId,
}: SendWithAttachmentsOptions): SendWithAttachmentsReturn {
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const preparingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Stop preparing — immediately updates the UI for responsive feedback.
  const cancelUpload = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
      setIsUploading(false);
      setUploadProgress(0);
      preparingRef.current = false;
      releaseUploadKeepAwake();
    }
  }, []);

  /**
   * Prepare every item, write the message. Resolves without writing anything when
   * the preparation was cancelled. Whatever was sealed for a message that was not
   * written is removed.
   */
  const sendItems = useCallback(
    async (
      items: SendItem[],
      content: string | undefined,
      metadata: { replyTo?: unknown } | undefined,
      quotaBytes: number,
      handedOver?: () => void,
    ) => {
      if (items.length === 0 || !conversationId || !userId) {
        throw new Error("Missing required parameters");
      }
      // The tap, so a slow start is measurable up to the write (`attachment.send_prepared`).
      const tappedAt = Date.now();
      logger.info("attachment.send_tapped", { count: items.length });
      // The sealed uploads of its memos, claimed at the tap before anything waits: a lock that
      // lands while the send prepares leaves them to it (`presealedMemos.ts`).
      const claimed = claimPresealedUploads(
        userId,
        items.filter(i => i.type === "AUDIO").map(i => i.uri),
      );
      // The sealed forms of its attachments' keys, held raw by the tap until it settles.
      const heldKeys: string[] = [];
      let written = false;
      try {
        if (preparingRef.current) {
          logger.warn("attachment.send_already_preparing");
          return;
        }
        // Drawn as sending from the tap: the composer's overlay does not wait for the tier and
        // quota reads or the compression below, which can take seconds on a busy phone.
        preparingRef.current = true;
        setIsUploading(true);
        setUploadProgress(0);
        setError(null);
        const abort = new AbortController();
        abortControllerRef.current = abort;
        let keptAwake = false;

        const manager = getAttachmentManager();
        const descriptors: SendDescriptor[] = [];
        try {
          // Tier gates — from what this device holds, no network (storageQuota):
          // the quota here, before anything is sealed; each file's cap at its seal. The
          // server's TIER_GATE is the enforcement of both.
          const infra = getLocalFirstInfra();
          const tier = (await subscriptionService.resolveTier(userId)).tier;
          await assertWithinStorageQuota(userId, quotaBytes, {
            db: infra.db,
            tierOf: async () => tier,
          });
          // Cancelled while the gates were read: nothing was prepared.
          if (abort.signal.aborted) return;
          // Keep the screen awake while a video is compressed and sealed.
          await activateKeepAwakeAsync("attachment-upload");
          keptAwake = true;
          for (let i = 0; i < items.length; i++) {
            const item = items[i];
            // This item's share of the whole, drawn as it goes: the compressor's own progress,
            // then the seal (COMPRESS_SHARE).
            const at = (fraction: number) =>
              setUploadProgress(Math.round(((i + fraction) / items.length) * 100));
            const prepared = await compressed(item, p =>
              at(COMPRESS_SHARE * Math.min(Math.max(p, 0), 1)),
            );
            at(COMPRESS_SHARE);
            let sealed: SealedAttachment | null;
            try {
              // This seal owns the claimed upload from here.
              const presealed = claimed.get(item.uri) ?? null;
              claimed.delete(item.uri);
              sealed = await manager.sealForUpload({
                presealed,
                accountId: userId,
                uri: prepared.uri,
                type: KIND_OF[item.type],
                filename: prepared.filename ?? item.filename,
                mimeType: prepared.mimeType ?? item.mimeType,
                tier,
                maxFileBytes: maxFileBytes(tier),
                abortSignal: abort.signal,
              });
            } finally {
              // The compressor's copy is spent once the file is sealed.
              if (prepared.uri !== item.uri)
                await manager.discardCompressed(prepared.uri, item.uri);
            }
            if (!sealed) {
              await discardUnsentAttachments(descriptors, userId);
              return; // cancelled: nothing was written
            }
            descriptors.push(
              await descriptorOf(
                sealed,
                item,
                {
                  // The file that was sealed, not the one that was picked.
                  width: prepared.width ?? item.width,
                  height: prepared.height ?? item.height,
                },
                heldKeys,
              ),
            );
            setUploadProgress(Math.round(((i + 1) / items.length) * 100));
          }

          // From the tap to the write: the reads, the compression and the seal.
          logger.info("attachment.send_prepared", { ms: Date.now() - tappedAt });
          // Synchronously before the send, whose first act is the paint: one render.
          handedOver?.();
          const sent = await sendMessage(content ?? placeholderText(items), items[0].type, {
            replyTo: metadata?.replyTo,
            attachments: descriptors,
          });
          if (!sent || !sent.message_id) throw new Error("the message was not written");
          written = true;
          // An own copy owed by this send (the vault closed during it) can be paid now that its
          // message row is there (`owedOwnCopies.ts`).
          requestOwedPay(userId);
          // Written: the pickers' copies are spent (the account keeps its own).
          for (const item of items) await manager.discardPicked(item.uri);
        } catch (err) {
          // A message that was not written leaves nothing behind on this phone.
          if (!written) {
            await discardUnsentAttachments(descriptors, userId).catch(cleanupErr =>
              logger.error("attachment.unsent_cleanup_failed", cleanupErr),
            );
          }
          setError(err instanceof Error ? err.message : "Failed to prepare attachment");
          throw err;
        } finally {
          abortControllerRef.current = null;
          if (keptAwake) releaseUploadKeepAwake();
          setIsUploading(false);
          preparingRef.current = false;
        }
      } finally {
        // Claimed and never handed to a seal (refused, cancelled, failed first): released.
        for (const taken of claimed.values()) {
          void releaseTakenPresealedUpload(taken).catch(err =>
            logger.warn("voicememo.presealed_release_failed", { error: String(err) }),
          );
        }
        // Written: kept for the upload until its row settles. Not: no row carries them.
        releaseTapCapsules(heldKeys, written);
      }
    },
    [conversationId, userId, sendMessage],
  );

  /** One file — a voice memo, a single photo. */
  const sendMessageWithAttachment = useCallback(
    async (uri: string, type: AttachmentContentType, metadata?: any) => {
      if (!uri) throw new Error("Missing required parameters");
      // replyTo is a message option, not the attachment's: taken out first.
      const { replyTo, caption, duration, mimeType, name } = metadata || {};
      const kind = KIND_OF[type];
      const extension =
        type === "AUDIO" ? "m4a" : type === "IMAGE" ? "jpg" : type === "VIDEO" ? "mp4" : "bin";
      const item: SendItem = {
        uri,
        type,
        filename: `${kind}_${Date.now()}.${extension}`,
        label: name,
        mimeType:
          type === "AUDIO"
            ? "audio/m4a"
            : type === "IMAGE"
              ? "image/jpeg"
              : type === "VIDEO"
                ? "video/mp4"
                : mimeType || "application/octet-stream",
        duration,
      };
      await sendItems([item], caption || undefined, { replyTo }, 0);
    },
    [sendItems],
  );

  /** Up to five attachments at once, with an optional caption. */
  const sendMultipleAttachments = useCallback(
    async (
      attachments: PendingAttachment[],
      caption: string | undefined,
      metadata: any,
      handedOver: () => void,
    ) => {
      const items: SendItem[] = attachments.map((a, i) => {
        const kind = a.type.toLowerCase();
        const extension =
          a.type === "IMAGE"
            ? "jpg"
            : a.type === "VIDEO"
              ? "mp4"
              : a.name?.split(".").pop() || "bin";
        return {
          uri: a.uri,
          type: a.type as AttachmentContentType,
          filename: a.name || `${kind}_${Date.now()}_${i}.${extension}`,
          label: a.name,
          mimeType: a.mimeType,
          width: a.width,
          height: a.height,
          duration: a.duration,
        };
      });
      await sendItems(
        items,
        caption || undefined,
        { replyTo: metadata?.replyTo },
        attachments.reduce((sum, a) => sum + (a.size ?? 0), 0),
        handedOver,
      );
    },
    [sendItems],
  );

  return {
    sendMessageWithAttachment,
    sendMultipleAttachments,
    cancelUpload,
    isUploading,
    uploadProgress,
    error,
  };
}
