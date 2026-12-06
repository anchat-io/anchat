/**
 * The thresholds this build rotates group sender keys at.
 *
 * Production: 7 days or 1000 messages (`PRODUCTION_ROTATION`), fixed. A
 * development build may lower them so a rotation can be watched on a device
 * without waiting a week or sending a thousand messages.
 *
 * WHY THIS CANNOT REACH A PRODUCTION BUILD
 *
 * It is not a setting that a build is trusted to leave empty (an env var in a
 * file somebody pulls). Every way in is gated on `__DEV__`, which the bundler
 * replaces with `false` in a release bundle — and a release bundle of the
 * DEVELOPMENT variant is therefore as closed as the store app's:
 *
 *   - `setDevSenderKeyRotation` throws outside `__DEV__`;
 *   - `installDevSenderKeyRotationHook` throws outside `__DEV__`, so the
 *     console handle never exists in a release build;
 *   - `senderKeyRotationThresholds` returns an override only under `__DEV__`.
 *     The override is a module variable that nothing but the setter writes, so
 *     even a release build that somehow held one would not read it.
 *
 * The override lives in memory only. A reload of the dev app returns to
 * production's numbers, so a lowered threshold is never left behind on a phone
 * that was only meant to try it once.
 *
 * FROM THE BUILD'S ENV (dev build, no debugger needed): set
 * `EXPO_PUBLIC_DEV_SENDER_KEY_MAX_MESSAGES=3` where Metro starts; the composition
 * root applies it under `__DEV__` at boot (`setDevSenderKeyRotation`). A production
 * build that finds it set does not build (`scripts/dev-overrides-guard.cjs`).
 *
 * FROM THE DEBUGGER CONSOLE (dev build):
 *   senderKeyRotation.set({ maxMessages: 3 })      // rotate after every 3rd message
 *   senderKeyRotation.set({ maxMessages: 1 })      // rotate on every message
 *   senderKeyRotation.set({ maxAgeMs: 60_000 })    // rotate once a key is a minute old
 *   senderKeyRotation.get()                        // what is in force now
 *   senderKeyRotation.reset()                      // back to 7 days / 1000
 */

import { logger } from "@/infrastructure/logger";
import {
  assertValidThresholds,
  PRODUCTION_ROTATION,
  type SenderKeyRotationThresholds,
} from "@/data/crypto/v2/senderKeyRotation";

let devOverride: SenderKeyRotationThresholds | null = null;

/** What a send judges a key against. Production's numbers unless a dev build lowered them. */
export function senderKeyRotationThresholds(): SenderKeyRotationThresholds {
  return __DEV__ && devOverride !== null ? devOverride : PRODUCTION_ROTATION;
}

/**
 * Lower one or both thresholds in a development build; `null` restores
 * production's. A field left out keeps production's number, not the previous
 * override's, so what is in force is always what the call says.
 */
export function setDevSenderKeyRotation(
  thresholds: Partial<SenderKeyRotationThresholds> | null,
): SenderKeyRotationThresholds {
  if (!__DEV__) {
    throw new Error("sender key rotation thresholds can only be lowered in a development build");
  }
  if (thresholds === null) {
    devOverride = null;
    logger.warn("senderKeyRotation.dev_thresholds_reset", { ...PRODUCTION_ROTATION });
    return PRODUCTION_ROTATION;
  }
  const next: SenderKeyRotationThresholds = {
    maxAgeMs: thresholds.maxAgeMs ?? PRODUCTION_ROTATION.maxAgeMs,
    maxMessages: thresholds.maxMessages ?? PRODUCTION_ROTATION.maxMessages,
  };
  assertValidThresholds(next);
  devOverride = next;
  logger.warn("senderKeyRotation.dev_thresholds_set", { ...next });
  return next;
}

/** Puts `senderKeyRotation` on the global object, for the debugger console. Development builds only. */
export function installDevSenderKeyRotationHook(): void {
  if (!__DEV__) {
    throw new Error("the sender key rotation console hook exists in development builds only");
  }
  (globalThis as Record<string, unknown>).senderKeyRotation = {
    set: (thresholds: Partial<SenderKeyRotationThresholds>) => setDevSenderKeyRotation(thresholds),
    reset: () => setDevSenderKeyRotation(null),
    get: () => senderKeyRotationThresholds(),
  };
}
