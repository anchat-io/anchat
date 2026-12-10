import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState, Platform, StyleSheet, Text, View } from "react-native";
import { Spinner } from "@/ui/motion";
import { BlurView } from "expo-blur";
import { useBiometricAuth } from "./BiometricAuthContext";
import { BiometricLockScreen } from "./BiometricLockScreen";
import { useAuthUser } from "@/shared/hooks/useAuthUser";
import {
  useCallStore,
  selectHasActiveCall,
  selectCallSurfaceCoversApp,
} from "@/calling/state/callStore";
import { setAppLockVisible } from "@/features/auth/appLock/appLockVisibility";
import { useCallLaunchUnsettled } from "@/features/auth/appLock/callLaunchHold";
import { useKeyguardLocked } from "@/features/auth/appLock/keyguardLocked";
import { gateSurfaces } from "@/features/auth/appLock/gateSurfaces";
import { KeyguardCover } from "@/features/auth/appLock/KeyguardCover";
import { isShieldSupported, shieldStateFor } from "@/features/auth/appLock/privacyShield";
import { logger } from "@/infrastructure/logger";
import { unlockRegisteredVaults } from "@/infrastructure/db/historyDrain";
import { useTheme } from "@/ui/theme";

/** Resolved once: the platform cannot change while the app is running. */
const SHIELD_SUPPORTED = isShieldSupported(Platform.OS);

interface BiometricAuthGateProps {
  children: React.ReactNode;
}

/**
 * Gates app access behind the active account's app-lock:
 *   - method "off"       → never shows the lock
 *   - method "biometric" → Face ID / Touch ID / device passcode
 *   - method "pin"       → 4/6-digit PIN
 *
 * Whether a method can gate AT ALL is not decided here — it is `canGate`
 * (lockGate.ts), the single rule every path reads. A "biometric" account on a
 * device with no enrolment cannot gate, and this component must never put a lock
 * on screen that the user has no way to satisfy.
 *
 * The lock is an absolutely-positioned IN-TREE View (BiometricLockScreen),
 * deliberately NOT a native <Modal> (which stranded the app after a call).
 * This component decides WHEN it shows and owns the boot cover + the
 * background blur shield. No custom unlock animation — a plain swap
 * (the pre-386 behaviour).
 */
export function BiometricAuthGate({ children }: BiometricAuthGateProps) {
  const { isAuthenticated: isUnlocked, isResolving, canGate } = useBiometricAuth();
  const { isAuthenticated: isAppAuthenticated } = useAuthUser();

  // Call-aware suppression: a VoIP push cold-boots the app while the device is
  // locked/just-unlocking — the lock would cover the call UI and (for biometric)
  // the prompt can't complete from a CallKit-driven foreground. Keep the lock
  // down ONLY while the full-screen call surface actually covers the app —
  // decided by the same fact the mini player reads (selectCallSurfaceCoversApp):
  // wherever the app shows behind the mini player, the lock is up. The call
  // itself survives.
  const hasActiveCall = useCallStore(selectHasActiveCall);
  const isCallMinimized = useCallStore(state => state.isMinimized);
  const callSurfaceCoversApp = useCallStore(state =>
    selectCallSurfaceCoversApp(state, Platform.OS),
  );

  // A launch for a ringing call whose replay has not settled (callLaunchHold.ts) and the
  // device's keyguard (keyguardLocked.ts): both facts are native. What the gate draws from them
  // and the rest is ONE rule, `gateSurfaces` (gateSurfaces.ts), which states why each term is
  // there; it holds the keyguard invariant: while the keyguard is locked, only the call surface,
  // the lock held at rest (no prompt) or the neutral cover, whatever the App Lock setting.
  const callLaunchUnsettled = useCallLaunchUnsettled();
  const keyguardLocked = useKeyguardLocked();
  const { showLock, lockMayPrompt, cover } = gateSurfaces({
    isAppAuthenticated,
    canGate,
    isResolving,
    isUnlocked,
    callSurfaceCoversApp,
    callLaunchUnsettled,
    keyguardLocked,
  });

  // Signal the native-Modal primitives (AppModal, ThemedAlert,
  // CreateGroupModal) to hide while the lock is up, so a native Modal window can't
  // float above the in-tree lock. useLayoutEffect (NOT useEffect) so the signal
  // lands BEFORE paint — otherwise an already-open alert shows for one frame on
  // re-lock before it hides ("I see the alert first, then the lock").
  useLayoutEffect(() => {
    setAppLockVisible(showLock);
  }, [showLock]);

  // Background privacy shield, so the iOS app-switcher snapshot does
  // not expose chats. Not shown while a full-screen call covers the app.
  //
  // iOS ONLY. Android's recents privacy is owned natively by
  // plugins/withRecentsPrivacy.js; a JS overlay there protects nothing and
  // cannot be reliably taken back down, because RN drops the Android AppState
  // event that would lower it. The full reasoning lives in privacyShield.ts —
  // read it before touching SHIELD_SUPPORTED.
  //
  // `lockEngaged` is mirrored into a ref so the listener reads it AT EVENT TIME
  // rather than through a render closure; shieldStateFor() explains why that
  // matters for the Face ID `inactive` tail.
  // Same rule as showLock, deliberately: a lock that cannot gate is not
  // engaged, so the shield must not treat it as a locked session. Identical to
  // the old `method !== "off"` everywhere except the ungateable state, where
  // there is no prompt to protect the tail of.
  const lockEngaged = canGate && !isUnlocked;
  // The app's lock let go: the person is in front and the device is unlocked, so the history is
  // asked for again, whatever the earlier asks answered (a Keystore that still said "pending",
  // a JS reload that made no foreground edge). The read is the fact; this is a trigger.
  const wasUnlocked = useRef(isUnlocked);
  useEffect(() => {
    const before = wasUnlocked.current;
    wasUnlocked.current = isUnlocked;
    if (isUnlocked && !before) unlockRegisteredVaults("app_lock_unlocked");
  }, [isUnlocked]);
  const lockEngagedRef = useRef(lockEngaged);
  useEffect(() => {
    lockEngagedRef.current = lockEngaged;
  }, [lockEngaged]);
  const [shieldUp, setShieldUp] = useState(false);
  useEffect(() => {
    if (!SHIELD_SUPPORTED) return;
    const sub = AppState.addEventListener("change", next => {
      setShieldUp(shieldStateFor(next, lockEngagedRef.current));
    });
    return () => sub.remove();
  }, []);
  const showShield = SHIELD_SUPPORTED && isAppAuthenticated && shieldUp && !callSurfaceCoversApp;

  // This gate can put a full-screen, touch-swallowing surface over the app, and
  // from the outside every one of them looks identical: the app is "black" and
  // "frozen". Reading the code cannot tell you WHICH one is up or what put it
  // there, and the black-screen bug was mis-diagnosed four times over precisely that gap —
  // the recents plugin, then the splash, then the lock shell, each accused in
  // turn. The first line of this log ended it in one run.
  //
  // So it stays, for the same reason splash.hidden / splash.deadline_fired stay:
  // a surface that can strand the user must be able to say so. It fires only on
  // a TRANSITION, so an idle app is silent and a call — which flips the inputs
  // constantly — produces a couple of lines, not a stream.
  const surface = showLock ? "lock" : cover ? "cover" : showShield ? "shield" : "none";
  // The lock held at rest under the keyguard: it is the one surface that waits for the keyguard
  // and then prompts, so its release is logged as a transition of its own.
  const held = showLock && !lockMayPrompt;
  // A change of the cover's reason (a resolve that ends under a locked keyguard) is a transition
  // too: the two draw different surfaces.
  const shownKey =
    surface === "cover" ? `cover:${cover}` : surface === "lock" ? `lock:${held}` : surface;
  const lastSurfaceRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastSurfaceRef.current === shownKey) return;
    lastSurfaceRef.current = shownKey;
    logger.info("appLock.surface", {
      surface,
      cover,
      held,
      isAppAuthenticated,
      canGate,
      isResolving,
      isUnlocked,
      callSurfaceCoversApp,
      callLaunchUnsettled,
      keyguardLocked,
      hasActiveCall,
      isCallMinimized,
    });
  }, [
    shownKey,
    surface,
    cover,
    held,
    isAppAuthenticated,
    canGate,
    isResolving,
    isUnlocked,
    callSurfaceCoversApp,
    callLaunchUnsettled,
    keyguardLocked,
    hasActiveCall,
    isCallMinimized,
  ]);

  // A real flex container (not a Fragment): the overlays are absolutely
  // positioned in-tree views. Rendered AFTER children so they overlay the whole
  // app, including the call UI — which is why the call suppression matters.
  return (
    <View style={styles.root}>
      {children}
      {showShield && (
        <BlurView intensity={72} tint="dark" style={styles.shield} pointerEvents="none" />
      )}
      {/* One surface per reason (gateSurfaces' `cover`): the keyguard needs the user and shows
          no spinner; a call launch and the resolve are waits and keep it. An engaged lock under
          the keyguard is drawn itself, held: no prompt until the keyguard opens. */}
      {cover === "keyguard" && <KeyguardCover />}
      {(cover === "call_launch" || cover === "resolving") && <ResolveCover />}
      {showLock && <BiometricLockScreen visible held={!lockMayPrompt} />}
    </View>
  );
}

/**
 * The boot/account-switch cover, and the call launch's (gateSurfaces' `"resolving"` and
 * `"call_launch"`). The locked keyguard has its own (KeyguardCover): it is no wait.
 *
 * It exists to keep chat off screen until we know whether this account is
 * locked, and that job is unchanged — it is still opaque and still swallows
 * touches. What changed is that it no longer does that job SILENTLY.
 *
 * It used to be an empty black View with no content and no end. Measured on
 * device it stayed up for 40 seconds: the resolve reads SecureStore, that read
 * is `WHEN_UNLOCKED_THIS_DEVICE_ONLY`, and the platform will not serve it while
 * the device is locked (keystore: "UnlockedDeviceRequired super keys ... are
 * biometric-encrypted"). So the app can legitimately be waiting — but a black
 * rectangle that eats every touch is indistinguishable from a dead app, and
 * that is exactly what the black-screen reports described.
 *
 * Note what this does NOT do: it does not time out and let the app through.
 * Not knowing whether an account is locked is not permission to show its chats.
 * It tells the truth and waits, which is the same choice the splash deadline
 * makes in useAppInitialization — reveal a loading state, never content.
 */
function ResolveCover() {
  const { theme } = useTheme();
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 6000);
    return () => clearTimeout(t);
  }, []);
  return (
    <View style={[styles.cover, { backgroundColor: theme.colors.background }]} pointerEvents="auto">
      <Spinner size={36} tone="brand" />
      {slow && (
        <Text style={[styles.coverText, { color: theme.colors.textSecondary }]}>
          Unlock your device to continue
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  // No `elevation`: that is an Android-only prop, and the shield is iOS-only.
  // Leaving it would read as an Android affordance and invite the overlay back
  // onto the platform it strands. `cover` and the lock keep theirs — those are
  // still cross-platform.
  shield: {
    ...StyleSheet.absoluteFill,
    zIndex: 9997,
  },
  cover: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 9998,
    elevation: 9998,
  },
  coverText: {
    marginTop: 16,
    fontSize: 15,
    textAlign: "center",
    paddingHorizontal: 32,
  },
});
