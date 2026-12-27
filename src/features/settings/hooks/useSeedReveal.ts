/**
 * useSeedReveal — orchestrates the security gauntlet for revealing the
 * 12-word recovery phrase:
 *   1. Step-up authentication, fresh every call
 *   2. Screen-capture block (FLAG_SECURE / SecureField) acquired during reveal
 *   3. Auto-hide after `autoHideMs` (default 60s), counted in wall-clock time,
 *      so time spent outside the app counts too
 *   4. The mnemonic words live in a `useRef` only — never in React state,
 *      never in any global store, never in the phone store.
 *
 * The phrase is read from the Root Wallet SDK (`getMnemonic`), which holds the
 * only copy; the app writes none. An account imported from a
 * private key has no phrase: `noPhrase` says so, apart from `error`.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { authStore } from "@/state/stores/authStore";
import { humanizeError, formatUserError } from "@/shared/errorMessages";
import { useWallet } from "@rootwallet-io/root/react";
import { getInternalPassword } from "@/features/auth/services/WalletAuthService";
import { readRecoveryPhrase } from "@/features/settings/services/recoveryPhrase";
import { requireStepUp } from "@/features/auth/stepUp/requireStepUp";
import { acquireScreenCaptureBlock, releaseScreenCaptureBlock } from "@/features/screenshotBlock";

const OWNER_ID = "seed-reveal";
const DEFAULT_AUTO_HIDE_MS = 60_000;

interface UseSeedRevealReturn {
  /** True once biometric passes + words are loaded. Render seed only if this is true. */
  revealed: boolean;
  /** True while the biometric prompt + storage read is in flight. */
  loading: boolean;
  /** True on biometric cancel or seed read failure. */
  error: string | null;
  /**
   * True when the account has no recovery phrase to show (imported from a
   * private key). A fact about the account, not an error: the screen names it.
   */
  noPhrase: boolean;
  /** Seconds left before auto-hide. -1 when not revealed. */
  secondsRemaining: number;
  /** Get a single word by index (1..12). Returns null if not revealed. */
  getWord: (index: number) => string | null;
  /** Get the full mnemonic. ONLY call when user explicitly requests copy. */
  getFullPhrase: () => string | null;
  /** Run the gauntlet. Returns true on success. */
  reveal: () => Promise<boolean>;
  /** Immediately wipe — call on unmount, navigate away, or background. */
  dismiss: () => void;
}

export function useSeedReveal(autoHideMs: number = DEFAULT_AUTO_HIDE_MS): UseSeedRevealReturn {
  // Mnemonic lives in ref so it never enters React render state or DevTools.
  const wordsRef = useRef<string[] | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [noPhrase, setNoPhrase] = useState(false);
  const [secondsRemaining, setSecondsRemaining] = useState(-1);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const wallet = useWallet();
  // The latest SDK refs without re-creating `reveal` on every wallet render.
  const walletRef = useRef(wallet);
  walletRef.current = wallet;

  const dismiss = useCallback(() => {
    if (wordsRef.current) {
      // Best-effort in-memory wipe — replace strings with empties.
      wordsRef.current.fill("");
      wordsRef.current = null;
    }
    setRevealed(false);
    setSecondsRemaining(-1);
    setError(null);
    setNoPhrase(false);
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    try {
      releaseScreenCaptureBlock(OWNER_ID);
    } catch {
      /* isolate */
    }
  }, []);

  // Leaving the app does NOT wipe the words: the copied phrase is
  // pasted into another app, and the words are read while typing them on
  // another phone. The auto-hide keeps running meanwhile, and the app-switcher
  // snapshot is covered on both platforms (privacyShield, withRecentsPrivacy).

  // Wipe on unmount.
  useEffect(() => {
    return () => {
      dismiss();
    };
  }, [dismiss]);

  const reveal = useCallback(async (): Promise<boolean> => {
    setError(null);
    setNoPhrase(false);
    setLoading(true);
    try {
      // 1) Step-up: screen lock, else App Lock PIN, else the unprotected-phone
      // warning. Fresh every call. It also holds off the App Lock's background
      // re-lock while the system prompt is up, so the two never stack.
      const ok = await requireStepUp({ reason: "Show recovery phrase" });
      if (!ok) {
        setError("Authentication cancelled");
        return false;
      }

      // 2) Resolve the active rootId from auth store.
      const rootId = authStore.getState().rootId;
      if (!rootId) {
        setError("No active wallet");
        return false;
      }

      // 3) Ask the SDK for the phrase. It is the only holder: the app keeps no
      // copy. An account imported from a private key has none, and
      // that is a state of its own, not "not found".
      const read = await readRecoveryPhrase(walletRef.current, getInternalPassword);
      if (read.kind === "no-phrase") {
        setNoPhrase(true);
        return false;
      }

      wordsRef.current = read.words;
      setRevealed(true);

      // 5) Acquire screen-capture block (FLAG_SECURE on Android,
      // SecureField wrap on iOS).
      acquireScreenCaptureBlock(OWNER_ID);

      // 6) Start auto-hide countdown.
      const startedAt = Date.now();
      setSecondsRemaining(Math.ceil(autoHideMs / 1000));
      intervalRef.current = setInterval(() => {
        const elapsed = Date.now() - startedAt;
        const remaining = Math.max(0, Math.ceil((autoHideMs - elapsed) / 1000));
        setSecondsRemaining(remaining);
        if (remaining <= 0) {
          dismiss();
        }
      }, 1000);

      return true;
    } catch (err) {
      // Log only the message, never the raw error object — this path handles
      // seed/mnemonic material and a stack/object could embed it.
      console.warn(
        "[useSeedReveal] reveal failed:",
        err instanceof Error ? err.message : String(err),
      );
      setError(
        formatUserError(
          humanizeError(err, {
            message: "Couldn't reveal your recovery phrase. Try again.",
            code: "AUTH-013",
          }),
        ),
      );
      return false;
    } finally {
      setLoading(false);
    }
  }, [autoHideMs, dismiss]);

  const getWord = useCallback((index: number): string | null => {
    if (!wordsRef.current) return null;
    if (index < 1 || index > wordsRef.current.length) return null;
    return wordsRef.current[index - 1] ?? null;
  }, []);

  const getFullPhrase = useCallback((): string | null => {
    if (!wordsRef.current) return null;
    return wordsRef.current.join(" ");
  }, []);

  return {
    revealed,
    loading,
    error,
    secondsRemaining,
    noPhrase,
    getWord,
    getFullPhrase,
    reveal,
    dismiss,
  };
}
