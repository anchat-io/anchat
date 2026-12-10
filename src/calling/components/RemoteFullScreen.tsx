/**
 * The other person, filling the call screen: their video full-bleed while
 * their camera is on, their avatar and name otherwise. The ONE view a call
 * with one other person draws, a 1:1 call and a mesh call of two alike (two
 * people in a mesh call look exactly like a 1:1 call; the mesh used to draw
 * them as a rounded grid tile, smaller).
 *
 * Renders, no I/O. The caller decides the facts (whose stream, camera on).
 */

import React, { useEffect, useState } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
import { RTCView, type MediaStream } from "react-native-webrtc";
import { hasVideoTrack } from "@/calling/media/tileVideo";
import { UNNAMED_TILE_ICON, UNNAMED_TILE_TEXT } from "@/calling/mesh/unnamedTile";
import { IconSymbol } from "@/ui/IconSymbol";
import { remotePipOptions } from "@/calling/media/pipAvatar";
import { UserAvatar } from "@/ui";
import { userAvatarFileOf, type AvatarOwner } from "@/ui/UserAvatar/avatarFile";
import { usePlainMedia } from "@/presentation/hooks/usePlainMedia";
import { logger } from "@/infrastructure/logger";

export interface RemoteFullScreenProps {
  stream: MediaStream | null;
  /** The other person's camera is on (the call's own signal, never the local camera). */
  videoOn: boolean;
  displayName: string;
  avatarUrl?: string | null;
  userId?: string;
  encryptionKey?: string | null;
  isUserAvatar?: boolean;
  /** Said under the name when the video is not shown; "Camera Off" when unset. */
  subtext?: string;
  /**
   * A person this phone shows nobody on (`unnamed` tile): no name, no picture — the
   * alert and "Not connected to you".
   */
  unnamed?: boolean;
  /** iOS picture-in-picture may run (not while Screenshot Block protects the call). Default yes. */
  pipAllowed?: boolean;
  /** The remote view, for the call screen to stop iOS picture-in-picture at unmount. */
  rtcRef?: React.Ref<React.ComponentRef<typeof RTCView>>;
}

/**
 * The decrypted file of the person's avatar picture for the iOS PiP window's
 * placeholder, held while this view is mounted (usePlainMedia), or null: no
 * picture (the window draws the initials), not on the device yet (it is handed
 * when it arrives), or not iOS (the Android window is CallManager's PipAvatar).
 */
function usePipPicture(owner: AvatarOwner | null): string | null {
  const [sealed, setSealed] = useState<{ for: string; file: string | null } | null>(null);
  const ownerKey = owner
    ? `${owner.userId}|${owner.avatarUrl ?? ""}|${owner.encryptionKey ?? ""}|${owner.isUserAvatar ? 1 : 0}`
    : null;
  useEffect(() => {
    if (!owner || ownerKey === null) return;
    let cancelled = false;
    userAvatarFileOf(owner).then(
      file => {
        if (!cancelled) setSealed({ for: ownerKey, file });
      },
      err => logger.warn("call.pip_picture_failed", { error: String(err) }),
    );
    return () => {
      cancelled = true;
    };
    // `ownerKey` names everything of `owner` the lookup reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ownerKey]);
  return usePlainMedia(sealed && sealed.for === ownerKey ? sealed.file : null);
}

export function RemoteFullScreen({
  stream,
  videoOn,
  displayName,
  avatarUrl,
  userId,
  encryptionKey,
  isUserAvatar,
  subtext,
  unnamed,
  pipAllowed = true,
  rtcRef,
}: RemoteFullScreenProps) {
  const picture = usePipPicture(
    Platform.OS === "ios" && userId ? { userId, avatarUrl, encryptionKey, isUserAvatar } : null,
  );
  // A picture needs a video track as well as the peer's word: a build that says
  // `video: true` before its camera exists draws the avatar here, never black.
  const showsVideo = videoOn && stream !== null && hasVideoTrack(stream);

  // Key on the remote video track identity: the native RTCView binds a
  // stream's video track once at streamURL-set time — a track arriving
  // later via renegotiation (peer's audio→video upgrade) needs a re-mount.
  // A camera turned off keeps its track, so the view (and the iOS PiP window
  // it owns) stays mounted across it.
  const trackId =
    (stream as { getVideoTracks?: () => Array<{ id?: string }> } | null)?.getVideoTracks?.()?.[0]
      ?.id ?? "none";

  return (
    <View style={styles.video}>
      <RTCView
        ref={rtcRef}
        key={`remote-video-${trackId}`}
        // No stream while the camera is off: the view then has no video track,
        // and the iOS PiP window draws its placeholder (the person's picture or
        // initials) instead of the last frame, frozen.
        streamURL={showsVideo ? (stream as unknown as { toURL(): string }).toURL() : undefined}
        style={styles.video}
        objectFit="cover"
        // iOS Picture-in-Picture (native AVPictureInPictureController via
        // react-native-webrtc). Bound to the REMOTE track only — the local
        // camera stops in background, so the PiP window already shows the PEER.
        // Auto enters on background, exits on foreground; requires the "audio"
        // UIBackgroundMode (already declared) + iOS 15+. preferredSize 3:4 mirrors
        // the Android portrait-person window. No-op on Android. The call screen's
        // unmount effect calls stopIOSPIP (rtcRef) so the window closes when the
        // peer ends.
        // No PiP while Screenshot Block protects the call: the system draws that window,
        // outside the protected one. Undefined drops the view's PiP controller.
        iosPIP={pipAllowed ? remotePipOptions(displayName, picture) : undefined}
      />
      {!showsVideo && unnamed && (
        <View style={styles.avatarContainer}>
          <IconSymbol name={UNNAMED_TILE_ICON} size={56} color="#FF9500" />
          <Text style={styles.cameraOffSubtext}>{UNNAMED_TILE_TEXT}</Text>
        </View>
      )}
      {!showsVideo && !unnamed && (
        <View style={styles.avatarContainer}>
          <UserAvatar
            displayName={displayName}
            avatarUrl={avatarUrl ?? undefined}
            userId={userId}
            size="xlarge"
            encryptionKey={encryptionKey ?? undefined}
            isUserAvatar={isUserAvatar}
          />
          <Text style={styles.cameraOffText} numberOfLines={1} ellipsizeMode="tail">
            {displayName}
          </Text>
          <Text style={styles.cameraOffSubtext}>{subtext ?? "Camera Off"}</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  video: {
    ...StyleSheet.absoluteFill,
  },
  avatarContainer: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "#1a1a2e",
    justifyContent: "center",
    alignItems: "center",
  },
  cameraOffText: {
    fontSize: 24,
    fontWeight: "600",
    color: "#FFFFFF",
    marginTop: 8,
    maxWidth: "85%",
    paddingHorizontal: 16,
    textAlign: "center",
  },
  cameraOffSubtext: {
    fontSize: 14,
    color: "rgba(255,255,255,0.6)",
    marginTop: 4,
  },
});
