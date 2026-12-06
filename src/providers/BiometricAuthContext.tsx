import { isProtectedDataAvailableNow, whenProtectedDataAvailable } from "anchat-quick-look";
import * as LocalAuthentication from "expo-local-authentication";
import React, {
  createContext,
  ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Platform } from "react-native";
import { sessionRecoveryController } from "@/infrastructure/auth/SessionRecoveryController";
import { useCallStore, selectHasActiveCall } from "@/calling/state/callStore";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { registerBackgroundLockGuard } from "@/infrastructure/permissions/lockGuard";
import { getActiveAppLockSettings } from "@/features/auth/appLock/appLockSettings";
import { finishPendingLockClears } from "@/features/auth/appLock/clearAppLockState";
import { getPinLength } from "@/features/auth/appLock/pinLock";
import {
  accountHasRecoveryPhrase,
  setPinFromRecoveryPhrase,
  type PhrasePinReset,
} from "@/features/auth/appLock/outdatedPinReset";
import {
  readPinLockoutOrUnreadable,
  verifyPinOrUnreadable,
} from "@/features/auth/appLock/pinUnlock";
import {
  AVAILABILITY_UNREAD,
  biometricUsable,
  canGate,
  ownerCanAuthenticate,
  type LockUnreadable,
  type BiometricAvailability,
} from "@/features/auth/appLock/lockGate";
import { AppLockResolver } from "@/features/auth/appLock/lockMethodResolver";
import {
  appStateLockStep,
  untrackedStep,
  type LockAppState,
} from "@/features/auth/appLock/appStateLock";
import {
  currentLockAppState,
  subscribeLockAppState,
} from "@/features/auth/appLock/lockAppStateSource";
import {
  runDestruct,
  forgetDeviceAccount,
  type DestructOutcome,
} from "@/features/auth/appLock/appLockDestruct";
import { holdDuressCover } from "@/features/auth/appLock/appLockVisibility";
import type {
  AppLockMethod,
  PinLength,
  RequireUnlock,
  PinUnlockResult,
} from "@/features/auth/appLock/types";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { formatUserError, pinCheckFailed } from "@/shared/errorMessages";
import { lockoutAfterEntry } from "@/features/auth/appLock/lockoutCountdown";
import { lockWouldSpringOnReturn } from "@/features/auth/appLock/returnProbe";
import { lockStanding, lockStandingOf } from "@/shared/presenceGate";
import {
  BIOMETRIC_UNVERIFIED_TEXT,
  classifyBiometricResult,
} from "@/features/auth/appLock/biometricOutcome";

interface BiometricAuthContextType {
  isAuthenticated: boolean;
  /**
   * The INITIAL resolve — which lock method this account has — is still in
   * flight. Nothing is known yet, so the app must not paint content.
   *
   * Deliberately NOT the same flag as `isAuthenticating`. One `isLoading` used
   * to mean both, and the gate could not tell them apart: the moment a prompt
   * started, the lock screen was replaced by an opaque black cover, which tore
   * down the very component that drives the prompt AND hid the "Taking longer
   * than usual? / Try Again" escape it grows after 5s. The escape existed
   * precisely for a stalled prompt and was invisible in exactly that state.
   */
  isResolving: boolean;
  /** A biometric prompt is in flight. The LOCK screen owns this state — it has
   *  a spinner and an escape hatch for it — so it must stay on screen. */
  isAuthenticating: boolean;
  /**
   * Re-read whether a biometric can be prompted for, and return the answer.
   *
   * Availability is resolved at launch and is NOT polled — a call flips the app
   * between background and active many times in seconds, and re-reading on every
   * foreground turned that into a storm. So it is refreshed only where a stale
   * answer would change what the user can do, and both places are events, not
   * timers: the prompt discovering the enrolment is gone (inside authenticate),
   * and the user opening App Lock settings to look at or change it.
   *
   * Answers with the three-way fact, never a boolean: "the read failed" and "the
   * platform says none" are different answers.
   */
  refreshBiometricAvailability: () => Promise<BiometricAvailability>;
  /** Read again after a check that THREW and re-resolve the lock (the lock
   *  screen's "Try Again", also run when the app returns to the foreground). */
  retryLockCheck: () => Promise<void>;
  /** The stored lock (or its PIN length) could not be READ. The lock stands and
   *  the app stays covered; this is not "off". "transient": a store
   *  that would not answer, read again; "corrupt": a record that is not ours,
   *  the way out is removing the account from this device; "outdated": a PIN
   *  record of the shape before the hardware binding, the same way out. */
  lockUnreadable: LockUnreadable | null;
  error: string | null;
  /** What this process knows about the device's biometrics: unread, failed, or
   *  what the platform answered. */
  availability: BiometricAvailability;
  /** The platform answered that a BIOMETRIC is enrolled. False for "no", for a
   *  device that has only a passcode, and for "unknown" — read `availability`. */
  isBiometricAvailable: boolean;
  /** Does the active method stand between the user and the app right now
   *  (lockGate.ts)? False for "off", and for "biometric" once the platform has
   *  ANSWERED that none can be prompted for; true while that is not known. Anything that decides whether a lock exists must read this and
   *  not re-derive it — the old black screen was one caller deriving a
   *  weaker version. */
  canGate: boolean;
  /** The active account's app-lock method (off | biometric | pin). Drives which
   *  UI the lock screen shows. */
  method: AppLockMethod;
  /** 4 or 6 when method === "pin"; null otherwise. */
  pinLength: PinLength | null;
  authenticate: () => Promise<boolean>;
  retryAuthenticate: () => Promise<boolean>;
  /** Verify a PIN entry (method === "pin"). Unlocks on ok; runs the destruct
   *  executor on duress/destruct; returns the raw result so the lock screen can
   *  shake / show remaining attempts / show the lockout. */
  unlockWithPin: (pin: string) => Promise<PinUnlockResult>;
  /** The instant (epoch ms) the active account's running PIN lockout ends, or
   *  null when none is known to be running. A fact the screen holds,
   *  not a message: it is set by the entry that started the lockout and by
   *  `refreshPinLockout`, and the lock screen counts it down from the clock. */
  pinLockoutUntil: number | null;
  /** Read the stored lockout once and publish it (the lock screen calls this on
   *  mount and on return to the foreground). A read that fails is the "couldn't
   *  check your PIN" error, never "no lockout". */
  refreshPinLockout: () => Promise<void>;
  /** Forgot-PIN: local forget of this account on this device (reversible via
   *  re-import). Clears the session → the app routes to login. */
  forgotPin: () => Promise<void>;
  /** A PIN record of the old shape: whether this account has a recovery
   *  phrase on this phone to prove itself with. A store that cannot be read
   *  answers "unreadable", never "no phrase". */
  outdatedPinPhraseAvailable: () => Promise<boolean | "unreadable">;
  /** Set a new PIN from the recovery phrase over a record of the old shape.
   *  Unlocks on "set"; a wrong phrase counts as a wrong PIN (lockout, destruct);
   *  "failed" is a reset that could not run, which changes nothing. */
  resetOutdatedPinWithPhrase: (
    words: readonly string[],
    pin: string,
    length: PinLength,
  ) => Promise<PhrasePinReset | { kind: "failed" }>;
  /** Re-read the active account's method (call after Settings changes it). Does
   *  NOT re-lock a live session; only flips to unlocked if method became "off". */
  refreshMethod: () => Promise<void>;
  logout: () => Promise<void>;
  setBackgroundLockSuppressed: (suppressed: boolean) => void;
}

export const BiometricAuthContext = createContext<BiometricAuthContextType | undefined>(undefined);

function thresholdMs(r: RequireUnlock): number {
  if (r === "1min") return 60_000;
  if (r === "5min") return 300_000;
  return 0; // immediately
}

/**
 * Is a live call currently owning the foreground? Read imperatively (NOT via a
 * hook) so an AppState listener sees the value AT EVENT TIME. See the long note
 * that used to live here / in BiometricAuthGate: answering from the lock screen
 * foregrounds the app under CallKit, so a leave while the call lives does not
 * lock on the way out; it is recorded, and the return locks — under
 * the call screen, which the gate keeps on top (appStateLock.ts).
 */
const callOwnsForeground = () => selectHasActiveCall(useCallStore.getState());

interface BiometricAuthProviderProps {
  children: ReactNode;
}

export function BiometricAuthProvider({ children }: BiometricAuthProviderProps) {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isResolving, setIsResolving] = useState(true);
  const [isAuthenticating, setIsAuthenticating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lockUnreadable, setLockUnreadable] = useState<LockUnreadable | null>(null);
  const [availability, setAvailability] = useState<BiometricAvailability>(AVAILABILITY_UNREAD);
  const [method, setMethod] = useState<AppLockMethod>("off");
  const [pinLength, setPinLength] = useState<PinLength | null>(null);
  // The PIN lockout running on an account, keyed by it so another account's
  // lock screen never draws this one's countdown.
  const [pinLockout, setPinLockout] = useState<{ rootId: string; retryAt: number | null } | null>(
    null,
  );
  const pinLockoutReadFailedRef = useRef(false);

  // Where the app is, from the lock's own source (lockAppStateSource.ts —
  // native process visibility on Android, AppState on iOS). Read when the
  // subscription starts, below.
  const appState = useRef<LockAppState>("active");
  const backgroundLockSuppressedRef = useRef(false);
  const promptInFlightRef = useRef(false);
  const attemptRef = useRef(0);
  // Require-unlock timing: backgroundedAt is stamped when the app
  // leaves (not a prompt- or recorder-driven flip; a leave during a call is
  // stamped and settled on return); on return we lock only if the away time
  // reached the threshold.
  const backgroundedAtRef = useRef(0);
  const pendingLockRef = useRef(false);
  // In the background since last active (appStateLock.ts: a return is from the
  // background). A process launched there — a call waking it — starts away.
  const awayRef = useRef(false);
  // The pending leave was a hand-off (a picker, a viewer): timed, not forgiven.
  const handOffRef = useRef(false);
  // Decides which lock the account has and whether it can hold here. All of the
  // decision lives in the resolver (lockMethodResolver.ts, which explains the
  // rule); this provider only mirrors what it resolves into React state.
  const [resolver] = useState(
    () =>
      new AppLockResolver({
        probe: {
          hasHardware: () => LocalAuthentication.hasHardwareAsync(),
          isEnrolled: () => LocalAuthentication.isEnrolledAsync(),
          // NONE is the only level without a screen lock: SECRET is a passcode and
          // every BIOMETRIC_* level implies one (lockGate.ts has the proof).
          hasDeviceCredential: async () =>
            (await LocalAuthentication.getEnrolledLevelAsync()) !==
            LocalAuthentication.SecurityLevel.NONE,
        },
        getRootId: () => authStore.getState().rootId ?? null,
        // The locks an erase left pending are finished first, so the lock of an
        // account that is gone cannot be read for one that is not.
        readSettings: async () => {
          await finishPendingLockClears();
          return getActiveAppLockSettings();
        },
        readPinLength: getPinLength,
        protectedDataAvailable: isProtectedDataAvailableNow,
        whenProtectedDataAvailable,
        onAvailability: setAvailability,
        // The active account just changed: cover the app and lock the session NOW,
        // before any store is read. The previous account's unlocked state is not
        // the new one's, and chats must not paint for the frames the read takes.
        onSwitching: () => {
          setIsResolving(true);
          setIsAuthenticated(false);
          // Presence hears it at the same moment: the new account's
          // lock is not known yet, so the device is not online until it is.
          lockStanding.switching();
        },
        // The lock could not be read: it stands and the app stays covered (an
        // error never unlocks). The lock screen offers the way out of that kind.
        onUnreadable: kind => {
          lockStanding.unreadable();
          setLockUnreadable(kind);
          setIsAuthenticated(false);
          setIsResolving(false);
        },
        onApplied: applied => {
          // Published by the result itself, not only by the effect below: a switch
          // and its result can share one batch whose net state is unchanged, and
          // an effect keyed on state then never runs.
          lockStanding.applied(applied);
          setLockUnreadable(null);
          setIsResolving(false);
          setMethod(applied.method);
          setPinLength(applied.pinLength);
          // A lock that cannot hold is not a lock: open (the pre-386 behaviour).
          // The rule itself lives in lockGate.ts because the re-lock path needs
          // the SAME one.
          if (!applied.held) {
            setIsAuthenticated(true);
            return;
          }
          if (applied.lockNow) setIsAuthenticated(false);
        },
      }),
  );

  // Resolve the active account's lock. `lockNow` locks (require unlock) when the
  // method holds — used on mount and on account switch. When false (a settings
  // refresh), it only UNLOCKS if the method stopped holding and never re-locks a
  // live session.
  const applyMethodForAccount = useCallback(
    (lockNow: boolean) => resolver.apply(lockNow),
    [resolver],
  );

  /**
   * Whether the device can authenticate its owner. Read at launch (the resolver
   * waits for it before it decides anything) and again only on EVENTS, each one
   * bounded:
   *
   *   - the unlock prompt finds the level NONE (authenticate, below);
   *   - the owner opens App Lock settings;
   *   - the lock screen's Try Again, and the app returning to the foreground
   *     while the check had failed (CheckFailedBody);
   *   - a genuine return from the background while the device COULD NOT
   *     authenticate its owner (`cannot_gate`): the owner may have set a
   *     passcode since, and the answer must not stay cached for the process.
   *     Bounded by RECHECK_MIN_INTERVAL_MS in the resolver.
   *
   * ── WHY NOT RE-READ ON EVERY FOREGROUND ─────────────────────────────────────
   *
   * It was, briefly, and it was WRONG. The AppState path is shared with calls,
   * and CallKit flips the app between background and active many times in
   * seconds during a single call. That turned a once-per-launch check into a
   * storm of native calls and root-level state updates in the middle of a call,
   * and it produced a black screen on device that a stash test pinned squarely on
   * this change. The re-check above runs only while the verdict is `cannot_gate`
   * (rare), only on a return from a real background, never during a live call,
   * and not twice within the resolver's minimum interval.
   *
   * Losing only the biometric needs no re-read: the lock holds through the device
   * passcode, and the prompt itself reports the level if that goes too.
   *
   * The resolver publishes each answer to state as it arrives and keeps the same
   * value for the listeners that read it at event time, so the two cannot
   * disagree.
   */
  const readBiometricAvailability = useCallback(() => resolver.readAvailability(), [resolver]);

  // The lock screen's "Try Again" for a check that THREW. The lock
  // stands meanwhile; once the platform answers, the lock either holds (it can be
  // satisfied) or is released by the same rule as everywhere else. A failure is
  // recorded again, never thrown.
  const retryLockCheck = useCallback(async (): Promise<void> => {
    await readBiometricAvailability();
    await applyMethodForAccount(true);
  }, [readBiometricAvailability, applyMethodForAccount]);

  // Mount: resolve the method (locks if not "off"). `apply(true)` does not reject:
  // a lock it could not read is recorded as `lockUnreadable` and the app stays
  // covered. An error here never unlocks. `isResolving` is cleared by
  // whichever resolve reports last (onApplied / onUnreadable), not here: the
  // mount's own result may be superseded by the account switch at launch.
  useEffect(() => {
    void resolver.apply(true);
  }, [resolver]);

  // Account switch: re-resolve + re-lock for the new account. At launch this is
  // the auth store hydrating, which can land BEFORE the mount's availability read
  // returns; the resolver makes both callers wait for that one read.
  useEffect(() => {
    let seenRootId = authStore.getState().rootId ?? null;
    const unsub = authStore.subscribe(state => {
      const next = state.rootId ?? null;
      if (next !== seenRootId) {
        // A PIN lockout belongs to the account it ran on; the new
        // account's lock screen reads its own.
        seenRootId = next;
        setPinLockout(null);
      }
      void resolver.onRootId(next);
    });
    return () => {
      unsub();
    };
  }, [resolver]);

  // The lock's state source (lockAppStateSource.ts): stamp backgroundedAt on a genuine leave; lock on return when the
  // away time reached the require-unlock threshold. Preserves the pre-386
  // suppressions (mic/critical action, our own prompt); a live call defers the
  // lock to the return instead (appStateLock.ts).
  useEffect(() => {
    const handle = (nextAppState: LockAppState) => {
      // THE black-screen line. It asked
      // `method === "off"`, which is strictly weaker than the rule
      // mount applies: "biometric" on a device with no enrolment is not "off",
      // so it passed, the app locked itself behind a method that cannot open,
      // and the lock screen — having nothing to draw — left an opaque black
      // window on top with Back swallowed.
      //
      // This path is shared with calls, and a call flips the app between
      // background and active many times in seconds.
      if (!resolver.holdsLock) {
        const returning = awayRef.current && nextAppState === "active";
        appState.current = nextAppState;
        const kept = untrackedStep(nextAppState, {
          pending: pendingLockRef.current,
          backgroundedAt: backgroundedAtRef.current,
          away: awayRef.current,
          handOff: handOffRef.current,
        });
        pendingLockRef.current = kept.pending;
        awayRef.current = kept.away;
        handOffRef.current = kept.handOff;
        // The device could not authenticate its owner when this was read; the
        // owner may have set a passcode while away. Never during a live call,
        // which flips the app between background and active.
        if (returning && !callOwnsForeground() && resolver.cannotGate) {
          void resolver.recheckIfCannotGate();
        }
        return;
      }

      // The rule is appStateLockStep — read it before changing this.
      const prev = appState.current;
      const callLive = callOwnsForeground();
      const returning = awayRef.current && nextAppState === "active";
      const step = appStateLockStep(
        nextAppState,
        {
          pending: pendingLockRef.current,
          backgroundedAt: backgroundedAtRef.current,
          away: awayRef.current,
          handOff: handOffRef.current,
        },
        {
          suppressed: backgroundLockSuppressedRef.current,
          promptInFlight: promptInFlightRef.current,
          callLive,
          thresholdMs: thresholdMs(resolver.requireUnlock),
          now: Date.now(),
        },
      );
      pendingLockRef.current = step.pending;
      backgroundedAtRef.current = step.backgroundedAt;
      awayRef.current = step.away;
      handOffRef.current = step.handOff;
      if (step.lock) {
        setIsAuthenticated(false);
        // The decision to lock, published now and not a render later: a presence
        // request made in that gap must already see the lock.
        lockStanding.lock();
      }
      // Every surface that can stand between the user and the app says why it
      // is there (appLock.surface); this is the decision underneath it, which
      // until now left no trace — so "it asked for my PIN while I was in the
      // app" could only be guessed at.
      if (step.edge !== "none") {
        logger.info("appLock.appstate", {
          prev,
          next: nextAppState,
          edge: step.edge,
          lock: step.lock,
          pending: step.pending,
          away: step.away,
          callLive,
        });
      }

      appState.current = nextAppState;
      // The lock could not be read because the phone was locked (a call woke the
      // process): the owner has unlocked it now, so read again.
      if (returning) void resolver.retryTransientOnReturn(callLive);
    };

    appState.current = currentLockAppState();
    awayRef.current = appState.current === "background";
    return subscribeLockAppState(handle);
  }, [resolver]);

  // The call that owned the foreground ended while the app is in front: the lock
  // that was unread meanwhile (the phone was locked when a call woke the process)
  // is read again now, since the return the call swallowed will not repeat. The same retry as a return from the background.
  useEffect(() => {
    let owned = callOwnsForeground();
    return useCallStore.subscribe(() => {
      const nowOwned = callOwnsForeground();
      const released = owned && !nowOwned;
      owned = nowOwned;
      if (released && appState.current === "active") void resolver.retryTransientOnReturn(false);
    });
  }, [resolver]);

  // What presence reads: is the lock up, not yet known, or passed.
  // The steady-state writer — it derives the standing from the state the gate
  // itself draws from, so the two cannot disagree. The two edges that cannot
  // wait for a render (the lock coming down, an account switch) also publish
  // at the moment they happen, above. A layout effect, so it lands in the commit
  // that draws the lock and not a frame after it. `canGate` here is the value
  // the context hands out (a lock that could not be READ counts as standing).
  const holdsLock = lockUnreadable !== null || canGate(method, availability);
  useLayoutEffect(() => {
    lockStanding.set(
      lockStandingOf({ resolving: isResolving, holdsLock, unlocked: isAuthenticated }),
    );
  }, [isResolving, holdsLock, isAuthenticated]);
  // The provider is gone: nothing is known about the lock any more.
  useEffect(() => () => lockStanding.set("resolving"), []);

  // Presence asks whether the lock would spring on a return, with the lock's own
  // rule over the lock's own memory, so its standing is honest from the leave on
  // and not only once the return is reported. Decides nothing here.
  useEffect(() => {
    lockStanding.setReturnProbe(() =>
      lockWouldSpringOnReturn(
        {
          pending: pendingLockRef.current,
          backgroundedAt: backgroundedAtRef.current,
          away: awayRef.current,
          handOff: handOffRef.current,
        },
        {
          suppressed: backgroundLockSuppressedRef.current,
          promptInFlight: promptInFlightRef.current,
          callLive: callOwnsForeground(),
          thresholdMs: thresholdMs(resolver.requireUnlock),
          now: Date.now(),
        },
      ),
    );
    return () => lockStanding.setReturnProbe(null);
  }, [resolver]);

  // An unlock answers every leave before it. A pending lock that outlived one —
  // its return never reported by the lock's state source — would otherwise lock
  // the next time the app so much as paused, hours later, with the user in the
  // middle of it.
  //
  // Only in front, though: a PIN check is slow (Argon2id and the PIN's hardware key), and
  // an unlock that lands after the user has already left again answers nothing
  // — that leave's pending lock must survive to their return.
  useEffect(() => {
    if (isAuthenticated && appState.current === "active") {
      pendingLockRef.current = false;
      handOffRef.current = false;
    }
  }, [isAuthenticated]);

  // ── Biometric unlock (unchanged from before App Lock; all earlier nuance kept) ──
  const authenticate = useCallback(async (): Promise<boolean> => {
    // Re-entrancy guard: BiometricLockScreen auto-triggers authenticate() from BOTH
    // a 500ms mount timer AND an AppState→active listener. On a foreground-relock
    // those fire nearly together and would open TWO Face ID prompts. The `!isAuthenticating`
    // check in the trigger is a stale-closure state read that misses this; a ref is
    // reliable. Bail synchronously if a prompt is already in flight.
    if (promptInFlightRef.current) return false;
    if (!ownerCanAuthenticate(resolver.availability)) {
      setError("Biometric authentication not available on this device");
      return false;
    }
    const myAttempt = ++attemptRef.current;
    const isCurrent = () => myAttempt === attemptRef.current;
    // Claim the in-flight slot SYNCHRONOUSLY (before any await) so a second
    // concurrent trigger sees it above and bails — no double prompt.
    promptInFlightRef.current = true;
    try {
      setError(null);
      setIsAuthenticating(true);
      if (currentLockAppState() !== "active") return false;

      const level = await LocalAuthentication.getEnrolledLevelAsync();
      if (level === LocalAuthentication.SecurityLevel.NONE) {
        // Level NONE means NOTHING can authenticate the owner — no biometric and
        // no device passcode — and this is the moment we learn it. (Losing only
        // the biometric leaves SECRET: the prompt below then takes the
        // passcode.) Availability is read at launch; the user can remove their
        // passcode at any time after that, and until now the only thing this did about it was
        // throw — leaving the user staring at a lock with no biometric, no PIN
        // and no way out until they force-killed the app. Being locked out of
        // your own messages by a stale boolean is the same failure as the old
        // black screen wearing different clothes.
        //
        // The prompt is the AUTHORITATIVE signal, so react to it instead of
        // polling for it. Re-read availability and re-resolve: canGate goes
        // false, and the session unlocks — the same degrade-to-unlocked mount
        // performs. The stored method is left as the owner set it.
        //
        // Deliberately NOT a foreground re-check. That was tried, and it ran on
        // every single foreground: a call flips the app between background and
        // active many times in seconds, so it became a storm of native calls and
        // root-level state updates in the middle of a call. This fires exactly
        // once, exactly when the answer has changed.
        logger.warn("appLock.no_way_to_authenticate", { method: resolver.method });
        void retryLockCheck();
        return false;
      }

      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: "Authenticate to access AnChat",
        promptDescription: "Use your biometric or device passcode",
        fallbackLabel: "Use device passcode",
        disableDeviceFallback: false,
      });

      if (!isCurrent()) return false;

      // Every answer the prompt can give is named (biometricOutcome.ts): none is
      // an internal failure, none unlocks but success, and none changes the method.
      const outcome = classifyBiometricResult(
        result,
        Platform.OS === "android" ? "android" : "ios",
      );
      if (outcome.kind === "success") {
        setIsAuthenticated(true);
        sessionRecoveryController.notifyUnlockSignal();
        return true;
      }
      logger[outcome.level](outcome.event, outcome.fields);
      setError(outcome.text);
      if (outcome.retryLockCheck) void retryLockCheck();
      return false;
    } catch (err) {
      if (!isCurrent()) return false;
      const errorMessage = err instanceof Error ? err.message : String(err);
      // A THROWN call (a result never carries this: results are classified above)
      // whose message says the prompt could not run because the app is not
      // interactive: iOS refusing a call made while the app leaves the front. The
      // next foreground prompts again; nothing to show.
      if (errorMessage.includes("User interaction required") || errorMessage.includes("error 6")) {
        logger.info("appLock.biometric_threw_not_interactive", { err: errorMessage });
        return false;
      }
      // A rejection of the module call itself (no activity, an internal error, the
      // level read failing) is a defect: logged as one, never shown raw.
      setError(BIOMETRIC_UNVERIFIED_TEXT);
      logger.error("appLock.biometric_error", { err: errorMessage });
      return false;
    } finally {
      if (isCurrent()) {
        promptInFlightRef.current = false;
        setIsAuthenticating(false);
      }
    }
  }, [resolver, retryLockCheck]);

  const retryAuthenticate = useCallback(async (): Promise<boolean> => {
    try {
      await LocalAuthentication.cancelAuthenticate();
    } catch {
      /* nothing pending / not supported on this platform */
    }
    // cancelAuthenticate() rejects the in-flight prompt, but its finally clears the
    // flag asynchronously — release it here so the re-entrancy guard doesn't block
    // this deliberate retry.
    promptInFlightRef.current = false;
    return authenticate();
  }, [authenticate]);

  // ── PIN unlock ──────────────────────────────────────────────
  const unlockWithPin = useCallback(async (pin: string): Promise<PinUnlockResult> => {
    const { rootId, userId } = authStore.getState();
    if (!rootId) {
      return { kind: "fail", attempts: 0, remaining: null, retryAt: null };
    }
    const res = await verifyPinOrUnreadable(rootId, pin);
    if (res.kind === "unreadable") {
      // The PIN CHECK failed to run (a store that would not read), which is not a
      // wrong PIN and unlocks nothing. The screen says so.
      pinLockoutReadFailedRef.current = true;
      setError(formatUserError(pinCheckFailed));
      return res;
    }
    pinLockoutReadFailedRef.current = false;
    // The lockout this entry found or started, or none after a match. Shown at
    // once, before any destruct runs: a duress PIN that is drawn as a wrong PIN
    // draws the lockout a wrong PIN would have started.
    setPinLockout({ rootId, retryAt: lockoutAfterEntry(res) });
    switch (res.kind) {
      case "ok":
        setError(null);
        setIsAuthenticated(true);
        sessionRecoveryController.notifyUnlockSignal();
        break;
      case "fail":
        setError(
          res.remaining != null
            ? `Wrong PIN — ${res.remaining} attempt${res.remaining === 1 ? "" : "s"} left`
            : "Wrong PIN",
        );
        break;
      case "lockedOut":
        // Not a wrong PIN: the countdown is drawn from `pinLockoutUntil`, and the
        // line above the pad keeps whatever the last wrong PIN said.
        break;
      case "duress":
      case "destruct": {
        // pinLock SIGNALLED; execute the side-effect. The wipe clears the
        // session → the app-auth gate routes to login (and hides this lock).
        teardownLog.warn("appLock.destruct_triggered", { kind: res.kind, action: res.action });
        let outcome: DestructOutcome | "failed" = "failed";
        try {
          outcome = await runDestruct(res.action, rootId, userId ?? "");
        } catch (err) {
          teardownLog.error("appLock.destruct_exec_failed", { err: String(err) });
        }
        // A duress PIN that reached the failed-attempts threshold does what a
        // wrong PIN there does — but only when its own action can never run
        // ("refused": this device cannot send a vanish at all). A vanish that
        // is queued or kept for a connection is still on its way, and a local
        // Forget would destroy it: the vanish does what it says.
        // The same action twice is never run.
        // A duress Forget that failed has no kept vanish to protect: the
        // threshold's action runs as a wrong PIN's would.
        if (
          (outcome === "refused" || (outcome === "failed" && res.action === "forgetDevice")) &&
          res.kind === "duress" &&
          res.thresholdAction &&
          res.thresholdAction !== res.action
        ) {
          teardownLog.warn("appLock.destruct_triggered", {
            kind: "destruct",
            action: res.thresholdAction,
          });
          try {
            outcome = await runDestruct(res.thresholdAction, rootId, userId ?? "");
          } catch (err) {
            teardownLog.error("appLock.destruct_exec_failed", { err: String(err) });
            outcome = "failed";
          }
        }
        if (
          outcome !== "done" &&
          outcome !== "refused" &&
          res.kind === "duress" &&
          res.action === "vanish" &&
          res.thresholdAction &&
          res.thresholdAction !== res.action
        ) {
          // The duress PIN landed on the failed-attempts threshold, whose own
          // action differs (a Forget), and the vanish is still on its way. A
          // wrong PIN here would have blanked the screen and wiped; "Wrong PIN
          // — 0 attempts left" would tell the PIN apart, and the next wrong
          // PIN's Forget would destroy the kept vanish. So: the blank a wipe
          // starts with, held — no further PIN can be entered, and the vanish
          // runs when it can.
          holdDuressCover();
          return {
            kind: "fail",
            attempts: res.attempts,
            remaining: res.remaining,
            retryAt: res.retryAt,
          };
        }
        if (outcome !== "done") {
          // Nothing was erased yet. A Vanish still on its way already holds
          // the blank (`runDestruct`), and this is under it. Otherwise — one
          // this device can never send, or a failed Forget — to whoever
          // holds the phone it must read
          // as exactly what it looks like: a wrong PIN, with the count a wrong
          // PIN leaves.
          setError(
            res.remaining != null
              ? `Wrong PIN — ${res.remaining} attempt${res.remaining === 1 ? "" : "s"} left`
              : "Wrong PIN",
          );
          return {
            kind: "fail",
            attempts: res.attempts,
            remaining: res.remaining,
            retryAt: res.retryAt,
          };
        }
        break;
      }
    }
    return res;
  }, []);

  const refreshPinLockout = useCallback(async (): Promise<void> => {
    const { rootId } = authStore.getState();
    if (!rootId) return;
    const read = await readPinLockoutOrUnreadable(rootId);
    // The account may have changed while the Keychain answered.
    if (authStore.getState().rootId !== rootId) return;
    if (read.kind === "unreadable") {
      // The lockout could not be read: that is the PIN check failing to run, not
      // "no lockout". The pad stays offered (verifyPin refuses what it must).
      pinLockoutReadFailedRef.current = true;
      setError(formatUserError(pinCheckFailed));
      return;
    }
    if (pinLockoutReadFailedRef.current) {
      pinLockoutReadFailedRef.current = false;
      setError(null);
    }
    setPinLockout({ rootId, retryAt: read.kind === "locked" ? read.retryAt : null });
  }, []);

  const forgotPin = useCallback(async (): Promise<void> => {
    const { rootId, userId } = authStore.getState();
    if (!rootId) return;
    await forgetDeviceAccount(rootId, userId ?? "");
  }, []);

  const refreshMethod = useCallback(async (): Promise<void> => {
    await applyMethodForAccount(false);
  }, [applyMethodForAccount]);

  const outdatedPinPhraseAvailable = useCallback(async (): Promise<boolean | "unreadable"> => {
    const { rootId } = authStore.getState();
    if (!rootId) return false;
    try {
      return await accountHasRecoveryPhrase(rootId);
    } catch (err) {
      logger.error("appLock.phrase_presence_unreadable", { err: String(err) });
      return "unreadable";
    }
  }, []);

  const resetOutdatedPinWithPhrase = useCallback(
    async (
      words: readonly string[],
      pin: string,
      length: PinLength,
    ): Promise<PhrasePinReset | { kind: "failed" }> => {
      const { rootId, userId } = authStore.getState();
      if (!rootId) return { kind: "not_outdated" };
      let res: PhrasePinReset;
      try {
        res = await setPinFromRecoveryPhrase(rootId, words, pin, length);
      } catch (err) {
        // The reset could not run (a store, the hardware, the seed's read): not a
        // wrong phrase, and nothing changed. The screen says so (LOCK-011).
        logger.error("appLock.pin_reset_failed", { err: String(err) });
        return { kind: "failed" };
      }
      switch (res.kind) {
        case "set":
          // The lock is resolved again on the new record (its length), then opens:
          // the phrase proved the owner.
          await applyMethodForAccount(false);
          setPinLockout({ rootId, retryAt: null });
          setError(null);
          setIsAuthenticated(true);
          sessionRecoveryController.notifyUnlockSignal();
          break;
        case "lockedOut":
          setPinLockout({ rootId, retryAt: res.retryAt });
          break;
        case "wrong_phrase":
          setPinLockout({ rootId, retryAt: res.retryAt });
          break;
        case "destruct":
          // As a wrong PIN at the threshold (unlockWithPin): the wipe runs here.
          setPinLockout({ rootId, retryAt: res.retryAt });
          teardownLog.warn("appLock.destruct_triggered", { kind: "destruct", action: res.action });
          try {
            await runDestruct(res.action, rootId, userId ?? "");
          } catch (err) {
            teardownLog.error("appLock.destruct_exec_failed", { err: String(err) });
          }
          break;
        case "not_a_phrase":
        case "not_outdated":
          break;
      }
      return res;
    },
    [applyMethodForAccount],
  );

  const logout = useCallback(async () => {
    setIsAuthenticated(false);
    setError(null);
  }, []);

  const setBackgroundLockSuppressed = useCallback((suppressed: boolean) => {
    backgroundLockSuppressedRef.current = suppressed;
  }, []);

  // The permissions module wraps every system prompt in this suppression, so a
  // permission dialog pausing the activity never locks the app.
  useEffect(
    () =>
      registerBackgroundLockGuard({
        get: () => backgroundLockSuppressedRef.current,
        set: setBackgroundLockSuppressed,
      }),
    [setBackgroundLockSuppressed],
  );

  const value: BiometricAuthContextType = {
    isAuthenticated,
    isResolving,
    isAuthenticating,
    refreshBiometricAvailability: readBiometricAvailability,
    retryLockCheck,
    lockUnreadable,
    error,
    availability,
    isBiometricAvailable: biometricUsable(availability),
    canGate: holdsLock,
    method,
    pinLength,
    authenticate,
    retryAuthenticate,
    unlockWithPin,
    pinLockoutUntil:
      pinLockout !== null && pinLockout.rootId === authStore.getState().rootId
        ? pinLockout.retryAt
        : null,
    refreshPinLockout,
    forgotPin,
    outdatedPinPhraseAvailable,
    resetOutdatedPinWithPhrase,
    refreshMethod,
    logout,
    setBackgroundLockSuppressed,
  };

  return <BiometricAuthContext.Provider value={value}>{children}</BiometricAuthContext.Provider>;
}

export function useBiometricAuth(): BiometricAuthContextType {
  const context = React.useContext(BiometricAuthContext);
  if (!context) {
    throw new Error("useBiometricAuth must be used within a BiometricAuthProvider");
  }
  return context;
}
