/**
 * A mesh call's people on the call screen. With
 * one other person left in the call it looks like a 1:1 call: that person fills
 * the screen and this phone's own picture is the call screen's small window
 * (the 1×2 grid drew two tall strips on a phone). With two or
 * three others it is the 2×2 grid of `VideoGrid`, this phone's own tile first —
 * each with its video or its avatar when the camera is off, the
 * mute badge, the speaking ring, and what its pair is doing ("Connecting…",
 * "Reconnecting…", "Ringing…", "Didn't answer").
 *
 * Reads the store's snapshot (`meshTiles`, `remoteStreams`,
 * `speakingParticipants`); renders, no I/O.
 */

import React, { useMemo, useRef } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import type { MediaStream } from "react-native-webrtc";
import type { RTCView } from "react-native-webrtc";
import { VideoGrid, type VideoParticipant } from "./VideoGrid";
import { RemoteFullScreen, type RemoteFullScreenProps } from "./RemoteFullScreen";
import { useCallStore, type CallStore } from "../state/callStore";
import { ownTileAvatar, type MeshTile } from "../mesh/meshParticipants";
import { useProfile } from "@/presentation/hooks/useProfile";
import { meshLayout } from "../mesh/meshLayout";
import type { MeshTileStatus } from "../types/CallTypes";
import { UNNAMED_TILE_TEXT } from "../mesh/unnamedTile";
import { ADDING_TEXT } from "../mesh/addingLine";

/** What a tile says under the name; nothing for a pair that is up. */
export const MESH_STATUS_TEXT: Record<MeshTileStatus, string | null> = {
  adding: ADDING_TEXT,
  ringing: "Ringing…",
  no_answer: "Didn't answer",
  declined: "Declined",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  connected: null,
  unnamed: UNNAMED_TILE_TEXT,
};

/**
 * The one other person of a mesh call of two, as the 1:1 call draws its peer
 * (RemoteFullScreen): their stream, their camera, their name and avatar, and
 * what their pair is doing in place of "Camera Off" while it is not up.
 */
export function meshOneToOneRemote(
  tile: MeshTile,
  stream: MediaStream | undefined,
): Omit<RemoteFullScreenProps, "rtcRef"> {
  if (tile.status === "unnamed") {
    // Nobody named, nothing drawn of them: the alert and the line alone.
    return { stream: null, videoOn: false, displayName: "", unnamed: true };
  }
  return {
    stream: stream ?? null,
    videoOn: tile.isVideoEnabled,
    displayName: tile.displayName ?? "Friend",
    avatarUrl: tile.avatarUrl,
    userId: tile.userId,
    encryptionKey: tile.avatarEncryptionKey,
    isUserAvatar: tile.isUserAvatar,
    subtext: MESH_STATUS_TEXT[tile.status] ?? undefined,
  };
}

/** One tile from the snapshot, its stream and whether it speaks. */
export function meshVideoParticipant(
  tile: MeshTile,
  stream: MediaStream | undefined,
  speaking: boolean,
): VideoParticipant {
  if (tile.status === "unnamed") {
    return {
      peerId: tile.userId,
      userId: tile.userId,
      displayName: "",
      stream: null,
      isAudioMuted: false,
      isVideoEnabled: false,
      isSpeaking: false,
      unnamed: true,
    };
  }
  return {
    peerId: tile.userId,
    userId: tile.userId,
    displayName: tile.displayName ?? "Friend",
    avatarUrl: tile.avatarUrl,
    encryptionKey: tile.avatarEncryptionKey,
    isUserAvatar: tile.isUserAvatar,
    stream: stream ?? null,
    isAudioMuted: tile.isAudioMuted,
    isVideoEnabled: tile.isVideoEnabled,
    isSpeaking: speaking,
    statusText: MESH_STATUS_TEXT[tile.status] ?? undefined,
  };
}

interface MeshCallViewProps {
  userId: string;
  localStream: MediaStream | null;
  isAudioMuted: boolean;
  isVideoEnabled: boolean;
  isFrontCamera: boolean;
  /**
   * Where the grid sits (meshGridFrame, from the call screen's measures), or
   * null until the call screen has measured its header: nothing is drawn at a
   * guessed place to jump a frame later.
   */
  gridFrame: { top: number; height: number } | null;
  /** The call screen's remote view ref: it stops iOS picture-in-picture at unmount. */
  remoteRtcRef: React.Ref<React.ComponentRef<typeof RTCView>>;
  /** A tap on a tile, own or another's (the host's "Remove from call" is offered from it). */
  onTilePress?: (tile: VideoParticipant) => void;
  /**
   * A tap anywhere else on the people's area: the screen's own tap. The call screen's
   * layer above lets touches through over this view, so the tiles get their taps.
   */
  onScreenTap?: () => void;
  /** iOS picture-in-picture may run (not while Screenshot Block protects the call). */
  pipAllowed: boolean;
}

export function MeshCallView({
  userId,
  localStream,
  isAudioMuted,
  isVideoEnabled,
  isFrontCamera,
  gridFrame,
  remoteRtcRef,
  onTilePress,
  onScreenTap,
  pipAllowed,
}: MeshCallViewProps) {
  const { width } = useWindowDimensions();
  const tiles = useCallStore((s: CallStore) => s.meshTiles);
  const streams = useCallStore((s: CallStore) => s.remoteStreams);
  const speaking = useCallStore((s: CallStore) => s.speakingParticipants);
  // Read so this view draws again when a camera joins the same local stream
  // later (a call answered in the background): the own tile then finds the
  // track (VideoGrid keys its picture on the track, not the stream).
  useCallStore((s: CallStore) => s.localVideoTrackId);
  // This account's own row, read from the local db and kept fresh on its change.
  const { profile: own } = useProfile({ userId });

  // The picture-in-picture follows whoever spoke last.
  const lastSpeaker = useRef<string | null>(null);
  const participants = useMemo(() => {
    const now = tiles.find(t => speaking.get(t.userId));
    if (now) lastSpeaker.current = now.userId;
    const pipId =
      lastSpeaker.current && tiles.some(t => t.userId === lastSpeaker.current)
        ? lastSpeaker.current
        : (tiles.find(t => streams.has(t.userId))?.userId ?? null);
    return tiles.map(t => ({
      ...meshVideoParticipant(
        t,
        streams.get(t.userId) as MediaStream | undefined,
        speaking.get(t.userId) ?? false,
      ),
      pip: pipAllowed && t.userId === pipId,
    }));
  }, [tiles, streams, speaking, pipAllowed]);
  const self: VideoParticipant = {
    peerId: userId,
    userId,
    displayName: "You",
    ...ownTileAvatar(own),
    stream: localStream,
    isAudioMuted,
    isVideoEnabled,
    isSpeaking: false,
    isLocal: true,
    mirror: isFrontCamera,
  };

  // One other person: drawn by the very view a 1:1 call draws its peer with —
  // full-bleed, no tile, no corners — and this phone is the call screen's own
  // small window (CallScreen renders it for this layout). A grid tile of one was seen here on a phone.
  const [only] = tiles;
  if (meshLayout(tiles.length) === "one-to-one") {
    if (!only) return null;
    return (
      <Pressable style={StyleSheet.absoluteFill} onPress={onScreenTap} testID="mesh-screen-tap">
        <RemoteFullScreen
          {...meshOneToOneRemote(only, streams.get(only.userId) as MediaStream | undefined)}
          pipAllowed={pipAllowed}
          rtcRef={remoteRtcRef}
        />
      </Pressable>
    );
  }
  const screenTap = (
    <Pressable style={StyleSheet.absoluteFill} onPress={onScreenTap} testID="mesh-screen-tap" />
  );
  if (!gridFrame) return screenTap;
  // The tiles are sized from the frame itself, not from the window: the grid
  // ends where the frame ends, above the controls or the gesture bar.
  // The gaps between tiles let the tap through to the screen's tap beneath.
  return (
    <>
      {screenTap}
      <View
        style={[styles.grid, { top: gridFrame.top, height: gridFrame.height }]}
        pointerEvents="box-none"
        testID="mesh-grid"
      >
        <VideoGrid
          participants={participants}
          localParticipant={self}
          onParticipantPress={onTilePress}
          containerHeight={gridFrame.height}
          containerWidth={width - 2 * GRID_SIDE}
        />
      </View>
    </>
  );
}

/** The grid's side margin. */
const GRID_SIDE = 8;

const styles = StyleSheet.create({
  grid: {
    position: "absolute",
    left: GRID_SIDE,
    right: GRID_SIDE,
  },
});
