/**
 * ChatBackground — renders the artwork behind a conversation.
 *
 * ONE ELEMENT STRUCTURE, ALWAYS. The outer <View> and the position of
 * `children` inside it never change; only the background layer swaps.
 *
 * This is load-bearing, not tidiness. An earlier version returned three
 * structurally different trees — a plain <View> while resolving, an
 * <ImageBackground> for the default, a <View> for a chosen design. React
 * reconciles by element type at a given position, so switching branches
 * UNMOUNTED AND REMOUNTED THE ENTIRE CHAT: every message row, every
 * AttachmentBubble, every video player. DMs hit it on every open because their
 * background comes from an async per-user row, so the tree always flipped from
 * the loading branch to a real one; groups read theirs synchronously from the
 * conversation prop and usually never switched. That is why "entering a DM
 * reloads everything" and a group did not.
 *
 * Every design is a frozen WebP loaded through expo-image (memory + disk
 * cached, fast decode) with contentFit="cover". No runtime SVG, so nothing here
 * can flicker, collide, or differ by platform.
 *
 * A CHANGE NEVER SHOWS THE BARE BASE. expo-image clears its view when its
 * source changes and paints the new one only once decoded, so swapping the
 * one layer in place left the screen's neutral base showing for that gap — the
 * chat "went dark" every time an admin changed the background. The background
 * on screen therefore stays underneath until the new one reports it is
 * displayed (`onDisplay`), and only then is dropped.
 *
 * THE SCRIM applies only over the default photo. ChatScreen's container used to
 * paint rgba(0,0,0,0.90) over the background to tame the busy bg-1.png; the
 * generated designs carry their own dark base, so that scrim would double-darken
 * them to black. Keeping it attached to the default preserves the old look.
 */

import React, { useCallback, useState } from "react";
import { StyleSheet, View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import { Image } from "expo-image";

import { useResolvedBackground } from "@/presentation/hooks/useChatBackground";
import { findBackground } from "./catalog";

// Exported so the picker can preview the default exactly as the chat paints it.
export const DEFAULT_SOURCE = require("../../../../assets/images/bg-1.png");

/** Matches the scrim ChatScreen's container used to apply. */
export const DEFAULT_SCRIM = "rgba(0, 0, 0, 0.90)";

/**
 * Neutral ground. Painted on the outer view so the screen is never bare while
 * the background is still resolving — no branch needed to show it.
 */
const RESOLVING_BASE = "#050507";

interface ChatBackgroundProps {
  conversationId: string | undefined;
  conversationType: "DIRECT" | "GROUP" | "CHANNEL" | undefined;
  /** The shared value the screen already read for groups/rooms. */
  groupBackgroundId?: string | null;
  userId: string | null | undefined;
  style?: StyleProp<ViewStyle>;
  children: React.ReactNode;
}

export function ChatBackground({
  conversationId,
  conversationType,
  groupBackgroundId,
  userId,
  style,
  children,
}: ChatBackgroundProps) {
  // Resolved HERE, not by the screen. A DM's background arrives asynchronously;
  // when that state lived in ChatScreen, every resolve re-rendered the screen
  // and rebuilt the whole message tree. Owned here, the resolve re-renders only
  // this component — `children` are the same element objects the screen already
  // created, so React skips the entire chat subtree.
  const { backgroundId, loading } = useResolvedBackground({
    conversationId,
    conversationType,
    groupBackgroundId,
    userId,
  });
  // The background last seen painted. While it differs from the one asked
  // for, it is drawn underneath, covering the gap until the new one displays.
  const [displayedId, setDisplayedId] = useState<string | null | undefined>(undefined);
  const onDisplayed = useCallback((id: string | null) => setDisplayedId(id), []);
  const previous = !loading && displayedId !== undefined && displayedId !== backgroundId;

  return (
    <View style={[style, { backgroundColor: RESOLVING_BASE }]}>
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        {previous ? <BackgroundLayer backgroundId={displayedId} /> : null}
        {/* Keyed by its background: one image per id, so the display it reports
            is that id's and never a later one's. */}
        {loading ? null : (
          <BackgroundLayer
            key={backgroundId ?? "default"}
            backgroundId={backgroundId}
            onDisplay={onDisplayed}
          />
        )}
      </View>
      {children}
    </View>
  );
}

/** One background, painted to fill: a design, or the default photo under its scrim. */
function BackgroundLayer({
  backgroundId,
  onDisplay,
}: {
  backgroundId: string | null;
  onDisplay?: (id: string | null) => void;
}) {
  const design = findBackground(backgroundId);
  const displayed = onDisplay ? () => onDisplay(backgroundId) : undefined;
  if (design) {
    return (
      <Image
        source={design.asset}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        cachePolicy="memory-disk"
        onDisplay={displayed}
      />
    );
  }
  return (
    <View style={StyleSheet.absoluteFill}>
      <Image
        source={DEFAULT_SOURCE}
        style={StyleSheet.absoluteFill}
        contentFit="cover"
        cachePolicy="memory-disk"
        onDisplay={displayed}
      />
      <View style={[StyleSheet.absoluteFill, { backgroundColor: DEFAULT_SCRIM }]} />
    </View>
  );
}
