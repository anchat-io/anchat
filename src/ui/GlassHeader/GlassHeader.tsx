/**
 * GlassHeader Component
 * Theme-aware header with glass effect support
 * Migrated and refactored from anchat-ios
 *
 * The status pill (ST-1): a mark for the connection's state
 * (`HeaderStatusMark`), the label ("Updating…", "Reconnecting…", the offline
 * line, else the location). No waiting count.
 *
 * Opt-in, per screen:
 * No own avatar in the title and no tier glow at the top.
 * - `titleAvatar`: a node in the title panel, before the title (Settings passes its
 *   `OwnTitleAvatar`, which comes in from the screen's own scroll value as the
 *   profile's avatar scrolls under the bar).
 */

import { useTheme } from "@/ui/theme";
import { motion } from "@/ui/theme/motion";
import { timingFor, useReducedMotion } from "@/ui/motion";
import { useLiquidGlass } from "@/shared/hooks";
import { useConnectionStatusLabel } from "@/infrastructure/sync/connection";
import { GlassView } from "expo-glass-effect";
import React, { useEffect, useState, memo } from "react";
import { Pressable, Text, View, Platform } from "react-native";
import Animated, {
  runOnJS,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { createStyles } from "./GlassHeader.styles";
import { HeaderStatusMark } from "./HeaderStatusMark";

interface GlassHeaderProps {
  title: string;
  showLocationStatus?: boolean;
  locationText?: string;
  onLocationPress?: () => void;
  actionButton?: React.ReactNode;
  /** When true, header floats above content (position absolute) */
  floating?: boolean;
  /** A node in the title panel before the title; it animates itself (Settings' own avatar). */
  titleAvatar?: React.ReactNode;
}

/** The label's scale at the bottom of its swap. */
const SWAP_SCALE = 0.95;

// OPTIMIZATION: Memoized to prevent re-renders when parent re-renders
const GlassHeader = memo(function GlassHeader(props: GlassHeaderProps) {
  return <HeaderBody {...props} />;
});

function HeaderBody({
  title,
  showLocationStatus = false,
  locationText = "",
  onLocationPress,
  actionButton,
  floating = false,
  titleAvatar,
}: GlassHeaderProps) {
  const { theme } = useTheme();
  const styles = createStyles(theme);
  const insets = useSafeAreaInsets();
  const hasGlassSupport = useLiquidGlass();
  const reduced = useReducedMotion();

  // Connection-status takeover of the location panel — single shared source.
  // `useConnectionStatusLabel` reads the REAL transport state (NetInfo offline +
  // the actual WsRpcClient state via infra.rpc, NOT the dead ConnectionLayer
  // "reconnecting"), with offline-wins priority and the 2s reconnecting debounce.
  // Offline = "No Internet Connection" (red, idle); reconnecting = "Reconnecting…" (warning,
  // actively retrying); updating = "Updating…" (grey, a sync catch-up is in flight) — each
  // with the small spinner; ok = the location alone, no mark.
  const {
    mode: statusMode,
    isActive: isStatusActive,
    label: statusLabel,
    color: statusColor,
    reconnect,
  } = useConnectionStatusLabel();
  const effectiveText = isStatusActive ? statusLabel : locationText;

  const [displayText, setDisplayText] = useState<string>(effectiveText);
  // 1 = the label shown, 0 = faded out for a swap.
  const shown = useSharedValue(1);

  // Animate text changes. Compares on inequality (NOT truthiness) so a swap to
  // an empty string (e.g. status reconnecting → ok with no location text) still
  // clears the old label. A fade that is interrupted (a rapid offline↔reconnecting
  // flap restarts this effect) ends unfinished and never paints its stale target;
  // the re-run fades to the latest.
  useEffect(() => {
    if (effectiveText === displayText) return;
    const target = effectiveText;
    shown.value = withTiming(0, timingFor(reduced, motion.duration.fast), finished => {
      "worklet";
      if (finished) runOnJS(setDisplayText)(target);
    });
  }, [effectiveText, displayText, reduced, shown]);
  useEffect(() => {
    shown.value = withTiming(1, timingFor(reduced, motion.duration.normal));
  }, [displayText, reduced, shown]);

  const swapStyle = useAnimatedStyle(() => ({
    opacity: shown.value,
    transform: [{ scale: reduced ? 1 : SWAP_SCALE + (1 - SWAP_SCALE) * shown.value }],
  }));

  const renderGlassPanel = (children: React.ReactNode) => {
    if (hasGlassSupport) {
      return (
        <GlassView glassEffectStyle="regular" isInteractive style={styles.glassPanel}>
          {children}
        </GlassView>
      );
    }
    return <View style={styles.fallbackPanel}>{children}</View>;
  };

  const statusRow = (
    <>
      <HeaderStatusMark mode={statusMode} />
      <Text
        style={[styles.locationText, statusColor !== undefined && { color: statusColor }]}
        numberOfLines={1}
        ellipsizeMode="tail"
      >
        {displayText}
      </Text>
    </>
  );

  return (
    <>
      <View
        style={[
          styles.container,
          {
            paddingTop: insets.top,
          },
          floating && styles.floating,
        ]}
      >
        <View style={styles.content}>
          {/* Left Panel - Title */}
          {renderGlassPanel(
            <View style={styles.titleRow}>
              {titleAvatar}
              <Text style={styles.title}>{title}</Text>
            </View>,
          )}

          {/* Right Panel - Location Status or Action Button */}
          {actionButton ? (
            actionButton
          ) : showLocationStatus ? (
            // The pill opens the network drawer in every state (it opened only while it showed the location, so "Offline" or "Updating…" could
            // never be asked about). While "reconnecting" (internet up, the gateway down or
            // slow: no NetInfo edge to kick it) the tap also reconnects at once, a
            // tap-to-reconnect, so nobody waits out the backoff. The glass panel draws its own
            // press.
            <Pressable
              // The pill gives way, never the title: with a long label (an offline line,
              // the waiting count) and the title's avatar coming in, the row used to run
              // past the screen's right edge.
              style={styles.statusSlot}
              onPress={
                statusMode === "reconnecting"
                  ? () => {
                      reconnect();
                      onLocationPress?.();
                    }
                  : onLocationPress
              }
              disabled={statusMode !== "reconnecting" && !onLocationPress}
            >
              {/* On iOS, animated content inside GlassView can fail to composite
                when a BlurView is behind it (e.g. ChatsScreen orbs section).
                Wrap the glass panel with the opacity/scale animation so the
                animated layer sits OUTSIDE the GlassView. */}
              {Platform.OS === "ios" && hasGlassSupport ? (
                <Animated.View style={swapStyle}>
                  {renderGlassPanel(<View style={styles.locationRow}>{statusRow}</View>)}
                </Animated.View>
              ) : (
                renderGlassPanel(
                  <Animated.View style={[styles.locationRow, swapStyle]}>
                    {statusRow}
                  </Animated.View>,
                )
              )}
            </Pressable>
          ) : null}
        </View>
      </View>
    </>
  );
}

export default GlassHeader;
