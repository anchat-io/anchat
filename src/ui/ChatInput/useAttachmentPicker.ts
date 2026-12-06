/**
 * useAttachmentPicker Hook
 * Handles picking images and videos (up to 1 per message)
 */

import { useCallback, useRef } from "react";
// eslint-disable-next-line react-native/split-platform-components -- guarded by Platform.OS
import { ActionSheetIOS, Platform } from "react-native";
import { showAlert } from "@/shared/alert";
import { ensureGranted } from "@/infrastructure/permissions";
import { useSafeImagePicker } from "@/shared/hooks/useSafeImagePicker";
import * as Haptics from "expo-haptics";
import { PendingAttachment } from "./MultiAttachmentPreview";
import { discardPickedCopy } from "@/shared/pickedCopies";
import {
  fitSharedAttachments,
  MAX_PENDING_ATTACHMENTS,
  pendingFromFile,
  pendingFromMedia,
} from "./pendingAttachments";
import { subscriptionService } from "@/features/subscription";
import { maxFileBytes } from "@/features/subscription/gates";
import {
  fileTooLargeForTier,
  formatUserError,
  shareChatCannotReceive,
  shareTooManyFiles,
} from "@/shared/errorMessages";

/**
 * Max attachments per message.
 *
 * FIVE. Everything between the picker and the screen was already built for a
 * list and only this constant held it to one:
 *
 *   - the picker passes `allowsMultipleSelection` with `selectionLimit` and
 *     loops `result.assets`, skipping any that exceed the per-type size cap
 *   - `useSendWithAttachments` uploads them in a loop with per-item progress,
 *     and already has copy for the plural case ("N attachments")
 *   - `sendTextMessage` takes an array and writes one message_attachments row
 *     each, inside the same transaction as the message
 *   - `MultiAttachmentPreview` renders the compose-time strip with a count
 *   - `MessageBubble` has a `mediaAttachments.length > 1` branch on BOTH the
 *     sent and received sides, stacking one bubble per item with the status
 *     indicator on the last
 *
 * WHY FIVE AND NOT MORE. Not a renderer limit — the stack has no ceiling. It is
 * the upload: images are capped at 10MB and videos at 100MB each, and they go
 * up sequentially, so the number is really "how long may one send take before
 * it stops feeling like a send". Five is also what `AttachmentGrid` was written
 * for ("Supports 1-5 attachments"), so switching the stack for that collage
 * later needs no second decision about this number.
 */
const MAX_ATTACHMENTS = MAX_PENDING_ATTACHMENTS; // the bound the message ceiling counts

interface UseAttachmentPickerOptions {
  pendingAttachments: PendingAttachment[];
  setPendingAttachments: React.Dispatch<React.SetStateAction<PendingAttachment[]>>;
  /** The account sending: its tier decides the largest file. */
  userId: string | null;
  /** The composer takes no attachments (a blocked chat): what is shared to it is dropped. */
  disabled?: boolean;
}

/**
 * The largest file this account may send, of any type: its tier's cap, the same one the seal checks (AttachmentManager.assertSendable)
 * and the server enforces. The picker used fixed caps of its own (10 MB for a
 * photo, 100 MB for a video, 50 MB for a file) and said nothing of the tier: one cap now, and the refusal names the tier.
 */
export async function sendCapOf(userId: string | null): Promise<number> {
  if (!userId) throw new Error("[useAttachmentPicker] no account to send as");
  return maxFileBytes((await subscriptionService.resolveTier(userId)).tier);
}

/** The tier's refusal, as the send path words it (UPL-005). */
function alertTooLarge(capBytes: number): void {
  showAlert("File too large", formatUserError(fileTooLargeForTier(capBytes)));
}

export function useAttachmentPicker({
  pendingAttachments,
  setPendingAttachments,
  userId,
  disabled = false,
}: UseAttachmentPickerOptions) {
  const remainingSlots = MAX_ATTACHMENTS - pendingAttachments.length;
  // The share lands from an event, not from a render: it reads the strip as it
  // is NOW, not as the render that registered it saw it.
  const pendingRef = useRef(pendingAttachments);
  pendingRef.current = pendingAttachments;
  // Suppress the biometric auto-lock while the system picker backgrounds the app
  // (Android) — otherwise returning from it demands biometrics.
  const { launchImageLibraryAsync, launchCameraAsync, getDocumentAsync } = useSafeImagePicker();

  // Show attachment options — Take Photo, choose Photo/Video, or Document.
  const showAttachmentOptions = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    if (remainingSlots <= 0) {
      showAlert(
        "Maximum Attachments",
        `You can only attach up to ${MAX_ATTACHMENTS} items per message.`,
      );
      return;
    }

    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions(
        { options: ["Take Photo", "Photo or Video", "Document", "Cancel"], cancelButtonIndex: 3 },
        idx => {
          if (idx === 0) handleTakePhoto();
          else if (idx === 1) handlePickImages();
          else if (idx === 2) handlePickDocument();
        },
      );
    } else {
      // Android themed sheet: no title header, and a red Cancel (destructive
      // renders #FF453A in ThemedAlert). iOS uses the native ActionSheet above.
      showAlert("", undefined, [
        { text: "Take Photo", onPress: () => handleTakePhoto() },
        { text: "Photo or Video", onPress: () => handlePickImages() },
        { text: "Document", onPress: () => handlePickDocument() },
        { text: "Cancel", style: "destructive" },
      ]);
    }
  }, [remainingSlots]);

  // Handler for capturing a photo directly with the camera. Feeds the same
  // PendingAttachment pipeline as the library picker — camera vs library is
  // purely the acquisition source. NSCameraUsageDescription (iOS) + CAMERA
  // (Android) are already declared, and launchCameraAsync is background-lock
  // suppressed exactly like the library path.
  const handleTakePhoto = useCallback(async () => {
    try {
      // Refused → our sheet with a one-tap path to Settings, never a dead end.
      if (!(await ensureGranted("camera"))) return;

      const result = await launchCameraAsync({
        mediaTypes: ["images"],
        quality: 0.8,
      });

      if (result.canceled || !result.assets || result.assets.length === 0) return;

      const asset = result.assets[0];
      const size = asset.fileSize || 0;
      const cap = await sendCapOf(userId);
      if (size > cap) {
        void discardPickedCopy(asset.uri);
        alertTooLarge(cap);
        return;
      }

      const pending = pendingFromMedia({
        uri: asset.uri,
        isVideo: false,
        mimeType: asset.mimeType,
        size,
        width: asset.width,
        height: asset.height,
      });
      setPendingAttachments(prev => [...prev, pending].slice(0, MAX_ATTACHMENTS));
    } catch (error) {
      console.error("[useAttachmentPicker] Error taking photo:", error);
      showAlert("Error", "Failed to take photo. Please try again.");
    }
  }, [setPendingAttachments, launchCameraAsync]);

  // Handler for picking images and videos, up to the remaining slots.
  const handlePickImages = useCallback(async () => {
    try {
      // Privacy-first: no media-library permission. launchImageLibraryAsync uses the
      // system Photo Picker (Android 14+ / iOS 18+), returning ONLY the selected
      // media — no broad gallery access. Also fixes GrapheneOS's denied READ_MEDIA_*. The camera path (handleTakePhoto) still needs CAMERA — unavoidable.
      const result = await launchImageLibraryAsync({
        mediaTypes: ["images", "videos"],
        allowsMultipleSelection: true,
        selectionLimit: remainingSlots,
        quality: 0.8,
      });

      if (!result.canceled && result.assets && result.assets.length > 0) {
        const newAttachments: PendingAttachment[] = [];
        const cap = await sendCapOf(userId);
        let skipped = false;

        for (const asset of result.assets) {
          const size = asset.fileSize || 0;
          const isVideo = asset.type === "video";

          if (size > cap) {
            void discardPickedCopy(asset.uri);
            skipped = true;
            continue;
          }

          newAttachments.push(
            pendingFromMedia({
              uri: asset.uri,
              isVideo,
              mimeType: asset.mimeType,
              size,
              width: asset.width,
              height: asset.height,
              duration: asset.duration,
            }),
          );
        }

        // Some Android pickers ignore `selectionLimit`: what does not fit is
        // never shown, so its copy goes now rather than staying in the cache.
        const fitting = newAttachments.slice(0, Math.max(remainingSlots, 0));
        for (const extra of newAttachments.slice(fitting.length)) {
          void discardPickedCopy(extra.uri);
        }
        if (fitting.length > 0) {
          setPendingAttachments(prev => [...prev, ...fitting].slice(0, MAX_ATTACHMENTS));
        }
        // Once for the pick, however many were over the cap.
        if (skipped) alertTooLarge(cap);
      }
    } catch (error) {
      console.error("[useAttachmentPicker] Error picking images:", error);
      showAlert("Error", "Failed to pick images. Please try again.");
    }
  }, [remainingSlots, setPendingAttachments]);

  // Handler for picking an arbitrary document/file (expo-document-picker).
  const handlePickDocument = useCallback(async () => {
    try {
      const result = await getDocumentAsync({
        type: "*/*",
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (result.canceled || !result.assets || result.assets.length === 0) return;
      const asset = result.assets[0];
      const size = asset.size ?? 0;
      const cap = await sendCapOf(userId);
      if (size > cap) {
        void discardPickedCopy(asset.uri);
        alertTooLarge(cap);
        return;
      }
      const pending = pendingFromFile({
        uri: asset.uri,
        mimeType: asset.mimeType,
        size,
        name: asset.name,
      });
      setPendingAttachments(prev => [...prev, pending].slice(0, MAX_ATTACHMENTS));
    } catch (error) {
      console.error("[useAttachmentPicker] Error picking document:", error);
      showAlert("Error", "Failed to pick document. Please try again.");
    }
  }, [setPendingAttachments, getDocumentAsync]);

  // Files shared into this chat from another app's share sheet. They
  // were already read, staged and size-checked when the chat was chosen
  // (`takeSharedFiles`) and are PendingAttachments built by the SAME builders as
  // the pickers' (pendingAttachments.ts); what is left is the strip's own limit,
  // which only the composer knows. What does not fit is deleted and said, once —
  // never dropped without a word.
  const addSharedAttachments = useCallback(
    (shared: PendingAttachment[]) => {
      if (shared.length === 0) return;
      const { fitting, refused, blocked } = fitSharedAttachments({
        shared,
        alreadyPending: pendingRef.current.length,
        blocked: disabled,
      });
      for (const extra of refused) void discardPickedCopy(extra.uri);
      if (blocked) {
        showAlert("Can't share here", formatUserError(shareChatCannotReceive));
        return;
      }
      if (fitting.length > 0) {
        setPendingAttachments(prev => [...prev, ...fitting].slice(0, MAX_ATTACHMENTS));
      }
      if (refused.length > 0) {
        showAlert(
          "Too many files",
          formatUserError(shareTooManyFiles(refused.length, MAX_ATTACHMENTS)),
        );
      }
    },
    [disabled, setPendingAttachments],
  );

  const deleteAttachment = useCallback(
    (attachmentId: string) => {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const removed = pendingAttachments.find(a => a.id === attachmentId);
      if (removed) void discardPickedCopy(removed.uri);
      setPendingAttachments(prev => prev.filter(a => a.id !== attachmentId));
    },
    [pendingAttachments, setPendingAttachments],
  );

  return {
    showAttachmentOptions,
    handleTakePhoto,
    handlePickImages,
    handlePickDocument,
    addSharedAttachments,
    deleteAttachment,
    remainingSlots,
    maxAttachments: MAX_ATTACHMENTS,
  };
}
