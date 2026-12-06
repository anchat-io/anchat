/**
 * PrivacyShield — wraps any sensitive UI element with a covering layer that
 * the user can reveal in two ways:
 *
 *   1. Tap the cover → 200ms fade out, hold for `revealMs` (default 3000ms),
 *      300ms fade back in. During the reveal window the cover is
 *      pointerEvents="none" so a SECOND tap fires the underlying child's
 *      real onPress (e.g. open chat, fire alert).
 *
 *   2. Hold-and-slide anywhere on screen (handled at the Provider level).
 *      A feathered spotlight follows the finger; this shield reads
 *      `ctx.fingerX/Y/isPeeking` and fades its cover proportionally to the
 *      distance from its measured center to the finger. Releasing the
 *      finger restores the cover.
 *
 * The two reveal sources are ORed: whichever fades the cover MORE wins. A
 * shield revealed by tap stays revealed for `revealMs` even if the user
 * lifts the finger; conversely, the lens can reveal in real time without
 * affecting the local tap timer.
 *
 * If the master toggle is off (ctx === null or !ctx.enabled), this component
 * returns its children directly with zero overhead.
 */

import React, { ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { BlurView, type BlurTint } from "expo-blur";
import Animated, {
  Easing,
  interpolate,
  runOnJS,
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useTheme } from "@/ui/theme";
import { useTouchRevealContext } from "./TouchRevealProvider";

type PrivacyShieldKind = "text" | "image" | "avatar";

/** Default tap-to-reveal hold window (ms). Exposed for tests / consumers. */
const TAP_REVEAL_MS = 3000;

const FADE_OUT_MS = 200;
const FADE_IN_MS = 300;

interface PrivacyShieldProps {
  children: ReactNode;
  kind: PrivacyShieldKind;
  /**
   * Legacy prop — kept for backwards compatibility with callers that still
   * pass a length hint. Ignored: the cover is now a solid surface-color
   * panel with no placeholder text.
   */
  textPlaceholderLength?: number;
  /** Override the tap-reveal hold window (ms). */
  revealMs?: number;
  /** Optional style applied to the wrapping View. */
  style?: any;
  /** Border radius applied to the cover (matches underlying shape). */
  coverBorderRadius?: number;
  /**
   * Optional explicit cover height. When provided, the cover is centered
   * vertically over the children at this height instead of filling the
   * full layout. Use for tall multi-line text (e.g. bios) where you want
   * a shorter blur strip instead of a full-height cover.
   */
  coverMaxHeight?: number;
  /**
   * Clip children to the cover's shape. Needed for UserAvatar so the small
   * status-dot that renders just outside the inscribed circle gets clipped
   * along with the avatar. Avoid for tiny badge icons whose layout would
   * collapse under the wrapper's overflow:hidden + borderRadius.
   */
  clipChildren?: boolean;
}

export function PrivacyShield({
  children,
  kind,
  revealMs = TAP_REVEAL_MS,
  style,
  coverBorderRadius,
  coverMaxHeight,
  clipChildren,
}: PrivacyShieldProps) {
  const ctx = useTouchRevealContext();

  // Native-only — feature is no-op on web.
  if (Platform.OS === "web") return <>{children}</>;
  if (!ctx || !ctx.enabled) return <>{children}</>;

  return (
    <PrivacyShieldActive
      kind={kind}
      revealMs={revealMs}
      style={style}
      coverBorderRadius={coverBorderRadius}
      coverMaxHeight={coverMaxHeight}
      clipChildren={clipChildren}
    >
      {children}
    </PrivacyShieldActive>
  );
}

function PrivacyShieldActive({
  children,
  kind,
  revealMs,
  style,
  coverBorderRadius,
  coverMaxHeight,
  clipChildren,
}: Required<Pick<PrivacyShieldProps, "kind" | "revealMs">> &
  Pick<
    PrivacyShieldProps,
    "children" | "style" | "coverBorderRadius" | "coverMaxHeight" | "clipChildren"
  >) {
  const ctx = useTouchRevealContext()!;
  const { theme } = useTheme();

  // Local tap-reveal state. 1 = fully covered, 0 = fully revealed.
  const localCover = useSharedValue(1);
  // Cell center in window coords for spotlight-distance math. -9999 = unmeasured.
  const cellCenterX = useSharedValue(-9999);
  const cellCenterY = useSharedValue(-9999);
  // Cover pointerEvents: "auto" while opaque, "none" during a tap-reveal so
  // a second tap can fall through to the underlying child's real action.
  const [coverInteractive, setCoverInteractive] = useState(true);

  const wrapRef = useRef<View>(null);
  const recoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const measure = useCallback(() => {
    const node = wrapRef.current;
    if (!node) return;
    node.measureInWindow((x, y, w, h) => {
      cellCenterX.value = x + w / 2;
      cellCenterY.value = y + h / 2;
    });
  }, [cellCenterX, cellCenterY]);

  const handleLayout = useCallback(() => {
    measure();
  }, [measure]);

  // Re-measure on every peek-start so a shield's recorded center stays
  // accurate after the user has scrolled the list (onLayout doesn't fire on
  // scroll, but the absolute window position changes).
  useAnimatedReaction(
    () => ctx.isPeeking.value,
    (curr, prev) => {
      if (curr === 1 && prev === 0) {
        runOnJS(measure)();
      }
    },
    [measure],
  );

  useEffect(() => {
    return () => {
      if (recoverTimer.current) clearTimeout(recoverTimer.current);
    };
  }, []);

  const onTapCover = useCallback(() => {
    setCoverInteractive(false);
    localCover.value = withTiming(0, {
      duration: FADE_OUT_MS,
      easing: Easing.out(Easing.cubic),
    });
    if (recoverTimer.current) clearTimeout(recoverTimer.current);
    recoverTimer.current = setTimeout(() => {
      localCover.value = withTiming(
        1,
        { duration: FADE_IN_MS, easing: Easing.in(Easing.cubic) },
        finished => {
          "worklet";
          if (finished) {
            runOnJS(setCoverInteractive)(true);
          }
        },
      );
    }, revealMs);
    measure();
  }, [localCover, measure, revealMs]);

  // Final cover opacity: whichever source reveals MORE wins. Spotlight
  // contributes only while the user is actively peeking; the local tap
  // timer is independent and runs even after the finger is lifted.
  const animatedStyle = useAnimatedStyle(() => {
    const local = localCover.value;
    if (ctx.isPeeking.value === 0) {
      return { opacity: local };
    }
    const dx = ctx.fingerX.value - cellCenterX.value;
    const dy = ctx.fingerY.value - cellCenterY.value;
    const distance = Math.sqrt(dx * dx + dy * dy);
    const lensCover = interpolate(
      distance,
      [ctx.radius - ctx.feather, ctx.radius],
      [0, 1],
      "clamp",
    );
    return { opacity: Math.min(local, lensCover) };
  });

  const childrenAnimatedStyle = useAnimatedStyle(() => {
    const local = localCover.value;
    if (ctx.isPeeking.value === 0) {
      return { opacity: 1 - local };
    }
    const dx = ctx.fingerX.value - cellCenterX.value;
    const dy = ctx.fingerY.value - cellCenterY.value;
    const distance = Math.sqrt(dx * dx + dy * dy);
    const lensCover = interpolate(
      distance,
      [ctx.radius - ctx.feather, ctx.radius],
      [0, 1],
      "clamp",
    );
    return { opacity: 1 - Math.min(local, lensCover) };
  });

  const resolvedCoverRadius =
    coverBorderRadius ?? (kind === "avatar" ? 9999 : kind === "image" ? 0 : theme.borderRadius.sm);

  return (
    <View
      ref={wrapRef}
      onLayout={handleLayout}
      style={[
        clipChildren ? { overflow: "hidden", borderRadius: resolvedCoverRadius } : null,
        style,
      ]}
      collapsable={false}
    >
      <Animated.View style={childrenAnimatedStyle}>{children}</Animated.View>
      <Animated.View
        pointerEvents={coverInteractive ? "auto" : "none"}
        style={[
          coverMaxHeight !== undefined
            ? {
                position: "absolute",
                left: 0,
                right: 0,
                top: "50%",
                height: coverMaxHeight,
                marginTop: -coverMaxHeight / 2,
              }
            : kind === "text"
              ? styles.textCoverBleed
              : StyleSheet.absoluteFill,
          styles.coverLayer,
          animatedStyle,
        ]}
      >
        <Pressable
          onPress={onTapCover}
          style={StyleSheet.absoluteFill}
          accessibilityLabel="Tap to reveal"
          accessibilityRole="button"
        >
          {kind === "text" ? (
            <View
              style={[
                styles.textCover,
                {
                  backgroundColor: theme.colors.surface,
                  borderRadius: resolvedCoverRadius,
                },
              ]}
            />
          ) : (
            <View
              style={[
                StyleSheet.absoluteFill,
                { borderRadius: resolvedCoverRadius, overflow: "hidden" },
              ]}
            >
              {/* What hides the content is the content itself at opacity 0
                  (childrenAnimatedStyle) under the 95% surface tint below, never
                  the blur. On Android expo-blur (SDK 55+) blurs only a
                  BlurTargetView it is pointed at, and the one thing a target here
                  could hold is that hidden content: so Android asks for no
                  method and gets the plain tint, as it would without a target
                  anyway. iOS blurs what is behind the cell. */}
              <BlurView
                intensity={Platform.OS === "android" ? 100 : 90}
                tint={"dark" as BlurTint}
                style={StyleSheet.absoluteFill}
              />
              <View
                style={[
                  StyleSheet.absoluteFill,
                  styles.imageTint,
                  { backgroundColor: theme.colors.surface },
                ]}
              />
            </View>
          )}
        </Pressable>
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  coverLayer: {
    zIndex: 50,
    elevation: 12,
  },
  textCoverBleed: {
    position: "absolute",
    top: -3,
    left: -4,
    right: -4,
    bottom: -3,
  },
  textCover: {
    flex: 1,
    overflow: "hidden",
  },
  imageTint: {
    opacity: 0.95,
  },
});
