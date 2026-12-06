/**
 * VoiceMemoBubble Component
 * Displays a voice memo message in the chat with playback controls
 */

import type { Message } from "@/db/types";
import { useMemoAudioPlayer } from "@/features/chats/hooks/useMemoAudioPlayer";
import { useTheme } from "@/ui/theme";
import { READ_TICK_ON_OWN_BUBBLE } from "@/ui/MessageStatusIndicator/statusMark";
import { IconSymbol } from "@/ui/IconSymbol";
import { MessageStatusIndicator } from "@/ui/MessageStatusIndicator/MessageStatusIndicator";
import { ReceivedBubbleSurface } from "@/ui/MessageBubble/ReceivedBubbleSurface";
import { resolveAttachmentKeys } from "@/shared/attachmentKeys";
import { SEALED_KEY_SENTINEL } from "@/shared/attachmentKeys";
import * as Haptics from "expo-haptics";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSpring,
} from "react-native-reanimated";
import { styles } from "./VoiceMemoBubble.styles";
import { VoiceMemoWaveform } from "./VoiceMemoWaveform";

// Type alias for backwards compatibility - extend with additional UI properties
type DecryptedMessage = Message & {
  attachments?: any[];
  isOptimistic?: boolean;
  tempId?: string;
  receiptStatus?: string;
  attachmentsMissing?: boolean;
};

interface VoiceMemoBubbleProps {
  message: DecryptedMessage;
  isFromUser: boolean;
  conversationId: string;
  userId: string;
  onLongPress?: (message: DecryptedMessage, event: any) => void;
  statusIndicator?: React.ReactNode;
  /** When true, removes top border radius to connect with reply preview above */
  hasReplyPreview?: boolean;
}

export function VoiceMemoBubble({
  message,
  isFromUser,
  conversationId,
  userId,
  onLongPress,
  statusIndicator,
  hasReplyPreview,
}: VoiceMemoBubbleProps) {
  const { theme } = useTheme();
  const scale = useSharedValue(1);
  // Use "undefined" for loading state, "null" for can't decrypt, string for key
  const [conversationKey, setConversationKey] = useState<string | null | undefined>(undefined);

  // Check if we can decrypt BEFORE trying to load audio
  useEffect(() => {
    let cancelled = false;

    const checkKey = async () => {
      // A memo's per-file key is sealed with the conversation key that was
      // active WHEN IT WAS RECORDED. This asked for the ACTIVE key and ignored
      // the version on the row entirely, so every memo in a group became
      // unplayable the moment that group rotated — the unwrap reported
      // `aes/gcm: invalid ghash tag`, which reads as a corrupt download rather
      // than the wrong key. Resolve by the recorded version like every other
      // attachment surface.
      const audioAtt = (message as any)?.attachments?.find(
        (att: any) => att.attachment_type === "AUDIO" || att.type === "audio",
      );
      // A v2 direct memo has NO conversation key — its file key came sealed
      // inside the message body. `resolveAttachmentKeys` answers for both
      // eras; what this gate actually asks is "can this device open it", and
      // the answer for a sealed row is yes with a null conversation key.
      const keys = audioAtt ? await resolveAttachmentKeys(audioAtt, conversationId, userId) : null;
      if (!cancelled) {
        setConversationKey(keys ? (keys.conversationKey ?? SEALED_KEY_SENTINEL) : null);
      }
    };

    checkKey();

    return () => {
      cancelled = true;
    };
  }, [conversationId, userId, message]);

  // undefined = loading, null = can't decrypt, string = can decrypt
  const canDecrypt = typeof conversationKey === "string";

  // Only use audio player if we can decrypt
  const {
    isLoading,
    isPlaying,
    playbackPosition,
    duration,
    error,
    retryable,
    play,
    pause,
    retry,
    seek,
    rate,
    cycleRate,
  } = useMemoAudioPlayer(
    canDecrypt ? (message as any) : null,
    conversationId,
    userId,
    conversationKey,
  );

  // Scrubbing state
  const [waveformWidth, setWaveformWidth] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [scrubProgress, setScrubProgress] = useState(0);
  const [shouldResume, setShouldResume] = useState(false);

  const formatDuration = (ms: number): string => {
    const seconds = Math.floor(ms / 1000);
    const minutes = Math.floor(seconds / 60);
    const remainingSeconds = seconds % 60;
    return `${minutes}:${remainingSeconds.toString().padStart(2, "0")}`;
  };

  const handlePlayPause = () => {
    // If attachments are missing, trigger retry

    if (error) {
      retry();
    } else if (isPlaying) {
      pause();
    } else {
      play();
    }
  };

  // Animate play button when playing
  useEffect(() => {
    if (isPlaying) {
      scale.value = withRepeat(withSpring(1.1, { damping: 8, stiffness: 200 }), -1, true);
    } else {
      scale.value = withSpring(1);
    }
  }, [isPlaying, scale]);

  const playButtonStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  // Extract waveform data from message metadata
  const waveformData = useMemo(() => {
    const raw = message.attachments?.[0]?.metadata?.waveform;
    if (Array.isArray(raw) && raw.length > 8) {
      const max = Math.max(...raw);
      return max > 0 ? raw.map(value => Math.max(0.08, Math.min(1, value / max))) : undefined;
    }
    return undefined;
  }, [message.attachments]);

  const rawProgress = duration > 0 ? playbackPosition / duration : 0;
  const progress = isScrubbing ? scrubProgress : rawProgress;
  const displayDuration = isScrubbing
    ? scrubProgress * duration
    : playbackPosition > 0
      ? playbackPosition
      : duration;

  // Scrubbing handlers
  const handleScrubBegin = useCallback(() => {
    setIsScrubbing(true);
    setScrubProgress(rawProgress);
    if (isPlaying) {
      pause();
      setShouldResume(true);
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [rawProgress, isPlaying, pause]);

  const updateScrub = useCallback(
    (absoluteX: number) => {
      if (!waveformWidth || duration === 0) return;
      const ratio = Math.max(0, Math.min(absoluteX / waveformWidth, 1));
      setScrubProgress(ratio);
    },
    [waveformWidth, duration],
  );

  const handleScrubEnd = useCallback(() => {
    if (duration > 0) {
      const targetMs = Math.max(0, Math.min(scrubProgress, 1)) * duration;
      seek(targetMs);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    }
    setIsScrubbing(false);
    if (shouldResume) {
      play();
      setShouldResume(false);
    }
  }, [duration, scrubProgress, shouldResume, seek, play]);

  // Pan gesture for scrubbing
  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .onStart(event => {
          runOnJS(handleScrubBegin)();
          if (waveformWidth > 0 && duration > 0) {
            runOnJS(updateScrub)(event.x);
          }
        })
        .onUpdate(event => {
          if (waveformWidth > 0 && duration > 0) {
            runOnJS(updateScrub)(event.x);
          }
        })
        .onEnd(() => {
          runOnJS(handleScrubEnd)();
        })
        .onFinalize(() => {
          if (isScrubbing) {
            runOnJS(setIsScrubbing)(false);
            runOnJS(setShouldResume)(false);
          }
        }),
    [waveformWidth, duration, isScrubbing, handleScrubBegin, handleScrubEnd, updateScrub],
  );

  const renderContent = () => {
    const attachment = message.attachments?.[0];
    const uploadStatus = attachment?.upload_status;
    const uploadProgress = attachment?.upload_progress ?? 0;
    const isUploading = message.isOptimistic && uploadStatus === "UPLOADING";
    const uploadFailed =
      message.receiptStatus === "FAILED" ||
      (message as { client_status?: string }).client_status === "FAILED" ||
      uploadStatus === "FAILED";

    // Show loading while checking decryptability (undefined = still loading)
    if (conversationKey === undefined) {
      return (
        <View style={styles.container}>
          <Spinner size={20} tone="brand" />
        </View>
      );
    }

    // Show unavailable placeholder if we can't decrypt (null = checked and can't decrypt)
    if (conversationKey === null) {
      return (
        <View style={styles.container}>
          <View style={styles.playButton}>
            <IconSymbol name="lock.fill" size={18} color={theme.colors.textSecondary || "#667"} />
          </View>
          <Text style={[styles.errorText, { color: theme.colors.textSecondary || "#667" }]}>
            Voice memo unavailable
          </Text>
        </View>
      );
    }

    // Show upload progress
    if (isUploading) {
      return (
        <View style={styles.container}>
          <Spinner size={20} tone={isFromUser ? "onPrimary" : "brand"} />
          <View style={styles.uploadProgressBar}>
            <View
              style={[
                styles.uploadProgressFill,
                {
                  width: `${Math.round(uploadProgress * 100)}%`,
                  backgroundColor: isFromUser ? "#FFFFFF" : theme.colors.primary,
                },
              ]}
            />
          </View>
          <Text
            style={[
              styles.duration,
              {
                color: isFromUser ? "#FFFFFF" : theme.colors.text,
              },
            ]}
          >
            Sending… {Math.round(uploadProgress * 100)}%
          </Text>
        </View>
      );
    }

    // Sealed here and not sent: refused for good (a persisted FAILED message, or
    // an attachment whose upload was). Nothing re-sends it from here — the user
    // sends the memo again — so there is no retry button; the failure note under
    // the bubble says why, when there is something to say.
    if (uploadFailed) {
      return (
        <View style={styles.container}>
          <View style={styles.playButton}>
            <IconSymbol
              name="exclamationmark.circle"
              size={20}
              color={theme.colors.error || "#FF3B30"}
            />
          </View>
          <Text style={[styles.errorText, { color: theme.colors.error || "#FF3B30" }]}>
            Not sent
          </Text>
        </View>
      );
    }

    // Check if attachments are missing
    if (message.attachmentsMissing && (!message.attachments || message.attachments.length === 0)) {
      return (
        <View style={styles.container}>
          <View style={styles.playButton}>
            <IconSymbol
              name="exclamationmark.triangle"
              size={20}
              color={theme.colors.textSecondary || "#998"}
            />
          </View>
          <Text style={[styles.errorText, { color: theme.colors.textSecondary || "#998" }]}>
            Voice memo unavailable
          </Text>
        </View>
      );
    }

    // A memo the network has not served yet, or one the connection dropped
    // (`retryable`): never "unavailable" — its words carried
    // "not found" — but a tap that loads it again.
    if (error && retryable) {
      return (
        <TouchableOpacity
          style={styles.container}
          onPress={retry}
          onLongPress={onLongPress ? event => onLongPress(message, event) : undefined}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Load voice memo again"
        >
          <View style={styles.playButton}>
            <IconSymbol name="arrow.clockwise" size={20} color={theme.colors.error || "#FF3B30"} />
          </View>
          <Text style={[styles.errorText, { color: theme.colors.error || "#FF3B30" }]}>
            Failed to load. Tap to retry
          </Text>
        </TouchableOpacity>
      );
    }

    if (error) {
      // Check if error indicates content is unavailable (not found, timeout, etc.)
      const errorMessage = error.toLowerCase();
      const isContentUnavailable =
        errorMessage.includes("not found") ||
        errorMessage.includes("content not found") ||
        errorMessage.includes("failed to download") ||
        errorMessage.includes("context deadline exceeded") ||
        errorMessage.includes("timeout");

      return (
        <View style={styles.container}>
          <View style={styles.playButton}>
            <IconSymbol
              name={isContentUnavailable ? "exclamationmark.triangle" : "arrow.clockwise"}
              size={20}
              color={theme.colors.error || "#FF3B30"}
            />
          </View>
          <Text style={[styles.errorText, { color: theme.colors.error || "#FF3B30" }]}>
            {isContentUnavailable ? "Voice memo unavailable" : "Failed to load"}
          </Text>
        </View>
      );
    }

    if (isLoading) {
      return (
        <View style={styles.container}>
          <Spinner size={20} tone="brand" />
          <Text style={[styles.loadingText, { color: theme.colors.text }]}>Loading...</Text>
        </View>
      );
    }

    const handleLongPress = (event: any) => {
      if (onLongPress) {
        onLongPress(message, event);
      }
    };

    const voiceInner = (
      <>
        <TouchableOpacity
          style={[styles.playButton, !isFromUser && styles.playButtonReceived]}
          onPress={handlePlayPause}
          activeOpacity={0.7}
          accessibilityLabel={isPlaying ? "Pause voice memo" : "Play voice memo"}
          accessibilityRole="button"
        >
          <Animated.View style={playButtonStyle}>
            <IconSymbol
              name={isPlaying ? "pause.fill" : "play.fill"}
              size={20}
              color={isFromUser ? "#FFFFFF" : theme.colors.text}
            />
          </Animated.View>
        </TouchableOpacity>

        <View style={styles.durationContainer}>
          {/* Speed replaces the duration WHILE this memo plays. The
              two never need to be read at once — the remaining time is what a
              paused memo says, the rate is what a playing one says — and the
              bubble has no room to carry both without shrinking the waveform,
              which is the part being scrubbed. */}
          {isPlaying ? (
            <TouchableOpacity
              onPress={cycleRate}
              activeOpacity={0.7}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityLabel={`Playback speed ${rate}x, tap to change`}
              accessibilityRole="button"
            >
              <Text
                style={[
                  styles.duration,
                  {
                    color: isFromUser ? "#FFFFFF" : theme.colors.text,
                  },
                ]}
              >
                {rate}x
              </Text>
            </TouchableOpacity>
          ) : (
            <Text
              style={[
                styles.duration,
                {
                  color: isFromUser ? "#FFFFFF" : theme.colors.text,
                },
              ]}
            >
              {formatDuration(displayDuration)}
            </Text>
          )}
        </View>

        <View style={[styles.waveformWrapper, !isFromUser && styles.waveformWrapperReceived]}>
          <GestureDetector gesture={panGesture}>
            <View
              style={[
                styles.waveformInteractiveArea,
                !isFromUser && styles.waveformInteractiveAreaReceived,
              ]}
              onLayout={event => setWaveformWidth(event.nativeEvent.layout.width)}
              accessible
              accessibilityRole="adjustable"
              accessibilityLabel="Seek voice memo"
              accessibilityValue={{
                now: Math.round(progress * 100),
                min: 0,
                max: 100,
              }}
            >
              <VoiceMemoWaveform
                samples={waveformData}
                progress={progress}
                playedColor={isFromUser ? "#FFFFFF" : theme.colors.primary}
                unplayedColor={isFromUser ? "rgba(255, 255, 255, 0.25)" : `${theme.colors.text}40`}
                width={waveformWidth || (isFromUser ? 100 : 80)}
              />
              {duration > 0 && (
                <View
                  style={[
                    styles.playhead,
                    {
                      left: `${progress * 100}%`,
                      backgroundColor: isFromUser ? "rgba(0, 0, 0, 0.2)" : "rgba(0, 0, 0, 0.15)",
                    },
                  ]}
                />
              )}
            </View>
          </GestureDetector>
        </View>

        <View style={styles.statusContainer}>
          {statusIndicator ||
            (isFromUser && (
              <MessageStatusIndicator
                status={message.receiptStatus as any}
                color="#FFFFFF"
                primaryColor={READ_TICK_ON_OWN_BUBBLE}
                size={12}
              />
            ))}
        </View>
      </>
    );

    // RECEIVED — frosted glass container, consistent PER PLATFORM with the text
    // bubble (ReceivedBubbleSurface owns the look). The outer TouchableOpacity keeps
    // the long-press gesture; the glass is the visual rounded container (like the
    // reaction pills).
    if (!isFromUser) {
      return (
        <TouchableOpacity onLongPress={handleLongPress} delayLongPress={500} activeOpacity={1}>
          <ReceivedBubbleSurface
            style={[
              styles.container,
              hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
            ]}
          >
            {voiceInner}
          </ReceivedBubbleSurface>
        </TouchableOpacity>
      );
    }

    // SENT — the blue bg comes from the parent userBubble (#0081FF); this
    // container stays transparent.
    return (
      <TouchableOpacity
        style={[
          styles.container,
          hasReplyPreview && { borderTopLeftRadius: 0, borderTopRightRadius: 0 },
        ]}
        onLongPress={handleLongPress}
        delayLongPress={500}
        activeOpacity={1}
      >
        {voiceInner}
      </TouchableOpacity>
    );
  };

  // Just render content (styling is handled by MessageBubble)
  return (
    <View style={[styles.wrapper, hasReplyPreview && { paddingTop: 4 }]}>{renderContent()}</View>
  );
}
