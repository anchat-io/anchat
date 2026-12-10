import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  AppState,
  BackHandler,
  Keyboard,
  ScrollView,
} from "react-native";
import { Spinner } from "@/ui/motion";
import { showAlert } from "@/shared/alert";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as LocalAuthentication from "expo-local-authentication";
import { useTheme } from "@/ui/theme";
import { useBiometricAuth } from "./BiometricAuthContext";
import { IconSymbol } from "@/ui/IconSymbol";
import { PinPad } from "@/features/auth/appLock/PinPad";
import { PinStatusLine } from "@/features/auth/appLock/PinSlot";
import { authStore } from "@/state/stores/authStore";
import { getAuthOrigin, authOriginHint } from "@/features/auth/appLock/authOrigin";
import { biometricUsable, lockBody } from "@/features/auth/appLock/lockGate";
import { padShut } from "@/features/auth/appLock/lockoutCountdown";
import { useLockoutRemaining } from "@/features/auth/appLock/useLockoutRemaining";
import { useLockPrompt } from "@/features/auth/appLock/useLockPrompt";
import {
  CHECKING_LABEL,
  PASSCODE_ONLY_LABEL,
  PASSCODE_ONLY_PROMPT,
  REMOVE_ACCOUNT_TITLE,
  REMOVE_FROM_DEVICE_LABEL,
  RESET_PIN_BACK_LABEL,
  RESET_PIN_CHOOSE_TITLE,
  RESET_PIN_CONFIRM_TITLE,
  RESET_PIN_CONTINUE_LABEL,
  RESET_PIN_MISMATCH,
  RESET_PIN_OTHER_LENGTH,
  RESET_PIN_WITH_PHRASE_LABEL,
  RESET_PIN_WORDS_TITLE,
  TRY_AGAIN_LABEL,
  pinLockoutMessage,
} from "@/features/auth/appLock/lockCopy";
import { isRecoveryPhrase } from "@/features/auth/appLock/outdatedPinReset";
import { WordInput } from "@/features/auth/components/WordInput";
import {
  biometricCheckFailed,
  formatUserError,
  lockSettingsDamaged,
  lockSettingsUnreadable,
  pinRecordOutdated,
  pinRecordOutdatedNoPhrase,
  pinResetFailed,
  recoveryPhraseNotThisAccount,
  recoveryPhraseNotValid,
  type FriendlyError,
} from "@/shared/errorMessages";

interface BiometricLockScreenProps {
  visible: boolean;
  /**
   * Drawn at rest while the device's keyguard is locked (gateSurfaces' `lockMayPrompt` false):
   * no prompt starts from any path (shown, return to the foreground, Try Again, the PIN pad) and
   * no input is taken. When it ends, each body prompts as a return to the foreground does.
   */
  held: boolean;
}

type AppTheme = ReturnType<typeof useTheme>["theme"];

const makeStyles = (theme: AppTheme) =>
  StyleSheet.create({
    lockScreen: {
      ...StyleSheet.absoluteFill,
      backgroundColor: theme.colors.background,
      zIndex: 9999,
      elevation: 9999,
    },
    safeArea: { flex: 1 },
    content: { flex: 1, justifyContent: "center", alignItems: "center", paddingHorizontal: 24 },
    iconContainer: { marginBottom: 32, alignItems: "center", justifyContent: "center" },
    title: {
      fontSize: 24,
      fontWeight: "600",
      color: theme.colors.text,
      marginBottom: 12,
      textAlign: "center",
    },
    subtitle: {
      fontSize: 16,
      color: theme.colors.textSecondary,
      marginBottom: 32,
      textAlign: "center",
      lineHeight: 24,
    },
    errorText: {
      fontSize: 14,
      color: theme.colors.error,
      marginBottom: 24,
      textAlign: "center",
      lineHeight: 20,
      minHeight: 20,
    },
    // The PIN body's status slots (PinSlot.tsx): fixed heights, margins only here.
    pinErrorSlot: { marginBottom: 8 },
    pinLockoutSlot: { marginBottom: 16 },
    padLocked: { width: "100%", alignItems: "center", opacity: 0.4 },
    padOpen: { width: "100%", alignItems: "center" },
    // The app's main button (signup's UsernameForm `button`, the Update AnChat screen): filled
    // in the primary colour, the full width, dark text. The outlined pill read as a secondary
    // action on the one screen where it is the only way in (owner).
    retryButton: {
      alignSelf: "stretch",
      backgroundColor: theme.colors.primary,
      paddingVertical: theme.spacing.md,
      borderRadius: theme.borderRadius.lg,
      alignItems: "center",
      justifyContent: "center",
      marginBottom: 12,
    },
    retryButtonText: {
      color: "#000000",
      fontSize: theme.typography.fontSize.lg,
      fontWeight: "700",
      letterSpacing: 0.3,
    },
    loadingContainer: { alignItems: "center" },
    loadingText: { marginTop: 12, fontSize: 14, color: theme.colors.textSecondary },
    forgotLink: { marginTop: 28, paddingVertical: 8 },
    forgotText: {
      color: theme.colors.textSecondary,
      fontSize: 15,
      textDecorationLine: "underline",
    },
  });

type LockStyles = ReturnType<typeof makeStyles>;

export function BiometricLockScreen({ visible, held }: BiometricLockScreenProps) {
  const { theme } = useTheme();
  // The insets come from the provider, known at the first render: the native
  // SafeAreaView this used applies them only once it is attached to a window
  // (Fabric: a state update after mount), so every time the lock appeared its
  // centred column was drawn a frame without them and then moved down by half
  // the difference of the top and bottom insets.
  const insets = useSafeAreaInsets();
  const {
    method,
    pinLength,
    authenticate,
    retryAuthenticate,
    unlockWithPin,
    pinLockoutUntil,
    refreshPinLockout,
    forgotPin,
    outdatedPinPhraseAvailable,
    resetOutdatedPinWithPhrase,
    isAuthenticating,
    error,
    availability,
    lockUnreadable,
    retryLockCheck,
  } = useBiometricAuth();

  // ── The keyboard of the screen underneath goes with it. The lock is an in-tree
  // overlay: the app stays mounted below it, so a field that had focus when the
  // app locked kept the keyboard open over the lock. Its own
  // word fields (the damaged-lock body) take focus after this, by a tap. ──
  useEffect(() => {
    if (visible) Keyboard.dismiss();
  }, [visible]);

  // ── Android: swallow the hardware back button while locked (both modes). ──
  useEffect(() => {
    if (!visible) return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => true);
    return () => sub.remove();
  }, [visible]);

  const styles = makeStyles(theme);

  // FLOOR. The shell below is opaque, full-screen, elevation 9999, and
  // swallows the Back button. If the body inside it can render NOTHING, painting
  // it produces a black window with no content and no way out — force-kill only.
  // That is not a hypothetical: the biometric body returned null on a device
  // with no enrolment while this shell painted anyway, and that was the bug.
  //
  // So every state resolves to a body (`lockBody`, lockGate.ts, held by a test
  // over all of them), and the state with nothing to ask yet — a biometric lock
  // whose availability has not been read — resolves to the COVER, never to null
  // while the lock is showing.
  //
  // A check that THREW is its own state with its own body: the lock
  // stands (we do not know the phone cannot satisfy it) and the body says the
  // check failed and offers it again. It is not "no biometric enrolled". The same
  // body serves a stored lock that could not be READ; a record that is DAMAGED
  // gets the one way out the PIN pad offers (remove the account from this
  // device). Which method it is is not known in either, so neither the PIN pad
  // nor the biometric prompt is drawn.
  if (!visible) return null;
  const body = lockBody(method, availability, lockUnreadable);

  // Held: the shell stays the touch target (opaque, it swallows every touch, as always) and
  // nothing inside it can be reached.
  return (
    <View style={styles.lockScreen}>
      <View
        pointerEvents={held ? "none" : "auto"}
        style={[
          styles.safeArea,
          {
            paddingTop: insets.top,
            paddingBottom: insets.bottom,
            paddingLeft: insets.left,
            paddingRight: insets.right,
          },
        ]}
      >
        <View style={styles.content}>
          {body === "cover" ? (
            <Spinner size={36} tone="brand" />
          ) : body === "corrupt" ? (
            <DamagedLockBody
              message={lockSettingsDamaged}
              onRetry={retryLockCheck}
              onForgot={forgotPin}
              styles={styles}
            />
          ) : body === "outdated" ? (
            <OutdatedPinBody
              phraseAvailable={outdatedPinPhraseAvailable}
              reset={resetOutdatedPinWithPhrase}
              lockoutUntil={pinLockoutUntil}
              onRetry={retryLockCheck}
              onForgot={forgotPin}
              styles={styles}
              theme={theme}
            />
          ) : body === "check_failed" ? (
            <CheckFailedBody
              message={formatUserError(
                lockUnreadable === "transient" ? lockSettingsUnreadable : biometricCheckFailed,
              )}
              onRetry={retryLockCheck}
              held={held}
              styles={styles}
            />
          ) : body === "pin" ? (
            <PinLockBody
              length={pinLength ?? 4}
              error={error}
              onComplete={unlockWithPin}
              lockoutUntil={pinLockoutUntil}
              onShown={refreshPinLockout}
              onForgot={forgotPin}
              held={held}
              styles={styles}
            />
          ) : (
            <BiometricLockBody
              authenticate={authenticate}
              retryAuthenticate={retryAuthenticate}
              isAuthenticating={isAuthenticating}
              error={error}
              styles={styles}
              iconColor={theme.colors.primary}
              passcodeOnly={!biometricUsable(availability)}
              held={held}
            />
          )}
        </View>
      </View>
    </View>
  );
}

// The lock's own escape hatch is asked `aboveCover`. Every other
// alert is hidden while the app lock is engaged (a modal composites
// above the entire React root, so an app alert would float over the in-tree
// lock). That guard is correct and stays absolute — but the one alert that
// BELONGS on the lock screen must not be silenced by it, or a user who forgot
// their PIN is left with a dead link and no way off the screen. On
// Android `aboveCover` draws the app's alert above the cover (it used the grey
// system dialog for that before); on iOS `showAlert` is the system
// alert, an OS window above the lock already.
//
// Shared by every escape that removes the account from this device (Forgot PIN,
// and a damaged lock record): it erases, it never unlocks.
function askToForgetAccount(title: string, onForgot: () => Promise<void>): void {
  const rootId = authStore.getState().rootId;
  (async () => {
    const origin = rootId ? await getAuthOrigin(rootId) : null;
    showAlert(
      title,
      `This removes this account from THIS device so you can set it up again. Your account is not deleted — re-import it to restore.\n\n${authOriginHint(origin)}`,
      [
        { text: "Cancel", style: "cancel" },
        {
          text: REMOVE_FROM_DEVICE_LABEL,
          style: "destructive",
          onPress: () => {
            void onForgot();
          },
        },
      ],
      { aboveCover: true },
    );
  })();
}

// ── PIN mode ──────────────────────────────────────────────────────────────
function PinLockBody({
  length,
  error,
  onComplete,
  lockoutUntil,
  onShown,
  onForgot,
  held,
  styles,
}: {
  length: 4 | 6;
  error: string | null;
  onComplete: (pin: string) => Promise<unknown>;
  /** When the running PIN lockout ends (epoch ms), or null. */
  lockoutUntil: number | null;
  /** Read the stored lockout: on mount and on every return to the foreground. */
  onShown: () => Promise<void>;
  onForgot: () => Promise<void>;
  /** At rest under the keyguard: no lockout read, no PIN taken. */
  held: boolean;
  styles: LockStyles;
}) {
  const [pinError, setPinError] = useState(false);
  const [checking, setChecking] = useState(false);

  const handleComplete = async (pin: string) => {
    if (held) return;
    setChecking(true);
    // The check is async end to end (SecureStore, Argon2id on the core's worker
    // thread, the hardware key), so the spinner paints while it runs.
    const res = (await onComplete(pin)) as { kind?: string } | undefined;
    setChecking(false);
    // Anything but a clean unlock → shake. On "ok" the gate unmounts this screen.
    if (res && res.kind !== "ok") setPinError(true);
  };

  const handleForgot = () => askToForgetAccount("Forgot PIN?", onForgot);

  // A lockout that is already running when this body appears (a cold start, a
  // return to the foreground, the keyguard opening) is shown without a full PIN being typed.
  const readLockout = useCallback(() => void onShown(), [onShown]);
  useLockPrompt(readLockout, held, 0);

  const remainingMs = useLockoutRemaining(lockoutUntil);
  const locked = padShut(remainingMs);
  const errorColor = useTheme().theme.colors.error;

  // Every row is always drawn, the transient ones in fixed slots (PinSlot.tsx):
  // a wrong PIN, a lockout starting or ending, the check running never move the pad.
  return (
    <>
      <Text style={styles.title}>Enter PIN</Text>
      <PinStatusLine text={error} lines={2} color={errorColor} style={styles.pinErrorSlot} />
      <PinStatusLine
        text={remainingMs !== null ? pinLockoutMessage(remainingMs) : null}
        lines={1}
        color={errorColor}
        style={styles.pinLockoutSlot}
      />
      <View style={locked ? styles.padLocked : styles.padOpen}>
        <PinPad
          length={length}
          onComplete={handleComplete}
          error={pinError}
          onErrorHandled={() => setPinError(false)}
          busy={checking}
          disabled={locked || held}
        />
      </View>
      <TouchableOpacity style={styles.forgotLink} onPress={handleForgot}>
        <Text style={styles.forgotText}>Forgot PIN?</Text>
      </TouchableOpacity>
    </>
  );
}

// ── A check that failed to run ───────────────────────────────────
// The biometric availability check threw, or the stored lock could not be read.
// The lock stands. The check is repeated on "Try Again" and every time the app
// returns to the foreground (a phone that was locked or just restarted refuses
// the read until it is unlocked, and unlocking it is what brings us back).
function CheckFailedBody({
  message,
  onRetry,
  held,
  styles,
}: {
  message: string;
  onRetry: () => Promise<void>;
  /** At rest under the keyguard: the check is not run again until it opens. */
  held: boolean;
  styles: LockStyles;
}) {
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const handleRetry = useCallback(async () => {
    if (held || retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    try {
      await onRetry();
    } finally {
      retryingRef.current = false;
      setRetrying(false);
    }
  }, [onRetry, held]);
  const retryOnReturn = useCallback(() => void handleRetry(), [handleRetry]);
  useLockPrompt(retryOnReturn, held, null);
  return (
    <>
      <Text style={styles.title}>Authentication Required</Text>
      <Text style={styles.errorText}>{message}</Text>
      <TouchableOpacity style={styles.retryButton} onPress={handleRetry} disabled={retrying}>
        <Text style={styles.retryButtonText}>{retrying ? CHECKING_LABEL : TRY_AGAIN_LABEL}</Text>
      </TouchableOpacity>
    </>
  );
}

// ── A damaged lock record ────────────────────────────────────────
// The store answered with something this app did not write, so reading it again
// returns the same thing. The lock stands; the way out is the one the PIN pad's
// "Forgot PIN?" offers: remove the account from this device (erases, never
// unlocks). Try Again stays for a record that turns out to be readable. A PIN
// record of the old shape has its own body (OutdatedPinBody).
function DamagedLockBody({
  message,
  onRetry,
  onForgot,
  styles,
}: {
  /** What is wrong with the record: damaged (LOCK-004). */
  message: FriendlyError;
  onRetry: () => Promise<void>;
  onForgot: () => Promise<void>;
  styles: LockStyles;
}) {
  return (
    <>
      <Text style={styles.title}>Authentication Required</Text>
      <Text style={styles.errorText}>{formatUserError(message)}</Text>
      <TouchableOpacity
        style={styles.retryButton}
        onPress={() => askToForgetAccount(REMOVE_ACCOUNT_TITLE, onForgot)}
      >
        <Text style={styles.retryButtonText}>{REMOVE_FROM_DEVICE_LABEL}</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.forgotLink} onPress={() => void onRetry()}>
        <Text style={styles.forgotText}>{TRY_AGAIN_LABEL}</Text>
      </TouchableOpacity>
    </>
  );
}

// ── A PIN record of the old shape ──────────────────────────────────────
// The record can never be checked (`pin.record_outdated`) and is never read. The
// first way out: the recovery phrase, checked against the seed this phone keeps,
// then a new PIN in the v2 record — and the lock opens. A wrong phrase counts as
// a wrong PIN (lockout, destruct). The second: remove the account from the phone.
// An account with no recovery phrase here (imported from a private key) has only
// the second, and the screen says why.
type ResetPhase = "intro" | "words" | "choose" | "confirm";

function OutdatedPinBody({
  phraseAvailable,
  reset,
  lockoutUntil,
  onRetry,
  onForgot,
  styles,
  theme,
}: {
  phraseAvailable: () => Promise<boolean | "unreadable">;
  reset: ReturnType<typeof useBiometricAuth>["resetOutdatedPinWithPhrase"];
  lockoutUntil: number | null;
  onRetry: () => Promise<void>;
  onForgot: () => Promise<void>;
  styles: LockStyles;
  theme: AppTheme;
}) {
  // null while it is read; "unreadable" offers the phrase (its check says the rest).
  const [hasPhrase, setHasPhrase] = useState<boolean | "unreadable" | null>(null);
  const [phase, setPhase] = useState<ResetPhase>("intro");
  const [words, setWords] = useState<string[]>(Array(12).fill(""));
  const [length, setLength] = useState<4 | 6>(6);
  const [firstPin, setFirstPin] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const remainingMs = useLockoutRemaining(lockoutUntil);
  const locked = padShut(remainingMs);

  useEffect(() => {
    let live = true;
    void phraseAvailable().then(v => {
      if (live) setHasPhrase(v);
    });
    return () => {
      live = false;
    };
  }, [phraseAvailable]);

  const remove = () => askToForgetAccount(REMOVE_ACCOUNT_TITLE, onForgot);

  const submit = async (pin: string) => {
    if (pin !== firstPin) {
      setFirstPin(null);
      setMessage(RESET_PIN_MISMATCH);
      setPhase("choose");
      return;
    }
    setBusy(true);
    const res = await reset(words, pin, length);
    setBusy(false);
    setFirstPin(null);
    switch (res.kind) {
      case "set":
      case "destruct":
        return; // the lock opens, or the account is erased: this screen goes
      case "not_a_phrase":
        setMessage(formatUserError(recoveryPhraseNotValid));
        setPhase("words");
        return;
      case "wrong_phrase":
        setMessage(
          formatUserError(recoveryPhraseNotThisAccount) +
            (res.remaining != null
              ? ` ${res.remaining} attempt${res.remaining === 1 ? "" : "s"} left.`
              : ""),
        );
        setPhase("words");
        return;
      case "lockedOut":
        setMessage(null);
        setPhase("words");
        return;
      case "failed":
        setMessage(formatUserError(pinResetFailed));
        setPhase("choose");
        return;
      case "not_outdated":
        // The record changed under this screen: the lock is read again.
        void onRetry();
        return;
    }
  };

  if (phase === "words") {
    const complete = words.every(w => w.length > 0);
    return (
      <ScrollView style={{ width: "100%" }} contentContainerStyle={{ alignItems: "center" }}>
        <Text style={styles.title}>{RESET_PIN_WORDS_TITLE}</Text>
        <Text style={styles.errorText}>
          {remainingMs !== null ? pinLockoutMessage(remainingMs) : message}
        </Text>
        <WordInput words={words} onWordsChange={setWords} theme={theme} disabled={locked} />
        <TouchableOpacity
          style={styles.retryButton}
          disabled={!complete || locked}
          onPress={() => {
            if (!isRecoveryPhrase(words)) {
              setMessage(formatUserError(recoveryPhraseNotValid));
              return;
            }
            setMessage(null);
            setPhase("choose");
          }}
        >
          <Text style={styles.retryButtonText}>{RESET_PIN_CONTINUE_LABEL}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.forgotLink} onPress={() => setPhase("intro")}>
          <Text style={styles.forgotText}>{RESET_PIN_BACK_LABEL}</Text>
        </TouchableOpacity>
      </ScrollView>
    );
  }

  if (phase === "choose" || phase === "confirm") {
    return (
      <>
        <Text style={styles.title}>
          {phase === "choose" ? RESET_PIN_CHOOSE_TITLE(length) : RESET_PIN_CONFIRM_TITLE}
        </Text>
        <Text style={styles.errorText}>{message}</Text>
        <View style={styles.padOpen}>
          <PinPad
            key={`${phase}-${length}`}
            length={length}
            busy={busy}
            onComplete={pin => {
              if (phase === "choose") {
                setFirstPin(pin);
                setMessage(null);
                setPhase("confirm");
              } else {
                void submit(pin);
              }
            }}
          />
        </View>
        {phase === "choose" && (
          <TouchableOpacity
            style={styles.forgotLink}
            onPress={() => setLength(l => (l === 6 ? 4 : 6))}
          >
            <Text style={styles.forgotText}>{RESET_PIN_OTHER_LENGTH(length)}</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.forgotLink} onPress={() => setPhase("words")}>
          <Text style={styles.forgotText}>{RESET_PIN_BACK_LABEL}</Text>
        </TouchableOpacity>
      </>
    );
  }

  if (hasPhrase === null) return <Spinner size={36} tone="brand" />;
  const withPhrase = hasPhrase !== false;
  return (
    <>
      <Text style={styles.title}>Authentication Required</Text>
      <Text style={styles.errorText}>
        {formatUserError(withPhrase ? pinRecordOutdated : pinRecordOutdatedNoPhrase)}
      </Text>
      {withPhrase && (
        <TouchableOpacity style={styles.retryButton} onPress={() => setPhase("words")}>
          <Text style={styles.retryButtonText}>{RESET_PIN_WITH_PHRASE_LABEL}</Text>
        </TouchableOpacity>
      )}
      <TouchableOpacity style={styles.retryButton} onPress={remove}>
        <Text style={styles.retryButtonText}>{REMOVE_FROM_DEVICE_LABEL}</Text>
      </TouchableOpacity>
      <TouchableOpacity style={styles.forgotLink} onPress={() => void onRetry()}>
        <Text style={styles.forgotText}>{TRY_AGAIN_LABEL}</Text>
      </TouchableOpacity>
    </>
  );
}

// ── Biometric mode (unchanged behaviour from pre-386) ───────────────────────
function BiometricLockBody({
  authenticate,
  retryAuthenticate,
  isAuthenticating,
  error,
  styles,
  iconColor,
  passcodeOnly,
  held,
}: {
  authenticate: () => Promise<boolean>;
  retryAuthenticate: () => Promise<boolean>;
  isAuthenticating: boolean;
  error: string | null;
  styles: LockStyles;
  iconColor: string;
  /** No biometric is enrolled: the prompt takes the device passcode. */
  passcodeOnly: boolean;
  /** At rest under the keyguard: no prompt from any path. */
  held: boolean;
}) {
  const [retryCount, setRetryCount] = useState(0);
  const [authType, setAuthType] = useState<string>(
    passcodeOnly ? PASSCODE_ONLY_LABEL : "Biometric",
  );
  const [showEscape, setShowEscape] = useState(false);

  useEffect(() => {
    const checkAuthType = async () => {
      // With no biometric enrolled the sensor's name would promise a prompt the
      // phone will not show: the label stays "Device passcode".
      if (passcodeOnly) return;
      try {
        const types = await LocalAuthentication.supportedAuthenticationTypesAsync();
        if (types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)) {
          setAuthType("Face ID");
        } else if (types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)) {
          setAuthType("Fingerprint");
        }
      } catch {
        /* keep the generic label */
      }
    };
    checkAuthType();
  }, [passcodeOnly]);

  // The prompt: shown after 500ms, on every return to the foreground, and when the keyguard
  // opens under a held lock; never while held.
  const triggerAuth = useCallback(() => {
    if (AppState.currentState === "active" && !isAuthenticating) void authenticate();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mirrors the pre-386 auto-trigger
  }, [authenticate]);
  useLockPrompt(triggerAuth, held, 500);

  useEffect(() => {
    if (!isAuthenticating) {
      setShowEscape(false);
      return;
    }
    const t = setTimeout(() => setShowEscape(true), 5000);
    return () => clearTimeout(t);
  }, [isAuthenticating]);

  const handleRetry = async () => {
    if (held) return;
    setRetryCount(p => p + 1);
    await authenticate();
  };
  const handleEscapeRetry = async () => {
    if (held) return;
    setRetryCount(p => p + 1);
    await retryAuthenticate();
  };

  if (isAuthenticating) {
    return (
      <View style={styles.loadingContainer}>
        <Spinner size={36} tone="brand" />
        <Text style={styles.loadingText}>Authenticating...</Text>
        {showEscape && (
          <>
            <Text style={[styles.loadingText, { marginTop: 20, marginBottom: 12 }]}>
              Taking longer than usual?
            </Text>
            <TouchableOpacity style={styles.retryButton} onPress={handleEscapeRetry}>
              <Text style={styles.retryButtonText}>Try Again</Text>
            </TouchableOpacity>
          </>
        )}
      </View>
    );
  }

  return (
    <>
      <View style={styles.iconContainer}>
        <IconSymbol
          name={
            authType === "Face ID" ? "faceid" : authType === "Fingerprint" ? "touchid" : "lock.fill"
          }
          size={60}
          color={iconColor}
        />
      </View>
      <Text style={styles.title}>Authentication Required</Text>
      <Text style={styles.subtitle}>
        {passcodeOnly
          ? PASSCODE_ONLY_PROMPT
          : `Please use your ${authType} or device passcode to access AnChat`}
      </Text>
      {error && <Text style={styles.errorText}>{error}</Text>}
      {(error || retryCount > 0) && (
        <TouchableOpacity
          style={styles.retryButton}
          onPress={handleRetry}
          disabled={isAuthenticating}
        >
          <Text style={styles.retryButtonText}>
            {retryCount === 0 ? "Authenticate" : "Try Again"}
          </Text>
        </TouchableOpacity>
      )}
      {retryCount > 0 && <Text style={styles.subtitle}>Attempt {retryCount}</Text>}
    </>
  );
}
