/**
 * The App Lock's words, in one place (not scattered through
 * two screens), with the one decision that picks between them kept pure so a test
 * can hold it. Errors themselves (the coded, user-facing failures) live in
 * `src/shared/errorMessages.ts`; this is the non-error copy beside them.
 */
import { biometricCheckFailed, formatUserError } from "@/shared/errorMessages";
import { biometricUsable, gatesViaDevicePasscode, type BiometricAvailability } from "./lockGate";
import { formatLockoutCountdown } from "./lockoutCountdown";
import type { AppLockMethod } from "./types";

/** The unlock prompt's name for itself when no biometric is enrolled. */
export const PASSCODE_ONLY_LABEL = "Device passcode";
export const PASSCODE_ONLY_PROMPT = "Please use your device passcode to access AnChat";

export const TRY_AGAIN_LABEL = "Try Again";
export const CHECKING_LABEL = "Checking...";
export const REMOVE_FROM_DEVICE_LABEL = "Remove from this device";
export const REMOVE_ACCOUNT_TITLE = "Remove this account?";

/** A PIN record of the old shape, set again from the recovery phrase. */
export const RESET_PIN_WITH_PHRASE_LABEL = "Set a new PIN with your recovery phrase";
export const RESET_PIN_WORDS_TITLE = "Enter your recovery phrase";
export const RESET_PIN_CONTINUE_LABEL = "Continue";
export const RESET_PIN_BACK_LABEL = "Back";
export const RESET_PIN_CHOOSE_TITLE = (length: 4 | 6) => `Choose a ${length}-digit PIN`;
export const RESET_PIN_CONFIRM_TITLE = "Confirm your PIN";
export const RESET_PIN_MISMATCH = "The PINs didn't match. Choose your PIN again.";
export const RESET_PIN_OTHER_LENGTH = (length: 4 | 6) =>
  `Use a ${length === 6 ? 4 : 6}-digit PIN instead`;

/** Choosing Biometric on a phone that can authenticate its owner by no means. */
export const BIOMETRIC_REFUSED_TITLE = "Biometrics unavailable";
export const BIOMETRIC_REFUSED_BODY =
  "Set a device passcode (and Face ID / Touch ID) in your device Settings first, then choose this option.";

const ROW_WORKS = "Face ID / Touch ID / device passcode.";
const ROW_VIA_PASSCODE =
  "No Face ID / fingerprint is enrolled — your device passcode unlocks the app.";
const ROW_NOT_ACTIVE =
  "Not active — this device has no passcode or biometric, so nothing can unlock the app. Set a device passcode to turn it back on, or choose another method.";
const ROW_UNAVAILABLE = "Unavailable — set a device passcode in device Settings.";

/**
 * The sub-line of the Biometric row in Settings. Four facts, four sentences: a
 * check that threw; a working biometric; a phone with only a passcode (the lock
 * still holds, through it); a phone that can authenticate its owner by no means
 * (the lock cannot hold). A stored "biometric" on such a phone stays SELECTED
 * (the app never rewrites it), so "not active" is said instead of "Unavailable".
 */
export function biometricRowSub(
  method: AppLockMethod,
  availability: BiometricAvailability,
): string {
  if (availability.status === "failed") return formatUserError(biometricCheckFailed);
  if (availability.status === "unread") return CHECKING_LABEL;
  if (biometricUsable(availability)) return ROW_WORKS;
  if (gatesViaDevicePasscode(availability)) return ROW_VIA_PASSCODE;
  return method === "biometric" ? ROW_NOT_ACTIVE : ROW_UNAVAILABLE;
}

/**
 * The line under the PIN pad while a lockout runs. The time is
 * `m:ss` and is recomputed from the lockout's end on every render, so it counts
 * down instead of reading as it did when the lockout began.
 */
export function pinLockoutMessage(remainingMs: number): string {
  return `Too many attempts. Try again in ${formatLockoutCountdown(remainingMs)}`;
}
