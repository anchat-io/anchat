/**
 * ONE answer to "can this lock method actually gate the app?".
 *
 * Pure: no React, no react-native, no I/O — so the decision is testable without
 * a device, like privacyShield.ts next to it.
 *
 * ── WHY THIS EXISTS AS A MODULE AND NOT AS AN INLINE EXPRESSION ──────────────
 *
 * The rule already existed, spelled out once, inside `applyMethodForAccount`:
 *
 *     const canGate = m === "pin" || (m === "biometric" && bioAvailRef.current);
 *     if (!canGate) { setIsAuthenticated(true); return; }   // correct
 *
 * The path that re-locks on returning from the background asked a DIFFERENT,
 * weaker question:
 *
 *     if (methodRef.current === "off") return;              // not the same rule
 *
 * "biometric" on a device with no enrolled biometric is not "off", so that guard
 * let it through and the app locked itself behind a method that cannot open. The
 * lock screen then had nothing to draw, its body returned null, and its opaque
 * full-screen shell stayed on top with the Back button deliberately swallowed:
 * a pure black, completely unresponsive screen that only a force-kill cleared.
 *
 * That was the bug. Two copies of one rule, and only one of them was right.
 *
 * So the rule is a function now, and every decision that depends on it — mount,
 * account switch, the background→foreground re-lock, whether the lock renders at
 * all, and what Settings claims — reads THIS. A future caller cannot re-derive a
 * weaker version, because there is nothing left to re-derive.
 *
 * ── HOW A DEVICE GETS INTO THE UNGATEABLE STATE ──────────────────────────────
 *
 * Two ways, and both are ordinary:
 *
 *   1. The user enrolled a fingerprint / face, turned the lock on, and later
 *      removed the enrolment in the device's own Settings. The app keeps the
 *      method it was given; the hardware stops being able to honour it.
 *
 *   2. The account was never asked. A previous release ran a legacy migration
 *      from inside `getActiveAppLockSettings` — that is, on EVERY read — which
 *      stamped `method: "biometric"` on any account whose old device-global flag
 *      was not literally "false", i.e. practically all of them. The call site is
 *      gone, but SecureStore is not: the stamped value is still on the device.
 *      This is why the reports say "I never enabled any app lock" and are right.
 *
 * Nothing here tries to distinguish the two, because the answer is the same.
 *
 * ── WHAT A LOCK THAT CANNOT GATE DOES NOT DO ──────────────────────
 *
 * It used to be REWRITTEN to "off" (`shouldDemoteToOff`). That write is gone: the
 * app never changes a method the owner chose; only Settings does.
 *
 * It was removed for two reasons, one proven on a device and one in the
 * platform's own code:
 *
 *   - The device (iPhone with Face ID working): the account switch at
 *     startup resolved the method before the launch's availability read had
 *     returned, saw `false` (the value of a read not yet made), and wrote "off"
 *     over a lock that had gated the same account hours earlier.
 *   - Even a read that HAS returned is not proof the owner removed anything:
 *     expo-local-authentication answers `isEnrolledAsync` false on Android for
 *     BIOMETRIC_ERROR_HW_UNAVAILABLE, which the platform documents as a sensor
 *     that is temporarily busy. A permanent write is the wrong reply to a
 *     momentary answer.
 *
 * ── A BIOMETRIC LOCK GATES THROUGH THE DEVICE PASSCODE TOO ───────────────────
 *
 * The unlock prompt is `authenticateAsync({ disableDeviceFallback: false })`,
 * which on both platforms accepts the device credential when no biometric is
 * enrolled (iOS: LAPolicy.deviceOwnerAuthentication; Android: the prompt allows
 * DEVICE_CREDENTIAL and the module refuses only when `isDeviceSecure` is false).
 * So losing Face ID / the fingerprint does NOT make the lock impossible to
 * satisfy, and opening the app because of it would be opening it unprotected for
 * no reason. The lock holds, through the passcode.
 *
 * "Can the device authenticate the owner by ANY means" is
 * `getEnrolledLevelAsync() !== SecurityLevel.NONE`, verified in the module's own
 * source: iOS returns NONE only when `canEvaluatePolicy(deviceOwnerAuthentication)`
 * fails (no passcode set), SECRET with a passcode and BIOMETRIC when a biometric
 * can also be evaluated; Android returns NONE unless `isDeviceSecure` (SECRET) or
 * a weak/strong biometric is enrolled. requireStepUp.ts reads it the same way.
 *
 * Only when it is NONE — no biometric AND no device credential — is the lock
 * `cannot_gate`: nothing can satisfy it, so it does not hold on this run. The
 * stored method stays exactly as the owner set it, Settings says why, and it
 * holds again on a run that can honour it.
 */
import type { AppLockMethod } from "./types";

/**
 * What this process knows about how the device can authenticate its owner. THREE
 * states, because collapsing them into a boolean is what an earlier bug was:
 *
 *   - "unread": the read has not been made yet (launch, before it resolves).
 *   - "failed": the read was made and the platform threw. We know nothing.
 *   - "read":   the platform answered. Each fact is its own field: a sensor that
 *               is absent is not a sensor with no finger registered, and neither
 *               is the same as a phone with no passcode.
 *
 * A boolean `available` folded the first two into `false`, i.e. into "this
 * device cannot do biometrics", and a launch that asked a moment too early
 * wrote that down over the user's lock.
 */
export type BiometricAvailability =
  | { status: "unread" }
  | { status: "failed" }
  | {
      status: "read";
      hardware: boolean;
      /** A biometric is registered. */
      enrolled: boolean;
      /** A device passcode / PIN / pattern is set (getEnrolledLevelAsync != NONE). */
      deviceCredential: boolean;
    };

export const AVAILABILITY_UNREAD: BiometricAvailability = { status: "unread" };

/** The platform answered, and the answer is "a biometric can be prompted for". */
export function biometricUsable(a: BiometricAvailability): boolean {
  return a.status === "read" && a.hardware && a.enrolled;
}

/** The platform answered, and the owner can be authenticated by SOME means. */
export function ownerCanAuthenticate(a: BiometricAvailability): boolean {
  return a.status === "read" && ((a.hardware && a.enrolled) || a.deviceCredential);
}

/** The platform answered, and the answer is "by no means at all" (as opposed to not answering). */
export function ownerCannotAuthenticate(a: BiometricAvailability): boolean {
  return a.status === "read" && !ownerCanAuthenticate(a);
}

/** The prompt will be answered with the device passcode: no biometric is enrolled, a credential is. */
export function gatesViaDevicePasscode(a: BiometricAvailability): boolean {
  return ownerCanAuthenticate(a) && !biometricUsable(a);
}

/** Why a biometric lock is not holding, as a log field. */
type CannotGateReason = "no_device_credential";

export type LockVerdict =
  /** No lock is set. */
  | "off"
  /** A lock is set and can be satisfied. */
  | "gates"
  /** A biometric lock is set and the platform ANSWERED that nothing can authenticate the owner. */
  | "cannot_gate"
  /** A biometric lock is set and we do not know whether it can be satisfied. */
  | "unknown";

export function lockVerdict(
  method: AppLockMethod,
  availability: BiometricAvailability,
): LockVerdict {
  switch (method) {
    case "off":
      return "off";
    case "pin":
      // A PIN is ours: no hardware, no enrolment, nothing to become unavailable.
      return "gates";
    case "biometric":
      if (ownerCanAuthenticate(availability)) return "gates";
      return ownerCannotAuthenticate(availability) ? "cannot_gate" : "unknown";
  }
}

export function cannotGateReason(availability: BiometricAvailability): CannotGateReason | null {
  return ownerCannotAuthenticate(availability) ? "no_device_credential" : null;
}

/**
 * Does `method` stand between the user and the app right now?
 *
 * True for a lock that can be satisfied AND for a biometric lock whose
 * availability is not known: not knowing is not permission to open past a lock
 * the user set, and the lock screen carries the way out of that state
 * (it names the failed check and retries it). False only for "off", and for a
 * biometric lock on a device the platform has ANSWERED cannot authenticate its
 * owner by any means (no biometric, no passcode) — where a lock nobody can open
 * must not be armed.
 */
export function canGate(method: AppLockMethod, availability: BiometricAvailability): boolean {
  const verdict = lockVerdict(method, availability);
  return verdict === "gates" || verdict === "unknown";
}

/**
 * Why the stored lock could not be READ (appLockErrors.ts): "transient" is a
 * store that would not answer (try again, it is re-read on foreground);
 * "corrupt" is a store that answered with something this app did not write (the
 * only way out is to remove the account from this device); "outdated" is a PIN
 * record of the shape before the hardware binding (`pin.record_outdated`): not
 * damage, but this build can never check it either, so the way out is the same
 * one, said as itself. "awaiting_unlock" is the store refusing because the phone
 * is locked (a call or a push woke the app): no failure at all, the lock is read
 * at the unlock (where "transient" drew an error for it).
 */
export type LockUnreadable = "transient" | "corrupt" | "outdated" | "awaiting_unlock";

/** What the lock screen draws inside its shell. */
type LockBody =
  /** The check failed to run (availability threw, or the stored lock would not read): Try Again. */
  | "check_failed"
  /** The stored lock is damaged: remove the account from this device (erases, never unlocks). */
  | "corrupt"
  /** The PIN record predates the hardware binding: the same way out, its own words. */
  | "outdated"
  | "pin"
  | "biometric"
  /** Nothing to ask yet: an opaque cover with a spinner, never an empty shell. */
  | "cover";

/**
 * The ONE decision of what the lock screen's body is. The shell around it is
 * opaque, full-screen and swallows Back, so a body that renders nothing is a
 * black window nobody can leave: every state resolves to something,
 * and the state with nothing to ask (a biometric lock whose availability has not
 * been read) resolves to the cover, which the resolve in flight replaces.
 */
export function lockBody(
  method: AppLockMethod,
  availability: BiometricAvailability,
  unreadable: LockUnreadable | null,
): LockBody {
  if (unreadable === "corrupt") return "corrupt";
  if (unreadable === "outdated") return "outdated";
  if (unreadable === "transient") return "check_failed";
  // The phone is locked: nothing failed, the lock is read when it is unlocked.
  if (unreadable === "awaiting_unlock") return "cover";
  if (method === "pin") return "pin";
  if (method === "biometric") {
    if (availability.status === "failed") return "check_failed";
    if (ownerCanAuthenticate(availability)) return "biometric";
  }
  return "cover";
}

/** Does the lock screen have something real to draw (as opposed to the cover)? */
export function canRenderBody(
  method: AppLockMethod,
  availability: BiometricAvailability,
  unreadable: LockUnreadable | null,
): boolean {
  return lockBody(method, availability, unreadable) !== "cover";
}
