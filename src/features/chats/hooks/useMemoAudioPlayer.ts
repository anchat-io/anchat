/**
 * useMemoAudioPlayer Hook
 * Downloads, decrypts, and plays audio attachments from IPFS
 */

import { useOnHistoryOpened } from "@/presentation/hooks/historyOpenings";
import { downloadAttachmentInto, type AttachmentMetadata } from "@/services/AttachmentService";
import {
  assertMediaAccountStill,
  ensureDir,
  mediaRootFor,
  receivedVoiceMemoPath,
  requireMediaAccount,
  voiceMemoCacheKey,
} from "@/shared/mediaPaths";
import { logger } from "@/infrastructure/logger";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import {
  classifyMediaLoadFailure,
  rearms,
  retriesOnTap,
  type MediaLoadFailureKind,
} from "@/shared/mediaLoadFailure";
import { attachmentCapsArrived } from "@/data/repositories/AttachmentRepository";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { resolveAttachmentKeys, SEALED_KEY_SENTINEL } from "@/shared/attachmentKeys";
import persistentCache from "@/shared/persistentCache";
import {
  keepPlainMediaWhilePlaying,
  sealedSizeOf,
  sweepPlainMediaForBackground,
} from "@/shared/plainMedia";
import { usePlainMedia } from "@/presentation/hooks/usePlainMedia";
import { appStanding } from "@/infrastructure/lifecycle/appExcursion";
import {
  AttachmentGoneError,
  keepOnlyIfStillNamed,
  MEDIA_CACHE_MAX_BYTES,
} from "@/shared/attachmentCache";
import {
  advanceFrom,
  cycleRate as cycleCoordinatorRate,
  getRate,
  registerMemo,
  releaseSlot,
  subscribeRate,
  takeSlot,
  type PlaybackRate,
} from "@/features/chats/audio/memoPlaybackCoordinator";
import { setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { activateKeepAwakeAsync, deactivateKeepAwake } from "expo-keep-awake";
import { useEventListener } from "expo";
import * as FileSystem from "expo-file-system/legacy";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DeviceEventEmitter, InteractionManager } from "react-native";

/** The keep-awake tag of one memo's playback. */
export function memoKeepAwakeTag(messageId: string): string {
  return `voice-memo-playback:${messageId}`;
}

// Extended message type with attachments
interface DecryptedMessage {
  message_id: string;
  /** Chat order, so the coordinator knows which memo comes next. */
  sent_at?: string;
  attachments?: {
    attachment_type: string;
    attachment_id?: string;
    encrypted_file_url?: string;
    encryption_key?: string;
    file_size?: number;
    file_hash?: string;
    mime_type?: string;
    metadata?: Record<string, any>;
  }[];
  isOptimistic?: boolean;
  tempId?: string;
  receiptStatus?: string;
}

interface UseMemoAudioPlayerReturn {
  isLoading: boolean;
  isPlaying: boolean;
  playbackPosition: number; // milliseconds
  duration: number; // milliseconds
  error: string | null;
  /**
   * The failure is one a tap may change (`retriesOnTap`): the memo not yet served
   * by the network, the connection. The bubble draws it as
   * "tap to retry", never as unavailable.
   */
  retryable: boolean;
  play: () => void;
  pause: () => void;
  retry: () => void;
  seek: (positionMs: number) => void;
  reset: () => void;
  /** Shared across every bubble — the control means the same thing everywhere. */
  rate: PlaybackRate;
  cycleRate: () => void;
}

// Track in-flight downloads to allow cancellation
const inFlightDownloads = new Map<string, AbortController>();

export function useMemoAudioPlayer(
  message: DecryptedMessage | null,
  conversationId: string,
  userId: string,
  parentConversationKey?: string | null,
): UseMemoAudioPlayerReturn {
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Why the last download failed, for what may re-arm it (`mediaLoadFailure.ts`). */
  const failureKind = useRef<MediaLoadFailureKind | null>(null);
  /** Whether the last download's failure is one a tap may change; drawn, so state. */
  const [failureRetries, setFailureRetries] = useState(false);
  const [localUri, setLocalUri] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [conversationKey, setConversationKey] = useState<string | null>(
    parentConversationKey || null,
  );
  const loadingRef = useRef(false);
  const currentMessageIdRef = useRef<string | null>(null);

  const rawAudioAttachment = message?.attachments?.find(
    (att: any) => att.attachment_type === "AUDIO" || att.type === "audio",
  );
  // Stabilize the descriptor REFERENCE by its meaningful identity (CID + key +
  // version). The enriched-read mapper rebuilds attachment descriptor objects on
  // every list patch, so `rawAudioAttachment` is a fresh object each render — which
  // would re-fire the key-load + download/decrypt effects below every render. For a
  // valid memo the cache absorbs it, but a permanently-failing memo (e.g. a legacy
  // row with an empty encryption_key) re-attempts download+decrypt on every render →
  // the "Invalid hex string"/"CID not owned" error spam. Keying the memo on the
  // identity makes the effects fire once per file, not once per render. The other
  // descriptor fields (file_size, metadata, file_hash) are immutable for a given CID.
  const audioCid = (rawAudioAttachment as any)?.encrypted_file_url ?? null;
  const audioKey = (rawAudioAttachment as any)?.encryption_key ?? null;
  const audioKeyVersion = (rawAudioAttachment as any)?.key_version ?? null;
  const audioAttachment = useMemo(
    () => rawAudioAttachment,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- stable by CID/key identity, not object ref
    [audioCid, audioKey, audioKeyVersion],
  );
  // The `message` object is also rebuilt on every full re-query (drift safety net),
  // so the effects below must key off the stable `message_id` primitive, not the
  // object reference — otherwise they re-fire (and re-attempt download/decrypt) on
  // every list refresh, even with a stable attachment.
  const messageId = message?.message_id ?? null;

  // Create audio player (only when we have a local URI). The file is an envelope
  // at rest; the player gets the decrypted copy that exists while this bubble is
  // mounted (plainMedia).
  const playableUri = usePlainMedia(localUri);
  const player = useAudioPlayer(playableUri);
  const playerStatus = useAudioPlayerStatus(player);

  // Announce this memo to the coordinator: it is what lets another bubble pause
  // this one, and what lets a finished memo find the next. Registered through a
  // ref so the entry survives re-renders — re-registering on every render would
  // churn the map the hand-over walks.
  const [rate, setRate] = useState<PlaybackRate>(() => getRate());
  useEffect(() => subscribeRate(setRate), []);

  const startRef = useRef<() => void>(() => {});
  const stopRef = useRef<() => void>(() => {});
  const rateRef = useRef<(r: PlaybackRate) => void>(() => {});
  // `shouldCorrectPitch` is what keeps a voice sounding like a voice above 1x.
  // Without it the sample rate simply changes, so 1.5x and 2x raise the pitch —
  // a cartoon. iOS hid this because AVPlayer applies a pitch algorithm by
  // default; Android's ExoPlayer does not, so it only surfaced there.
  // Set on the player, not per call, so a rate applied through ANY path — start,
  // hand-over, or a live change — is corrected.
  player.shouldCorrectPitch = true;

  startRef.current = () => {
    player.setPlaybackRate(getRate(), "high");
    player.play();
  };
  stopRef.current = () => {
    logger.info("memo.pause", { reason: "coordinator" });
    player.pause();
  };
  rateRef.current = (r: PlaybackRate) => player.setPlaybackRate(r, "high");

  const sentAtMs = message?.sent_at ? Date.parse(message.sent_at) : 0;
  useEffect(() => {
    if (!messageId) return;
    return registerMemo(messageId, {
      sentAt: Number.isFinite(sentAtMs) ? sentAtMs : 0,
      play: () => startRef.current(),
      pause: () => stopRef.current(),
      setRate: r => rateRef.current(r),
    });
  }, [messageId, sentAtMs]);

  // Pause when voice-memo recording starts — recording claims the audio session,
  // so an in-progress playback must stop rather than fight it.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("voice-memo:stop-playback", () => {
      // Also give the slot back: recording stopped this playback, so the
      // coordinator must not still believe this memo holds it.
      if (messageId) releaseSlot(messageId);
      try {
        logger.info("memo.pause", { reason: "recording-start" });
        player.pause();
      } catch {
        // Player may already be released — nothing to pause.
      }
    });
    return () => sub.remove();
  }, [player, messageId]);

  const isPlaying = playerStatus.playing;
  // Each start and stop of a memo, with where it stood (a memo
  // that played locked stopped on unlock); the pause sites log their reason.
  useEffect(() => {
    if (!messageId) return;
    logger.info("memo.playing", {
      playing: isPlaying,
      atMs: Math.floor(playerStatus.currentTime * 1000),
    });
  }, [messageId, isPlaying]); // eslint-disable-line react-hooks/exhaustive-deps
  const playbackPosition = Math.floor(playerStatus.currentTime * 1000); // Convert to milliseconds

  // Configure audio mode for playback (matches anchat-ios working implementation)
  // Only set audio mode when actually playing to avoid interfering with recording
  useEffect(() => {
    const setupAudioMode = async () => {
      try {
        // Match anchat-ios: allowsRecording: false, playsInSilentMode: true
        // This ensures audio plays through speaker (not earpiece)
        await setAudioModeAsync({
          allowsRecording: false, // Playback mode
          playsInSilentMode: true, // Play even with silent switch on
          // Background audio, so the system does not cut the player itself. The memo
          // does not outlive the history, though: going to the background (the screen
          // off, a lock) closes the history and drops its decrypted text
          // (`historyClosed.ts`), the memo's bubble leaves the screen, and the memo
          // stops with it.
          shouldPlayInBackground: true,
        });
      } catch (error) {
        console.error("[useMemoAudioPlayer] Error setting audio mode:", error);
      }
    };

    // Only set audio mode when we're actually playing
    if (audioAttachment && isPlaying) {
      setupAudioMode();
    }
  }, [audioAttachment, isPlaying]);

  // The decrypted copy stays on disk while the memo PLAYS, so a sweep does not delete it
  // under the player while it still has it (the at-rest sweep removed it and the memo
  // stopped on unlock). The memo itself stops when the history closes (above). Only while it plays: when it stops with the
  // user away, the sweep runs again and the file goes at once. Not during a held
  // excursion (a photo picker): the vault is open and the chat is still on screen.
  useEffect(() => {
    if (!localUri || !isPlaying) return;
    const release = keepPlainMediaWhilePlaying(localUri);
    return () => {
      release();
      if (appStanding() === "away") {
        sweepPlainMediaForBackground().catch(err =>
          logger.warn("memo.plain_sweep_failed", { error: String(err) }),
        );
      }
    };
  }, [localUri, isPlaying]);

  // The screen stays on while a memo plays, as it does while one is
  // recorded (ChatInput) and while a video plays (expo-video's default): the person
  // is listening, not touching the screen. One tag per memo, so one memo's end never
  // releases another's hold; released at pause, at the end and on unmount. Never
  // app-wide: an idle unlocked phone would leave the chats open.
  useEffect(() => {
    if (!messageId || !audioAttachment || !isPlaying) return;
    const tag = memoKeepAwakeTag(messageId);
    activateKeepAwakeAsync(tag).catch(() => {
      // The screen may still turn off; playback goes on (shouldPlayInBackground).
    });
    return () => {
      deactivateKeepAwake(tag).catch(() => {});
    };
  }, [messageId, audioAttachment, isPlaying]);

  // Handle parent-provided conversation key
  useEffect(() => {
    if (parentConversationKey) {
      setConversationKey(parentConversationKey);
      setError(null);
    }
  }, [parentConversationKey]);

  // Load conversation key with explicit state management (only if parent didn't provide it)
  useEffect(() => {
    let mounted = true;

    const loadKey = async () => {
      // If parent provided the key, don't load it again
      if (parentConversationKey) {
        return;
      }

      // If message is null, don't load key (parent will show unavailable UI)
      if (!messageId) {
        return;
      }

      try {
        // The ONE resolver, same as every other attachment surface. This used to
        // be a hand-rolled copy that fell back to the ACTIVE key whenever the
        // recorded version could not be obtained — the precise mistake the
        // shared helper exists to prevent, because unwrapping with the wrong key
        // reports a GCM tag mismatch, which reads as a corrupt download rather
        // than a missing key. Unreachable today (VoiceMemoBubble resolves the key
        // and passes it in, so this returns early), but a copy that cannot run is
        // still a copy waiting for its next caller — and this one had already
        // drifted back to the behaviour the original fix removed.
        const resolved = await resolveAttachmentKeys(
          audioAttachment as any,
          conversationId,
          userId,
        );
        const key = resolved ? (resolved.conversationKey ?? SEALED_KEY_SENTINEL) : null;

        if (mounted) {
          setConversationKey(key);
          // If key is null, it means we can't decrypt (e.g., recovery phrase changed)
          if (!key) {
            setError("Voice message unavailable");
          } else {
            setError(null);
          }
        }
      } catch (err) {
        console.error("[useMemoAudioPlayer] Error loading key:", err);
        if (mounted) {
          setError("Voice message unavailable");
          setConversationKey(null);
        }
      }
    };

    loadKey();

    return () => {
      mounted = false;
      // Reset key when conversation/user changes (but not if parent provides it)
      if (!parentConversationKey) {
        setConversationKey(null);
      }
    };
  }, [messageId, conversationId, userId, parentConversationKey, audioAttachment]);

  // Helper function to compute file hash
  // Helper function to prune cache if needed
  const pruneCache = useCallback(async () => {
    try {
      await persistentCache.prune(MEDIA_CACHE_MAX_BYTES, "media");
    } catch (err) {
      console.warn("[useMemoAudioPlayer] Error pruning cache:", err);
    }
  }, []);

  // Download and decrypt audio attachment with cancellation support
  const loadAudio = useCallback(async () => {
    if (!messageId || !audioAttachment || loadingRef.current) {
      return;
    }

    currentMessageIdRef.current = messageId;

    // Cancel any existing download for this message
    const existingController = inFlightDownloads.get(messageId);
    if (existingController) {
      existingController.abort();
      inFlightDownloads.delete(messageId);
    }

    // The sender's own copy first: a memo this device recorded plays
    // from its own file — the moment it is sent, offline, and before the outbox
    // has uploaded it (the descriptor names no stored file until then).
    const ownCopy = (audioAttachment as { local_uri?: string | null }).local_uri;
    if (ownCopy && (await FileSystem.getInfoAsync(ownCopy)).exists) {
      setLocalUri(ownCopy);
      setIsLoading(false);
      setError(null);
      if (audioAttachment.metadata?.duration) setDuration(audioAttachment.metadata.duration);
      return;
    }

    // Check cache first with integrity verification
    const cacheEntry = await persistentCache.get(voiceMemoCacheKey(messageId));
    if (cacheEntry) {
      // Verify file size matches expected (only if both sizes are known)
      // Skip validation when file_size is null/undefined to avoid invalidating valid cache
      // The entry's size is the sealed file on disk.
      const sizeMatches =
        !audioAttachment.file_size ||
        !cacheEntry.fileSize ||
        cacheEntry.fileSize === sealedSizeOf(audioAttachment.file_size);

      if (sizeMatches) {
        setLocalUri(cacheEntry.uri);
        setIsLoading(false);
        setError(null);

        // Set duration from metadata if available (already in milliseconds)
        if (audioAttachment.metadata?.duration) {
          setDuration(audioAttachment.metadata.duration);
        }
        return;
      } else {
        // Size mismatch when both sizes are known - cache is stale
        console.warn("[useMemoAudioPlayer] Cache size mismatch, removing stale entry:", {
          cached: cacheEntry.fileSize,
          expected: audioAttachment.file_size ? sealedSizeOf(audioAttachment.file_size) : null,
        });
        await persistentCache.delete(voiceMemoCacheKey(messageId));
      }
    }

    if (!conversationKey) {
      setError(
        formatUserError({ message: "Voice message unavailable. Try again.", code: "MEDIA-010" }),
      );
      return;
    }

    // Need BOTH the CID and the per-file key to fetch + decrypt. A row missing
    // either is permanently unplayable (e.g. a legacy memo whose attachment row
    // was written without an encryption_key) — surface it once and DO NOT attempt
    // the download/decrypt, which would otherwise throw "Invalid hex string" on the
    // empty key and re-spam on every effect re-fire. setError to the same value is a
    // no-op render, so this stays silent thereafter.
    if (!audioAttachment.encrypted_file_url || !audioAttachment.encryption_key) {
      setError("Voice message unavailable");
      setIsLoading(false);
      return;
    }

    // Released: the network no longer holds it, so a tap downloads nothing; the
    // row's release (its event, or the 404 kept on a DM's row) draws it unavailable.
    if (failureKind.current === "released") return;

    setIsLoading(true);
    setError(null);
    failureKind.current = null;
    setFailureRetries(false);
    loadingRef.current = true;

    // Create abort controller for this download
    const abortController = new AbortController();
    inFlightDownloads.set(messageId, abortController);

    try {
      const cid = audioAttachment.encrypted_file_url || "";
      // Resolved HERE rather than threaded through props: a v2 direct memo's
      // file key is sealed on the row and has no conversation key at all.
      const keys = await resolveAttachmentKeys(audioAttachment as any, conversationId, userId);
      if (!keys) {
        throw new Error("Voice message unavailable: no key for this attachment");
      }

      // Under the open account's directory (mediaPaths), named from the
      // message so erasing its conversation finds it.
      // The account this download is for: the path is resolved after awaits.
      const account = requireMediaAccount();
      await ensureDir(mediaRootFor(account));
      assertMediaAccountStill(account);
      const localPath = receivedVoiceMemoPath(messageId);

      // To a file, then sealed under the account's media key, file to file: the player is given a decrypted copy only
      // while the bubble shows it, and the memo never sits in JS memory.
      const kept = await downloadAttachmentInto(
        { attachment_id: audioAttachment.attachment_id, encrypted_file_url: cid },
        keys.fileKey,
        localPath,
      );

      // Check if download was aborted
      if (abortController.signal.aborted) {
        return;
      }

      const expectedSize = audioAttachment.file_size || 0;
      // Two facts: the size the sender declared and the size of what it sent.
      if (expectedSize > 0 && kept.plainBytes !== expectedSize) {
        logger.warn("memo.audio_size_differs", { declared: expectedSize, actual: kept.plainBytes });
      }

      // Verify file was written correctly
      const fileInfo = await FileSystem.getInfoAsync(localPath);
      if (!fileInfo.exists || !("size" in fileInfo)) {
        throw new Error("File was not created");
      }

      const actualFileSize = fileInfo.size || 0;
      if (actualFileSize !== kept.sealedBytes) {
        throw new Error(
          `File write size mismatch: expected ${kept.sealedBytes}, got ${actualFileSize}`,
        );
      }

      // Prune cache if needed before adding new entry
      await pruneCache();

      // Cache the URI with metadata (persists to the phone store)
      assertMediaAccountStill(account);
      await persistentCache.set(voiceMemoCacheKey(messageId), {
        uri: localPath,
        timestamp: Date.now(),
        fileSize: actualFileSize,
        fileHash: audioAttachment.file_hash || kept.plainSha256,
        cid: cid,
        type: "audio",
      });
      // Its row may have gone while it downloaded (a purge, an erase).
      await keepOnlyIfStillNamed(
        { ...(audioAttachment as AttachmentMetadata), message_id: messageId },
        localPath,
        voiceMemoCacheKey(messageId),
      );

      // Verify we're still loading the same message
      if (currentMessageIdRef.current === messageId) {
        console.log("[useMemoAudioPlayer] Audio downloaded and cached:", localPath);
        setLocalUri(localPath);
        setIsLoading(false);
        setError(null);

        // Get duration from attachment metadata if available (already in milliseconds)
        if (audioAttachment.metadata?.duration) {
          setDuration(audioAttachment.metadata.duration);
        }
      }
    } catch (err) {
      // Don't set error if download was aborted
      if (abortController.signal.aborted) {
        return;
      }
      // Its message is gone from this device: nothing to play, and its ids are
      // not the log's to keep.
      if (err instanceof AttachmentGoneError) {
        logger.info("memo.audio_gone");
        setIsLoading(false);
        return;
      }

      // The network no longer holds it: its release, said once at info by the
      // download and kept on a DM's row, which then draws the memo as
      // unavailable. Nothing to play, nothing to retry, no error.
      if (classifyMediaLoadFailure(err).kind === "released") {
        logger.info("memo.audio_released");
        failureKind.current = "released";
        setIsLoading(false);
        return;
      }

      // The device is locked: the memo waits, drawn as not loaded yet
      // (never "couldn't play"), and loads again when the account's history opens.
      if (classifyMediaLoadFailure(err).kind === "locked") {
        logger.info("memo.audio_load_locked");
        failureKind.current = "locked";
        setIsLoading(false);
        return;
      }

      // `err.message` on an SDKError is the opaque "[object Object]", and
      // `elapsed: Date.now()` was a wall-clock stamp rather than a duration —
      // neither said anything. logger.error runs serializeError, which keeps
      // the code/status the failure actually carries.
      const kind = classifyMediaLoadFailure(err).kind;
      // A memo the network has not served yet is already named, at warn, by the
      // download that waited for it: a wait, not an error.
      if (kind === "not_yet_available") {
        logger.warn("memo.audio_not_yet_available", { messageId, conversationId });
      } else {
        logger.error("memo.audio_load_failed", err, { messageId, conversationId });
      }
      failureKind.current = kind;
      setFailureRetries(retriesOnTap(kind));

      setError(
        formatUserError(
          humanizeError(err, { message: "Couldn't play this voice message.", code: "MEDIA-011" }),
        ),
      );
      setIsLoading(false);
    } finally {
      loadingRef.current = false;
      inFlightDownloads.delete(messageId);
    }
  }, [messageId, audioAttachment, conversationKey, conversationId, pruneCache]);

  // A memo whose download failed for want of fresh fetch caps (`caps_wanted`) loads
  // again when they are kept on its row (the author's answer, or the server's for a public
  // group), as the image's bubble does.
  const infra = useInfra();
  const memoAttachmentId = audioAttachment?.attachment_id;
  useEffect(() => {
    if (!infra || !memoAttachmentId) return;
    return infra.emitter.on(attachmentCapsArrived(memoAttachmentId), () => {
      if (!failureKind.current || !rearms(failureKind.current, "caps_arrived")) return;
      failureKind.current = null;
      setError(null);
      void loadAudio();
    });
  }, [infra, memoAttachmentId, loadAudio]);

  // A memo the lock held loads again when the account's history opens, heard through the list
  // that owns its row (`historyOpenings.ts`).
  useOnHistoryOpened(() => {
    if (!failureKind.current || !rearms(failureKind.current, "history_unlocked")) return;
    failureKind.current = null;
    void loadAudio();
  });

  // Load audio when message/attachment changes (only when key is ready)
  // Deferred to prevent blocking UI when entering a chat with many voice memos
  useEffect(() => {
    let interactionHandle: { cancel: () => void } | null = null;

    if (messageId && audioAttachment && conversationKey) {
      // Defer audio loading until after interactions complete to prevent UI blocking
      interactionHandle = InteractionManager.runAfterInteractions(() => {
        loadAudio();
      });
    } else {
      // Reset state when message/key changes
      setLocalUri(null);
      setIsLoading(false);
      setError(null);
      setDuration(0);
    }

    return () => {
      if (interactionHandle) {
        interactionHandle.cancel();
      }
    };
  }, [messageId, audioAttachment, conversationKey, loadAudio]);

  // Update duration from player status when available
  useEffect(() => {
    if (playerStatus.duration > 0 && duration === 0) {
      setDuration(playerStatus.duration * 1000); // Convert to ms
    }
  }, [playerStatus.duration, duration]);

  // Reset playback when it finishes so the user can replay — then hand over to
  // the next memo down the chat if there is one. Rewinding this one
  // first matters: the handover must not leave the memo just heard sitting at
  // its end, because coming back to it should replay it rather than do nothing.
  // `didJustFinish` is a ONE-SHOT on both platforms since expo-audio 55 (true in
  // the finish event alone), so it is read from the event, never from the rendered
  // status, where two events before a render coalesce and the finish is lost.
  useEventListener(player, "playbackStatusUpdate", update => {
    if (!update.didJustFinish) return;
    try {
      logger.info("memo.pause", { reason: "finished" });
      player.pause();
    } catch (err) {
      // Native player may already be released
      console.debug("[useMemoAudioPlayer] Could not pause on finish:", err);
    }
    player.seekTo(0).catch(err => {
      console.warn("[useMemoAudioPlayer] Error seeking to start:", err);
    });
    if (messageId && !advanceFrom(messageId)) releaseSlot(messageId);
  });

  // Cleanup: pause the player when the bubble unmounts or the message changes —
  // and ONLY then. `playing` is read through a ref: with it in the deps, the cleanup
  // ran on every change of the playing status, and the burst of status updates on
  // coming back to the front after a memo played with the screen locked paused it
  // (Pixel). The slot goes back to the coordinator too, or the
  // memo stayed "playing" for it and the next tap did nothing.
  const playingRef = useRef(false);
  playingRef.current = playerStatus.playing;
  useEffect(() => {
    return () => {
      if (!playingRef.current) return;
      if (messageId) releaseSlot(messageId);
      try {
        logger.info("memo.pause", { reason: "unmount" });
        player.pause();
      } catch (err) {
        // Native player may already be released when unmounting
        console.debug("[useMemoAudioPlayer] Could not pause on cleanup:", err);
      }
    };
  }, [messageId, player]);

  const play = useCallback(async () => {
    if (!localUri) {
      console.warn("[useMemoAudioPlayer] Cannot play: no localUri");
      return;
    }
    if (!player) {
      console.warn("[useMemoAudioPlayer] Cannot play: no player");
      return;
    }
    if (isLoading) {
      console.warn("[useMemoAudioPlayer] Cannot play: still loading");
      return;
    }
    if (error) {
      console.warn("[useMemoAudioPlayer] Cannot play: has error:", error);
      return;
    }

    try {
      // Ensure audio mode is set for playback (matches anchat-ios)
      await setAudioModeAsync({
        allowsRecording: false, // Playback mode
        playsInSilentMode: true, // Play even with silent switch on
        shouldPlayInBackground: true, // to its end with the screen off
      });

      // Set volume to maximum
      if (player.volume !== undefined) {
        player.volume = 1.0;
      }

      // Claim the slot BEFORE starting. The coordinator pauses whoever held it,
      // so two memos can no longer talk over each other — and, less visibly, two
      // simultaneous plays can no longer race two writes of the process-wide
      // audio session.
      if (messageId) takeSlot(messageId);
      player.shouldCorrectPitch = true;
      player.setPlaybackRate(getRate(), "high");
      player.play();
    } catch (err) {
      console.error("[useMemoAudioPlayer] Error playing:", err);
      setError("Failed to play audio");
    }
  }, [localUri, player, isLoading, error]);

  const pause = useCallback(() => {
    if (messageId) releaseSlot(messageId);
    if (player && playerStatus.playing) {
      try {
        logger.info("memo.pause", { reason: "pause-tap" });
        player.pause();
      } catch (err) {
        console.error("[useMemoAudioPlayer] Error pausing:", err);
      }
    }
  }, [player, playerStatus.playing, messageId]);

  const retry = useCallback(async () => {
    setError(null);
    if (message) {
      // Clear cache entry to force re-download
      const messageId = message.message_id!;
      await persistentCache.delete(voiceMemoCacheKey(messageId));

      // Cancel any in-flight download
      const existingController = inFlightDownloads.get(messageId);
      if (existingController) {
        existingController.abort();
        inFlightDownloads.delete(messageId);
      }
      loadAudio();
    }
  }, [message, loadAudio]);

  const seek = useCallback(
    (positionMs: number) => {
      if (player && duration > 0) {
        const clampedPosition = Math.max(0, Math.min(positionMs, duration));
        const positionSeconds = clampedPosition / 1000;
        player.seekTo(positionSeconds).catch(err => {
          console.warn("[useMemoAudioPlayer] Error seeking:", err);
        });
      }
    },
    [player, duration],
  );

  const cycleRate = useCallback(() => {
    cycleCoordinatorRate();
  }, []);

  const reset = useCallback(() => {
    if (player) {
      logger.info("memo.pause", { reason: "toggle" });
      player.pause();
      player.seekTo(0).catch(err => {
        console.warn("[useMemoAudioPlayer] Error resetting:", err);
      });
    }
  }, [player]);

  // Memoize callbacks to prevent unnecessary re-renders
  const memoizedPlay = useMemo(() => play, [play]);
  const memoizedPause = useMemo(() => pause, [pause]);
  const memoizedRetry = useMemo(() => retry, [retry]);
  const memoizedSeek = useMemo(() => seek, [seek]);
  const memoizedReset = useMemo(() => reset, [reset]);

  return {
    isLoading,
    isPlaying,
    playbackPosition,
    duration: duration || playerStatus.duration * 1000, // Use player duration if metadata not available
    error,
    retryable: error !== null && failureRetries,
    play: memoizedPlay,
    pause: memoizedPause,
    retry: memoizedRetry,
    seek: memoizedSeek,
    reset: memoizedReset,
    rate,
    cycleRate,
  };
}
