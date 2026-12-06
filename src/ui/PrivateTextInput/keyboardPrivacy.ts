/**
 * The keyboard privacy the app controls at runtime:
 * the dictation setting, the "Keyboard suggestions" setting, and the check that
 * this build's text fields are the private ones.
 *
 * "Keyboard suggestions" is ONE setting for both platforms, OFF by default, held
 * by the native module (Android: SharedPreferences, read at every keyboard
 * connection and before any JavaScript has run; iPhone: UserDefaults, read here)
 * and reached through the same module API as dictation. PrivateTextInput reads it
 * through useKeyboardSuggestionsAllowed(); no field decides on its own.
 *
 * Android: the setting is held by the native module (SharedPreferences, read at
 * every keyboard connection, which can come before any JavaScript has run: see
 * modules/anchat-private-keyboard KeyboardPrivacy.kt). OFF by default:
 * dictated speech can be sent to the keyboard vendor's servers.
 *
 * iOS: there is no public UIKit API that hides the dictation key of a
 * UITextField / UITextView (SwiftUI's searchDictationBehavior covers search bars
 * only), so dictation is decided in the system settings. That is a different
 * fact from "allowed" or "not allowed", and it has its own shape.
 */

import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import {
  areSuggestionsAllowed as nativeAreSuggestionsAllowed,
  isDictationAllowed as nativeIsDictationAllowed,
  privateInputCreated,
  setDictationAllowed as nativeSetDictationAllowed,
  setSuggestionsAllowed as nativeSetSuggestionsAllowed,
} from "anchat-private-keyboard";
import { logger } from "@/infrastructure/logger";

export type DictationControl =
  /** AnChat decides (Android): the keyboard shows its microphone only when allowed. */
  | { by: "app"; allowed: boolean }
  /** The system decides (iOS): Settings → General → Keyboard → Enable Dictation. */
  | { by: "system" };

const SYSTEM: DictationControl = { by: "system" };

// The native value, as one stable object for useSyncExternalStore. This process
// is its only writer (setDictationAllowed below), which re-reads it after each
// write, so the copy cannot fall behind.
let current: DictationControl | null = null;
let suggestionsAllowed: boolean | null = null;
const listeners = new Set<() => void>();

function readNative(): DictationControl {
  return Platform.OS === "android" ? { by: "app", allowed: nativeIsDictationAllowed() } : SYSTEM;
}

export function getDictationControl(): DictationControl {
  if (!current) current = readNative();
  return current;
}

/** Android only: stored before it returns, applies from the next keyboard connection. */
export function setDictationAllowed(allowed: boolean): void {
  if (Platform.OS !== "android") {
    throw new Error("Dictation is decided by the system settings on this platform");
  }
  nativeSetDictationAllowed(allowed);
  current = readNative();
  logger.info("keyboard.dictation_setting_changed", { allowed });
  listeners.forEach(listener => listener());
}

/** Whether the keyboard may learn and suggest in AnChat. False until the owner turns it on. */
export function getKeyboardSuggestionsAllowed(): boolean {
  if (suggestionsAllowed === null) suggestionsAllowed = nativeAreSuggestionsAllowed();
  return suggestionsAllowed;
}

/** Stored before it returns, on both platforms; applies from the next keyboard connection. */
export function setKeyboardSuggestionsAllowed(allowed: boolean): void {
  nativeSetSuggestionsAllowed(allowed);
  suggestionsAllowed = nativeAreSuggestionsAllowed();
  logger.info("keyboard.suggestions_setting_changed", { allowed });
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDictationControl(): DictationControl {
  return useSyncExternalStore(subscribe, getDictationControl, getDictationControl);
}

export function useKeyboardSuggestionsAllowed(): boolean {
  return useSyncExternalStore(
    subscribe,
    getKeyboardSuggestionsAllowed,
    getKeyboardSuggestionsAllowed,
  );
}

/** A build whose text fields are React Native's own EditText (Android). */
export class PrivateInputMissingError extends Error {
  constructor() {
    super(
      "This build's text fields are not the private input: the keyboard may learn what is typed. " +
        "Rebuild the app with plugins/withPrivateKeyboard.js.",
    );
    this.name = "PrivateInputMissingError";
  }
}

let confirmed = false;

/**
 * Called when a field is focused. On Android the focused field exists, so no
 * PrivateEditText made by then means the manager that made it is React
 * Native's own, and the keyboard is learning: that is thrown, not drawn around.
 * Once one exists they all are (one manager answers for the name).
 */
export function assertPrivateInputOnFocus(): void {
  if (Platform.OS !== "android" || confirmed) return;
  if (privateInputCreated()) {
    confirmed = true;
    return;
  }
  const error = new PrivateInputMissingError();
  logger.error("keyboard.private_input_missing", error);
  throw error;
}
