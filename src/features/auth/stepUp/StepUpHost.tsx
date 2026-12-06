/**
 * StepUpHost — the UI half of step-up authentication.
 *
 * `requireStepUp` asks the phone's own screen lock itself; the system draws
 * that prompt. The two things the system cannot draw live here: the App Lock
 * PIN pad, and the "this phone is unprotected" warning. Mounted ONCE in the
 * root layout; it registers itself with `requireStepUp`, which awaits it.
 *
 * ── WHERE IT RENDERS ────────────────────────────────────────────────────────
 *
 * The step-up is asked from inside native modals (the send sheets are
 * `AppModal`s), so it has to land above one — and an in-tree View cannot.
 *
 *  - iOS: a `<Modal>` from here would be presented by the root view controller,
 *    which is already presenting the sheet, and UIKit refuses the second
 *    presentation. `FullWindowOverlay` adds its container straight onto the
 *    key window, above the presented sheet. It is mounted only while a prompt
 *    is up, so it is always added after — and therefore over — the sheet.
 *  - Android: a `<Modal>` is a Dialog window, and one shown later stacks over
 *    one shown earlier. `LockAwareModal`, as everywhere.
 *
 * ── AND THE APP LOCK ────────────────────────────────────────────────────────
 *
 * Neither surface can sit under the in-tree app lock, and a step-up
 * pending across a re-lock has no business surviving it. So when the lock or
 * the removed-device cover comes up, the pending prompt is answered "no" and
 * taken down. The user unlocks and taps the action again.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Platform, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { FullWindowOverlay } from "react-native-screens";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useTheme } from "@/ui/theme";
import { IconSymbol } from "@/ui/IconSymbol";
import { LockAwareModal } from "@/ui/LockAwareModal";
import { useGuardedRouter } from "@/shared/hooks/useGuardedRouter";
import { useBiometricAuth } from "@/providers/BiometricAuthContext";
import { useAppLockActive } from "@/features/auth/appLock/appLockVisibility";
import { PinPad } from "@/features/auth/appLock/PinPad";
import { PinSlot, PinStatusLine } from "@/features/auth/appLock/PinSlot";
import { TRY_AGAIN_LABEL, pinLockoutMessage } from "@/features/auth/appLock/lockCopy";
import { runDestructBehindLock } from "./stepUpDestruct";
import type { DestructAction, PinLength } from "@/features/auth/appLock/types";
import { logger } from "@/infrastructure/logger";
import { registerStepUpHost, type StepUpHostHandle, type UnprotectedChoice } from "./requireStepUp";
import { useStepUpPinEntry } from "./useStepUpPinEntry";

const APP_LOCK_SETUP_ROUTE = "/settings/app-lock";

type PinPrompt = {
  kind: "pin";
  reason: string;
  rootId: string;
  length: PinLength;
  resolve: (ok: boolean) => void;
};
type UnprotectedPrompt = {
  kind: "unprotected";
  reason: string;
  resolve: (choice: UnprotectedChoice) => void;
};
type Prompt = PinPrompt | UnprotectedPrompt;

type AppTheme = ReturnType<typeof useTheme>["theme"];

/** The answer for a prompt nobody answered: no. */
function answerNo(p: Prompt): void {
  if (p.kind === "pin") p.resolve(false);
  else p.resolve("cancel");
}

export function StepUpHost(): React.ReactElement | null {
  const router = useGuardedRouter();
  const { setBackgroundLockSuppressed, logout: lockApp } = useBiometricAuth();
  const covered = useAppLockActive();
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  // The prompt being answered, read by the handlers at the moment they fire —
  // never through a render closure, so an answer can only settle the prompt
  // that is actually on screen, and only once.
  const promptRef = useRef<Prompt | null>(null);

  const take = useCallback((): Prompt | null => {
    const p = promptRef.current;
    promptRef.current = null;
    setPrompt(null);
    return p;
  }, []);

  const open = useCallback((next: Prompt) => {
    // requireStepUp runs one at a time, so this is never expected to replace
    // a live prompt. If it ever does, the replaced one is answered "no" rather
    // than left hanging.
    const prev = promptRef.current;
    promptRef.current = next;
    setPrompt(next);
    if (prev) answerNo(prev);
  }, []);

  useEffect(() => {
    const handle: StepUpHostHandle = {
      askPin: req => new Promise<boolean>(resolve => open({ kind: "pin", ...req, resolve })),
      warnUnprotected: req =>
        new Promise<UnprotectedChoice>(resolve => open({ kind: "unprotected", ...req, resolve })),
      openAppLockSetup: () => router.push(APP_LOCK_SETUP_ROUTE),
      setBackgroundLockSuppressed,
    };
    return registerStepUpHost(handle);
  }, [open, router, setBackgroundLockSuppressed]);

  // Unmounted with a prompt up: answer it, so the caller is not left awaiting.
  useEffect(
    () => () => {
      const p = promptRef.current;
      promptRef.current = null;
      if (p) answerNo(p);
    },
    [],
  );

  useEffect(() => {
    if (!covered || !prompt) return;
    const p = take();
    if (!p) return;
    logger.info("stepUp.cancelled_by_cover", { kind: p.kind });
    answerNo(p);
  }, [covered, prompt, take]);

  const finishPin = useCallback(
    (ok: boolean) => {
      const p = take();
      if (p?.kind === "pin") p.resolve(ok);
    },
    [take],
  );

  const destruct = useCallback(
    (rootId: string, action: DestructAction) => {
      // Take the prompt down first, then lock and wipe: the step-up was not
      // passed. The same executor the lock screen uses; an erase clears the
      // session and routes to login on its own.
      finishPin(false);
      void runDestructBehindLock(rootId, action, lockApp);
    },
    [finishPin, lockApp],
  );

  const finishUnprotected = useCallback(
    (choice: UnprotectedChoice) => {
      const p = take();
      if (p?.kind === "unprotected") p.resolve(choice);
    },
    [take],
  );

  if (!prompt || covered) return null;

  const cancel = () => (prompt.kind === "pin" ? finishPin(false) : finishUnprotected("cancel"));

  return (
    <Surface onRequestClose={cancel}>
      {prompt.kind === "pin" ? (
        <PinStep prompt={prompt} onDone={finishPin} onDestruct={destruct} />
      ) : (
        <UnprotectedStep reason={prompt.reason} onChoose={finishUnprotected} />
      )}
    </Surface>
  );
}

function Surface({
  children,
  onRequestClose,
}: {
  children: React.ReactNode;
  onRequestClose: () => void;
}) {
  if (Platform.OS === "ios") {
    return (
      <FullWindowOverlay>
        <View style={StyleSheet.absoluteFill}>{children}</View>
      </FullWindowOverlay>
    );
  }
  return (
    <LockAwareModal
      visible
      transparent
      statusBarTranslucent
      animationType="fade"
      onRequestClose={onRequestClose}
    >
      {children}
    </LockAwareModal>
  );
}

// ── The App Lock PIN ────────────────────────────────────────────────────────

// The height of the slot that holds Try Again (retry: 12 + 12 padding, a 16-pt
// line, a 1.5 border each side), so it appearing never moves the pad.
const RETRY_SLOT_HEIGHT = 52;

function PinStep({
  prompt,
  onDone,
  onDestruct,
}: {
  prompt: PinPrompt;
  onDone: (ok: boolean) => void;
  onDestruct: (rootId: string, action: DestructAction) => void;
}) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const styles = makeStyles(theme);
  // The entry, its outcome and the lockout the pad draws are shared with the
  // App Lock settings gate: the pad is shut while a lockout runs,
  // while it has not been read, and when it cannot be.
  const entry = useStepUpPinEntry({
    rootId: prompt.rootId,
    onOk: () => onDone(true),
    onDestruct: action => onDestruct(prompt.rootId, action),
    // Anything the entry does not name ends the prompt: nothing passed.
    onUnexpected: () => onDone(false),
  });
  const { lockout } = entry;

  // Every row is always drawn, the transient ones in fixed slots (PinSlot.tsx),
  // so a wrong PIN, a lockout or a Try Again never moves the pad.
  return (
    <View
      style={[styles.pinScreen, { paddingTop: insets.top + 24, paddingBottom: insets.bottom + 16 }]}
    >
      <View style={styles.pinContent}>
        <IconSymbol name="lock.fill" size={40} color={theme.colors.primary} />
        <Text style={styles.pinTitle}>Enter your PIN</Text>
        <Text style={styles.pinReason}>{prompt.reason}</Text>
        <PinStatusLine
          text={entry.line || null}
          lines={2}
          color={theme.colors.error}
          style={styles.pinErrorSlot}
        />
        <PinStatusLine
          text={lockout.remainingMs !== null ? pinLockoutMessage(lockout.remainingMs) : null}
          lines={1}
          color={theme.colors.error}
          style={styles.pinLockoutSlot}
        />
        <View style={lockout.padClosed ? styles.padClosed : styles.padOpen}>
          <PinPad
            length={prompt.length}
            onComplete={entry.onComplete}
            error={entry.shake}
            onErrorHandled={entry.clearShake}
            busy={entry.checking}
            disabled={lockout.padClosed}
          />
        </View>
        <PinSlot height={RETRY_SLOT_HEIGHT} style={styles.retrySlot}>
          {lockout.unreadable ? (
            <TouchableOpacity
              style={styles.retry}
              onPress={() => void lockout.reread()}
              activeOpacity={0.7}
            >
              <Text style={styles.retryText}>{TRY_AGAIN_LABEL}</Text>
            </TouchableOpacity>
          ) : null}
        </PinSlot>
      </View>
      <TouchableOpacity
        style={styles.cancel}
        onPress={() => onDone(false)}
        disabled={entry.checking}
        activeOpacity={0.7}
      >
        <Text style={styles.cancelText}>Cancel</Text>
      </TouchableOpacity>
    </View>
  );
}

// ── No protection of any kind ───────────────────────────────────────────────

function UnprotectedStep({
  reason,
  onChoose,
}: {
  reason: string;
  onChoose: (choice: UnprotectedChoice) => void;
}) {
  const { theme } = useTheme();
  const styles = makeStyles(theme);
  const c = theme.colors;

  return (
    <View style={styles.backdrop}>
      <View style={styles.card}>
        <Text style={styles.cardReason}>{reason}</Text>
        <Text style={styles.cardTitle}>This phone is unprotected</Text>
        <Text style={styles.cardBody}>
          It has no screen lock, no fingerprint or face unlock, and no App Lock PIN. Anyone holding
          this phone can do this without proving it is you. Set up App Lock to require a PIN first.
        </Text>
        <TouchableOpacity
          style={[styles.button, { borderColor: c.primary }]}
          onPress={() => onChoose("setup")}
          activeOpacity={0.7}
        >
          <Text style={[styles.buttonText, { color: c.primary }]}>Set up App Lock</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.button, { borderColor: c.error }]}
          onPress={() => onChoose("continue")}
          activeOpacity={0.7}
        >
          <Text style={[styles.buttonText, { color: c.error }]}>Continue anyway</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.cancel}
          onPress={() => onChoose("cancel")}
          activeOpacity={0.7}
        >
          <Text style={styles.cancelText}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    pinScreen: {
      flex: 1,
      backgroundColor: theme.colors.background,
      paddingHorizontal: 24,
    },
    pinContent: { flex: 1, alignItems: "center", justifyContent: "center" },
    pinTitle: {
      fontSize: 24,
      fontWeight: "600",
      color: theme.colors.text,
      marginTop: 20,
      marginBottom: 8,
      textAlign: "center",
    },
    pinReason: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      textAlign: "center",
      marginBottom: 16,
    },
    // The status slots (PinSlot.tsx): fixed heights, margins only here.
    pinErrorSlot: { marginBottom: 8 },
    pinLockoutSlot: { marginBottom: 16 },
    padOpen: { width: "100%", alignItems: "center" },
    padClosed: { width: "100%", alignItems: "center", opacity: 0.4 },
    retry: {
      borderWidth: 1.5,
      borderColor: theme.colors.primary,
      paddingVertical: 12,
      paddingHorizontal: 32,
      borderRadius: 24,
      alignItems: "center",
    },
    retrySlot: { marginTop: 16 },
    retryText: { color: theme.colors.primary, fontSize: 16, fontWeight: "700" },
    backdrop: {
      flex: 1,
      justifyContent: "center",
      paddingHorizontal: 24,
      backgroundColor: "rgba(0,0,0,0.72)",
    },
    card: {
      borderRadius: 16,
      borderWidth: 1,
      padding: 20,
      backgroundColor: theme.colors.surface,
      borderColor: theme.colors.error,
    },
    cardReason: { fontSize: 14, color: theme.colors.textSecondary, marginBottom: 6 },
    cardTitle: { fontSize: 18, fontWeight: "700", color: theme.colors.error, marginBottom: 10 },
    cardBody: { fontSize: 15, lineHeight: 21, color: theme.colors.text, marginBottom: 20 },
    button: {
      borderWidth: 1,
      borderRadius: 12,
      paddingVertical: 12,
      alignItems: "center",
      marginBottom: 10,
    },
    buttonText: { fontSize: 16, fontWeight: "600" },
    cancel: { paddingVertical: 12, alignItems: "center" },
    cancelText: { fontSize: 15, color: theme.colors.textSecondary },
  });
