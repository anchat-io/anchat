/**
 * The bar for a history held back on Android (`historyKeySettle.ts`): the Keystore stays locked on
 * a phone the OS already calls unlocked. State "ask": the phone's own credential sheet opens by
 * itself once per episode (`shouldAutoAsk`), and the bar's "Unlock" opens it again. State
 * "relock": a confirmed credential did not open it either; the bar says to lock and unlock the
 * phone, with no button. State "no": nothing. Never over App Lock or a call; no timer of its own.
 */

import React, { useEffect, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol/IconSymbol";
import { selectCallSurfaceCoversApp, useCallStore } from "@/calling/state/callStore";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import { appStanding, onAppStanding } from "@/infrastructure/lifecycle/appExcursion";
import {
  historyKeyHeldBackState,
  onHistoryKeyHeldBackStateChanged,
  type HistoryKeyHeldBackState,
} from "@/infrastructure/keychain/historyKeySettle";

import { askDeviceCredentialForHistory, shouldAutoAsk } from "./historyCredentialUnlock";
import { HELD_BACK_BUTTON, HELD_BACK_TEXT, RELOCK_TEXT } from "./historyHeldBackText";

function useHeldBackState(): HistoryKeyHeldBackState {
  const [state, setState] = useState(historyKeyHeldBackState);
  useEffect(() => {
    setState(historyKeyHeldBackState());
    return onHistoryKeyHeldBackStateChanged(setState);
  }, []);
  return state;
}

/** The user is in the app (the app's standing: an excursion or a system sheet is still in front). */
function useAppActive(): boolean {
  const [active, setActive] = useState(() => appStanding() === "front");
  useEffect(() => {
    setActive(appStanding() === "front");
    return onAppStanding(edge => setActive(edge === "return"));
  }, []);
  return active;
}

export function HistoryHeldBackBar() {
  if (Platform.OS !== "android") return null;
  return <HeldBackBar />;
}

function HeldBackBar() {
  const state = useHeldBackState();
  const appActive = useAppActive();
  const lockCovers = useAppLockActive();
  const callCovers = useCallStore(s => selectCallSurfaceCoversApp(s, Platform.OS));
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  // Asked by itself once per episode: an episode ends when the state returns to "no".
  const askedThisEpisode = useRef(false);
  useEffect(() => {
    if (state === "no") askedThisEpisode.current = false;
  }, [state]);
  useEffect(() => {
    if (
      !shouldAutoAsk({
        state,
        appActive,
        lockCovers,
        callCovers,
        askedThisEpisode: askedThisEpisode.current,
      })
    ) {
      return;
    }
    askedThisEpisode.current = true;
    void askDeviceCredentialForHistory();
  }, [state, appActive, lockCovers, callCovers]);

  if (state === "no" || lockCovers || callCovers) return null;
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
        <Text style={[styles.label, { color: fg }]} numberOfLines={2}>
          {state === "relock" ? RELOCK_TEXT : HELD_BACK_TEXT}
        </Text>
        {state === "ask" ? (
          <Pressable
            onPress={() => void askDeviceCredentialForHistory()}
            hitSlop={10}
            style={styles.button}
            accessibilityRole="button"
          >
            <Text style={[styles.buttonText, { color: fg }]}>{HELD_BACK_BUTTON}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { position: "absolute", top: 0, left: 0, right: 0, zIndex: 1000, elevation: 4 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 16,
    paddingVertical: 10,
    minHeight: 40,
  },
  iconBox: { width: 20, alignItems: "center", justifyContent: "center" },
  label: { flex: 1, fontSize: 14, fontWeight: "600", letterSpacing: 0.1, marginLeft: 10 },
  button: { paddingHorizontal: 10, paddingVertical: 4, marginLeft: 4 },
  buttonText: { fontSize: 14, fontWeight: "700" },
});
