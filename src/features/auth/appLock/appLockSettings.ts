/**
 * appLockSettings — per-account (rootId) app-lock configuration:
 * method + require-unlock timing + destruct config. The SINGLE source of truth
 * that drives the gate, the lock-screen, and Settings.
 *
 * Stored in SecureStore (not the phone store) so it is tamper-resistant and shares
 * the kill-proof store the PIN fail-counter needs. NON-secret config only — the
 * PIN and duress salted hashes live in pinLock.
 *
 * An account with nothing stored is OFF: App Lock is something the
 * owner turns on in Settings → App Lock, never something an account is born
 * with. There is no other source of the method — the device-global
 * `@biometric_enabled` flag that once seeded it (and stamped "biometric" on
 * every new account) is gone, migration and marker with it.
 */

import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { disarmPendingVanish } from "@/shared/pendingVanish";
import { authStore } from "@/state/stores/authStore";
import { AppLockSettingsReadError, AppLockStoreCorruptError } from "./appLockErrors";
import { safeRootId } from "./lockKeys";
import type { AppLockSettings } from "./types";

const KC_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

export const DEFAULT_APP_LOCK_SETTINGS: AppLockSettings = {
  method: "off",
  requireUnlock: "immediately",
  destruct: {
    onFails: { enabled: false, after: 10, action: "forgetDevice" },
    duress: { enabled: false, action: "forgetDevice" },
  },
};

function settingsKey(rootId: string): string {
  return `applock.settings.${safeRootId(rootId)}`;
}

export function activeRootId(): string | null {
  try {
    return authStore.getState().rootId ?? null;
  } catch {
    return null;
  }
}

const METHODS: readonly string[] = ["off", "pin", "biometric"];
const REQUIRE_UNLOCKS: readonly string[] = ["immediately", "1min", "5min"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Is `parsed` a settings record this app wrote? A method that does not exist, a
 * non-object, a value of the wrong type: the store answered, but not with ours.
 * Opening on it would be reading damage as "no lock".
 */
function corruptionOf(parsed: unknown): string | null {
  if (!isObject(parsed)) return "not an object";
  if (typeof parsed.method !== "string" || !METHODS.includes(parsed.method)) {
    return "method is not off, pin or biometric";
  }
  if (
    parsed.requireUnlock !== undefined &&
    (typeof parsed.requireUnlock !== "string" || !REQUIRE_UNLOCKS.includes(parsed.requireUnlock))
  ) {
    return "requireUnlock is not a known value";
  }
  const d = parsed.destruct;
  if (d !== undefined) {
    if (!isObject(d)) return "destruct is not an object";
    for (const key of ["onFails", "duress"] as const) {
      if (d[key] !== undefined && !isObject(d[key])) return `destruct.${key} is not an object`;
    }
  }
  return null;
}

/**
 * Read the app-lock settings for a specific account. Returns defaults (method
 * "off") ONLY when nothing is stored. Otherwise either a valid record or a throw,
 * and the two throws are different facts (appLockErrors.ts):
 *   - the store would not read -> `AppLockSettingsReadError` (transient);
 *   - the store holds something this app did not write -> `AppLockStoreCorruptError`
 *     (permanent).
 * "Could not read" and "the owner chose off" are two facts (and a read-modify-write
 * on top of a swallowed failure would have written the defaults over the owner's
 * settings).
 */
export async function getAppLockSettings(rootId: string): Promise<AppLockSettings> {
  let raw: string | null;
  try {
    raw = await SecureStore.getItemAsync(settingsKey(rootId));
  } catch (err) {
    throw new AppLockSettingsReadError(rootId, err);
  }
  if (!raw) return { ...DEFAULT_APP_LOCK_SETTINGS };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new AppLockStoreCorruptError("settings", rootId, `not JSON (${String(err)})`);
  }
  const bad = corruptionOf(parsed);
  if (bad) throw new AppLockStoreCorruptError("settings", rootId, bad);

  const stored = parsed as Partial<AppLockSettings>;
  // Merge over defaults so a stored older shape never yields undefined fields.
  return {
    method: stored.method ?? DEFAULT_APP_LOCK_SETTINGS.method,
    requireUnlock: stored.requireUnlock ?? DEFAULT_APP_LOCK_SETTINGS.requireUnlock,
    destruct: {
      onFails: {
        ...DEFAULT_APP_LOCK_SETTINGS.destruct.onFails,
        ...(stored.destruct?.onFails ?? {}),
      },
      duress: {
        ...DEFAULT_APP_LOCK_SETTINGS.destruct.duress,
        ...(stored.destruct?.duress ?? {}),
      },
    },
  };
}

/** Convenience: settings for the currently-active account (or defaults). */
export async function getActiveAppLockSettings(): Promise<AppLockSettings> {
  const rootId = activeRootId();
  if (!rootId) return { ...DEFAULT_APP_LOCK_SETTINGS };
  return getAppLockSettings(rootId);
}

export async function setAppLockSettings(rootId: string, settings: AppLockSettings): Promise<void> {
  await secureStoreSetItem(settingsKey(rootId), JSON.stringify(settings), KC_OPTS);
}

/**
 * Patch a subset of the settings for an account (read-modify-write). Callers use
 * this for single-field edits (method, requireUnlock, a destruct sub-field).
 */
export async function updateAppLockSettings(
  rootId: string,
  patch: Partial<AppLockSettings>,
): Promise<AppLockSettings> {
  const current = await getAppLockSettings(rootId);
  const next: AppLockSettings = {
    method: patch.method ?? current.method,
    requireUnlock: patch.requireUnlock ?? current.requireUnlock,
    destruct: patch.destruct
      ? {
          onFails: { ...current.destruct.onFails, ...patch.destruct.onFails },
          duress: { ...current.destruct.duress, ...patch.destruct.duress },
        }
      : current.destruct,
  };
  await setAppLockSettings(rootId, next);
  // The owner changed what a destruct does (behind the real PIN): a Vanish
  // still waiting for a connection was asked for under the old settings, and
  // is cancelled with them — an explicit change is not overridden by an
  // earlier duress.
  if (patch.destruct) await disarmPendingVanish(rootId);
  return next;
}

/** Remove the app-lock CONFIG for an account (method/timing/destruct). The PIN
 *  secrets are cleared separately by pinLock, the origin by authOrigin —
 *  appLockDestruct orchestrates all three on a wipe. */
export async function clearAppLockSettings(rootId: string): Promise<void> {
  await SecureStore.deleteItemAsync(settingsKey(rootId));
}
