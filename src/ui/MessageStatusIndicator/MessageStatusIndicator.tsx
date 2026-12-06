/**
 * MessageStatusIndicator: the status slot of an outgoing message.
 *
 * - SENDING, files uploading: a ring of one fixed size, filling with the upload
 *   (`uploadPhaseOf`), spinning while how far is not known. No clock.
 * - SENDING, nothing uploading (no files, or all stored and the send queued): clock.
 * - SENT: single checkmark. DELIVERED: double checkmark. READ: double checkmark
 *   in the primary colour.
 * - FAILED: exclamation mark (the theme's error colour).
 * - PARKED: pause mark (the theme's warning colour) — the outbox tried it the
 *   whole budget and sends it again at the next app start. Not a clock
 *   (a send on its way) and not red (the server did not refuse it).
 * - SUSPENDED: a raised hand (the theme's warning colour) — the account's
 *   suspension holds the send, which goes by itself at the lift.
 *
 * Every mark is drawn in ONE box (`statusSlotOf(size)`), so no change of state
 * or of progress moves anything beside it (statusMark.ts says why
 * it used to).
 *
 * I-3: the change from SENT to DELIVERED draws the second check
 * in (`tickDraw.ts`). The previous mark is held in a ref, so a mark already
 * there at mount — opening a chat — is drawn at rest, and nothing else animates.
 */

import React, { useEffect, useRef } from "react";
import { View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { timingFor, useReducedMotion } from "@/ui/motion";
import { motion } from "@/ui/theme/motion";
import { IconSymbol } from "@/ui/IconSymbol";
import { UploadProgressRing } from "@/ui/UploadProgressRing/UploadProgressRing";
import { useTheme } from "@/ui/theme";
import type { UploadPhase } from "@/shared/uploadProgress";
import { styles } from "./MessageStatusIndicator.styles";
import {
  DOUBLE_CHECK_OVERLAP,
  statusMarkOf,
  statusSlotOf,
  type MessageReceiptStatus,
  type StatusMark,
} from "./statusMark";
import { drawsSecondCheck, secondCheckWipe } from "./tickDraw";

const NOTHING_UPLOADING: UploadPhase = { kind: "none" };

interface MessageStatusIndicatorProps {
  status?: MessageReceiptStatus;
  color?: string;
  primaryColor?: string;
  size?: number;
  /** Where the message's files' upload stands (`uploadPhaseOf`). Omitted: nothing uploading. */
  upload?: UploadPhase;
}

export function MessageStatusIndicator({
  status,
  color = "#999",
  primaryColor = "#007AFF",
  size = 14,
  upload = NOTHING_UPLOADING,
}: MessageStatusIndicatorProps) {
  const { theme } = useTheme();
  const mark = status ? statusMarkOf(status, upload) : null;
  // The mark of the render before: null on the first, so a mount never animates.
  const previousKind = useRef<StatusMark["kind"] | null>(null);
  const drawIn = drawsSecondCheck(previousKind.current, mark?.kind ?? null);
  useEffect(() => {
    previousKind.current = mark?.kind ?? null;
  });
  if (!mark) return null;

  const slot = statusSlotOf(size);

  return (
    <View
      style={[styles.slot, { width: slot.width, height: slot.height }]}
      accessible
      accessibilityLabel={mark.label}
      accessibilityRole={mark.kind === "upload-ring" ? "progressbar" : undefined}
      accessibilityValue={
        mark.kind === "upload-ring"
          ? { min: 0, max: 100, now: Math.round(mark.progress * 100) }
          : undefined
      }
    >
      {drawMark(mark, { size, ring: slot.ring, color, primaryColor, theme, drawIn })}
    </View>
  );
}

function drawMark(
  mark: StatusMark,
  p: {
    size: number;
    ring: number;
    color: string;
    primaryColor: string;
    theme: { colors: { error: string; warning: string } };
    /** The second check draws itself in (only on SENT → DELIVERED). */
    drawIn: boolean;
  },
): React.ReactNode {
  switch (mark.kind) {
    case "upload-ring":
      return <UploadProgressRing progress={mark.progress} color={p.color} size={p.ring} />;
    case "upload-spinner":
      return <UploadProgressRing progress={null} color={p.color} size={p.ring} />;
    case "clock":
      return <IconSymbol name="clock" size={p.size} color={p.color} />;
    case "parked":
      return <IconSymbol name="pause.circle" size={p.size} color={p.theme.colors.warning} />;
    case "suspended":
      return <IconSymbol name="hand.raised" size={p.size} color={p.theme.colors.warning} />;
    case "failed":
      return (
        <IconSymbol name="exclamationmark.circle" size={p.size} color={p.theme.colors.error} />
      );
    case "check":
      return <IconSymbol name="checkmark" size={p.size} color={p.color} />;
    case "double-check":
      return (
        <DoubleCheck size={p.size} color={mark.read ? p.primaryColor : p.color} drawIn={p.drawIn} />
      );
  }
}

/**
 * The double check. Mounted by the change to it, so `drawIn` is read once: a
 * later render (READ turning it teal, a new upload phase) never draws it again.
 */
function DoubleCheck({ size, color, drawIn }: { size: number; color: string; drawIn: boolean }) {
  const reduced = useReducedMotion();
  const drawn = useSharedValue(drawIn ? 0 : 1);
  useEffect(() => {
    if (drawn.value >= 1) return;
    drawn.value = withTiming(1, timingFor(reduced, motion.duration.normal));
  }, [drawn, reduced]);

  // Reduced motion: nothing travels, the second check fades in.
  const clipStyle = useAnimatedStyle(() =>
    reduced
      ? { opacity: drawn.value }
      : { transform: [{ translateX: secondCheckWipe(drawn.value, size).clip }] },
  );
  const glyphStyle = useAnimatedStyle(() =>
    reduced ? {} : { transform: [{ translateX: secondCheckWipe(drawn.value, size).glyph }] },
  );

  return (
    <View style={styles.doubleCheck}>
      <IconSymbol name="checkmark" size={size} color={color} />
      <Animated.View
        style={[
          // The clip: only its edge travels while the check draws in. It clips
          // the width alone: its height is the glyph's own box, as the first
          // check's is (on Android the icon font's line box is taller than
          // `size`, and a `size`-high clip cut the glyph). The slot keeps its size.
          { width: size, marginLeft: -DOUBLE_CHECK_OVERLAP, overflow: "hidden" },
          clipStyle,
        ]}
      >
        <Animated.View style={glyphStyle}>
          <IconSymbol name="checkmark" size={size} color={color} />
        </Animated.View>
      </Animated.View>
    </View>
  );
}
