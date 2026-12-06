import React, { useEffect, useRef } from "react";
import { Text, View } from "react-native";
import { usePlainMediaState } from "@/presentation/hooks/usePlainMedia";
import { AttachmentVideoPlayer } from "@/ui/AttachmentBubble/AttachmentVideoPlayer";
import { IconSymbol } from "@/ui/IconSymbol";
import { Spinner, useDelayedFlag } from "@/ui/motion";
import { createViewerStyles, viewerColors } from "./MediaViewer.styles";

/** What a video page says while the phone is locked: its key opens after the unlock. */
export const VIDEO_LOCKED_LINE = "Unlock your phone to play this video";

/**
 * One video page: the attachment's player (`AttachmentVideoPlayer`), playing only
 * while it is the page on screen of an open viewer. No zoom and no pan: those are
 * an image's. A tap on the player is the player's own (its native controls).
 *
 * The player sits BETWEEN the viewer's header and footer (`insetTop`,
 * `insetBottom`: their measured heights), never under them, so its scrubber and
 * controls are reachable; the viewer keeps its chrome shown on a video page.
 *
 * The page opens the decrypted copy itself (`usePlainMediaState`) so
 * each state is drawn as itself: opening (the one spinner, after 300 ms); locked
 * (the media key opens after the unlock: said, and opened again at the unlock
 * by the hook); refused (handed to `onError`, the image page's path: the viewer
 * closes and the caller may drop its copy); ready (the player, handed the copy,
 * which it passes through as it is not a media path).
 */
export function MediaViewerVideoPage({
  uri,
  width,
  style,
  playing,
  insetTop,
  insetBottom,
  onError,
}: {
  uri: string;
  width: number;
  style: ReturnType<typeof createViewerStyles>;
  playing: boolean;
  insetTop: number;
  insetBottom: number;
  onError: () => void;
}) {
  const state = usePlainMediaState(uri || null);
  const waitShown = useDelayedFlag(state.kind === "loading" || state.kind === "none");

  // A refusal is handed on once per file, as an image page's `onError` is.
  const reported = useRef<string | null>(null);
  useEffect(() => {
    if (state.kind !== "failed" || reported.current === uri) return;
    reported.current = uri;
    onError();
  }, [state.kind, uri, onError]);

  const frame = {
    width,
    height: "100%" as const,
    paddingTop: insetTop,
    paddingBottom: insetBottom,
  };

  if (state.kind === "ready") {
    return (
      <View style={frame}>
        <AttachmentVideoPlayer source={state.uri} playing={playing} style={style.fullImage} />
      </View>
    );
  }
  if (state.kind === "locked") {
    return (
      <View style={[frame, style.pagePlaceholder]}>
        <IconSymbol name="lock.fill" size={28} color={viewerColors.white} />
        <Text style={[style.footerActionText, { marginTop: 10 }]}>{VIDEO_LOCKED_LINE}</Text>
      </View>
    );
  }
  // Opening, or refused (the viewer is closing).
  return (
    <View style={[frame, style.pagePlaceholder]}>
      {waitShown && state.kind !== "failed" ? <Spinner tone="onPrimary" /> : null}
    </View>
  );
}
