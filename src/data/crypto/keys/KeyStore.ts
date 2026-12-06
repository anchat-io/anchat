/**
 * Key Store — the wipe of v1 group keys a device may still hold.
 *
 * The v1 stack cached decrypted group keys in SecureStore, scoped per account
 * (rootId). Nothing writes or reads them any more: v2 groups run
 * on sender keys, and the last v1 reader is deleted. What is left
 * is making sure a device that ran an older build does not keep them — on
 * logout, vanish and signup finalize (`clearPersisted`), and at launch for any
 * account no longer on the device (`sweepKeysForUnknownAccounts`).
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { GROUP_KEY_LIST_KEY } from "./groupKeyListKey";

/**
 * The accessibility the items were written with. A delete must name
 * the same one, or the Keychain does not find the item to delete.
 */
const GROUP_KEY_KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

// v4: rootId embedded. v3: the unscoped format before it.
const GROUP_KEY_PREFIX = "anchat-group-key-v4-";
const LEGACY_GROUP_KEY_PREFIX = "anchat-group-key-v3-";
// The list of stored key names (never the keys), GROUP_KEY_LIST_KEY, is the
// only enumeration SecureStore has.

class KeyStore {
  /**
   * Delete persisted group keys from SecureStore (logout / vanish / signup
   * finalize). Wipes the tracked entries of EVERY account, and deliberately
   * needs no rootId, so it stays callable from auth transitions where the
   * active account is changing. Nothing reads these keys any more, so there is
   * nothing to over-clear.
   */
  async clearPersisted(): Promise<void> {
    let list: string[] = [];
    try {
      const listJson = await AsyncStorage.getItem(GROUP_KEY_LIST_KEY);
      list = listJson ? JSON.parse(listJson) : [];
    } catch {
      // The index is unreadable. Nothing else can enumerate SecureStore, so the
      // AsyncStorage prefix sweep below is all that is left; say nothing.
    }

    // Each deletion stands alone. One key the Keychain refuses — the realistic
    // case being errSecInteractionNotAllowed while the device is locked, which
    // Apple documents as gating deletes and not only reads — must not stop the
    // rest from going.
    const survived: string[] = [];
    for (const storageKey of list) {
      try {
        await SecureStore.deleteItemAsync(storageKey, GROUP_KEY_KEYCHAIN_OPTS);
      } catch {
        survived.push(storageKey);
      }
    }

    // The index keeps EXACTLY what refused to go, and nothing else. That is
    // what makes a failed wipe recoverable: the index is the only enumeration
    // SecureStore has, so clearing it unconditionally — as this did — left an
    // undeletable key with no route back to it, permanently.
    //
    // It also carries no evidence of its own. A surviving key is
    // indistinguishable from one belonging to an account that simply is not on
    // this device any more, and sweepKeysForUnknownAccounts collects both on the
    // next launch without either being labelled.
    try {
      if (survived.length > 0) {
        await AsyncStorage.setItem(GROUP_KEY_LIST_KEY, JSON.stringify(survived));
      } else {
        await AsyncStorage.removeItem(GROUP_KEY_LIST_KEY);
      }
    } catch {
      // Nothing to say here either.
    }

    // Sweep any AsyncStorage leftovers from the pre-SecureStore era and the
    // dead unscoped v3 format.
    try {
      const allKeys = await AsyncStorage.getAllKeys();
      const staleGroupKeys = allKeys.filter(
        k => k.startsWith(GROUP_KEY_PREFIX) || k.startsWith(LEGACY_GROUP_KEY_PREFIX),
      );
      if (staleGroupKeys.length > 0) {
        await AsyncStorage.multiRemove(staleGroupKeys);
      }
    } catch {
      // Same.
    }
  }

  /**
   * Delete every persisted group key whose account is no longer on this device.
   *
   * This is the retry for a wipe that could not finish, and it is deliberately
   * written as something else. It asks one question — "does this key belong to
   * an account this device still has?" — which is equally true after an ordinary
   * logout-and-forget, after a removed account, and after a destruct whose
   * Keychain deletes were refused. Nothing here, and nothing it leaves behind,
   * distinguishes those cases.
   *
   * That is the point. A retry that recorded "the previous destruct did not
   * finish" would be an oracle: it hands whoever compelled the wipe proof that a
   * wipe happened. The requirement was never a louder failure — it was that the
   * app finish the job without anyone being able to tell it once failed.
   *
   * Callers pass the rootIds the device still knows; this module does not reach
   * for them itself, so it stays a pure function of what it is given.
   */
  async sweepKeysForUnknownAccounts(knownRootIds: readonly string[]): Promise<number> {
    let list: string[] = [];
    try {
      const raw = await AsyncStorage.getItem(GROUP_KEY_LIST_KEY);
      list = raw ? JSON.parse(raw) : [];
    } catch {
      return 0;
    }
    if (list.length === 0) return 0;

    const known = new Set(knownRootIds);
    const remaining: string[] = [];
    let deleted = 0;

    for (const storageKey of list) {
      const rootId = rootIdFromStorageKey(storageKey);
      // A key we cannot attribute belongs to no account that can claim it — the
      // dead unscoped v3 format is exactly this — so it goes.
      if (rootId !== null && known.has(rootId)) {
        remaining.push(storageKey);
        continue;
      }
      try {
        await SecureStore.deleteItemAsync(storageKey, GROUP_KEY_KEYCHAIN_OPTS);
        deleted++;
      } catch {
        // Still refusing. Keep it indexed so the next launch tries again.
        remaining.push(storageKey);
      }
    }

    try {
      if (remaining.length > 0) {
        await AsyncStorage.setItem(GROUP_KEY_LIST_KEY, JSON.stringify(remaining));
      } else {
        await AsyncStorage.removeItem(GROUP_KEY_LIST_KEY);
      }
    } catch {
      /* the next launch re-reads whatever is there */
    }

    return deleted;
  }
}

/**
 * `anchat-group-key-v4-{rootId}_{conversationId}_{keyVersion}` — rootId is hex
 * and carries no underscore, so the first one ends it. Anything not in the v4
 * shape (the unscoped v3 names) has no owner to check against and returns null.
 */
function rootIdFromStorageKey(storageKey: string): string | null {
  if (!storageKey.startsWith(GROUP_KEY_PREFIX)) return null;
  const rest = storageKey.slice(GROUP_KEY_PREFIX.length);
  const end = rest.indexOf("_");
  if (end <= 0) return null;
  return rest.slice(0, end);
}

// Singleton instance
export const keyStore = new KeyStore();
