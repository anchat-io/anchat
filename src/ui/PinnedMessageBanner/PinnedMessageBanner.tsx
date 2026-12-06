/**
 * PinnedMessageBanner — the compact pinned-message bar shown below the chat
 * header (and room tabs) and above the message list.
 *
 * Shows ONE pin: sender + a one-line preview, with a pin glyph and, when there
 * is more than one, a segmented bar down the left and "#3" in the title — both
 * saying which of them is being named. Tapping steps BACK through them, wrapping
 * at the end. An Unpin control is shown to users allowed to manage pins.
 *
 * ── THE BAR AND THE NUMBER ANSWER DIFFERENT QUESTIONS ───────────────────────
 *
 * The bar is the glanceable one: how far through the pins am I, and is there
 * more above or below. It reads without arithmetic and it does not care how
 * many pins there are.
 *
 * The number is the precise one, and it is worth knowing what it does NOT
 * promise. Pins are ordered by the position of the pinned MESSAGE, so pinning
 * an old one inserts it in the middle and every number after it moves. #3 means
 * "third from the start of this conversation", which is a fact about right now
 * — not a name the pin keeps.
 *
 * ── THE LAST PIN HAS NO NUMBER ──────────────────────────────────────────────
 *
 * It is the one the conversation rests at, and it is where the banner sits
 * whenever the reader is anywhere near the newest messages — which is most of
 * the time. A number there would be the one the reader saw most and learnt
 * least from, and it is also the one that moves every time anything is pinned.
 * The bar still shows the position, so nothing is lost by leaving it off.
 *
 * ── WHY THE TAP MOVES OFF THE PIN BEING NAMED ───────────────────────────────
 *
 * It used to jump to the pin being shown and then advance a local index. Once
 * the index follows the reader's scroll that becomes a fight: the jump scrolls
 * to pin N, the scroll report says N, and the advance to N+1 is overwritten
 * before the next tap — so every tap went to the same pin and the number never
 * moved.
 *
 * Moving to a DIFFERENT pin removes the conflict. The tap moves the reader, the
 * scroll report confirms the same pin, and repeated taps walk the list. The
 * index is also set optimistically so the label changes on touch rather than
 * waiting for the list to settle.
 *
 * The direction is BACKWARDS, towards older pins. Pins are ordered oldest
 * first, and the banner names the one nearest what is on screen — which, coming
 * into a conversation, is the newest. Walking forwards from there has nowhere
 * to go; walking back is how you read what was pinned before.
 *
 * ── WHICH PIN IS SHOWN ──────────────────────────────────────────────────────
 *
 * The index is the CALLER's. It used to be local state advanced
 * only by taps, so the banner could name one pin while the reader was looking
 * at a completely different part of the conversation. The caller drives it from
 * the reader's scroll position, which is the only place that knows both.
 *
 * Pins arrive oldest-message-first, so 1 is the earliest pinned message in the
 * chat and stays 1 when someone pins something new — a number a person can
 * refer to tomorrow.
 *
 * Surface matches the ChatHeader's per-device material exactly: iOS 26+ liquid
 * glass (GlassView), older iOS blur (BlurView), Android solid dark — so the
 * banner reads as part of the same floating header stack on every device.
 */

import React from "react";
import { View, Text, Pressable, StyleSheet, Platform } from "react-native";
import { GlassView, isLiquidGlassAvailable } from "expo-glass-effect";
import { BlurView } from "expo-blur";
import { IconSymbol } from "@/ui/IconSymbol";
import { PrivacyShield } from "@/features/touchReveal";
import { useTheme } from "@/ui/theme";
import type { PinnedMessageView } from "@/presentation/hooks/usePinnedMessages";
import { segmentWindow } from "./segmentWindow";

interface PinnedMessageBannerProps {
  pins: PinnedMessageView[];
  /** Which pin to show. Clamped here, so an out-of-date value cannot crash. */
  activeIndex: number;
  /**
   * Optimistic update on tap, by MESSAGE ID — the scroll report confirms it.
   *
   * An id rather than an index because pins renumber: pinning an old message
   * inserts one in the middle, and an index handed over now would mean a
   * different pin by the time it is read.
   */
  onAdvance: (nextMessageId: string) => void;
  canManage: boolean;
  onJump: (messageId: string) => void;
  onUnpin: (messageId: string) => void;
  /**
   * Absolute top offset (px). The chat screen's header + room slider are
   * `position:absolute` over an inverted list, so the banner must float below
   * them at a computed top rather than sit in the flow (where it would land at
   * y=0 behind the header). Supplied by ChatScreen from the safe-area insets.
   */
  top: number;
  /**
   * The banner's measured height, reported once per layout.
   *
   * The chat list has to clear this banner, and that clearance used to be a
   * hardcoded 52 in ChatScreen — a number written against an older version of
   * this component, with nothing to keep the two in step. Reporting the real
   * height means a third line, a bigger font or a new control inside here moves
   * the list on its own.
   */
  onHeightChange?: (height: number) => void;
}

/**
 * The banner's background surface, matching ChatHeader.renderGlassButton's
 * three-way per-device material (iOS liquid glass → iOS blur → Android solid).
 */
function BannerSurface({ children }: { children: React.ReactNode }) {
  if (isLiquidGlassAvailable()) {
    return (
      <GlassView style={styles.surface} glassEffectStyle="regular" isInteractive>
        {children}
      </GlassView>
    );
  }
  if (Platform.OS === "android") {
    return <View style={[styles.surface, styles.surfaceAndroid]}>{children}</View>;
  }
  return (
    <BlurView intensity={80} tint="dark" style={[styles.surface, styles.surfaceBlur]}>
      {children}
    </BlurView>
  );
}

const BAR_HEIGHT = 30;
const SEGMENT_GAP = 2;

function PinProgressBar({ count, active }: { count: number; active: number }) {
  const { theme } = useTheme();
  const { from, length } = segmentWindow(count, active);
  const segmentHeight = (BAR_HEIGHT - SEGMENT_GAP * (length - 1)) / length;
  return (
    <View style={styles.progressBar}>
      {Array.from({ length }, (_, i) => {
        const index = from + i;
        return (
          <View
            key={index}
            style={[
              styles.progressSegment,
              {
                height: segmentHeight,
                backgroundColor:
                  index === active ? theme.colors.primary : theme.colors.textSecondary,
                opacity: index === active ? 1 : 0.3,
              },
            ]}
          />
        );
      })}
    </View>
  );
}

function PinnedMessageBannerInner({
  pins,
  activeIndex,
  onAdvance,
  canManage,
  onJump,
  onUnpin,
  top,
  onHeightChange,
}: PinnedMessageBannerProps) {
  const { theme } = useTheme();

  if (pins.length === 0) return null;

  // Clamped rather than modulo'd: an index past the end after an unpin should
  // land on the last pin, not wrap around to the first.
  const safeIndex = Math.min(Math.max(activeIndex, 0), pins.length - 1);
  const current = pins[safeIndex];

  const onPressBody = () => {
    if (pins.length === 1) {
      onJump(current.messageId);
      return;
    }
    // Backwards through the list: pins are ordered oldest first, so stepping
    // back walks towards the older ones. Tapping a banner is how you read what
    // was pinned BEFORE — the newest pin is the one already in front of you.
    const next = pins[(safeIndex - 1 + pins.length) % pins.length];
    onAdvance(next.messageId);
    onJump(next.messageId);
  };

  return (
    <View
      style={[styles.container, { top }]}
      pointerEvents="box-none"
      onLayout={event => onHeightChange?.(event.nativeEvent.layout.height)}
    >
      <BannerSurface>
        <View style={styles.row}>
          {pins.length > 1 && <PinProgressBar count={pins.length} active={safeIndex} />}
          <IconSymbol
            name="pin.fill"
            size={20}
            color={theme.colors.primary}
            style={styles.pinIcon}
          />
          <Pressable style={styles.body} onPress={onPressBody} hitSlop={6}>
            {/* Privacy: shield the pinned sender + message preview (the pin icon
                stays as the cue that a pinned message is present). */}
            <PrivacyShield kind="text">
              <Text numberOfLines={1} style={[styles.title, { color: theme.colors.primary }]}>
                {pins.length > 1 && safeIndex < pins.length - 1
                  ? `Pinned message #${safeIndex + 1}`
                  : "Pinned message"}
                {"  "}
                <Text style={[styles.sender, { color: theme.colors.textSecondary }]}>
                  {current.senderName}
                </Text>
              </Text>
              <Text numberOfLines={1} style={[styles.preview, { color: theme.colors.text }]}>
                {current.preview || "Message"}
              </Text>
            </PrivacyShield>
          </Pressable>
          {canManage ? (
            <Pressable
              onPress={() => onUnpin(current.messageId)}
              hitSlop={10}
              style={styles.unpinBtn}
            >
              <IconSymbol name="pin.slash.fill" size={18} color={theme.colors.textSecondary} />
            </Pressable>
          ) : null}
        </View>
      </BannerSurface>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    // Floats below the absolute header (+ room slider) over the inverted list.
    // 12 = the ChatInput footer's paddingHorizontal (and the header's + slider's),
    // so the card's left/right edges line up with the whole column: header buttons,
    // room slider, and the attachment + send buttons in the footer.
    position: "absolute",
    left: 0,
    right: 0,
    zIndex: 9,
    paddingHorizontal: 12,
  },
  surface: {
    // Same corner radius as the RoomSlider so the two read as one design.
    borderRadius: 22,
    overflow: "hidden",
  },
  surfaceAndroid: {
    backgroundColor: "rgba(40, 40, 40, 0.95)",
  },
  surfaceBlur: {
    backgroundColor: "rgba(255, 255, 255, 0.08)",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 7,
    paddingHorizontal: 10,
  },
  progressBar: {
    width: 3,
    height: BAR_HEIGHT,
    marginRight: 8,
    justifyContent: "space-between",
  },
  progressSegment: {
    width: 3,
    borderRadius: 1.5,
  },
  pinIcon: {
    marginLeft: 2,
    marginRight: 8,
  },
  body: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 12,
    fontWeight: "600",
  },
  sender: {
    fontSize: 12,
    fontWeight: "500",
  },
  preview: {
    fontSize: 13,
    marginTop: 1,
  },
  unpinBtn: {
    paddingLeft: 10,
    paddingVertical: 4,
  },
});

export const PinnedMessageBanner = React.memo(PinnedMessageBannerInner);
