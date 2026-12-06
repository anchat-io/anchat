/**
 * What the system unlock prompt answered, named (i13c).
 *
 * `LocalAuthentication.authenticateAsync` resolves (never rejects) with a
 * `LocalAuthenticationResult`. Its `error` is one of the library's codes, and on
 * iOS, for every LAError code the module does not map, the string
 * `"unknown: <code>, <description>"` (expo-local-authentication iOS
 * `convertErrorCode`). The unlock used to compare `"unknown"` exactly, so every
 * such code — and every declared code it did not list — was thrown and logged as
 * an ERROR with the library's raw string on screen: "the person was not
 * recognised", "the platform said no for a reason we know" and "a code we do not
 * know" were one representation. Each is its own outcome here.
 *
 * Pure: no React, no native module (the type import only), so a spec can hold
 * every outcome to its name, level and text.
 *
 * What an outcome may do is narrow on purpose. It never unlocks and never changes
 * the lock's method (`lockGate.ts`): an outcome that says the device may
 * no longer be able to authenticate its owner asks for the lock to be READ AGAIN
 * (`retryLockCheck`), and the lock's own rule decides from what it reads.
 */
import type { LocalAuthenticationResult } from "expo-local-authentication";

/** The prompt was cancelled by the person (shown, so the button to try again is there). */
export const BIOMETRIC_CANCELLED_TEXT = "Authentication cancelled";
/** The platform locked the method out after too many attempts. */
export const BIOMETRIC_LOCKOUT_TEXT = "Too many failed attempts. Please try again later.";
/**
 * The prompt ran and did not accept what it was given. Method-neutral: the same
 * code comes from a passcode-only lock, where "not recognised" would be wrong.
 */
export const BIOMETRIC_FAILED_TEXT = "Couldn't unlock. Try again.";
/** The prompt could not verify, for a reason the person cannot act on beyond trying again. */
export const BIOMETRIC_UNVERIFIED_TEXT = "Couldn't verify. Try again.";

export type BiometricOutcomeKind =
  | "success"
  /** The person dismissed the prompt. */
  | "user_cancel"
  /** The person tapped the fallback button (cannot occur under the device-owner policy). */
  | "user_fallback"
  | "lockout"
  /** The app or the system took the prompt away (backgrounded, a call): nothing to say. */
  | "app_cancel"
  | "system_cancel"
  /** iOS LAError.notInteractive (-1004): the prompt could not be shown. */
  | "not_interactive"
  /**
   * The device has no passcode / credential (iOS `passcode_not_set`, Android
   * `not_enrolled`, which there means `KeyguardManager#isDeviceSecure()` is false).
   */
  | "no_device_credential"
  /** Biometry is unavailable or not enrolled (`not_available`, iOS `not_enrolled`). */
  | "biometric_unavailable"
  | "authentication_failed"
  /**
   * A code the library names that the person can only answer by trying again
   * (`timeout`, `unable_to_process`, `no_space`, `invalid_context`, Android's bare
   * `unknown`).
   */
  | "platform_refused"
  /** iOS `unknown: <code>, <description>`: an LAError code the library does not map. */
  | "unmapped"
  /** A value outside the library's declared union. */
  | "unrecognised";

export type BiometricOutcome = {
  kind: BiometricOutcomeKind;
  /** The log level of the outcome; `success` is not logged. */
  level: "info" | "warn";
  /** The log event's name. */
  event: string;
  /** What the log carries (never shown). */
  fields: Record<string, string | number>;
  /** What the lock screen shows; null shows nothing. Never a library string. */
  text: string | null;
  /** Read the lock again (availability and method), which decides by its own rule. */
  retryLockCheck: boolean;
};

const IOS_UNMAPPED = /^unknown: (-?\d+), ([\s\S]*)$/;
/** LAError.notInteractive. */
const LA_NOT_INTERACTIVE = -1004;

/** The platform the prompt ran on: `not_enrolled` means a different thing on each. */
export type BiometricPlatform = "ios" | "android";

function outcome(
  kind: BiometricOutcomeKind,
  level: "info" | "warn",
  text: string | null,
  fields: Record<string, string | number>,
  retryLockCheck = false,
  event = `appLock.biometric_${kind}`,
): BiometricOutcome {
  return { kind, level, event, fields, text, retryLockCheck };
}

export function classifyBiometricResult(
  result: LocalAuthenticationResult,
  platform: BiometricPlatform,
): BiometricOutcome {
  if (result.success) return outcome("success", "info", null, {});

  // The library's own code, read as a string: iOS hands strings outside the
  // declared union ("unknown: …"), and the union is the library's claim, not a
  // check.
  const code: string = result.error;
  const fields: Record<string, string | number> = { code };
  // Android's errString (or the module's own note); iOS sets none on failure.
  if (typeof result.warning === "string") fields.warning = result.warning;

  switch (code) {
    case "user_cancel":
    case "user_fallback":
      return outcome(code, "info", BIOMETRIC_CANCELLED_TEXT, fields);
    case "lockout":
      return outcome("lockout", "info", BIOMETRIC_LOCKOUT_TEXT, fields);
    case "app_cancel":
    case "system_cancel":
      return outcome(code, "info", null, fields);
    case "passcode_not_set":
      // The lock is read again; with nothing to authenticate the owner, the
      // lock's rule releases it. No text: the re-read decides what is shown.
      return outcome("no_device_credential", "warn", null, fields, true);
    case "not_enrolled":
      return platform === "android"
        ? outcome("no_device_credential", "warn", null, fields, true)
        : outcome("biometric_unavailable", "warn", BIOMETRIC_UNVERIFIED_TEXT, fields, true);
    case "not_available":
      // Usually the passcode still gates and the lock stays: the re-read only
      // reads, and the text gives the person the button to try again.
      return outcome("biometric_unavailable", "warn", BIOMETRIC_UNVERIFIED_TEXT, fields, true);
    case "authentication_failed":
      return outcome("authentication_failed", "info", BIOMETRIC_FAILED_TEXT, fields);
    case "timeout":
    case "unable_to_process":
    case "no_space":
    case "invalid_context":
    case "unknown":
      return outcome("platform_refused", "warn", BIOMETRIC_UNVERIFIED_TEXT, fields);
  }

  const unmapped = IOS_UNMAPPED.exec(code);
  if (unmapped) {
    const laCode = Number(unmapped[1]);
    const description = unmapped[2];
    if (laCode === LA_NOT_INTERACTIVE) {
      return outcome("not_interactive", "info", null, { code: laCode, description });
    }
    return outcome(
      "unmapped",
      "warn",
      BIOMETRIC_UNVERIFIED_TEXT,
      { code: laCode, description },
      false,
      "appLock.biometric_unmapped",
    );
  }

  const unrecognised: Record<string, string | number> = { raw: code };
  if (fields.warning !== undefined) unrecognised.warning = fields.warning;
  return outcome("unrecognised", "warn", BIOMETRIC_UNVERIFIED_TEXT, unrecognised);
}
