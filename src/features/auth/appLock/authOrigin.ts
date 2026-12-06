/**
 * authOrigin — records HOW an account was originally set up
 * (recovery phrase vs private key) so the Forgot-PIN screen can hint the user
 * which credential they need to re-import with. Per-account (rootId).
 *
 * Written once at signup/import. Read-only thereafter. Not a secret (it reveals
 * nothing about the key itself), but kept per-account in SecureStore alongside
 * the rest of the app-lock state for a single, tamper-resistant home.
 */

import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { logger } from "@/infrastructure/logger";
import { safeRootId } from "./lockKeys";
import type { AuthOrigin } from "./types";

const KC_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function originKey(rootId: string): string {
  return `applock.origin.${safeRootId(rootId)}`;
}

/** Record how this account was set up. Idempotent; a later re-import overwrites. */
export async function setAuthOrigin(rootId: string, origin: AuthOrigin): Promise<void> {
  try {
    await secureStoreSetItem(originKey(rootId), origin, KC_OPTS);
  } catch (err) {
    // Non-fatal: the hint just degrades to the generic wording (see getAuthOrigin).
    logger.warn("appLock.origin_write_failed", { err: String(err) });
  }
}

/**
 * Read how the account was set up. Returns null for accounts that predate this
 * marker — callers show a generic hint in that case.
 *
 * `privateKey` is still parsed because a marker written before v2 may exist on
 * disk, but no new account can carry it: private-key import was removed, since
 * an account with no recovery phrase has no way to re-derive `I_acct` and
 * therefore no identity recovery at all. The type collapses
 * to a single value once the last such marker is gone.
 */
export async function getAuthOrigin(rootId: string): Promise<AuthOrigin | null> {
  try {
    const v = await SecureStore.getItemAsync(originKey(rootId));
    return v === "mnemonic" || v === "privateKey" ? v : null;
  } catch {
    return null;
  }
}

/** Remove the origin marker for an account (called on a full local wipe). */
export async function clearAuthOrigin(rootId: string): Promise<void> {
  try {
    await SecureStore.deleteItemAsync(originKey(rootId));
  } catch {
    /* best-effort */
  }
}

/** Human hint for the Forgot-PIN screen. Generic when the origin is unknown. */
export function authOriginHint(origin: AuthOrigin | null): string {
  if (origin === "mnemonic") return "You set this account up with a recovery phrase.";
  if (origin === "privateKey") return "You set this account up with a private key.";
  return "Re-import with your recovery phrase.";
}
