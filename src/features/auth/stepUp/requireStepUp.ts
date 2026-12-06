/**
 * Step-up authentication.
 *
 * Right before an action that matters — sending a token or an NFT, revealing
 * the seed, vanishing, approving or removing a device — the app asks AGAIN,
 * even when it was unlocked a second ago. An unlocked phone left on a table is
 * the attacker this stops.
 *
 * What it asks for, in this order:
 *
 *   1. The phone's own screen lock (biometrics or passcode), when it has one.
 *   2. Otherwise the App Lock PIN, when the account set one. The
 *      PIN is checked by the App Lock's own verifier, so the kill-proof fail
 *      counter and lockout are the same counter the lock screen uses — a
 *      second place to guess the PIN would be a second, unthrottled oracle.
 *   3. Otherwise nothing can be asked for. The
 *      action proceeds, but only after the user reads that the phone is
 *      unprotected and chooses to continue. This replaces the old wallet
 *      helper's silent `return true`, which let a phone with no lock at all
 *      sign transactions without a word.
 *
 * Every error answers "no". A step-up that cannot run has not been passed.
 *
 * NOT for the duress vanish (`appLockDestruct`): a prompt or a warning there
 * would give away what the duress PIN just did.
 *
 * The PIN pad and the unprotected warning need UI above whatever is on screen,
 * including a native modal like the send sheets. That lives in `StepUpHost`,
 * mounted once in the root layout, which registers itself here.
 */

import { Keyboard } from "react-native";
import * as LocalAuthentication from "expo-local-authentication";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { getAppLockSettings } from "@/features/auth/appLock/appLockSettings";
import { getPinLength } from "@/features/auth/appLock/pinLock";
import type { PinLength } from "@/features/auth/appLock/types";

export interface StepUpRequest {
  /** What is about to happen, e.g. "Approve a new device" — shown in the prompt. */
  reason: string;
  /**
   * Called right before the user is taken to App Lock setup from the
   * unprotected warning. A caller presented in a native modal (the send sheets)
   * closes itself here: a screen pushed while a modal is up lands BENEATH it,
   * and the user would see nothing happen.
   */
  onLeaveForSetup?: () => void;
}

export type UnprotectedChoice = "cancel" | "setup" | "continue";

/** What StepUpHost provides. Only this module calls it. */
export interface StepUpHostHandle {
  askPin(req: { reason: string; rootId: string; length: PinLength }): Promise<boolean>;
  warnUnprotected(req: { reason: string }): Promise<UnprotectedChoice>;
  openAppLockSetup(): void;
  /** The App Lock's own seam: stop the gate re-locking behind a system prompt. */
  setBackgroundLockSuppressed(suppressed: boolean): void;
}

// A stack, not a slot, for the same reason as the themed-alert registry
// (shared/alert.ts): GrapheneOS can briefly run two React trees at cold start, and a stale tree unmounting must not unregister the live one.
let hosts: StepUpHostHandle[] = [];

/** Called by StepUpHost on mount. Returns its own unregister. */
export function registerStepUpHost(handle: StepUpHostHandle): () => void {
  hosts = hosts.filter(h => h !== handle);
  hosts.push(handle);
  return () => {
    hosts = hosts.filter(h => h !== handle);
  };
}

// The system prompt backgrounds the app on Android (the device-credential
// screen is its own activity) and flips iOS to `inactive`. The trailing
// inactive→active blip lands after the promise settles, so the suppression is
// released after a settle window — the same one the seed reveal and App Lock
// settings use.
const SUPPRESS_SETTLE_MS = 1000;

let inFlight = false;

/**
 * Ask the user to prove they are the owner, right now. True only when they did
 * (or, on a phone with no protection of any kind, when they read the warning
 * and chose to continue).
 */
export async function requireStepUp(req: StepUpRequest): Promise<boolean> {
  const host = hosts[hosts.length - 1];
  if (!host) {
    logger.error("stepUp.no_host", { reason: req.reason });
    return false;
  }
  // One at a time. A second request while one is on screen is a double tap or
  // a bug; either way it has not been authenticated.
  if (inFlight) {
    logger.warn("stepUp.already_in_flight", { reason: req.reason });
    return false;
  }
  inFlight = true;
  try {
    // A keyboard is its own window and would sit over the PIN pad.
    Keyboard.dismiss();
    return await runStepUp(req, host);
  } catch (err) {
    logger.error("stepUp.failed", {
      reason: req.reason,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  } finally {
    inFlight = false;
  }
}

async function runStepUp(req: StepUpRequest, host: StepUpHostHandle): Promise<boolean> {
  // NONE is the only level without a screen lock: SECRET is a passcode, and
  // every BIOMETRIC_* level implies one.
  const level = await LocalAuthentication.getEnrolledLevelAsync();
  if (level !== LocalAuthentication.SecurityLevel.NONE) {
    return systemPrompt(req, host);
  }

  const rootId = authStore.getState().rootId;
  if (!rootId) {
    logger.error("stepUp.no_account", { reason: req.reason });
    return false;
  }

  const settings = await getAppLockSettings(rootId);
  if (settings.method === "pin") {
    const length = await getPinLength(rootId);
    if (length === null) {
      // The account says PIN and there is no PIN record. The lock screen would
      // be just as stuck; answering "no" is the only safe reading.
      logger.error("stepUp.pin_method_without_pin", { reason: req.reason });
      return false;
    }
    const ok = await host.askPin({ reason: req.reason, rootId, length });
    logger.info("stepUp.pin_result", { reason: req.reason, ok });
    return ok;
  }

  const choice = await host.warnUnprotected({ reason: req.reason });
  logger.warn("stepUp.unprotected", { reason: req.reason, choice });
  if (choice === "setup") {
    req.onLeaveForSetup?.();
    host.openAppLockSetup();
    return false;
  }
  return choice === "continue";
}

async function systemPrompt(req: StepUpRequest, host: StepUpHostHandle): Promise<boolean> {
  host.setBackgroundLockSuppressed(true);
  try {
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: req.reason,
      fallbackLabel: "Use device passcode",
      cancelLabel: "Cancel",
      disableDeviceFallback: false,
    });
    if (!result.success) {
      logger.info("stepUp.system_declined", { reason: req.reason, error: result.error });
    }
    return result.success;
  } finally {
    setTimeout(() => host.setBackgroundLockSuppressed(false), SUPPRESS_SETTLE_MS);
  }
}
