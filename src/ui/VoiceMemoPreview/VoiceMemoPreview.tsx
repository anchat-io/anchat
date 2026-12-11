import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { logger } from "@/infrastructure/logger";
import { usePlainMediaState } from "@/presentation/hooks/usePlainMedia";
import { usePlayerStatus } from "@/presentation/hooks/usePlayerStatus";
import { formatUserError, voiceMemoUnplayable } from "@/shared/errorMessages";
import {
  decideVoiceMemoLoad,
  VOICE_MEMO_LOAD_BOUND_MS,
  type VoiceMemoLoadState,
} from "@/shared/voiceMemoLoad";
import { setAudioModeAsync, useAudioPlayer } from "expo-audio";
import type { AudioStatus } from "expo-audio";
import { useEventListener } from "expo";
import * as Haptics from "expo-haptics";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Text, TouchableOpacity, View } from "react-native";
import { Spinner } from "@/ui/motion";
import Animated, {
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";
import { styles } from "./VoiceMemoPreview.styles";

export interface VoiceMemo {
  uri: string;
  duration: number; // in milliseconds
  waveform?: number[]; // Optional waveform amplitude data (0-1 range)
}

interface VoiceMemoPreviewProps {
  voiceMemo: VoiceMemo;
  isSending?: boolean;
  /** Upload progress percentage (0-100) */
  uploadProgress?: number;
  /**
   * Whether this memo is known playable, for the file it names: the
   * composer sends a memo only once it was reported `loaded`.
   */
  onLoadStateChange?: (uri: string, state: VoiceMemoLoadState) => void;
}

export function VoiceMemoPreview({
  voiceMemo,
  isSending = false,
  uploadProgress,
  onLoadStateChange,
}: VoiceMemoPreviewProps) {
  const { theme } = useTheme();

  // expo-audio owns the player lifetime (useReleasingSharedObject): it is created
  // for this uri and released on unmount. The previous expo-av version leaked —
  // its cleanup closed over a STALE `sound` state value, so the sound it had just
  // created was never unloaded.
  // 100 ms updates keep the progress bar as smooth as the 100 ms withTiming below.
  // The recording was sealed when it was adopted: the player gets
  // the decrypted copy that exists while this preview is mounted.
  // Its state, not only the file: "still opening", "the phone is locked" and "refused"
  // are three different answers to whether this memo can be sent.
  const memoUri = voiceMemo.uri;
  const plain = usePlainMediaState(memoUri);
  const playable = plain.kind === "ready" ? plain.uri : null;
  const player = useAudioPlayer(playable, { updateInterval: 100 });
  const { status, reread } = usePlayerStatus<AudioStatus>(player);

  // The first error the player reported BEFORE it loaded this copy, latched per
  // player: expo-audio clears `error` on the next status, so the rendered status
  // may never show it. An error after the load is playback's (play_failed), not
  // whether the file is playable.
  const [loadError, setLoadError] = useState<{ playerId: string; error: string } | null>(null);
  // The bound ran out for this player (VOICE_MEMO_LOAD_BOUND_MS, voiceMemoLoad.ts):
  // its clock starts when the player is given the decrypted copy.
  const [timedOutPlayer, setTimedOutPlayer] = useState<string | null>(null);
  // The status is this player's own, read after subscribing (`usePlayerStatus`): a player that
  // became ready before its listener was attached is still seen loaded.
  const isLoaded = status !== null && status.isLoaded;
  useEffect(() => {
    if (playable === null || isLoaded) return;
    const playerId = player.id;
    const timer = setTimeout(() => {
      // The bound's verdict is taken from the player's state NOW, not from what this thread
      // has heard so far: a JS thread stalled for the whole bound has a ready event still queued.
      // MUTATION: no reread — a loaded memo is called unplayable for the moment before its event.
      reread();
      setTimedOutPlayer(playerId);
    }, VOICE_MEMO_LOAD_BOUND_MS);
    return () => clearTimeout(timer);
  }, [player, playable, isLoaded, reread]);

  // The opening phase's own clock (voiceMemoLoad.ts): from the moment the gate
  // starts opening the copy; stopped (and forgotten) when it settles, the phone
  // locks, or the path changes, so the open after an unlock gets a full bound.
  const [openTimedOutFor, setOpenTimedOutFor] = useState<string | null>(null);
  const opening = plain.kind === "loading";
  useEffect(() => {
    if (!opening) return;
    const uri = memoUri;
    const timer = setTimeout(() => setOpenTimedOutFor(uri), VOICE_MEMO_LOAD_BOUND_MS);
    return () => {
      clearTimeout(timer);
      setOpenTimedOutFor(null);
    };
  }, [memoUri, opening]);

  const decided = decideVoiceMemoLoad({
    plain,
    isLoaded,
    openTimedOut: openTimedOutFor === memoUri,
    playerError: loadError !== null && loadError.playerId === player.id ? loadError.error : null,
    loadTimedOut: timedOutPlayer === player.id,
  });
  // One object per distinct state, so the report and the log below fire on a change
  // of state and not on every 100 ms status render.
  const loadKey = JSON.stringify(decided);
  const loadState = useMemo(() => JSON.parse(loadKey) as VoiceMemoLoadState, [loadKey]);

  useEffect(() => {
    onLoadStateChange?.(memoUri, loadState);
  }, [memoUri, loadState, onLoadStateChange]);

  useEffect(() => {
    if (loadState.kind !== "failed") return;
    // The reason and its own detail; never the memo's path.
    logger.warn("voicememo.preview.load_failed", {
      reason: loadState.reason,
      ...(loadState.reason === "plain_refused" ? { code: loadState.code } : {}),
      ...(loadState.reason === "player_error" ? { error: loadState.error } : {}),
      ...(loadState.reason === "load_timeout" || loadState.reason === "open_timeout"
        ? { boundMs: loadState.boundMs }
        : {}),
    });
  }, [loadState]);

  const isPlaying = status?.playing ?? false;
  const playbackPosition = Math.floor((status?.currentTime ?? 0) * 1000);

  // Playback mode — the same two keys the rest of the app uses (useMemoAudioPlayer).
  // Set only while actually playing, so it never claims the session away from a
  // recording that is still running.
  useEffect(() => {
    if (!isPlaying) return;
    setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(err => {
      logger.warn("voicememo.preview.audio_mode_failed", { err: String(err) });
    });
  }, [isPlaying]);

  /**
   * Park the player back at the start.
   *
   * THE PAUSE MUST COME BEFORE THE SEEK. On Android ExoPlayer keeps
   * `playWhenReady` true after a track ends; seeking out of ENDED with it still
   * set restarts playback, which runs to the end and seeks again: the memo loops
   * forever (it did, on expo-audio 1.0, where `didJustFinish` was the ENDED
   * state itself). Pausing first clears playWhenReady, so the seek parks instead
   * of replaying. AVPlayer's rate is already 0 at item end, so iOS never showed it.
   *
   * Same order as useMemoAudioPlayer, which had this right.
   *
   * `seekTo` is ASYNC and takes SECONDS (expo-av's setPositionAsync took
   * milliseconds). It rejects if the player was released in between — a real
   * possibility on unmount — so every call goes through here.
   */
  const rewind = useCallback(async () => {
    try {
      player.pause();
      await player.seekTo(0);
    } catch (err) {
      logger.warn("voicememo.preview.rewind_failed", { err: String(err) });
    }
  }, [player]);

  // Stop playback when sending starts.
  useEffect(() => {
    if (!isSending || !isPlaying) return;
    void rewind();
  }, [isSending, isPlaying, rewind]);

  // Park at the start when the take finishes, so the next tap plays from the
  // beginning. `didJustFinish` is a ONE-SHOT on both platforms since expo-audio 55
  // (true in the finish event alone; Android's `currentStatus` says false), so it is
  // read from the event, never from the rendered status: two status events before a
  // render coalesce into the second, and the finish would be lost.
  useEventListener(player, "playbackStatusUpdate", update => {
    if (update.didJustFinish) void rewind();
    if (update.error && !update.isLoaded) {
      const playerId = player.id;
      const error = update.error;
      setLoadError(prev =>
        prev !== null && prev.playerId === playerId ? prev : { playerId, error },
      );
    }
  });

  const canPlay = loadState.kind === "loaded";

  const togglePlayback = useCallback(async () => {
    if (!canPlay) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);

    if (isPlaying) {
      player.pause();
      return;
    }
    // If parked at the end, rewind BEFORE playing — and await it, or play()
    // resumes from the end and the take finishes instantly.
    const duration = status?.duration ?? 0;
    const at = status?.currentTime ?? 0;
    if (duration > 0 && at >= duration) {
      await rewind();
    }
    try {
      // `play` activates the audio session natively and can throw; this handler
      // is async, so an unguarded throw would surface as an unhandled rejection
      // rather than as the one thing worth knowing — that playback did not start.
      player.play();
    } catch (err) {
      logger.warn("voicememo.preview.play_failed", { err: String(err) });
    }
  }, [canPlay, player, isPlaying, status?.currentTime, status?.duration, rewind]);

  const formatDuration = (milliseconds: number) => {
    const totalSeconds = Math.floor(milliseconds / 1000);
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const progress = voiceMemo.duration > 0 ? playbackPosition / voiceMemo.duration : 0;

  const BAR_COUNT = 20; // Reduced from 30 for more compact display
  const MIN_HEIGHT = 6;
  const MAX_HEIGHT = 20;

  // Generate waveform heights from real data or fallback to deterministic pattern
  const waveformHeights = useMemo(() => {
    // If we have real waveform data, resample it to BAR_COUNT bars
    if (voiceMemo.waveform && voiceMemo.waveform.length > 0) {
      const data = voiceMemo.waveform;
      const result: number[] = [];

      for (let i = 0; i < BAR_COUNT; i++) {
        // Sample from the waveform data
        const dataIndex = Math.floor((i / BAR_COUNT) * data.length);
        const value = data[Math.min(dataIndex, data.length - 1)] || 0;
        // Map 0-1 to MIN_HEIGHT-MAX_HEIGHT
        result.push(MIN_HEIGHT + value * (MAX_HEIGHT - MIN_HEIGHT));
      }
      return result;
    }

    // Fallback: deterministic pattern based on index
    return Array.from({ length: BAR_COUNT }).map((_, index) => {
      const seed = Math.sin(index * 0.5) * 0.5 + 0.5;
      const variation = Math.sin(index * 1.3) * 0.3;
      return MIN_HEIGHT + (seed + variation) * (MAX_HEIGHT - MIN_HEIGHT);
    });
  }, [voiceMemo.waveform]);

  // Animated progress value for smooth transitions
  const animatedProgress = useSharedValue(0);

  useEffect(() => {
    animatedProgress.value = withTiming(progress, { duration: 100 });
  }, [progress, animatedProgress]);

  return (
    <View style={styles.container}>
      {/* Play/Pause Button or Loader during upload */}
      <TouchableOpacity
        style={[
          styles.playButton,
          {
            backgroundColor: isSending
              ? theme.colors.primary
              : isPlaying
                ? theme.colors.primary
                : "rgba(128, 128, 128, 0.2)",
          },
        ]}
        onPress={isSending || !canPlay ? undefined : togglePlayback}
        activeOpacity={isSending || !canPlay ? 1 : 0.7}
        disabled={isSending || !canPlay}
        accessibilityRole="button"
        accessibilityLabel={
          loadState.kind === "failed"
            ? "The voice memo can't be played"
            : loadState.kind === "locked"
              ? "Unlock the phone to play the voice memo"
              : isPlaying
                ? "Pause the voice memo"
                : "Play the voice memo"
        }
        accessibilityState={{ disabled: isSending || !canPlay }}
      >
        {isSending ? (
          <Spinner size={20} tone="onPrimary" />
        ) : loadState.kind === "failed" ? (
          <IconSymbol
            name="exclamationmark.triangle"
            size={14}
            color={theme.colors.error || "#FF3B30"}
          />
        ) : loadState.kind === "locked" ? (
          <IconSymbol name="lock.fill" size={14} color={theme.colors.textSecondary} />
        ) : loadState.kind === "loading" ? (
          <Spinner size={20} tone="brand" />
        ) : (
          <IconSymbol
            name={isPlaying ? "pause.fill" : "play.fill"}
            size={14}
            color={isPlaying ? "#FFFFFF" : theme.colors.primary}
          />
        )}
      </TouchableOpacity>

      {/* Waveform / Progress, or why this memo cannot be played */}
      {loadState.kind === "failed" ? (
        <View style={styles.waveformContainer}>
          <Text
            style={[styles.failureText, { color: theme.colors.error || "#FF3B30" }]}
            numberOfLines={2}
            accessibilityRole="alert"
          >
            {formatUserError(voiceMemoUnplayable)}
          </Text>
        </View>
      ) : (
        <View style={styles.waveformContainer}>
          {/* Waveform visualization */}
          <View style={styles.waveformBars}>
            {waveformHeights.map((height, index) => {
              const barProgress = index / BAR_COUNT;
              return (
                <AnimatedWaveformBar
                  key={index}
                  height={height}
                  barProgress={barProgress}
                  animatedProgress={animatedProgress}
                  activeColor={theme.colors.primary}
                />
              );
            })}
          </View>
          <View style={styles.durationRow}>
            <Text style={[styles.durationText, { color: theme.colors.text }]}>
              {isSending && uploadProgress !== undefined
                ? `${uploadProgress}%`
                : formatDuration(playbackPosition)}
            </Text>
            <Text style={[styles.durationText, { color: theme.colors.textSecondary }]}>
              {formatDuration(voiceMemo.duration)}
            </Text>
          </View>
        </View>
      )}
    </View>
  );
}

// Animated waveform bar component for smooth color transitions
function AnimatedWaveformBar({
  height,
  barProgress,
  animatedProgress,
  activeColor,
}: {
  height: number;
  barProgress: number;
  animatedProgress: SharedValue<number>;
  activeColor: string;
}) {
  const animatedStyle = useAnimatedStyle(() => {
    const isActive = barProgress <= animatedProgress.value;
    return {
      backgroundColor: withTiming(isActive ? activeColor : "rgba(128, 128, 128, 0.3)", {
        duration: 150,
      }),
    };
  });

  return <Animated.View style={[styles.waveformBar, { height }, animatedStyle]} />;
}
