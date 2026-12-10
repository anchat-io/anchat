/**
 * What a row draws while its text cannot be shown yet: two bars where the text goes.
 *
 * Two states, two looks. A row waiting for a key that has not reached this device yet
 * (`decrypt_pending`: a freshly joined member's group key) pulses gently, and resolves on its own
 * when the key lands. A row whose history is closed (`decrypt_locked`: the device locked, or the
 * app behind with its time over) is STATIC: the same bars, the same size, no animation. A vault's
 * close and reopen redraws every row of an open chat at once, and one endless pulse per row
 * mounted and unmounted dozens of animated views together, each a source of native work on every
 * frame; the reopening read opens them a moment later anyway.
 *
 * Self-contained (owns its animation) so it does not perturb MessageBubble's hooks. Under reduced
 * motion the pulse stops at its resting value. Written with `createElement`, not JSX: the logic
 * suite, which has no JSX transform, renders it to count what a chat mounts.
 */
import React, { createElement, useEffect } from "react";
import { View } from "react-native";
import Animated, {
  cancelAnimation,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withRepeat,
  withTiming,
} from "react-native-reanimated";
import { motion } from "@/ui/theme/motion";

const SKELETON_RESTING = 0.55;
const BAR = { height: 10, borderRadius: 5 } as const;
const BOX = { paddingVertical: 2, gap: 6 } as const;
const WIDE = 150;
const NARROW = 90;

/** Which placeholder a row draws, or none: its text is there, or it is shut for a reason said. */
export type DecryptPlaceholderKind = "pending" | "locked";

/** A key on its way pulses; a closed history is still. A row that is both waits for its key. */
export function decryptPlaceholderOf(message: {
  decrypt_pending?: boolean;
  decrypt_locked?: boolean;
}): DecryptPlaceholderKind | null {
  if (message.decrypt_pending) return "pending";
  if (message.decrypt_locked === true) return "locked";
  return null;
}

function DecryptingSkeleton({ tint }: { tint: string }): React.ReactElement {
  const reduced = useReducedMotion();
  const pulse = useSharedValue(reduced ? SKELETON_RESTING : 0.35);
  useEffect(() => {
    if (reduced) {
      cancelAnimation(pulse);
      pulse.value = SKELETON_RESTING;
      return;
    }
    pulse.value = 0.35;
    pulse.value = withRepeat(withTiming(0.75, { duration: motion.duration.slow * 2 }), -1, true);
    return () => cancelAnimation(pulse);
  }, [pulse, reduced]);
  const style = useAnimatedStyle(() => ({ opacity: pulse.value }));
  return createElement(
    View,
    { style: BOX },
    createElement(Animated.View, {
      style: [{ ...BAR, width: WIDE, backgroundColor: tint }, style],
    }),
    createElement(Animated.View, {
      style: [{ ...BAR, width: NARROW, backgroundColor: tint }, style],
    }),
  );
}

/** The locked row's bars: the pulse's resting look, drawn by plain views. */
function LockedPlaceholder({ tint }: { tint: string }): React.ReactElement {
  return createElement(
    View,
    { style: BOX },
    createElement(View, {
      style: { ...BAR, width: WIDE, backgroundColor: tint, opacity: SKELETON_RESTING },
    }),
    createElement(View, {
      style: { ...BAR, width: NARROW, backgroundColor: tint, opacity: SKELETON_RESTING },
    }),
  );
}

export function DecryptPlaceholder({
  kind,
  tint,
}: {
  kind: DecryptPlaceholderKind;
  tint: string;
}): React.ReactElement {
  // MUTATION: the pulse for a locked row too — every close and reopen mounts two animated views
  // per row of the chat.
  return createElement(kind === "pending" ? DecryptingSkeleton : LockedPlaceholder, { tint });
}
