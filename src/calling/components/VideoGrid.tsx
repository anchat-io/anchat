/**
 * Video Grid Component
 * Grid layout for group video calls
 * Supports 1-9+ participants with adaptive layout
 */

import React, { useMemo, useCallback, useState, useEffect } from "react";
import { View, Text, StyleSheet, Dimensions, TouchableOpacity, ViewStyle } from "react-native";
import { RTCView } from "react-native-webrtc";
import Animated, {
  FadeIn,
  FadeOut,
  Layout,
  useAnimatedStyle,
  withSpring,
} from "react-native-reanimated";
import { IconSymbol } from "@/ui/IconSymbol";
import { UserAvatar } from "@/ui";
import { useTheme } from "@/ui/theme";
import type { MediaStream } from "react-native-webrtc";
import { logger } from "@/infrastructure/logger";
import { tileShowsVideo } from "@/calling/media/tileVideo";
import { UNNAMED_TILE_ICON, UNNAMED_TILE_TEXT } from "@/calling/mesh/unnamedTile";

// =============================================================================
// Types
// =============================================================================

export interface VideoParticipant {
  peerId: string;
  userId: string;
  displayName: string;
  avatarUrl?: string;
  stream: MediaStream | null;
  isAudioMuted: boolean;
  isVideoEnabled: boolean;
  isSpeaking: boolean;
  isLocal?: boolean;
  /** Mirror the picture: set for the local front camera only. */
  mirror?: boolean;
  // For encrypted custom avatars
  encryptionKey?: string;
  isUserAvatar?: boolean;
  /** What the tile is doing, under its name (a mesh pair's "Reconnecting…"). */
  statusText?: string;
  /** iOS picture-in-picture follows this tile: a mesh call's active speaker. */
  pip?: boolean;
  /**
   * Someone in the call this phone shows nobody on: no name, no picture, no media —
   * an alert and "Not connected to you".
   */
  unnamed?: boolean;
}

interface VideoGridProps {
  participants: VideoParticipant[];
  localParticipant?: VideoParticipant;
  onParticipantPress?: (participant: VideoParticipant) => void;
  focusedPeerId?: string;
  showNames?: boolean;
  style?: ViewStyle;
  /** Optional container height for grid layout calculation */
  containerHeight?: number;
  /** Optional container width for grid layout calculation */
  containerWidth?: number;
}

interface ParticipantTileProps {
  participant: VideoParticipant;
  size: { width: number; height: number };
  onPress?: () => void;
  isFocused?: boolean;
  showName?: boolean;
}

// =============================================================================
// Constants
// =============================================================================

const { width: SCREEN_WIDTH, height: SCREEN_HEIGHT } = Dimensions.get("window");
const TILE_GAP = 4;
const BORDER_RADIUS = 12;

// =============================================================================
// Layout Calculator
// =============================================================================

interface GridLayout {
  rows: number;
  cols: number;
  tileWidth: number;
  tileHeight: number;
}

function calculateGridLayout(
  participantCount: number,
  containerWidth: number,
  containerHeight: number,
): GridLayout {
  // Progressive 2x2 grid layout:
  // 1 participant: full width
  // 2 participants: side by side (1 row, 2 cols)
  // 3-4 participants: 2x2 grid
  let rows: number;
  let cols: number;

  switch (participantCount) {
    case 1:
      rows = 1;
      cols = 1;
      break;
    case 2:
      // Side by side
      rows = 1;
      cols = 2;
      break;
    case 3:
    case 4:
      // 2x2 grid
      rows = 2;
      cols = 2;
      break;
    default:
      // For 5+ participants, expand grid
      if (participantCount <= 6) {
        rows = 2;
        cols = 3;
      } else if (participantCount <= 9) {
        rows = 3;
        cols = 3;
      } else {
        cols = 4;
        rows = Math.ceil(participantCount / cols);
      }
      break;
  }

  // Calculate tile dimensions
  const totalGapWidth = (cols - 1) * TILE_GAP;
  const totalGapHeight = (rows - 1) * TILE_GAP;
  const tileWidth = (containerWidth - totalGapWidth) / cols;
  const tileHeight = (containerHeight - totalGapHeight) / rows;

  return { rows, cols, tileWidth, tileHeight };
}

/** The first video track of a tile's stream, or null when it has none. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function videoTrackOf(stream: MediaStream | null): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (stream as any)?.getVideoTracks?.()[0] ?? null;
}

// =============================================================================
// Participant Tile Component
// =============================================================================

function ParticipantTile({
  participant,
  size,
  onPress,
  isFocused,
  showName = true,
}: ParticipantTileProps) {
  const { theme } = useTheme();

  // The track's own facts, as its events say them: muted (no frames come) and
  // live (not ended). Its `enabled` flag is not read here: the app flips it with
  // no event, and a tile that first read it disabled kept the avatar for good.
  const [trackMuted, setTrackMuted] = useState(false);
  const [trackLive, setTrackLive] = useState(true);

  // The picture is the stream's video TRACK, read on every draw. A track can
  // join a stream after the tile first drew it — a remote camera that arrives
  // after the audio, or by renegotiation; this phone's own deferred camera —
  // and it is added to the SAME stream object. Keyed on the stream alone, the
  // tile kept the "no video" it read first, and the picture never appeared
  // (the fourth party saw neither itself nor the first).
  const track = videoTrackOf(participant.stream);

  useEffect(() => {
    if (!track) return;
    setTrackMuted(Boolean(track.muted));
    setTrackLive(track.readyState === "live");

    const handleMute = () => setTrackMuted(true);
    const handleUnmute = () => setTrackMuted(false);
    const handleEnded = () => setTrackLive(false);

    track.addEventListener?.("mute", handleMute);
    track.addEventListener?.("unmute", handleUnmute);
    track.addEventListener?.("ended", handleEnded);

    return () => {
      track.removeEventListener?.("mute", handleMute);
      track.removeEventListener?.("unmute", handleUnmute);
      track.removeEventListener?.("ended", handleEnded);
    };
  }, [track]);

  // The camera's intent is the tile's `isVideoEnabled`; the track decides only
  // whether there is a picture to draw.
  const hasVideo = tileShowsVideo({
    hasTrack: track !== null && participant.stream !== null,
    trackMuted,
    trackLive,
    cameraOn: participant.isVideoEnabled,
  });

  // This phone's own tile says, on each change, what it draws and why: a camera
  // on with a live, enabled track and no picture is the tile's fault; no track
  // with the camera on is the track never reaching the store.
  const isLocal = participant.isLocal === true;
  const trackEnabled = track ? Boolean(track.enabled) : null;
  useEffect(() => {
    if (!isLocal) return;
    logger.info("call.tile.own_video", {
      has_track: track !== null,
      camera_on: participant.isVideoEnabled,
      track_enabled: trackEnabled,
      track_muted: trackMuted,
      shown: hasVideo,
    });
  }, [isLocal, track, participant.isVideoEnabled, trackEnabled, trackMuted, hasVideo]);

  // Speaking indicator animation - now applied to avatar wrapper. The worklet takes the
  // boolean alone: the whole participant carries its MediaStream, which the UI runtime
  // cannot copy ("Cannot copy value of type MediaStream", group call).
  const isSpeaking = participant.isSpeaking;
  const speakingStyle = useAnimatedStyle(() => ({
    borderWidth: withSpring(isSpeaking ? 3 : 0, {
      damping: 15,
      stiffness: 150,
    }),
    borderColor: "#34C759",
  }));

  return (
    <Animated.View
      entering={FadeIn.duration(300)}
      exiting={FadeOut.duration(200)}
      layout={Layout.springify()}
      style={[
        styles.tile,
        {
          width: size.width,
          height: size.height,
        },
        isFocused && styles.tileFocused,
      ]}
    >
      <TouchableOpacity
        style={styles.tileContent}
        onPress={onPress}
        activeOpacity={0.9}
        disabled={!onPress}
      >
        {hasVideo ? (
          <RTCView
            // A new track is a new view: the native view binds the stream's
            // video track when it mounts.
            key={track.id}
            streamURL={participant.stream!.toURL()}
            style={styles.videoView}
            objectFit="cover"
            mirror={participant.mirror ?? false}
            // iOS picture-in-picture (no-op on Android, whose PiP is native):
            // the same settings as the 1:1 remote view in CallScreen.
            iosPIP={
              participant.pip
                ? {
                    enabled: true,
                    startAutomatically: true,
                    stopAutomatically: true,
                    preferredSize: { width: 3, height: 4 },
                  }
                : undefined
            }
          />
        ) : participant.unnamed ? (
          <View style={styles.avatarContainer}>
            <IconSymbol name={UNNAMED_TILE_ICON} size={40} color="#FF9500" />
          </View>
        ) : (
          <View style={styles.avatarContainer}>
            <Animated.View style={[styles.avatarSpeakingWrapper, speakingStyle]}>
              <UserAvatar
                displayName={participant.displayName}
                avatarUrl={participant.avatarUrl}
                userId={participant.userId}
                size={80}
                encryptionKey={participant.encryptionKey}
                isUserAvatar={participant.isUserAvatar}
              />
            </Animated.View>
          </View>
        )}

        {/* Overlay with name and status */}
        <View style={styles.overlay}>
          {/* Name */}
          {showName && participant.unnamed && (
            <View style={styles.nameBadge}>
              <Text style={styles.status} numberOfLines={1}>
                {UNNAMED_TILE_TEXT}
              </Text>
            </View>
          )}
          {showName && !participant.unnamed && (
            <View style={styles.nameBadge}>
              <Text style={styles.name} numberOfLines={1}>
                {participant.isLocal ? "You" : participant.displayName}
              </Text>
              {participant.statusText !== undefined && (
                <Text style={styles.status} numberOfLines={1}>
                  {participant.statusText}
                </Text>
              )}
            </View>
          )}

          {/* Status icons */}
          {!participant.unnamed && (participant.isAudioMuted || !participant.isVideoEnabled) && (
            <View style={styles.statusIcons}>
              {participant.isAudioMuted && (
                <View style={styles.statusIcon}>
                  <IconSymbol name="mic.slash.fill" size={14} color="#FF3B30" />
                </View>
              )}
              {!participant.isVideoEnabled && (
                <View style={styles.statusIcon}>
                  <IconSymbol name="video.slash.fill" size={14} color="#FF9500" />
                </View>
              )}
            </View>
          )}
        </View>
      </TouchableOpacity>
    </Animated.View>
  );
}

// =============================================================================
// Video Grid Component
// =============================================================================

export function VideoGrid({
  participants,
  localParticipant,
  onParticipantPress,
  focusedPeerId,
  showNames = true,
  style,
  containerHeight,
  containerWidth,
}: VideoGridProps) {
  const { theme } = useTheme();

  // Combine local and remote participants
  const allParticipants = useMemo(() => {
    const combined = [...participants];
    if (localParticipant) {
      combined.unshift({ ...localParticipant, isLocal: true });
    }
    return combined;
  }, [participants, localParticipant]);

  // Calculate grid layout - use provided dimensions or defaults
  const layout = useMemo(() => {
    const width = containerWidth ?? SCREEN_WIDTH - 16;
    const height = containerHeight ?? SCREEN_HEIGHT - 200;
    return calculateGridLayout(allParticipants.length, width, height);
  }, [allParticipants.length, containerWidth, containerHeight]);

  // Handle participant press
  const handleParticipantPress = useCallback(
    (participant: VideoParticipant) => {
      onParticipantPress?.(participant);
    },
    [onParticipantPress],
  );

  // Render participant tiles
  const renderParticipants = () => {
    return allParticipants.map((participant, index) => {
      const row = Math.floor(index / layout.cols);
      const col = index % layout.cols;

      return (
        <ParticipantTile
          key={participant.peerId}
          participant={participant}
          size={{ width: layout.tileWidth, height: layout.tileHeight }}
          onPress={() => handleParticipantPress(participant)}
          isFocused={focusedPeerId === participant.peerId}
          showName={showNames}
        />
      );
    });
  };

  // When containerHeight is provided, don't use flex: 1
  const containerStyle = containerHeight
    ? [styles.containerFixed, { height: containerHeight }, style]
    : [styles.container, style];

  const gridStyle = containerHeight ? styles.gridFixed : styles.grid;

  if (allParticipants.length === 0) {
    return (
      <View style={[styles.container, styles.emptyContainer, style]}>
        <Text style={styles.emptyText}>Waiting for participants...</Text>
      </View>
    );
  }

  return (
    <View style={containerStyle}>
      <View style={gridStyle}>{renderParticipants()}</View>
    </View>
  );
}

// =============================================================================
// Styles
// =============================================================================

const styles = StyleSheet.create({
  container: {
    flex: 1,
    padding: 8,
  },
  containerFixed: {
    overflow: "hidden",
  },
  emptyContainer: {
    justifyContent: "center",
    alignItems: "center",
  },
  emptyText: {
    color: "rgba(255,255,255,0.6)",
    fontSize: 16,
  },
  grid: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    alignContent: "center",
    gap: TILE_GAP,
  },
  gridFixed: {
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    alignItems: "center",
    alignContent: "center",
    gap: TILE_GAP,
  },
  tile: {
    borderRadius: BORDER_RADIUS,
    overflow: "hidden",
    backgroundColor: "#1a1a2e",
  },
  tileFocused: {
    borderWidth: 2,
    borderColor: "#007AFF",
  },
  tileContent: {
    flex: 1,
  },
  videoView: {
    flex: 1,
  },
  avatarContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "#2a2a3e",
  },
  avatar: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: "rgba(255,255,255,0.2)",
    justifyContent: "center",
    alignItems: "center",
  },
  avatarSpeakingWrapper: {
    borderRadius: 44,
    overflow: "hidden",
  },
  avatarImage: {
    width: 80,
    height: 80,
    borderRadius: 40,
  },
  avatarText: {
    fontSize: 24,
    fontWeight: "600",
    color: "#FFFFFF",
  },
  overlay: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-end",
    paddingHorizontal: 6,
    paddingVertical: 6,
  },
  nameBadge: {
    backgroundColor: "rgba(0,0,0,0.5)",
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
  },
  name: {
    color: "#FFFFFF",
    fontSize: 12,
    fontWeight: "500",
  },
  status: {
    color: "rgba(255,255,255,0.75)",
    fontSize: 11,
  },
  statusIcons: {
    flexDirection: "row",
    gap: 4,
  },
  statusIcon: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: "rgba(0,0,0,0.5)",
    justifyContent: "center",
    alignItems: "center",
  },
});
