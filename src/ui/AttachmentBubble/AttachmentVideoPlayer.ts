/**
 * The video player of a chat attachment, mounted only for videos.
 *
 * `useVideoPlayer` lived in AttachmentBubble itself, and hooks cannot be
 * conditional — so every bubble built a native player, including every image.
 * A chat of photos created a player per photo and then, on each render, ran the
 * play/pause effect against a player with no source. That is what filled device
 * logs with "Video player callback" and "Pausing video" on IMAGE attachments,
 * and it was charged to the JS thread the chat needs for everything else.
 * Owning the player in a component that only videos render is the structural
 * fix — not a guard inside the effect, which would still create the player.
 *
 * ONE PLAYER PER FILE, LIVING AS LONG AS ITS VIEW (Pixel 10:
 * "Cannot set prop 'player' on view 'class expo.modules.video.SurfaceVideoView'"
 * on opening a received video). The decrypted copy arrives asynchronously
 * (`usePlainMedia`: null while it opens), and the player used to be built from
 * whatever was there: first a player with NO source, handed to the VideoView,
 * then — when the copy arrived — `useVideoPlayer`'s source change, which
 * releases the old player DURING RENDER (`useReleasingSharedObject`'s memo)
 * while the committed native view still holds it. Any prop the view re-applies
 * before the new commit lands names a released shared object, and the native
 * prop setter refuses it. Now:
 *   - no player and no VideoView exist until the decrypted file does;
 *   - the player lives in `PlayableVideo`, keyed by the file, so a new file is
 *     a new mount: its dependencies never change, the render never releases
 *     anything, and the player is released by the unmount's effect cleanup —
 *     after the commit has removed the view that held it.
 *
 * Written with `createElement`, not JSX, so the logic suite (which has no JSX
 * transform) renders it: tests/specs/attachment-video-player-lifecycle.test.ts.
 */

import { useVideoPlayer, VideoView } from "expo-video";
import React from "react";
import { View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";

import { usePlainMedia } from "@/presentation/hooks/usePlainMedia";

interface VideoProps {
  playing: boolean;
  style: StyleProp<ViewStyle>;
}

export function AttachmentVideoPlayer({
  source,
  playing,
  style,
  allowsFullscreen = true,
}: VideoProps & { source: string; allowsFullscreen?: boolean }) {
  // `source` is the media path (an envelope at rest): the player
  // gets the decrypted copy that exists while this component is mounted.
  const playable = usePlainMedia(source);
  // Opening (or refused, which the hook logs by name): the space the player will
  // take, and no player.
  if (!playable) return React.createElement(View, { style });
  return React.createElement(PlayableVideo, {
    key: playable,
    uri: playable,
    playing,
    style,
    allowsFullscreen,
  });
}

/** A player for exactly one file: `uri` never changes for a mounted instance (it is the key). */
function PlayableVideo({
  uri,
  playing,
  style,
  allowsFullscreen,
}: VideoProps & { uri: string; allowsFullscreen: boolean }) {
  // Started in the player's setup, before the VideoView is handed it (Pixel 10: the native controls stayed over a playing video until
  // a tap). Android's media3 PlayerView, on `setPlayer`, shows its controls with
  // NO timeout when the player is not set to play (`shouldShowControllerIndefinitely`:
  // `getPlayWhenReady()` false), and it gives them a timeout again only if they
  // are already fully visible when play begins (`maybeShowController`). A play
  // sent from the effect below reaches the main thread inside the controls'
  // 250 ms show animation, so they are never fully visible at that moment and
  // keep their infinite timeout. Played here, the call is queued on the main
  // thread before the commit that mounts the view, so the view is handed a
  // player already set to play and shows no controls until a tap, which then
  // hides them after the usual timeout. The effect still drives every later change.
  const player = useVideoPlayer(uri, created => {
    if (playing) created.play();
  });

  React.useEffect(() => {
    if (playing) player.play();
    else player.pause();
  }, [player, playing]);

  return React.createElement(VideoView, {
    player,
    style,
    // `fullscreenOptions`, not the older `allowsFullscreen` boolean, which
    // expo-video deprecates and warns about on every mount.
    fullscreenOptions: { enable: allowsFullscreen },
    allowsPictureInPicture: true,
    nativeControls: true,
  });
}
