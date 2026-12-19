/**
 * DocumentBubble Component
 * Displays document/file attachments in chat messages
 * Supports native preview when available, otherwise downloads to open
 */

import { logger } from "@/infrastructure/logger";
import type { AttachmentMetadata } from "@/services/AttachmentService";
import { documentThumbnailDir, documentThumbnailPath, ensureDir } from "@/shared/mediaPaths";
import { writeSealedMediaBase64 } from "@/shared/plainMedia";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { getCachedAttachmentUri } from "@/shared/attachmentCache";
import { copyWithOriginalName } from "@/shared/mediaFilename";
import { describeLoadFailure } from "@/shared/errorMessages";
import {
  classifyMediaLoadFailure,
  rearms,
  type MediaLoadFailureKind,
} from "@/shared/mediaLoadFailure";
import { attachmentCapsArrived } from "@/data/repositories/AttachmentRepository";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { useLockSuppressed } from "@/shared/hooks/useLockSuppressed";
import { isQuickLookAvailable, generateThumbnail } from "anchat-quick-look";
import { SealedImage } from "@/ui/SealedImage";
import {
  fetchAttachmentFile,
  STORAGE_NOT_READY_ALERT,
  StorageNotReadyError,
} from "@/ui/AttachmentFile/fetchAttachmentFile";
import { openDocument, showDocumentOpenFailed } from "@/ui/AttachmentFile/openDocument";
import * as FileSystem from "expo-file-system/legacy";
import React, { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { Pressable, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { useStorageReadyGate } from "@/shared/hooks/useStorageReadyGate";
import { PrivacyShield } from "@/features/touchReveal";
import { RELEASED_LINE, releasedTitle } from "@/features/profile/hooks/useProfileAttachment";
import { ReceivedBubbleSurface } from "@/ui/MessageBubble/ReceivedBubbleSurface";
import { styles, DOCUMENT_CARD_SENT_BG } from "./DocumentBubble.styles";

interface DocumentBubbleProps {
  attachment: AttachmentMetadata;
  isFromUser: boolean;
  conversationId: string;
  userId: string;
  onLongPress?: (event: any) => void;
  statusIndicator?: React.ReactNode;
  /**
   * A caption is drawn joined below this card, so square the bottom corners and
   * drop the bottom margin — the two halves are one bubble, not a card with a
   * note under it. Same contract AttachmentBubble carries for the same reason.
   */
  hasCaption?: boolean;
}

export function DocumentBubble({
  attachment,
  isFromUser,
  conversationId,
  userId,
  onLongPress,
  statusIndicator,
  hasCaption = false,
}: DocumentBubbleProps) {
  const { theme } = useTheme();

  const [isLoading, setIsLoading] = useState(false);
  const suppressWhile = useLockSuppressed();
  const [error, setError] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [thumbUri, setThumbUri] = useState<string | null>(null);

  // SDK-ready gate. A document download (on tap) calls getClient(), which
  // throws until the ConnectionLayer is up. On a cold-start-from-push the chat can
  // open before that; gate the download so the user gets a clean "try again in a
  // moment" instead of a raw failure. Tapping again once connected just works.
  const { ready: sdkReady } = useStorageReadyGate();

  // A download that failed for want of fresh fetch caps (`caps_wanted`) is re-armed
  // when they are kept on the row (the author's answer, or the server's for a public group), as
  // the image's bubble does: the failure is cleared, and the next tap downloads with them.
  const failureKind = useRef<MediaLoadFailureKind | null>(null);
  const infra = useInfra();
  useEffect(() => {
    if (!infra || !attachment.attachment_id) return;
    return infra.emitter.on(attachmentCapsArrived(attachment.attachment_id), () => {
      if (failureKind.current && rearms(failureKind.current, "caps_arrived")) {
        failureKind.current = null;
        setError(null);
      }
    });
  }, [infra, attachment.attachment_id]);

  // The human filename lives in the `file_name` column when set, but legacy rows
  // (and the sender pre-fix) only carried it inside `metadata.filename` — fall
  // back so the bubble always shows the real name, never a bare "Document".
  const metaFilename = (attachment as any)?.metadata?.filename as string | undefined;
  const fileName = attachment.file_name || metaFilename || "Document";
  const fileSize = attachment.file_size || 0;
  const mimeType = attachment.mime_type || "application/octet-stream";

  // Inline document preview: render a thumbnail (first page / representative image)
  // from a LOCAL copy of the file — the sender has it immediately; the receiver
  // once it's been downloaded/cached. No local file → keep the type icon. Keyed
  // on the stable CID/local-uri primitives (not the mapper-rebuilt descriptor
  // object) so it runs once per file, not on every list re-render.
  const localUri = attachment.local_uri;
  const cid = attachment.encrypted_file_url;
  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!isQuickLookAvailable() || !cid) return;
      try {
        // Deterministic per-CID path so the thumbnail is generated ONCE and reused
        // across chat opens / reloads (no regeneration, no temp-dir orphans), under
        // the open account's directory (mediaPaths).
        const thumbDir = documentThumbnailDir();
        const thumbPath = documentThumbnailPath(cid);

        const cached = await FileSystem.getInfoAsync(thumbPath);
        if (cached.exists) {
          if (!cancelled) setThumbUri(thumbPath);
          return;
        }

        // Cache miss — need a local copy of the source file to render from.
        let local: string | null = null;
        if (localUri) {
          const info = await FileSystem.getInfoAsync(localUri);
          if (info.exists) local = localUri;
        }
        if (!local) {
          local = await getCachedAttachmentUri(attachment);
        }
        if (!local) return; // receiver pre-download → type icon

        // The document is an envelope at rest: a decrypted copy
        // under its own name exists only while the native renderer reads it, and
        // the rendering itself is kept as an envelope too.
        const named = await copyWithOriginalName(local, fileName);
        let pngBase64: string | null;
        try {
          pngBase64 = await generateThumbnail(named.uri, 240);
        } finally {
          await named.discard();
        }
        if (!pngBase64) return;
        await ensureDir(thumbDir);
        await writeSealedMediaBase64(thumbPath, pngBase64);
        if (!cancelled) setThumbUri(thumbPath);
      } catch {
        // non-fatal — the type icon is the fallback
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on stable CID/local-uri, not the descriptor object
  }, [cid, localUri]);

  const formatFileSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  };

  const getFileIcon = () => {
    if (mimeType.includes("pdf")) return "doc.fill";
    if (mimeType.includes("word") || mimeType.includes("document")) return "doc.text.fill";
    if (mimeType.includes("excel") || mimeType.includes("spreadsheet")) return "tablecells.fill";
    if (mimeType.includes("powerpoint") || mimeType.includes("presentation"))
      return "rectangle.stack.fill";
    if (mimeType.includes("text")) return "doc.plaintext.fill";
    if (mimeType.includes("zip") || mimeType.includes("archive")) return "archivebox.fill";
    if (mimeType.includes("image")) return "photo.fill";
    if (mimeType.includes("audio")) return "waveform";
    if (mimeType.includes("video")) return "video.fill";
    return "doc.fill";
  };

  const handlePress = useCallback(async () => {
    if (isLoading) return;

    try {
      setIsLoading(true);
      setError(null);
      failureKind.current = null;
      setDownloadProgress(0);

      // The held copy, or the download: the one fetch every tap that opens a file
      // shares (`fetchAttachmentFile`).
      const localUri = await fetchAttachmentFile({
        attachment,
        conversationId,
        userId,
        storageReady: sdkReady,
        onProgress: step =>
          setDownloadProgress(
            step.phase === "keys"
              ? 10
              : step.phase === "download"
                ? 30 + Math.round(step.percent * 0.7)
                : 100,
          ),
      });

      // Try to open the file
      // The hand-offs inside leave the app and are wrapped in suppressWhile there;
      // the in-app QuickLook is not wrapped, because `previewDocument` now lasts
      // as long as the preview is open and the lock must not be off that long.
      await openDocument(localUri, mimeType, fileName, suppressWhile);
    } catch (err) {
      // A download before the SDK client exists would throw. A clean,
      // retryable message; tapping again once connected downloads normally.
      if (err instanceof StorageNotReadyError) {
        showAlert(STORAGE_NOT_READY_ALERT.title, STORAGE_NOT_READY_ALERT.message);
        return;
      }
      const failure = classifyMediaLoadFailure(err);
      // A tap in the moment between the unlock and the history's opening:
      // nothing is wrong with the document, nothing is drawn as failed, and the next tap
      // opens it.
      if (failure.kind === "locked") {
        logger.info("attachment.document_open_locked", {});
        return;
      }
      // The network no longer holds it: its release, said once at info by the
      // download and kept on a DM's row. Told as the profile tells it, no error.
      if (failure.kind === "released") {
        logger.info("attachment.document_open_released", {});
        showAlert(releasedTitle("FILE"), RELEASED_LINE);
        return;
      }
      console.error("[DocumentBubble] Error:", err);
      failureKind.current = failure.kind;
      setError(describeLoadFailure(err, "Failed to open document"));
      showDocumentOpenFailed();
    } finally {
      setIsLoading(false);
    }
  }, [attachment, conversationId, userId, mimeType, fileName, isLoading, sdkReady, suppressWhile]);

  const isDark = theme.colors.background === "#000000";
  // Use the canonical sent-bubble blue (#0081FF) — NOT theme.colors.primary,
  // which is the cyan brand accent (#00ced1) and clashed with every other sent
  // bubble. After the rebuild the real first-page thumbnail replaces this icon.
  const fileColor = "#0081FF";
  const ext =
    (fileName.includes(".") ? fileName.split(".").pop() : mimeType.split("/").pop())
      ?.toUpperCase()
      ?.slice(0, 5) || "FILE";

  // Bubble + content colors, contrast-correct: sender = brand bubble + white text,
  // receiver = neutral surface + theme text. (The old GlassView tintColor="dark"
  // rendered dark theme.colors.text on a dark glass → invisible on light themes.)
  const bubbleBg = isFromUser
    ? DOCUMENT_CARD_SENT_BG
    : isDark
      ? "rgba(255,255,255,0.08)"
      : "rgba(0,0,0,0.045)";
  const titleColor = isFromUser ? "#FFFFFF" : theme.colors.text;
  const subColor = isFromUser ? "rgba(255,255,255,0.72)" : theme.colors.textSecondary;
  const iconBg = isFromUser ? "rgba(255,255,255,0.22)" : `${fileColor}22`;
  const iconColor = isFromUser ? "#FFFFFF" : fileColor;

  const iconContainerStyle = useMemo(
    () => [styles.iconContainer, { backgroundColor: iconBg }],
    [iconBg],
  );
  const progressTextStyle = useMemo(() => [styles.progressText, { color: iconColor }], [iconColor]);

  const documentBody = (
    <>
      {/* Privacy: blur the whole document (icon/thumbnail + filename + size +
          time). The container's overflow:hidden + radius clips the blur to the
          bubble shape. */}
      <PrivacyShield kind="image">
        <Pressable
          onPress={handlePress}
          onLongPress={onLongPress}
          delayLongPress={500}
          style={styles.pressable}
        >
          {thumbUri && !isLoading ? (
            <SealedImage uri={thumbUri} style={styles.thumbnailImage} contentFit="cover" />
          ) : (
            <View style={iconContainerStyle}>
              {isLoading ? (
                <View style={styles.loadingContainer}>
                  <Spinner size={20} tone="brand" />
                  {downloadProgress > 0 && downloadProgress < 100 && (
                    <Text style={progressTextStyle}>{Math.round(downloadProgress)}%</Text>
                  )}
                </View>
              ) : (
                <IconSymbol name={getFileIcon()} size={26} color={iconColor} />
              )}
            </View>
          )}

          <View style={styles.infoContainer}>
            <Text
              style={[styles.fileName, { color: titleColor }]}
              numberOfLines={2}
              ellipsizeMode="middle"
            >
              {fileName}
            </Text>
            <Text style={[styles.fileInfo, { color: subColor }]} numberOfLines={1}>
              {formatFileSize(fileSize)} · {ext}
            </Text>
          </View>
        </Pressable>

        {/* Time + receipt footer, bottom-right like every other bubble. */}
        {statusIndicator && <View style={styles.footer}>{statusIndicator}</View>}
      </PrivacyShield>
    </>
  );

  // RECEIVED — frosted glass container, consistent PER PLATFORM with every other
  // received bubble (ReceivedBubbleSurface owns the look; container already has the
  // borderRadius + overflow:hidden the frost needs).
  const joinedToCaption = hasCaption
    ? { borderBottomLeftRadius: 0, borderBottomRightRadius: 0, marginBottom: 0 }
    : null;

  if (!isFromUser) {
    return (
      <ReceivedBubbleSurface style={[styles.container, styles.otherContainer, joinedToCaption]}>
        {documentBody}
      </ReceivedBubbleSurface>
    );
  }

  // SENT — brand blue bubble.
  return (
    <View
      style={[
        styles.container,
        styles.userContainer,
        { backgroundColor: bubbleBg },
        joinedToCaption,
      ]}
    >
      {documentBody}
    </View>
  );
}
