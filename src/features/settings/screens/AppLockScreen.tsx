/**
 * AppLockScreen — the per-account App Lock settings.
 *
 * One method at a time (Off | Biometric | PIN — mutually exclusive). When PIN:
 * length (4 default / 6), Change PIN (needs the current PIN), require-unlock
 * timing, and an opt-in Advanced section with the two INDEPENDENT destructive
 * triggers (erase-after-N-fails, duress PIN), each with its own action
 * (Forget this device | Vanish everywhere) behind a strong warning.
 *
 * Writes go through appLockSettings + pinLock; after any method change we call
 * the auth context's refreshMethod() so the gate reflects it immediately.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useStepUpPinEntry } from "@/features/auth/stepUp/useStepUpPinEntry";
import { runDestructBehindLock } from "@/features/auth/stepUp/stepUpDestruct";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { View, Text, StyleSheet, Pressable, ScrollView, Switch } from "react-native";
import { Stack } from "expo-router";
import * as LocalAuthentication from "expo-local-authentication";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTheme } from "@/ui/theme";
import { InnerGlassHeader } from "@/ui";
import { IconSymbol } from "@/ui/IconSymbol";
import { showAlert } from "@/shared/alert";
import {
  biometricCheckFailed,
  formatUserError,
  lockSettingsDamaged,
  lockSettingsUnreadable,
  pinHardwareUnavailable,
  pinRecordOutdated,
  pinSetFailed,
} from "@/shared/errorMessages";
import {
  AppLockStoreCorruptError,
  PinHardwareUnavailableError,
  PinRecordOutdatedError,
} from "@/features/auth/appLock/appLockErrors";
import {
  BIOMETRIC_REFUSED_BODY,
  BIOMETRIC_REFUSED_TITLE,
  TRY_AGAIN_LABEL,
  biometricRowSub,
  pinLockoutMessage,
} from "@/features/auth/appLock/lockCopy";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { authStore } from "@/state/stores/authStore";
import { useBiometricAuth } from "@/providers/BiometricAuthContext";
import {
  canGate,
  ownerCanAuthenticate,
  ownerCannotAuthenticate,
} from "@/features/auth/appLock/lockGate";
import { PinPad } from "@/features/auth/appLock/PinPad";
import { PinSlot, PinStatusLine } from "@/features/auth/appLock/PinSlot";
import {
  getActiveAppLockSettings,
  updateAppLockSettings,
} from "@/features/auth/appLock/appLockSettings";
import {
  setPin,
  clearPin,
  matchesMainPin,
  setDuressPin,
  clearDuressPin,
  getPinLength,
} from "@/features/auth/appLock/pinLock";
import type {
  AppLockSettings,
  DestructAction,
  FailThreshold,
  PinLength,
  RequireUnlock,
} from "@/features/auth/appLock/types";

const HEADER_CLEARANCE = 68;

// The height of the slot that holds the gate's Try Again (verifyBtn: 12 + 12
// padding, a 16-pt line, a 1.5 border each side), so it appearing never moves the pad.
const GATE_ACTION_SLOT_HEIGHT = 52;

/**
 * A PIN write or check in these settings failed (a store, or the PIN hardware,
 * refused). Said by name: a phone whose secure hardware cannot hold the PIN key
 * is told so (`pin.hardware_unavailable`, no PIN is kept in software), anything
 * else is "nothing changed, try again".
 */
function alertPinFailure(step: string, err: unknown): void {
  // teardownLog: a line naming the duress PIN says there is one.
  teardownLog.error("appLock.pin_update_failed", err, { step });
  if (err instanceof PinHardwareUnavailableError) {
    showAlert("PIN unavailable", formatUserError(pinHardwareUnavailable));
  } else {
    showAlert("PIN not changed", formatUserError(pinSetFailed));
  }
}

/**
 * Choosing Vanish as a destruct action says what it needs.
 * A vanish must do what it says, so with no connection it waits
 * for one (`pendingVanish`) rather than quietly becoming a local wipe — and
 * the owner who needs the phone wiped offline is pointed at Forget here.
 */
function confirmVanishNeedsConnection(
  trigger: string,
  useVanish: () => void,
  useForget: () => void,
): void {
  showAlert(
    "Vanish needs a connection",
    "Vanish deletes your account everywhere — on this phone, on your other devices and on the network — and it only works while this phone is online.\n\n" +
      `If ${trigger} with no connection, nothing is deleted yet: the deletion runs by itself the next time AnChat is open with a connection, and until then everything stays on this phone.\n\n` +
      "If this phone must be wiped even without a connection, choose Forget this device instead.",
    [
      { text: "Cancel", style: "cancel" },
      { text: "Choose Forget", onPress: useForget },
      { text: "Use Vanish", style: "destructive", onPress: useVanish },
    ],
  );
}

/**
 * The PIN gate of the settings. The same PIN, counter and lockout as
 * the lock screen and the step-up: the entry and the lockout the pad draws are
 * the step-up's (`useStepUpPinEntry`), so a lockout counts down here, shuts the
 * pad and reopens it at 0, is read when the gate opens and when the app returns,
 * and a check that cannot run is said as itself with a Try Again. A duress PIN is
 * a wrong PIN here, as in the step-up.
 */
function PinGate({
  rootId,
  length,
  lockApp,
  onUnlocked,
  styles,
}: {
  rootId: string;
  length: PinLength;
  lockApp: () => Promise<void>;
  onUnlocked: () => void;
  styles: ReturnType<typeof makeStyles>;
}) {
  const entry = useStepUpPinEntry({
    rootId,
    onOk: onUnlocked,
    onDestruct: action => {
      void runDestructBehindLock(rootId, action, lockApp);
    },
  });
  const { lockout } = entry;
  const { theme } = useTheme();
  // Every row is always drawn, the transient ones in fixed slots (PinSlot.tsx),
  // so a wrong PIN, a lockout or a Try Again never moves the pad.
  return (
    <>
      <View style={lockout.padClosed ? styles.gatePadClosed : styles.gatePadOpen}>
        <PinPad
          length={length}
          onComplete={entry.onComplete}
          error={entry.shake}
          onErrorHandled={entry.clearShake}
          busy={entry.checking}
          disabled={lockout.padClosed}
        />
      </View>
      <PinStatusLine
        text={entry.line || null}
        lines={2}
        color={theme.colors.textSecondary}
        style={styles.gateLineSlot}
      />
      <PinStatusLine
        text={lockout.remainingMs !== null ? pinLockoutMessage(lockout.remainingMs) : null}
        lines={1}
        color={theme.colors.error}
        style={styles.gateLineSlot}
      />
      <PinSlot height={GATE_ACTION_SLOT_HEIGHT}>
        {lockout.unreadable ? (
          <Pressable style={styles.verifyBtn} onPress={() => void lockout.reread()}>
            <Text style={styles.verifyText}>{TRY_AGAIN_LABEL}</Text>
          </Pressable>
        ) : null}
      </PinSlot>
    </>
  );
}

/**
 * The PIN prompt of these settings (set, confirm, change, duress). On the last
 * digit it shows the pad's busy state while the PIN is checked or written; Cancel
 * stays where it is (disabled, not drawn) so the pad does not drop by its height.
 */
function PinPromptOverlay({
  title,
  length,
  busy,
  onSubmit,
  onCancel,
  styles,
}: {
  title: string;
  length: PinLength;
  busy: boolean;
  onSubmit: (pin: string) => void;
  onCancel: () => void;
  styles: ReturnType<typeof makeStyles>;
}) {
  return (
    <View style={styles.promptOverlay}>
      <Text style={styles.promptTitle}>{title}</Text>
      <PinPad length={length} onComplete={onSubmit} busy={busy} />
      <Pressable
        style={[styles.cancelBtn, busy && styles.cancelBtnHidden]}
        onPress={onCancel}
        disabled={busy}
        accessibilityElementsHidden={busy}
        importantForAccessibility={busy ? "no-hide-descendants" : "auto"}
      >
        <Text style={styles.cancelText}>Cancel</Text>
      </Pressable>
    </View>
  );
}

export default function AppLockScreen() {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const router = useGuardedRouter();
  const {
    availability,
    refreshBiometricAvailability,
    refreshMethod,
    setBackgroundLockSuppressed,
    logout: lockApp,
  } = useBiometricAuth();

  const [settings, setSettings] = useState<AppLockSettings | null>(null);
  // The stored settings could not be READ. Not "off": the screen says
  // so and offers the read again, and nothing here can be changed meanwhile.
  const [loadFailed, setLoadFailed] = useState<"transient" | "corrupt" | "outdated" | null>(null);
  const [pinLen, setPinLen] = useState<PinLength>(4);
  // Gate: when a PIN is set, the App Lock settings are hidden behind the current
  // PIN (you must enter it to view/change them).
  const [gateUnlocked, setGateUnlocked] = useState(false);
  const rootId = authStore.getState().rootId;

  // PIN-prompt overlay (promise-based): askPin(title,length) resolves with the
  // entered PIN or null on cancel.
  const [prompt, setPrompt] = useState<{
    title: string;
    length: PinLength;
    resolve: (pin: string | null) => void;
    busy: boolean;
  } | null>(null);

  const reload = useCallback(async () => {
    // Opening this screen IS the user asking what their lock state is, so answer
    // with a fresh reading rather than the one taken at launch. Without this,
    // enrolling a fingerprint and coming straight here left the app insisting
    // biometrics were unavailable — it would not even let the method be chosen —
    // until the process was killed. The mirror image of being locked OUT by the
    // same stale value, and the same fix: read it where the answer matters.
    const read = await refreshBiometricAvailability();
    let s: AppLockSettings;
    let len: PinLength;
    try {
      s = await getActiveAppLockSettings();
      len = rootId ? ((await getPinLength(rootId)) ?? 4) : 4;
    } catch (err) {
      logger.error("appLock.settings_load_failed", { err: String(err) });
      setSettings(null);
      setLoadFailed(
        err instanceof AppLockStoreCorruptError
          ? "corrupt"
          : err instanceof PinRecordOutdatedError
            ? "outdated"
            : "transient",
      );
      return;
    }
    setLoadFailed(null);
    // Set length BEFORE settings so the gate/length UI never flashes the wrong
    // digit count on first paint.
    setPinLen(len);
    setSettings(s);
    // Gate the settings behind the active method's verification (PIN entry or a
    // biometric prompt) so changing them — including turning the lock OFF —
    // always requires proving ownership. "off" (or biometric on a device that
    // can authenticate its owner by no means at all) has nothing to verify →
    // open. A check that THREW is not "no way to authenticate": the gate stays
    // shut. Only ever OPENS the gate; once unlocked it stays unlocked
    // for this visit even as the method changes.
    if (s.method === "off" || (s.method === "biometric" && ownerCannotAuthenticate(read))) {
      setGateUnlocked(true);
    }
  }, [rootId, refreshBiometricAvailability]);

  // Biometric gate: verify with Face ID / Touch ID before revealing the settings.
  //
  // Two independent doubling causes, both handled here:
  //  1. The auto-trigger effect below can fire more than once (dep-resolution
  //     ordering / dev StrictMode double-invoke) → the in-flight ref (claimed
  //     synchronously before the await) makes a second call bail.
  //  2. THIS prompt sends the app to inactive/background, which the main App-Lock
  //     gate (BiometricAuthContext) reads as a genuine leave and RE-LOCKS on
  //     return → a SECOND Face ID from the main gate. Suppress the background-lock
  //     for the prompt's duration (the same seam the image picker uses),
  //     releasing after a settle window to absorb the trailing inactive→active blip.
  const gateInFlightRef = useRef(false);
  const runBiometricGate = useCallback(async () => {
    if (gateInFlightRef.current) return;
    gateInFlightRef.current = true;
    setBackgroundLockSuppressed(true);
    try {
      const res = await LocalAuthentication.authenticateAsync({
        promptMessage: "Verify to change App Lock settings",
        fallbackLabel: "Use device passcode",
      });
      if (res.success) setGateUnlocked(true);
    } catch {
      /* user cancelled / unavailable — stay gated */
    } finally {
      gateInFlightRef.current = false;
      setTimeout(() => setBackgroundLockSuppressed(false), 1000);
    }
  }, [setBackgroundLockSuppressed]);

  // Auto-trigger the biometric gate once the method is known to be biometric.
  useEffect(() => {
    if (settings?.method === "biometric" && !gateUnlocked && ownerCanAuthenticate(availability)) {
      void runBiometricGate();
    }
  }, [settings?.method, gateUnlocked, availability, runBiometricGate]);
  useEffect(() => {
    void reload();
  }, [reload]);

  const commit = useCallback(
    async (patch: Partial<AppLockSettings>) => {
      if (!rootId) return;
      const next = await updateAppLockSettings(rootId, patch);
      setSettings(next);
      await refreshMethod();
    },
    [rootId, refreshMethod],
  );

  const askPin = useCallback(
    (title: string, length: PinLength) =>
      new Promise<string | null>(resolve => setPrompt({ title, length, resolve, busy: false })),
    [],
  );
  // On the final digit: resolve the promise so the flow continues, but KEEP the
  // overlay up showing a spinner (busy) — the KDF that follows then has visible
  // feedback instead of the overlay vanishing on the last digit. The flow closes
  // it via dismissPrompt() (or the next askPin replaces it).
  const submitPrompt = useCallback((pin: string) => {
    setPrompt(p => {
      p?.resolve(pin);
      return p ? { ...p, busy: true } : null;
    });
  }, []);
  const cancelPrompt = useCallback(() => {
    setPrompt(p => {
      p?.resolve(null);
      return null;
    });
  }, []);
  const dismissPrompt = useCallback(() => setPrompt(null), []);

  // ── Set / change PIN ──────────────────────────────────────────────────────
  const runSetPin = useCallback(
    async (length: PinLength): Promise<boolean> => {
      if (!rootId) return false;
      try {
        const p1 = await askPin(`Choose a ${length}-digit PIN`, length);
        if (!p1) return false;
        const p2 = await askPin("Confirm your PIN", length);
        if (p2 == null) return false;
        if (p2 !== p1) {
          dismissPrompt();
          showAlert("PINs don't match", "Please try again.");
          return false;
        }
        // The confirm prompt is showing its spinner (submitPrompt) while the PIN
        // is written: Argon2id and the hardware key run off the JS thread.
        await setPin(rootId, p1, length);
        await reload();
        // Refresh the CONTEXT too, so the lock screen picks up the new length
        // (bug: change 4→6 but lock still asked for 4).
        await refreshMethod();
        return true;
      } catch (err) {
        alertPinFailure("set", err);
        return false;
      } finally {
        dismissPrompt();
      }
    },
    [rootId, askPin, reload, refreshMethod, dismissPrompt],
  );

  const chooseMethod = useCallback(
    async (method: AppLockSettings["method"]) => {
      if (!rootId || !settings) return;
      if (method === settings.method) return;

      if (method === "off") {
        showAlert(
          "Turn off App Lock?",
          "Anyone with access to your device will be able to open the app and read your chats.",
          [
            { text: "Cancel", style: "cancel" },
            {
              text: "Turn Off",
              style: "destructive",
              onPress: () => {
                void (async () => {
                  try {
                    await clearPin(rootId);
                  } catch (err) {
                    alertPinFailure("clear", err);
                    return;
                  }
                  await commit({
                    method: "off",
                    destruct: {
                      onFails: { ...settings.destruct.onFails, enabled: false },
                      duress: { ...settings.destruct.duress, enabled: false },
                    },
                  });
                })();
              },
            },
          ],
        );
        return;
      }

      if (method === "biometric") {
        // Read it again HERE, not from the value this render closed over: the
        // user may have walked to the device's own Settings and enrolled since
        // this screen loaded, and refusing a method that now works is exactly
        // the dead end this is fixing.
        const read = await refreshBiometricAvailability();
        if (read.status === "failed") {
          showAlert("Biometrics", formatUserError(biometricCheckFailed));
          return;
        }
        if (ownerCannotAuthenticate(read)) {
          showAlert(BIOMETRIC_REFUSED_TITLE, BIOMETRIC_REFUSED_BODY);
          return;
        }
        // Biometric and PIN are mutually exclusive — drop any PIN.
        try {
          await clearPin(rootId);
        } catch (err) {
          alertPinFailure("clear", err);
          return;
        }
        await commit({
          method: "biometric",
          destruct: {
            onFails: { ...settings.destruct.onFails, enabled: false },
            duress: { ...settings.destruct.duress, enabled: false },
          },
        });
        return;
      }

      // method === "pin" — let the user pick the length up front.
      showAlert("PIN length", "Choose your PIN length.", [
        { text: "Cancel", style: "cancel" },
        {
          text: "4 digits",
          onPress: () =>
            void (async () => {
              if (await runSetPin(4)) await commit({ method: "pin" });
            })(),
        },
        {
          text: "6 digits",
          onPress: () =>
            void (async () => {
              if (await runSetPin(6)) await commit({ method: "pin" });
            })(),
        },
      ]);
    },
    [rootId, settings, refreshBiometricAvailability, runSetPin, commit],
  );

  const changePin = useCallback(async () => {
    if (!rootId) return;
    const cur = await askPin("Enter current PIN", pinLen);
    if (!cur) return;
    let ok: boolean;
    try {
      ok = await matchesMainPin(rootId, cur); // prompt shows its spinner meanwhile
    } catch (err) {
      dismissPrompt();
      alertPinFailure("check", err);
      return;
    }
    if (!ok) {
      dismissPrompt();
      showAlert("Wrong PIN", "That isn't your current PIN.");
      return;
    }
    await runSetPin(pinLen); // owns its own prompt + dismiss
  }, [rootId, pinLen, askPin, runSetPin, dismissPrompt]);

  const changeLength = useCallback(
    async (length: PinLength) => {
      if (!rootId) return;
      if (length === pinLen) return;
      showAlert(`Use a ${length}-digit PIN?`, "You'll set a new PIN now.", [
        { text: "Cancel", style: "cancel" },
        {
          text: "Continue",
          onPress: () => {
            void runSetPin(length);
          },
        },
      ]);
    },
    [rootId, pinLen, runSetPin],
  );

  const setRequireUnlock = useCallback(
    (r: RequireUnlock) => {
      void commit({ requireUnlock: r });
    },
    [commit],
  );

  // ── Advanced: erase-after-N ────────────────────────────────────────────────
  const toggleErase = useCallback(
    (enabled: boolean) => {
      if (!settings) return;
      if (!enabled) {
        void commit({
          destruct: {
            onFails: { ...settings.destruct.onFails, enabled: false },
            duress: settings.destruct.duress,
          },
        });
        return;
      }
      showAlert(
        "Erase after failed attempts?",
        "After the chosen number of wrong PINs, the selected action runs automatically. Choose the action carefully — Vanish is permanent.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Enable",
            onPress: () =>
              void commit({
                destruct: {
                  onFails: { ...settings.destruct.onFails, enabled: true },
                  duress: settings.destruct.duress,
                },
              }),
          },
        ],
      );
    },
    [settings, commit],
  );

  const setEraseAfter = useCallback(
    (after: FailThreshold) => {
      if (!settings) return;
      void commit({
        destruct: {
          onFails: { ...settings.destruct.onFails, after },
          duress: settings.destruct.duress,
        },
      });
    },
    [settings, commit],
  );

  const setEraseAction = useCallback(
    (action: DestructAction) => {
      if (!settings) return;
      const apply = () =>
        void commit({
          destruct: {
            onFails: { ...settings.destruct.onFails, action },
            duress: settings.destruct.duress,
          },
        });
      if (action === "vanish") {
        confirmVanishNeedsConnection("the chosen number of wrong PINs is reached", apply, () =>
          setEraseAction("forgetDevice"),
        );
      } else {
        apply();
      }
    },
    [settings, commit],
  );

  // ── Advanced: duress PIN ───────────────────────────────────────────────────
  const toggleDuress = useCallback(
    (enabled: boolean) => {
      if (!rootId || !settings) return;
      if (!enabled) {
        void (async () => {
          try {
            await clearDuressPin(rootId);
          } catch (err) {
            alertPinFailure("clear_duress", err);
            return;
          }
          await commit({
            destruct: {
              onFails: settings.destruct.onFails,
              duress: { ...settings.destruct.duress, enabled: false },
            },
          });
        })();
        return;
      }
      showAlert(
        "Set a duress PIN?",
        "A SECOND PIN that, when entered, silently runs the chosen action instead of unlocking. Use it only under coercion.",
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Set It",
            onPress: () =>
              void (async () => {
                try {
                  const d1 = await askPin("Set your duress PIN", pinLen);
                  if (!d1) return;
                  const sameAsMain = await matchesMainPin(rootId, d1); // prompt busy meanwhile
                  if (sameAsMain) {
                    dismissPrompt();
                    showAlert(
                      "Choose a different PIN",
                      "The duress PIN must differ from your real PIN.",
                    );
                    return;
                  }
                  const d2 = await askPin("Confirm duress PIN", pinLen);
                  if (d2 !== d1) {
                    dismissPrompt();
                    showAlert("PINs don't match", "Please try again.");
                    return;
                  }
                  await setDuressPin(rootId, d1); // confirm prompt shows its spinner
                  await commit({
                    destruct: {
                      onFails: settings.destruct.onFails,
                      duress: { ...settings.destruct.duress, enabled: true },
                    },
                  });
                } catch (err) {
                  alertPinFailure("set_duress", err);
                } finally {
                  dismissPrompt();
                }
              })(),
          },
        ],
      );
    },
    [rootId, settings, pinLen, askPin, commit, dismissPrompt],
  );

  const setDuressAction = useCallback(
    (action: DestructAction) => {
      if (!settings) return;
      const apply = () =>
        void commit({
          destruct: {
            onFails: settings.destruct.onFails,
            duress: { ...settings.destruct.duress, action },
          },
        });
      if (action === "vanish") {
        confirmVanishNeedsConnection("the duress PIN is entered", apply, () =>
          setDuressAction("forgetDevice"),
        );
      } else {
        apply();
      }
    },
    [settings, commit],
  );

  const styles = makeStyles(theme);

  return (
    <View style={[styles.root, { backgroundColor: theme.colors.background }]}>
      <Stack.Screen options={{ headerShown: false }} />
      <InnerGlassHeader title="App Lock" onBackPress={() => router.back()} />

      {settings && !gateUnlocked && settings.method !== "off" ? (
        <View style={[styles.gate, { paddingTop: insets.top + HEADER_CLEARANCE }]}>
          {settings.method === "pin" ? (
            <>
              <Text style={styles.gateTitle}>Enter your PIN</Text>
              <Text style={styles.gateSub}>
                Confirm your current PIN to change App Lock settings.
              </Text>
              {rootId ? (
                <PinGate
                  rootId={rootId}
                  length={pinLen}
                  lockApp={lockApp}
                  onUnlocked={() => setGateUnlocked(true)}
                  styles={styles}
                />
              ) : null}
            </>
          ) : (
            <>
              <IconSymbol name="faceid" size={54} color={theme.colors.primary} />
              <Text style={[styles.gateTitle, { marginTop: 20 }]}>Verify to continue</Text>
              <Text style={styles.gateSub}>Authenticate to change App Lock settings.</Text>
              <Pressable style={styles.verifyBtn} onPress={runBiometricGate}>
                <Text style={styles.verifyText}>Verify</Text>
              </Pressable>
            </>
          )}
        </View>
      ) : (
        <ScrollView
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{ paddingTop: insets.top + HEADER_CLEARANCE, paddingBottom: 48 }}
        >
          {loadFailed && (
            <View style={styles.gate}>
              <Text style={styles.gateSub}>
                {formatUserError(
                  loadFailed === "corrupt"
                    ? lockSettingsDamaged
                    : loadFailed === "outdated"
                      ? pinRecordOutdated
                      : lockSettingsUnreadable,
                )}
              </Text>
              {loadFailed === "transient" && (
                <Pressable style={styles.verifyBtn} onPress={() => void reload()}>
                  <Text style={styles.verifyText}>{TRY_AGAIN_LABEL}</Text>
                </Pressable>
              )}
            </View>
          )}
          {settings && (
            <>
              <SectionLabel theme={theme}>Method</SectionLabel>
              <RadioRow
                theme={theme}
                icon="xmark.circle"
                label="Off"
                sub="No lock. Anyone with the device can open the app."
                selected={settings.method === "off"}
                onPress={() => chooseMethod("off")}
              />
              <RadioRow
                theme={theme}
                icon="faceid"
                label="Biometric"
                // The app never rewrites a method the owner chose; which
                // sentence says why it is or is not holding is biometricRowSub.
                sub={biometricRowSub(settings.method, availability)}
                selected={settings.method === "biometric"}
                onPress={() => chooseMethod("biometric")}
              />
              <RadioRow
                theme={theme}
                icon="lock.fill"
                label="PIN"
                sub="A 4- or 6-digit code."
                selected={settings.method === "pin"}
                onPress={() => chooseMethod("pin")}
              />

              {/* Nothing is gating while the method cannot gate, so do not offer
                timing for a lock that is not running. */}
              {canGate(settings.method, availability) && (
                <>
                  <SectionLabel theme={theme}>Require unlock</SectionLabel>
                  {(["immediately", "1min", "5min"] as RequireUnlock[]).map(r => (
                    <RadioRow
                      key={r}
                      theme={theme}
                      label={
                        r === "immediately"
                          ? "Immediately"
                          : r === "1min"
                            ? "After 1 minute"
                            : "After 5 minutes"
                      }
                      selected={settings.requireUnlock === r}
                      onPress={() => setRequireUnlock(r)}
                    />
                  ))}
                </>
              )}

              {settings.method === "pin" && (
                <>
                  <SectionLabel theme={theme}>PIN</SectionLabel>
                  <SegmentRow
                    theme={theme}
                    label="Length"
                    options={[
                      { key: 4, label: "4 digits" },
                      { key: 6, label: "6 digits" },
                    ]}
                    render={pinLen}
                    onSelect={k => changeLength(k as PinLength)}
                  />
                  <TapRow theme={theme} icon="key.fill" label="Change PIN" onPress={changePin} />

                  <SectionLabel theme={theme}>Advanced security</SectionLabel>
                  <ToggleRow
                    theme={theme}
                    icon="exclamationmark.triangle.fill"
                    label="Erase after failed attempts"
                    value={settings.destruct.onFails.enabled}
                    onToggle={toggleErase}
                  />
                  {settings.destruct.onFails.enabled && (
                    <>
                      <SegmentRow
                        theme={theme}
                        label="After"
                        options={[
                          { key: 5, label: "5" },
                          { key: 10, label: "10" },
                          { key: 15, label: "15" },
                        ]}
                        render={settings.destruct.onFails.after}
                        onSelect={k => setEraseAfter(k as FailThreshold)}
                      />
                      <ActionChooser
                        theme={theme}
                        value={settings.destruct.onFails.action}
                        onSelect={setEraseAction}
                      />
                    </>
                  )}

                  <ToggleRow
                    theme={theme}
                    icon="person.badge.key.fill"
                    label="Duress PIN"
                    value={settings.destruct.duress.enabled}
                    onToggle={toggleDuress}
                  />
                  {settings.destruct.duress.enabled && (
                    <ActionChooser
                      theme={theme}
                      value={settings.destruct.duress.action}
                      onSelect={setDuressAction}
                    />
                  )}
                </>
              )}
            </>
          )}
        </ScrollView>
      )}

      {prompt && (
        <PinPromptOverlay
          title={prompt.title}
          length={prompt.length}
          busy={prompt.busy}
          onSubmit={submitPrompt}
          onCancel={cancelPrompt}
          styles={styles}
        />
      )}
    </View>
  );
}

// ── Small presentational rows ───────────────────────────────────────────────
type AppTheme = ReturnType<typeof useTheme>["theme"];

function SectionLabel({ theme, children }: { theme: AppTheme; children: string }) {
  return (
    <Text
      style={{
        color: theme.colors.textSecondary,
        fontSize: 13,
        fontWeight: "600",
        marginTop: 22,
        marginBottom: 8,
        marginHorizontal: 20,
        textTransform: "uppercase",
        letterSpacing: 0.5,
      }}
    >
      {children}
    </Text>
  );
}

function RowShell({
  theme,
  onPress,
  children,
}: {
  theme: AppTheme;
  onPress?: () => void;
  children: React.ReactNode;
}) {
  return (
    <Pressable
      onPress={onPress}
      style={{
        flexDirection: "row",
        alignItems: "center",
        paddingVertical: 14,
        paddingHorizontal: 20,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.border,
        marginHorizontal: 12,
        marginBottom: 6,
        borderRadius: 14,
      }}
    >
      {children}
    </Pressable>
  );
}

function RadioRow({
  theme,
  icon,
  label,
  sub,
  selected,
  onPress,
}: {
  theme: AppTheme;
  icon?: string;
  label: string;
  sub?: string;
  selected: boolean;
  onPress: () => void;
}) {
  return (
    <RowShell theme={theme} onPress={onPress}>
      {icon && <IconSymbol name={icon as any} size={18} color={theme.colors.primary} />}
      <View style={{ flex: 1, marginLeft: icon ? 12 : 0 }}>
        <Text style={{ color: theme.colors.text, fontSize: 16 }}>{label}</Text>
        {sub && (
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12, marginTop: 2 }}>
            {sub}
          </Text>
        )}
      </View>
      {/* Reserve the checkmark's slot ALWAYS (fixed width) so selecting a row
          never shrinks the text column and reflows the description — otherwise the
          text visibly jumps when the tick appears. marginLeft keeps the copy a
          touch clear of the tick. */}
      <View style={{ width: 18, marginLeft: 12, alignItems: "center" }}>
        {selected && <IconSymbol name="checkmark" size={18} color={theme.colors.primary} />}
      </View>
    </RowShell>
  );
}

function TapRow({
  theme,
  icon,
  label,
  onPress,
}: {
  theme: AppTheme;
  icon: string;
  label: string;
  onPress: () => void;
}) {
  return (
    <RowShell theme={theme} onPress={onPress}>
      <IconSymbol name={icon as any} size={18} color={theme.colors.primary} />
      <Text style={{ color: theme.colors.text, fontSize: 16, flex: 1, marginLeft: 12 }}>
        {label}
      </Text>
      <IconSymbol name="chevron.right" size={14} color={theme.colors.textSecondary} />
    </RowShell>
  );
}

function ToggleRow({
  theme,
  icon,
  label,
  value,
  onToggle,
}: {
  theme: AppTheme;
  icon: string;
  label: string;
  value: boolean;
  onToggle: (v: boolean) => void;
}) {
  return (
    <RowShell theme={theme}>
      <IconSymbol name={icon as any} size={18} color={theme.colors.primary} />
      <Text style={{ color: theme.colors.text, fontSize: 16, flex: 1, marginLeft: 12 }}>
        {label}
      </Text>
      <Switch
        value={value}
        onValueChange={onToggle}
        trackColor={{ false: "#767577", true: theme.colors.primary }}
        thumbColor="#f4f3f4"
      />
    </RowShell>
  );
}

function SegmentRow({
  theme,
  label,
  options,
  render,
  onSelect,
}: {
  theme: AppTheme;
  label: string;
  options: { key: number; label: string }[];
  render: number;
  onSelect: (k: number) => void;
}) {
  return (
    <RowShell theme={theme}>
      <Text style={{ color: theme.colors.text, fontSize: 16, flex: 1 }}>{label}</Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {options.map(o => {
          const sel = o.key === render;
          return (
            <Pressable
              key={o.key}
              onPress={() => onSelect(o.key)}
              style={{
                paddingVertical: 6,
                paddingHorizontal: 14,
                borderRadius: 10,
                backgroundColor: sel ? theme.colors.primary : theme.colors.background,
                borderWidth: sel ? 0 : StyleSheet.hairlineWidth,
                borderColor: theme.colors.border,
              }}
            >
              <Text
                style={{
                  color: sel ? theme.colors.background : theme.colors.text,
                  fontWeight: "600",
                }}
              >
                {o.label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </RowShell>
  );
}

function ActionChooser({
  theme,
  value,
  onSelect,
}: {
  theme: AppTheme;
  value: DestructAction;
  onSelect: (a: DestructAction) => void;
}) {
  return (
    <>
      <RadioRow
        theme={theme}
        label="Forget this device"
        sub="Wipes this account from THIS device only. Local — works with no connection. Reversible: re-import to restore."
        selected={value === "forgetDevice"}
        onPress={() => onSelect("forgetDevice")}
      />
      <RadioRow
        theme={theme}
        label="Vanish everywhere"
        sub="Permanently deletes the account and all its data from every device. Needs a connection: with none, it waits and runs by itself the next time AnChat is open with a connection. Irreversible."
        selected={value === "vanish"}
        onPress={() => onSelect("vanish")}
      />
    </>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    root: { flex: 1 },
    promptOverlay: {
      ...StyleSheet.absoluteFill,
      backgroundColor: theme.colors.background,
      alignItems: "center",
      justifyContent: "center",
      paddingHorizontal: 24,
      zIndex: 10000,
    },
    promptTitle: {
      fontSize: 20,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 32,
      textAlign: "center",
    },
    cancelBtn: { marginTop: 28, paddingVertical: 10, paddingHorizontal: 24 },
    // Kept in the layout while the PIN is checked, so the pad does not move.
    cancelBtnHidden: { opacity: 0 },
    cancelText: { color: theme.colors.textSecondary, fontSize: 16 },
    gate: { flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 24 },
    gateTitle: {
      fontSize: 20,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 8,
      textAlign: "center",
    },
    gateSub: {
      fontSize: 14,
      color: theme.colors.textSecondary,
      marginBottom: 32,
      textAlign: "center",
    },
    gatePadOpen: { width: "100%", alignItems: "center" },
    gatePadClosed: { width: "100%", alignItems: "center", opacity: 0.4 },
    // The gate's status slots (PinSlot.tsx): fixed heights, margins only here.
    gateLineSlot: { marginTop: 12 },
    verifyBtn: {
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      paddingVertical: 12,
      paddingHorizontal: 36,
      borderRadius: 24,
    },
    verifyText: { color: theme.colors.primary, fontSize: 16, fontWeight: "700" },
  });
