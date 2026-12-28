/**
 * AttachmentBubble Component
 * Displays image/file attachments in chat messages
 */

import { useOnHistoryOpened } from "@/presentation/hooks/historyOpenings";
import { AttachmentMetadata, downloadAttachmentInto } from "@/services/AttachmentService";
import { sentThumbnailPath } from "@/shared/mediaPaths";
import { useTheme } from "@/ui/theme";
import { UnavailableMedia } from "@/ui/UnavailableMedia/UnavailableMedia";
import { IconSymbol } from "@/ui/IconSymbol";
import {
  cacheAttachment,
  getCachedAttachmentUri,
  clearCachedAttachment,
} from "@/shared/attachmentCache";
import { copyWithFriendlyFilename } from "@/shared/mediaFilename";
import { saveMediaToPhotos } from "@/shared/saveToPhotos";
import { formatUserError, mediaFromOlderVersion } from "@/shared/errorMessages";
import {
  classifyMediaLoadFailure,
  classifySealedRenderFailure,
  MediaKeyMissingError,
  MediaLoadTimeoutError,
  rearms,
  retriesOnTap,
  type MediaLoadFailure,
} from "@/shared/mediaLoadFailure";
import * as FileSystem from "expo-file-system/legacy";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import * as Haptics from "expo-haptics";
import * as Sharing from "expo-sharing";
import { Gesture, GestureDetector, GestureHandlerRootView } from "react-native-gesture-handler";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  runOnJS,
  interpolate,
  Extrapolate,
  FadeIn,
  FadeOut,
} from "react-native-reanimated";
import { isTransportDown } from "@/shared/transportDown";
import React, {
  useCallback,
  useMemo,
  useState,
  useEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import {
  isOwnCopyOwed,
  onOwedOwnCopiesChanged,
  owedOwnCopiesEpoch,
} from "@/data/attachments/owedOwnCopies";
import { getJwtSessionManager } from "@/infrastructure/auth";
import { InteractionManager, Platform, Pressable, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { showAlert } from "@/shared/alert";
import { SafeAreaView } from "react-native-safe-area-context";
import { createStyles, overlayColors, backgroundColors } from "./AttachmentBubble.styles";
import { PrivacyShield } from "@/features/touchReveal";
import { MediaViewer, MediaViewerChrome, type MediaViewerItem } from "@/ui/MediaViewer";
import { SealedImage } from "@/ui/SealedImage";
import { AttachmentVideoPlayer } from "./AttachmentVideoPlayer";
import { useStorageReadyGate } from "@/shared/hooks/useStorageReadyGate";

interface AttachmentBubbleProps {
  attachment: AttachmentMetadata;
  isFromUser: boolean;
  conversationId: string;
  userId: string;
  onDelete?: (attachmentId: string) => void;
  onLongPress?: (event: any) => void;
}

interface ExtendedAttachmentBubbleProps extends AttachmentBubbleProps {
  statusIndicator?: React.ReactNode;
  /** When true, removes top border radius to connect with reply preview above */
  hasReplyPreview?: boolean;
  /** When true, removes bottom border radius to connect with caption below */
  hasCaption?: boolean;
}

import { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { attachmentCapsArrived } from "@/data/repositories/AttachmentRepository";
import { resolveAttachmentKeys } from "@/shared/attachmentKeys";
import { fetchAttachmentFile } from "@/ui/AttachmentFile/fetchAttachmentFile";
import { heldVideoThumbnail, loadVideoThumbnail } from "@/services/videoThumbnail";
import { AttachmentReleasedError } from "@/shared/storageAvailability";
import { useLockSuppressed } from "@/shared/hooks/useLockSuppressed";

export function AttachmentBubble({
  attachment,
  isFromUser,
  conversationId,
  userId,
  onDelete,
  onLongPress: parentOnLongPress,
  statusIndicator,
  hasReplyPreview = false,
  hasCaption = false,
}: ExtendedAttachmentBubbleProps) {
  const { theme } = useTheme();
  const suppressWhile = useLockSuppressed();
  const styles = useMemo(() => createStyles(theme), [theme]);
  const hasGlassSupport = isLiquidGlassAvailable();
  const [isLoading, setIsLoading] = useState(false);
  // Why the media did not load, by kind: only some kinds are tried
  // again by a reconnect or a JWT mint (`rearms`), a file from an older build
  // never is.
  const [error, setError] = useState<MediaLoadFailure | null>(null);
  const [imageUri, setImageUri] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const MAX_RETRIES = 2;
  const [showImageViewer, setShowImageViewer] = useState(false);
  const [canDecrypt, setCanDecrypt] = useState<boolean | null>(null); // null = checking, true = can decrypt, false = cannot
  // The only thing the load effect asks of canDecrypt: has this been ruled out?
  // null (still checking) and true both mean "carry on", so collapsing them here
  // keeps the effect from re-running when the check merely confirms what it was
  // already assuming.
  const decryptBlocked = canDecrypt === false;

  // SDK-ready gate. Storage downloads throw (getClient()) / 401 until the
  // ConnectionLayer + user JWT are up. On a cold-start-from-push the chat opens
  // before that, so the first download races it. `ready` gates the download;
  // `readyEpoch` bumps on each (re)connect so a raced/latched load re-attempts.
  const { ready: sdkReady, readyEpoch } = useStorageReadyGate();

  const isImage = attachment.attachment_type === "IMAGE";
  const isVideo = attachment.attachment_type === "VIDEO";
  const isMedia = isImage || isVideo;
  const uploadStatus = attachment.upload_status;
  const isUploading = uploadStatus === "UPLOADING";
  // Sealed here and not stored yet: PENDING until the outbox takes it on.
  const awaitingUpload = uploadStatus === "PENDING" || isUploading;
  const uploadFailed = uploadStatus === "FAILED";
  // The sender's own sealed copy, drawn while the file is not stored. One owed (the vault was
  // closed at the send, `owedOwnCopies.ts`) is not there yet: drawn loading until it is paid.
  const owedEpoch = useSyncExternalStore(onOwedOwnCopiesChanged, owedOwnCopiesEpoch);
  const ownCopyOwed = owedEpoch >= 0 && isOwnCopyOwed(attachment.attachment_id);
  const ownCopy =
    (awaitingUpload || uploadFailed) && attachment.local_uri && !ownCopyOwed
      ? attachment.local_uri
      : null;
  const [showVideoPlayer, setShowVideoPlayer] = useState(false);
  const [thumbnailUri, setThumbnailUri] = useState<string | null>(null);
  // The sender's own sealed thumbnail of a video it sent, when this
  // device holds one: drawn while the upload waits, and used instead of
  // downloading its own thumbnail back.
  const [ownThumbnailUri, setOwnThumbnailUri] = useState<string | null>(null);
  const [videoDownloadProgress, setVideoDownloadProgress] = useState<number | null>(null); // null = not downloading, 0-100 = downloading
  const [displayProgress, setDisplayProgress] = useState<number>(0); // Smoothly animated display progress
  const [showSavedIndicator, setShowSavedIndicator] = useState(false); // Brief "Done" feedback after save
  // The player's buttons step aside while a swipe-down drags the player, and as
  // it closes: they fade by their own style, not with the player's opacity.
  const [videoChromeAway, setVideoChromeAway] = useState(false);
  // Whether the player's Modal has been presented (its fade-in ended): its
  // buttons are mounted only then, shown, so a glass button is never laid under
  // a view that is still nearly transparent, nor first laid hidden. Closing sets
  // it back to false, and so does an iOS dismissal while the player is not meant
  // to show (the app lock); Android reports no dismissal, and draws no glass.
  const [videoPresented, setVideoPresented] = useState(false);
  const videoAppLocked = useAppLockActive();
  const videoMeantToShowRef = useRef(false);
  videoMeantToShowRef.current = showVideoPlayer && !videoAppLocked;
  const onVideoDismissed = useCallback(() => {
    if (!videoMeantToShowRef.current) setVideoPresented(false);
  }, []);

  // Only what the VIDEO player still needs. Zoom and its pan offsets moved into
  // MediaViewer with the image viewer they belonged to.
  const translateY = useSharedValue(0);
  const viewerOpacity = useSharedValue(1);

  // Reset animation values when the video player opens
  useEffect(() => {
    if (showVideoPlayer) {
      translateY.value = 0;
      viewerOpacity.value = 1;
      setVideoChromeAway(false);
    }
  }, [showVideoPlayer, translateY, viewerOpacity]);

  const errorRef = useRef(error);
  errorRef.current = error;

  // Reset retry count and error when attachment changes
  useEffect(() => {
    setRetryCount(0);
    setError(null);
    setImageUri(null);
    setThumbnailUri(null);
  }, [attachment.attachment_id]);

  // Self-heal a transient failure. A download that failed because the
  // SDK was not ready yet (cold-start-from-push), the gateway hiccuped, or the
  // JWT was mid-mint must NOT stay broken until the app is killed. Each transition
  // INTO ready (first init + every reconnect) bumps readyEpoch — clear the latched
  // error + retry counter so the load effect below re-attempts. Guarded on
  // `readyEpoch > 0` so it never runs on mount, only on real (re)connect events.
  //
  // Only a failure a reconnect can change: a file the core refused
  // stays refused, and downloading it again on every reconnect changed nothing.
  useEffect(() => {
    if (readyEpoch > 0 && errorRef.current && rearms(errorRef.current.kind, "reconnected")) {
      setError(null);
      setRetryCount(0);
    }
  }, [readyEpoch]);

  // Fresh fetch caps kept on the row (the author's answer, or the
  // server's for a public group) re-arm a download that waited for them.
  const infra = useInfra();
  useEffect(() => {
    if (!infra || !attachment.attachment_id) return;
    return infra.emitter.on(attachmentCapsArrived(attachment.attachment_id), () => {
      if (errorRef.current && rearms(errorRef.current.kind, "caps_arrived")) {
        setError(null);
        setRetryCount(0);
      }
    });
  }, [infra, attachment.attachment_id]);

  // A load the lock refused (the media key, or the history value that
  // holds the file's key, opens only unlocked) waits, drawn as the plain placeholder
  // (never "failed"), and loads again when the account's history opens: heard through the
  // list that owns this row (`historyOpenings.ts`).
  useOnHistoryOpened(() => {
    if (errorRef.current && rearms(errorRef.current.kind, "history_unlocked")) {
      setError(null);
      setRetryCount(0);
    }
  });

  // The JWT sibling of the readyEpoch self-heal. A storage read requires
  // the resident user's real JWT; a download issued in a pre-JWT window (mid
  // account-switch / just after a token expiry) 401s. readyEpoch only bumps on
  // client (re)connect — a pure JWT re-mint (15-min TTL) with the client still
  // connected would NOT clear a latched error. JwtSessionManager emits
  // `refresh_succeeded` on every mint; re-attempt ONLY when currently errored, so
  // a good load is never needlessly re-run. errorRef so this subscribes once.
  useEffect(() => {
    let mgr: ReturnType<typeof getJwtSessionManager>;
    try {
      mgr = getJwtSessionManager();
    } catch {
      return;
    }
    const onJwtReady = () => {
      // Only a failure a fresh JWT can change: no session.
      if (errorRef.current && rearms(errorRef.current.kind, "jwt_refreshed")) {
        setError(null);
        setRetryCount(0);
      }
    };
    mgr.on("refresh_succeeded", onJwtReady);
    return () => {
      mgr.off("refresh_succeeded", onJwtReady);
    };
  }, []);

  // Smoothly animate progress display
  useEffect(() => {
    if (videoDownloadProgress === null) {
      setDisplayProgress(0);
      return;
    }

    // Animate towards target progress
    const targetProgress = videoDownloadProgress;
    let animationFrame: ReturnType<typeof setTimeout> | null = null;

    const animate = () => {
      setDisplayProgress(current => {
        if (current >= targetProgress) {
          return targetProgress;
        }
        // Move 5% closer each frame (smooth easing)
        const step = Math.max(1, Math.ceil((targetProgress - current) * 0.15));
        const next = Math.min(current + step, targetProgress);
        if (next < targetProgress) {
          animationFrame = setTimeout(animate, 30);
        }
        return next;
      });
    };

    animate();

    return () => {
      if (animationFrame) {
        clearTimeout(animationFrame);
      }
    };
  }, [videoDownloadProgress]);

  const closeViewer = () => {
    setShowImageViewer(false);
    setShowVideoPlayer(false);
    setVideoPresented(false);
  };

  // A single-image bubble is a one-item viewer. Same component the collage
  // uses, so share / save / delete / zoom cannot drift between them.
  const viewerItems = useMemo<MediaViewerItem[]>(
    () =>
      imageUri
        ? [
            {
              uri: imageUri,
              mimeType: attachment.mime_type,
              messageId: attachment.message_id || attachment.attachment_id,
            },
          ]
        : [],
    [imageUri, attachment.mime_type, attachment.message_id, attachment.attachment_id],
  );

  // The decrypted file would not render. Drop it and let the existing retry
  // path re-download, exactly as the inline viewer did.
  const handleViewerImageError = () => {
    setImageUri(null);
    if (retryCount < MAX_RETRIES) {
      setRetryCount(prev => prev + 1);
    } else {
      setError({ kind: "failed", detail: "the viewer could not render the image after retries" });
    }
  };

  // Swipe-to-dismiss for the VIDEO player. Zoom, pan-while-zoomed and the
  // tap-to-toggle live in MediaViewer now — the video player never had them.
  const panGesture = Gesture.Pan()
    .maxPointers(1)
    .minDistance(15)
    .onStart(() => {
      runOnJS(setVideoChromeAway)(true);
    })
    .onUpdate(event => {
      translateY.value = event.translationY;
      viewerOpacity.value = interpolate(
        Math.abs(event.translationY),
        [0, 400],
        [1, 0.3],
        Extrapolate.CLAMP,
      );
    })
    .onEnd(event => {
      if (Math.abs(event.translationY) > 200 || Math.abs(event.velocityY) > 1000) {
        const dest = event.translationY > 0 ? 1000 : -1000;
        translateY.value = withTiming(dest, { duration: 200 }, () => {
          runOnJS(closeViewer)();
        });
        viewerOpacity.value = withTiming(0, { duration: 200 });
      } else {
        translateY.value = withTiming(0, { duration: 200 });
        viewerOpacity.value = withTiming(1, { duration: 200 });
        runOnJS(setVideoChromeAway)(false);
      }
    })
    .onFinalize((_event, success) => {
      // A drag the system cancelled snaps nothing back: the buttons return.
      if (!success) runOnJS(setVideoChromeAway)(false);
    });

  const animatedViewerStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: translateY.value }],
    opacity: viewerOpacity.value,
  }));

  // Check if we can decrypt this attachment (conversation key is available)
  React.useEffect(() => {
    let cancelled = false;

    const checkDecryptability = async () => {
      // Skip check for local uploads (they're not encrypted yet or we have the key)
      if (attachment.local_uri || isUploading) {
        setCanDecrypt(true);
        return;
      }

      // Can we get the key that actually opens THIS attachment? Probing the
      // active key instead reported "yes" for a file sealed under an older
      // version, so the bubble rendered as decryptable and then failed at the
      // unwrap. The probe has to ask the same question the decrypt will.
      const keys = await resolveAttachmentKeys(attachment as any, conversationId, userId);
      if (!cancelled) {
        setCanDecrypt(keys !== null);
      }
    };

    checkDecryptability();

    return () => {
      cancelled = true;
    };
  }, [conversationId, userId, attachment.local_uri, isUploading]);

  // The sender's own thumbnail: only a video this device sent (it has a local
  // copy of the original) can have one.
  React.useEffect(() => {
    let cancelled = false;
    setOwnThumbnailUri(null);
    if (!isVideo || !attachment.local_uri || !attachment.attachment_id) return;
    const path = sentThumbnailPath(attachment.attachment_id);
    FileSystem.getInfoAsync(path).then(
      info => {
        if (!cancelled && info.exists) setOwnThumbnailUri(path);
      },
      err => console.warn("[AttachmentBubble] own thumbnail check failed:", err),
    );
    return () => {
      cancelled = true;
    };
  }, [isVideo, attachment.local_uri, attachment.attachment_id]);

  // Load and decrypt video thumbnail
  React.useEffect(() => {
    let cancelled = false;

    const loadThumbnail = async () => {
      if (!isVideo || !attachment.thumbnail_url) {
        return;
      }
      // Our own video: its thumbnail is on this device already.
      if (ownThumbnailUri) {
        if (!cancelled) setThumbnailUri(ownThumbnailUri);
        return;
      }

      try {
        // Held already (read when the message landed, or drawn before): no network.
        const held = await heldVideoThumbnail(attachment.thumbnail_url);
        if (held) {
          if (!cancelled) setThumbnailUri(held);
          return;
        }

        // Never hit getClient() before the SDK is up — it throws until
        // ConnectionLayer.initialize() completes. The effect re-runs when
        // readyEpoch bumps, so the thumbnail downloads as soon as it connects.
        if (!sdkReady) return;

        const keys = await resolveAttachmentKeys(attachment as any, conversationId, userId);
        if (!keys) {
          console.warn("[AttachmentBubble] Cannot decrypt thumbnail - no key");
          return;
        }

        // Relayed with one of the thumbnail's fetch caps and no credential, opened
        // under its own key and kept sealed: the reader the eager fetch on receipt shares.
        const path = await loadVideoThumbnail(
          attachment as typeof attachment & { thumbnail_url: string },
          { openAttachmentKey: k => getLocalFirstInfra().directCrypto.openAttachmentKey(k) },
        );

        if (!cancelled) {
          setThumbnailUri(path);
        }
      } catch (error) {
        // A thumbnail the network no longer holds: the bubble draws without one, as for any
        // failure, and says nothing (the reader keeps the answer and asks no more).
        if (error instanceof AttachmentReleasedError) return;
        console.warn("[AttachmentBubble] Error loading thumbnail:", error);
      }
    };

    loadThumbnail();

    return () => {
      cancelled = true;
    };
  }, [
    isVideo,
    attachment.thumbnail_url,
    conversationId,
    userId,
    sdkReady,
    readyEpoch,
    ownThumbnailUri,
  ]);

  // Load media preview (images and videos)
  React.useEffect(() => {
    let cancelled = false;
    let interactionHandle: { cancel: () => void } | null = null;

    const tryLoad = async () => {
      // Don't try to load if we know we can't decrypt
      if (canDecrypt === false) {
        return;
      }

      // If we have a local URI, verify it exists on this device (synchronous check, no defer needed)
      if (attachment.local_uri && !imageUri) {
        try {
          const info = await FileSystem.getInfoAsync(attachment.local_uri);
          if (!cancelled && info.exists) {
            setImageUri(attachment.local_uri);
            return;
          }
        } catch (e) {
          console.log("[AttachmentBubble] Error checking local URI:", e);
        }
      }

      // Check cache before downloading (synchronous check, no defer needed)
      if (!cancelled && isMedia && attachment.encrypted_file_url && !imageUri) {
        // Clear stale cache entry on retry (file may have been deleted after app update).
        // Never for a file the storage network no longer holds: there is no
        // download to follow, so clearing it would delete the only copy.
        if (retryCount > 0 && attachment.unpinned_at == null) {
          await clearCachedAttachment(attachment);
        }

        try {
          const cachedUri = await getCachedAttachmentUri(attachment);
          if (cachedUri && !cancelled) {
            setImageUri(cachedUri);
            return;
          }
        } catch (e) {
          console.log("[AttachmentBubble] Cache check error:", e);
        }

        // For videos: DON'T auto-download - user must tap to download
        // Only auto-download images
        if (isVideo) {
          return;
        }

        // Don't fire the IPFS download before the SDK client exists —
        // getClient() throws until ConnectionLayer.initialize() completes, which
        // on a cold-start-from-push happens AFTER the chat opens. Returning here
        // (no error latched) lets the effect re-run when readyEpoch bumps, so the
        // image downloads the moment the client connects instead of staying broken.
        if (!sdkReady) {
          return;
        }

        // Cache miss or error - download from IPFS (images only)
        // Defer heavy decryption work until after interactions complete to prevent UI blocking
        if (!cancelled) {
          // Use InteractionManager to defer decryption until after current interactions complete
          // This prevents UI blocking when entering a chat with many images
          interactionHandle = InteractionManager.runAfterInteractions(() => {
            if (!cancelled) {
              loadImagePreview();
            }
          });
        }
      }
    };

    // Only try to load if:
    // - No imageUri yet
    // - We can decrypt (not blocked)
    // - No permanent error (retries exhausted)
    // - Not currently in error state (prevents infinite loop from cache hits after onError)
    if (!imageUri && !decryptBlocked && !error) {
      tryLoad();
    }

    return () => {
      cancelled = true;
      if (interactionHandle) {
        interactionHandle.cancel();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    attachment.local_uri,
    isMedia,
    attachment.encrypted_file_url,
    imageUri,
    // decryptBlocked, NOT canDecrypt. The body reads canDecrypt in exactly one
    // place — `=== false` — so null and true are the same instruction to it, and
    // depending on the tri-state made the key check restart the load for no
    // reason. canDecrypt begins as null, the guard admits null, so the pass
    // starts; the check resolves to true mid-flight; the effect re-runs, the
    // cleanup cancels the pass that was already succeeding, and everything —
    // the getInfoAsync, the cache lookup — is done a second time to reach the
    // same answer. Visible on device as tryLoad logged twice per attachment,
    // once with canDecrypt null and once with true, against the identical path.
    //
    // Nothing downstream needs the wait: loadImagePreview resolves the
    // conversation key itself through getConversationKeyForAttachment, so it
    // never depended on this check having finished.
    decryptBlocked,
    retryCount,
    error,
    sdkReady,
    readyEpoch,
  ]);

  const loadImagePreview = async () => {
    if (!attachment.encrypted_file_url || !attachment.encryption_key) return;

    // Create a timeout promise
    // Past the download's own waits for a file the network has not served yet
    // (`NOT_YET_AVAILABLE_DELAYS_MS`, about 30 s): a shorter bound ended the wait
    // just before the attempt that would have found it.
    const LOAD_TIMEOUT = 60000;
    let timeoutId: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new MediaLoadTimeoutError(LOAD_TIMEOUT));
      }, LOAD_TIMEOUT);
    });

    try {
      setIsLoading(true);
      setError(null);

      // Race between actual load and timeout
      await Promise.race([
        (async () => {
          // Get conversation key for decryption
          // If attachment has a key_version, use that specific version (important for group key rotation)
          const keyVersion = (attachment as any).key_version;
          const keys = await resolveAttachmentKeys(attachment as any, conversationId, userId);
          if (!keys && keyVersion) {
            console.warn(
              `[AttachmentBubble] ⚠️ Missing key v${keyVersion} for attachment. ` +
                `Another group member needs to open this chat to redistribute the key.`,
            );
          }

          if (!keys) throw new MediaKeyMissingError(keyVersion);

          // Check if already cached
          let cachedUri = await getCachedAttachmentUri(attachment);

          if (!cachedUri) {
            // Download it and keep it sealed under the account's key, file to
            // file: the picture never sits in JS memory.
            cachedUri = await cacheAttachment(attachment, path =>
              downloadAttachmentInto(attachment, keys.fileKey, path),
            );
          }

          setImageUri(cachedUri);
        })(),
        timeoutPromise,
      ]);
    } catch (err) {
      const failure = classifyMediaLoadFailure(err);
      // A transfer the connection could not carry is already named once, at info,
      // by the download (`attachment.download_waiting_offline`); the latched
      // `no_connection` re-arms on reconnect (readyEpoch), so it is a wait, not a
      // failure, and says nothing more here. Everything else stays a warning.
      // Released: the download said it once, at info, and kept it on a DM's row.
      if (!isTransportDown(err) && failure.kind !== "released") {
        console.warn("[AttachmentBubble] Load failed:", failure.kind, failure.detail);
      }
      setError(failure);
    } finally {
      clearTimeout(timeoutId!);
      setIsLoading(false);
    }
  };

  const handleLongPress = (event: any) => {
    // Call parent's onLongPress first (for context menu/reactions)
    if (parentOnLongPress) {
      parentOnLongPress(event);
    }
  };

  // Download video on demand
  const downloadAndPlayVideo = async () => {
    if (imageUri) {
      // Already downloaded, just play
      setShowVideoPlayer(true);
      return;
    }

    if (videoDownloadProgress !== null) {
      // Already downloading
      return;
    }

    if (!attachment.encrypted_file_url || !attachment.encryption_key) {
      console.warn("[AttachmentBubble] Cannot download video - missing encrypted URL or key");
      return;
    }

    try {
      setVideoDownloadProgress(0);
      setError(null);

      // The held copy, or the download (a 500 MB video kept sealed file to file): the one fetch every tap that opens a file shares.
      const cachedUri = await fetchAttachmentFile({
        attachment,
        conversationId,
        userId,
        storageReady: "not_asked",
        onProgress: step => {
          if (step.phase === "download") setVideoDownloadProgress(step.percent);
          else if (step.phase === "done") setVideoDownloadProgress(100);
        },
      });

      setImageUri(cachedUri);

      // Small delay so user sees 100% before it disappears
      await new Promise(resolve => setTimeout(resolve, 300));
      setVideoDownloadProgress(null);
      // Video is now cached - user can tap again to play
    } catch (err) {
      const failure = classifyMediaLoadFailure(err);
      if (!isTransportDown(err) && failure.kind !== "released") {
        console.error("[AttachmentBubble] Video download failed:", failure.kind, failure.detail);
      }
      setError(failure);
      setVideoDownloadProgress(null);
    }
  };

  const handleSaveToPhotos = async () => {
    if (!imageUri) {
      showAlert("Error", "Media not loaded yet");
      return;
    }

    // Permission, the gallery write, and every failure message live in
    // saveMediaToPhotos. Only success is this component's business.
    if (!(await saveMediaToPhotos(imageUri, isVideo))) return;

    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    setShowSavedIndicator(true);
    setTimeout(() => setShowSavedIndicator(false), 1500);
  };

  const handleShare = async () => {
    if (!imageUri) {
      showAlert("Error", "Media not loaded yet");
      return;
    }

    try {
      const isAvailable = await Sharing.isAvailableAsync();
      if (!isAvailable) {
        showAlert("Error", "Sharing is not available on this device");
        return;
      }

      // Copy with friendly filename for sharing: this share's own copy, ended
      // when the sheet returns.
      const copy = await copyWithFriendlyFilename(imageUri, isVideo);
      try {
        // The share sheet hands the screen over: not a return to lock.
        await suppressWhile(() =>
          Sharing.shareAsync(copy.uri, {
            mimeType: attachment.mime_type || (isVideo ? "video/mp4" : "image/jpeg"),
            dialogTitle: isVideo ? "Share Video" : "Share Image",
          }),
        );
      } finally {
        await copy.discard();
      }
    } catch (error) {
      console.error("[AttachmentBubble] Error sharing media:", error);
      showAlert("Error", "Failed to share media");
    }
  };

  // The player's buttons, built only where the player is drawn. Always shown
  // while it is open: a tap on a video belongs to the player.
  const renderVideoChrome = () => (
    <MediaViewerChrome
      shown={videoPresented && !videoChromeAway}
      closeShown={videoPresented && !videoChromeAway}
      canDelete={isFromUser}
      onClose={() => closeViewer()}
      onSave={handleSaveToPhotos}
      onShare={handleShare}
      onDelete={() => {
        // Use message_id if available, fallback to attachment_id
        const messageId = attachment.message_id || attachment.attachment_id;
        if (!messageId) {
          showAlert("Error", "Message ID not found");
          return;
        }
        showAlert("Delete Media", "Are you sure you want to delete this?", [
          { text: "Cancel", style: "cancel" },
          {
            text: "Delete",
            style: "destructive",
            onPress: () => {
              if (onDelete && messageId) {
                onDelete(messageId);
              }
              closeViewer();
            },
          },
        ]);
      }}
    />
  );

  // A file this device sent and the server refused for good. A file waiting or
  // uploading carries nothing over it: the message's clock says it is on its way. No retry button: nothing re-sends a failed
  // upload from here, the user sends the file again.
  const statusRow = statusIndicator ? (
    <View style={[styles.statusOverlay, uploadFailed && styles.statusAboveUpload]}>
      {statusIndicator}
    </View>
  ) : null;

  const refusedOverlay = uploadFailed ? (
    <View style={styles.uploadOverlay}>
      <View style={styles.uploadOverlayContent}>
        <IconSymbol
          name="exclamationmark.circle"
          size={28}
          color={theme.colors.error || "#FF3B30"}
        />
      </View>
    </View>
  ) : null;

  const renderContent = () => {
    // Return nothing if we can't get the conversation key - keep chat empty
    if (canDecrypt === false) {
      return null;
    }
    // A photo or a video this device sent is ONE element from the tap to the
    // stored file, drawn from the sender's OWN copy while it waits, uploads or
    // was refused (there at the tap and offline, in the frame the
    // stored file takes), the same element once stored. A branch of its own (a
    // View, then the stored Pressable) remounted it when the upload landed, and
    // it opened the sealed file again behind a 300 ms fade.
    const shownUri = imageUri ?? ownCopy;
    // The sender's own thumbnail of its video until the stored one is read.
    const videoThumbnailUri = thumbnailUri ?? ownThumbnailUri;

    // Show error state: the placeholder. A file sent by an older build says so:
    // it will never open, and the placeholder alone looked like one
    // still loading or waiting for a key. A failure a reconnect could change (a
    // file not yet served by the network) is also tried again
    // by a tap, as a collage's tile is (`retriesOnTap`); one the core refused is not.
    // A file the network no longer holds is drawn as every released file is.
    if (error?.kind === "released") {
      return <UnavailableMedia type={isVideo ? "VIDEO" : "IMAGE"} />;
    }
    if (error) {
      const tapRetries = retriesOnTap(error.kind);
      const placeholder = (
        <View style={styles.imageContainer}>
          <IconSymbol
            name={tapRetries ? "arrow.clockwise" : isVideo ? "video" : "photo"}
            size={32}
            color={theme.colors.textSecondary || "#999"}
          />
          {error.kind === "older_version" && (
            <Text style={[styles.loadingText, { color: theme.colors.textSecondary }]}>
              {formatUserError(mediaFromOlderVersion)}
            </Text>
          )}
        </View>
      );
      if (!tapRetries) return placeholder;
      return (
        <Pressable
          onPress={() => {
            setError(null);
            setRetryCount(0);
          }}
          onLongPress={handleLongPress}
          delayLongPress={500}
          accessibilityRole="button"
          accessibilityLabel={isVideo ? "Load video again" : "Load photo again"}
        >
          {placeholder}
        </Pressable>
      );
    }

    // Show image
    // Show loading optimistically while uploading for user's own messages
    if (!shownUri && (isLoading || (isFromUser && (isUploading || ownCopyOwed)))) {
      // Only owed (waiting for the vault): drawn still. A spinner per owed tile animated every one
      // of them in the chat at once, for as long as the vault stayed shut.
      const spins = isLoading || (isFromUser && isUploading);
      return (
        <View style={[styles.image, styles.loadingContainer]}>
          <View style={styles.shimmerBackground}>
            <View style={styles.shimmerPulse} />
          </View>
          <View style={styles.loadingContent}>
            {/* MUTATION: a spinner for an owed copy too — one animation per tile while shut. */}
            {spins ? <Spinner size={36} tone="brand" /> : null}
            <Text style={[styles.loadingText, { color: theme.colors.text }]}>Loading...</Text>
          </View>
        </View>
      );
    }

    if (shownUri) {
      // For videos, show thumbnail with play button overlay
      if (isVideo) {
        return (
          <Pressable
            onPress={() => setShowVideoPlayer(true)}
            onLongPress={handleLongPress}
            delayLongPress={500}
            style={[
              styles.imageWrapper,
              hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
              hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
            ]}
          >
            {/* Video thumbnail */}
            {videoThumbnailUri ? (
              <View
                style={[
                  styles.imageWrapper,
                  hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
                  hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
                ]}
              >
                <SealedImage
                  uri={videoThumbnailUri}
                  style={[
                    styles.image,
                    hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
                    hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
                  ]}
                  contentFit="cover"
                  transition={300}
                />
                <View style={styles.videoPlayButton}>
                  <IconSymbol name="play.fill" size={32} color={overlayColors.white} />
                </View>
                {attachment.metadata?.duration && (
                  <View style={styles.videoDurationBadge}>
                    <Text style={styles.videoDurationText}>
                      {formatDuration(attachment.metadata.duration)}
                    </Text>
                  </View>
                )}
              </View>
            ) : (
              <View
                style={[
                  styles.image,
                  styles.videoThumbnailPlaceholder,
                  hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
                  hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
                ]}
              >
                <View style={styles.videoPlayButton}>
                  <IconSymbol name="play.fill" size={32} color={overlayColors.white} />
                </View>
                {attachment.metadata?.duration && (
                  <View style={styles.videoDurationBadge}>
                    <Text style={styles.videoDurationText}>
                      {formatDuration(attachment.metadata.duration)}
                    </Text>
                  </View>
                )}
              </View>
            )}
            {refusedOverlay}
            {statusRow}
          </Pressable>
        );
      }

      // For images, show the image with fade transition
      return (
        <Pressable
          onPress={() => setShowImageViewer(true)}
          onLongPress={handleLongPress}
          delayLongPress={500}
          style={[
            styles.imageWrapper,
            hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
            hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
          ]}
        >
          <SealedImage
            uri={shownUri}
            style={[
              styles.image,
              hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
              hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
            ]}
            contentFit="cover"
            transition={300}
            onLoad={() => {}}
            onError={event => {
              console.log("[AttachmentBubble] ❌ Image load failed:", {
                uri: shownUri,
                error: event.error || "unknown error",
                reason: event.reason ?? null,
                retryCount,
              });
              // The cached copy is the retired envelope: no download makes it
              // open (the network holds the same old file). Named, not retried.
              const refused = classifySealedRenderFailure(event);
              if (refused !== null) {
                setImageUri(null);
                setError(refused);
                return;
              }

              // Try to check if file exists
              FileSystem.getInfoAsync(shownUri)
                .then(info => {
                  console.log("[AttachmentBubble] File info check:", {
                    exists: info.exists,
                    size: (info as any).size,
                    isDirectory: (info as any).isDirectory,
                  });
                })
                .catch(err => {
                  console.log("[AttachmentBubble] File info check failed:", err);
                });

              setImageUri(null);
              if (retryCount < MAX_RETRIES) {
                setRetryCount(prev => prev + 1);
              } else {
                setError({ kind: "failed", detail: "the image did not render after retries" });
              }
            }}
          />
          {/* A photo uploading has no veil or spinner: the message's clock says it
              is on its way. Only a refusal is drawn. */}
          {refusedOverlay}
          {statusRow}
        </Pressable>
      );
    }

    // For videos without imageUri: show thumbnail with download button (lazy loading)
    if (isVideo) {
      return (
        <Pressable
          onPress={downloadAndPlayVideo}
          onLongPress={handleLongPress}
          delayLongPress={500}
          style={[
            styles.imageWrapper,
            hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
            hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
          ]}
        >
          {thumbnailUri ? (
            <View
              style={[
                styles.imageWrapper,
                hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
                hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
              ]}
            >
              <SealedImage
                uri={thumbnailUri}
                style={[
                  styles.image,
                  hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
                  hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
                ]}
                contentFit="cover"
                transition={300}
              />
              {/* Download progress or play button */}
              {videoDownloadProgress !== null ? (
                <View style={styles.videoPlayButton}>
                  <Spinner size={20} tone="onPrimary" />
                  <Text style={styles.downloadProgressText}>{displayProgress}%</Text>
                </View>
              ) : (
                <View style={styles.videoPlayButton}>
                  <IconSymbol name="arrow.down.circle" size={36} color={overlayColors.white} />
                </View>
              )}
              {attachment.metadata?.duration && (
                <View style={styles.videoDurationBadge}>
                  <Text style={styles.videoDurationText}>
                    {formatDuration(attachment.metadata.duration)}
                  </Text>
                </View>
              )}
            </View>
          ) : (
            <View
              style={[
                styles.image,
                styles.videoThumbnailPlaceholder,
                hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
                hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
              ]}
            >
              {videoDownloadProgress !== null ? (
                <View style={styles.videoPlayButton}>
                  <Spinner size={20} tone="onPrimary" />
                  <Text style={styles.downloadProgressText}>{displayProgress}%</Text>
                </View>
              ) : (
                <View style={styles.videoPlayButton}>
                  <IconSymbol name="arrow.down.circle" size={36} color={overlayColors.white} />
                </View>
              )}
              {attachment.metadata?.duration && (
                <View style={styles.videoDurationBadge}>
                  <Text style={styles.videoDurationText}>
                    {formatDuration(attachment.metadata.duration)}
                  </Text>
                </View>
              )}
            </View>
          )}
          {statusIndicator && <View style={styles.statusOverlay}>{statusIndicator}</View>}
        </Pressable>
      );
    }

    return (
      <View style={styles.imageContainer}>
        <IconSymbol name="photo" size={32} color={theme.colors.textSecondary || "#999"} />
      </View>
    );
  };

  // Format duration for display (handles both seconds and milliseconds)
  const formatDuration = (duration: number) => {
    // If duration > 1000, assume it's in milliseconds
    const totalSeconds = duration > 1000 ? Math.floor(duration / 1000) : duration;
    const mins = Math.floor(totalSeconds / 60);
    const secs = Math.floor(totalSeconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const rawContent = renderContent();
  // Wrap media previews in a PrivacyShield so blurred avatar/image content is
  // only revealed by tap or the optional lens. Non-media (file errors, etc.)
  // pass through unchanged. The full-screen viewer modal is intentionally
  // NOT shielded — opening it is an explicit reveal action.
  const content =
    rawContent && isMedia ? <PrivacyShield kind="image">{rawContent}</PrivacyShield> : rawContent;

  // Use clear glass effect to avoid obscuring image/video content
  const shouldUseClearGlass = isFromUser;
  // Use transparent background for images and videos to avoid blue background, otherwise use bubble colors
  const bubbleBackgroundColor = isMedia
    ? overlayColors.transparent
    : isFromUser
      ? backgroundColors.userBubble
      : backgroundColors.otherBubble;

  if (hasGlassSupport) {
    return (
      <>
        <GlassView
          style={[
            styles.bubble,
            isFromUser ? styles.userBubble : styles.otherBubble,
            { backgroundColor: bubbleBackgroundColor },
            hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
            hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
          ]}
          glassEffectStyle={shouldUseClearGlass ? "clear" : "regular"}
          tintColor={isFromUser ? undefined : "dark"}
          isInteractive={false}
        >
          {content}
        </GlassView>
        {isImage && (
          <MediaViewer
            visible={showImageViewer}
            items={viewerItems}
            index={0}
            isFromUser={isFromUser}
            onClose={closeViewer}
            onDelete={onDelete}
            onImageError={handleViewerImageError}
          />
        )}
        {isVideo && imageUri && (
          <LockAwareModal
            visible={showVideoPlayer}
            transparent
            animationType="fade"
            onRequestClose={() => closeViewer()}
            onShow={() => setVideoPresented(true)}
            onDismiss={onVideoDismissed}
          >
            <GestureHandlerRootView
              style={{ flex: 1 }}
              // A screen reader stays inside the player, and its escape gesture closes it.
              accessibilityViewIsModal
              onAccessibilityEscape={() => closeViewer()}
            >
              <GestureDetector gesture={panGesture}>
                <Animated.View style={[{ flex: 1 }, animatedViewerStyle]}>
                  <SafeAreaView style={styles.videoPlayerContainer}>
                    <AttachmentVideoPlayer
                      source={imageUri}
                      playing={showVideoPlayer}
                      style={styles.videoPlayer}
                      allowsFullscreen={false}
                    />
                    {/* Centered "Done" overlay */}
                    {showSavedIndicator && (
                      <Animated.View
                        entering={FadeIn.duration(200)}
                        exiting={FadeOut.duration(200)}
                        style={styles.savedIndicatorOverlay}
                      >
                        <View style={styles.savedIndicatorContent}>
                          <IconSymbol name="checkmark.circle.fill" size={60} color="#4CD964" />
                          <Text style={styles.savedIndicatorText}>Done</Text>
                        </View>
                      </Animated.View>
                    )}
                  </SafeAreaView>
                </Animated.View>
              </GestureDetector>
              {videoPresented && renderVideoChrome()}
            </GestureHandlerRootView>
          </LockAwareModal>
        )}
      </>
    );
  }

  return (
    <>
      <View
        style={[
          styles.bubble,
          isFromUser ? styles.userBubble : styles.otherBubble,
          { backgroundColor: bubbleBackgroundColor },
          hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
          hasCaption && { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
        ]}
      >
        {content}
      </View>
      {isImage && (
        <MediaViewer
          visible={showImageViewer}
          items={viewerItems}
          index={0}
          isFromUser={isFromUser}
          onClose={closeViewer}
          onDelete={onDelete}
          onImageError={handleViewerImageError}
        />
      )}
      {isVideo && imageUri && (
        <LockAwareModal
          visible={showVideoPlayer}
          transparent
          animationType="fade"
          onRequestClose={() => closeViewer()}
          onShow={() => setVideoPresented(true)}
          onDismiss={onVideoDismissed}
        >
          <GestureHandlerRootView
            style={{ flex: 1 }}
            // A screen reader stays inside the player, and its escape gesture closes it.
            accessibilityViewIsModal
            onAccessibilityEscape={() => closeViewer()}
          >
            <GestureDetector gesture={panGesture}>
              <Animated.View style={[{ flex: 1 }, animatedViewerStyle]}>
                <View style={styles.videoPlayerContainer}>
                  <AttachmentVideoPlayer
                    source={imageUri}
                    playing={showVideoPlayer}
                    style={styles.videoPlayer}
                  />
                  {/* Centered "Done" overlay */}
                  {showSavedIndicator && (
                    <Animated.View
                      entering={FadeIn.duration(200)}
                      exiting={FadeOut.duration(200)}
                      style={styles.savedIndicatorOverlay}
                    >
                      <View style={styles.savedIndicatorContent}>
                        <IconSymbol name="checkmark.circle.fill" size={60} color="#4CD964" />
                        <Text style={styles.savedIndicatorText}>Done</Text>
                      </View>
                    </Animated.View>
                  )}
                </View>
              </Animated.View>
            </GestureDetector>
            {videoPresented && renderVideoChrome()}
          </GestureHandlerRootView>
        </LockAwareModal>
      )}
    </>
  );
}
