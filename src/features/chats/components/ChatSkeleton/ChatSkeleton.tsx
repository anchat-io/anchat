/**
 * ChatSkeleton — a loading placeholder for the chat message list.
 *
 * Shown while a COLD (uncached) conversation window is still loading/decrypting,
 * so the screen is never blank while the user waits. A re-opened/cached chat
 * paints its real messages synchronously from the warm window cache and never
 * hits this state, so there's no flash on the common path — this only appears on
 * a genuinely-cold open (first time, or after the cache was dropped) or a room
 * switch.
 *
 * Purely presentational: fills the whole message area with muted placeholder
 * rows (incoming = small avatar circle + bubble on the left, outgoing = bubble on
 * the right), varying widths, gently pulsing (reanimated) so it reads as loading.
 *
 * ONE animated view, whatever the rows: the pulse drives the opacity of the container the plain
 * rows are drawn in, and it is cancelled when the skeleton goes. A pulse per row mounted a score of
 * animated views at every cold open, each a source of native work on every frame.
 */

import React, { useEffect } from "react";
import { View, StyleSheet, Platform } from "react-native";
import { MESSAGE_LIST_BOTTOM_PADDING } from "../floatingButtonsLayout";
import Animated, {
  cancelAnimation,
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withTiming,
  Easing,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";

// Mid-grey placeholder tone: deliberately BETWEEN surface (#1A1A1A, too faint) and
// border (#333, too strong) so the skeleton reads clearly without shouting. The
// app is dark-only; revisit if a light theme lands.
const BUBBLE_COLOR = "#242424";

// Enough rows to fill any screen (overflows + clips on shorter devices — that's
// fine, it reads as a full chat). side: in = incoming/left, out = own/right.
// width: fraction of the row; height fakes 1–3 lines. Some consecutive same-side
// rows to mimic real message grouping.
const ROWS: { side: "in" | "out"; width: number; height: number }[] = [
  { side: "in", width: 0.5, height: 40 },
  { side: "in", width: 0.66, height: 58 },
  { side: "out", width: 0.42, height: 38 },
  { side: "out", width: 0.58, height: 52 },
  { side: "in", width: 0.34, height: 38 },
  { side: "in", width: 0.62, height: 46 },
  { side: "out", width: 0.5, height: 40 },
  { side: "in", width: 0.7, height: 62 },
  { side: "out", width: 0.44, height: 38 },
  { side: "out", width: 0.6, height: 50 },
  { side: "in", width: 0.48, height: 40 },
  { side: "in", width: 0.56, height: 46 },
  { side: "out", width: 0.52, height: 42 },
  { side: "in", width: 0.4, height: 38 },
];

export function ChatSkeleton() {
  const insets = useSafeAreaInsets();
  const pulse = useSharedValue(0);

  useEffect(() => {
    pulse.value = withRepeat(
      withTiming(1, { duration: 1100, easing: Easing.inOut(Easing.ease) }),
      -1,
      true,
    );
    // MUTATION: never cancelled — the pulse runs on past the skeleton.
    return () => cancelAnimation(pulse);
  }, [pulse]);

  const animatedStyle = useAnimatedStyle(() => ({
    // Near-full opacity so the mid-grey tone shows as-is (WYSIWYG); the small 0.8
    // ↔ 1.0 range is a gentle breathing pulse, not a fade in/out.
    opacity: 0.8 + pulse.value * 0.2,
  }));

  return (
    <Animated.View
      style={[
        styles.container,
        {
          // Sit between the floating header and the composer, so the skeleton
          // reads like the real list rather than sliding under them. The two
          // ends are NOT symmetrical any more and that is the point:
          //
          //   TOP    — the header IS still absolute, so the inset plus its
          //            height has to be reserved by hand.
          //   BOTTOM — the composer is NOT. It occupies its own
          //            space, so the only distance left to express is the same
          //            one the real list uses, and it is already a constant.
          //
          // This used to be `insets.bottom + 88`: the shape of formula once
          // deleted from the list, left behind here. Because this view lives
          // inside messagesContainer, whose box overhangs COMPOSER_OVERLAP past
          // the composer's top, that number put the bottom rows ~380px too low —
          // invisible in practice only because a cached conversation paints real
          // messages synchronously and never reaches this state.
          paddingTop: insets.top + (Platform.OS === "android" ? 68 : 78),
          paddingBottom: MESSAGE_LIST_BOTTOM_PADDING,
        },
        animatedStyle,
      ]}
      pointerEvents="none"
    >
      {ROWS.map((r, i) => {
        const isIn = r.side === "in";
        // One avatar per CONSECUTIVE run of same-sender (incoming) messages, on the
        // FIRST (top) bubble of the run; the rest of the run are indented by the
        // avatar column so they line up under it — just like a real chat.
        const isGroupStart = isIn && (i === 0 || ROWS[i - 1].side !== "in");
        return (
          <View key={i} style={[styles.row, { justifyContent: isIn ? "flex-start" : "flex-end" }]}>
            {isIn &&
              (isGroupStart ? (
                <View style={[styles.avatar, { backgroundColor: BUBBLE_COLOR }]} />
              ) : (
                <View style={styles.avatarSpacer} />
              ))}
            <View
              style={[
                styles.bubble,
                {
                  width: `${Math.round(r.width * 100)}%`,
                  height: r.height,
                  backgroundColor: BUBBLE_COLOR,
                },
              ]}
            />
          </View>
        );
      })}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingHorizontal: 12,
    overflow: "hidden",
    // Anchor the rows to the BOTTOM so the last placeholder bubble sits just above
    // the composer (never under it), exactly like the real list. With enough rows
    // they fill upward and overflow under the floating header (which covers it);
    // on a very tall screen any gap lands at the top, hidden behind the header.
    justifyContent: "flex-end",
  },
  row: {
    flexDirection: "row",
    // Top-align so the avatar sits at the TOP-left of its bubble (not the bottom).
    alignItems: "flex-start",
    marginBottom: 18,
  },
  avatar: {
    width: 32,
    height: 32,
    borderRadius: 16,
    marginRight: 8,
  },
  // Empty column that keeps continuation bubbles aligned under the group's avatar.
  avatarSpacer: {
    width: 40, // avatar 32 + marginRight 8
  },
  bubble: {
    borderRadius: 18,
  },
});
