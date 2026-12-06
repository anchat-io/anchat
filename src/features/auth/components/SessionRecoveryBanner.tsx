/**
 * SessionRecoveryBanner — the single visible surface for a GENUINELY-STUCK
 * dead session (invariant I5). When the wallet cannot be unlocked yet
 * (cold-boot before first device unlock, VoIP wake on a locked device), the
 * SessionRecoveryController parks in `locked`; this banner makes that state
 * visible with a one-tap Retry, instead of the old silent zombie.
 *
 * Shows ONLY on a `locked` state that PERSISTS past a short delay — never on
 * the transient `recovering` state. An account switch briefly locks then
 * re-unlocks the wallet (handleAccountTap: lockWallet → unlock), which flickers
 * the controller through recovering→live in well under a second; without the
 * delayed-show + locked-only gate that flicker painted an alarming orange
 * banner on every switch. The delay means a normal switch never shows it, while
 * a real "device still locked, waiting for the user to unlock" state does.
 *
 * Never over a call: while the call surface covers the app, or a
 * launch of the app for a ringing call is unsettled, the banner is not drawn — the same facts
 * the App Lock uses (sessionRecoveryBannerRule.ts). The delay starts again from when the call
 * stops covering, so a `locked` that still holds then comes back 2 s later.
 *
 * Pinned at the top. Local-first contract holds: the
 * locked state blocks only the network identity, not local reads.
 */

import React, { useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import {
  sessionRecoveryController,
  type RecoveryState,
} from "@/infrastructure/auth/SessionRecoveryController";
import { selectCallSurfaceCoversApp, useCallStore } from "@/calling/state/callStore";
import { useCallLaunchUnsettled } from "@/features/auth/appLock/callLaunchHold";
import { sessionRecoveryBannerEligible } from "@/features/auth/components/sessionRecoveryBannerRule";

// A `locked` state must persist this long before the banner paints. Longer
// than any normal account-switch / background-foreground lock churn (sub-second)
// so those never flash it; a genuine wait-for-device-unlock outlasts it.
const LOCKED_SHOW_DELAY_MS = 2000;

/** Reactive subscription to the controller's recovery state. */
function useSessionRecoveryState(): RecoveryState {
  const [state, setState] = useState<RecoveryState>(() => sessionRecoveryController.getState());
  useEffect(() => {
    setState(sessionRecoveryController.getState());
    return sessionRecoveryController.subscribe(setState);
  }, []);
  return state;
}

export function SessionRecoveryBanner() {
  const state = useSessionRecoveryState();
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();

  const callSurfaceCoversApp = useCallStore(s => selectCallSurfaceCoversApp(s, Platform.OS));
  const callLaunchUnsettled = useCallLaunchUnsettled();
  const eligible = sessionRecoveryBannerEligible(state, callSurfaceCoversApp, callLaunchUnsettled);

  // Delayed show: only paint after `locked` has held, with no call covering the app, for
  // LOCKED_SHOW_DELAY_MS.
  const [showLocked, setShowLocked] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (eligible) {
      timerRef.current = setTimeout(() => setShowLocked(true), LOCKED_SHOW_DELAY_MS);
    } else {
      setShowLocked(false);
    }
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [eligible]);

  // `eligible` read here too: a call that comes to cover the app hides the banner in the same
  // render, not one effect later.
  if (!showLocked || !eligible) return null;

  const fg = "#FFFFFF";
  return (
    <View
      pointerEvents="box-none"
      style={[styles.container, { backgroundColor: theme.colors.warning, paddingTop: insets.top }]}
    >
      <View style={styles.row}>
        <View style={styles.iconBox}>
          <IconSymbol name="lock.fill" size={16} color={fg} />
        </View>
        <Text style={[styles.label, { color: fg }]} numberOfLines={1}>
          Unlock your phone to restore your session
        </Text>
        <Pressable
          onPress={() => {
            void sessionRecoveryController.recover();
          }}
          hitSlop={10}
          style={styles.retry}
        >
          <Text style={[styles.retryText, { color: fg }]}>Retry</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    zIndex: 1000,
    elevation: 4,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    minHeight: 40,
  },
  iconBox: {
    width: 20,
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    flex: 1,
    fontSize: 14,
    fontWeight: "600",
    letterSpacing: 0.1,
    marginLeft: 10,
  },
  retry: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    marginLeft: 4,
  },
  retryText: {
    fontSize: 14,
    fontWeight: "700",
  },
});
