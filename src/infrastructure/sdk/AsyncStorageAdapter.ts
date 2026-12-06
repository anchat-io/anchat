/**
 * Storage adapter for @orama-network/orama (React Native).
 *
 * MULTI-ACCOUNT SESSION ISOLATION: the JWT and the SDK refresh token
 * are PER-ACCOUNT identity, not device-global. Keying them under a single
 * `@network/sdk:` slot let account A's refresh token mint a JWT while account B
 * was active (the #298 / R1 hazard). This adapter routes the session keys
 * (`jwt`, `refreshToken`) under a per-rootId namespace
 * `@network/sdk:acct:<rootId>:` while keeping namespace-level keys (`apiKey`,
 * `namespace`) device-global — the API key is the same for every account on the
 * namespace, so it is correctly shared.
 *
 * ENCRYPTION AT REST: the `refreshToken` is stored ENCRYPTED
 * in the Keychain/SecureStore (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY`, matching
 * the seed + INTERNAL_PASSWORD posture) instead of plaintext AsyncStorage. Scope
 * is deliberately the refresh token ONLY — the short-lived JWT stays in
 * AsyncStorage so it is readable at a LOCKED cold-boot; the refresh token is read
 * only on refresh (device unlocked), so AFTER_FIRST_UNLOCK is safe for it.
 * Verified end-to-end on iOS (migrate/refresh/logout/fresh-login) and Android.
 *
 * The active rootId is injected via `setSessionRootId()`: ConnectionLayer sets
 * it from `SeedStorage.getActiveWallet()` (a plain-AsyncStorage active pointer,
 * available at boot before the keychain is readable) BEFORE `initialize()` reads
 * the JWT, and on every account switch.
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { type StorageAdapter } from "@orama-network/orama";

// `deviceId` is the device the session is bound to (Orama device-bound
// sessions): the SDK reads it to decide whether a refresh carries the device's
// proof, so it belongs to the same account's session as its tokens, and moves
// and is cleared with them.
const SESSION_KEYS = new Set(["jwt", "refreshToken", "deviceId"]);
// The keys whose ABSENCE the SDK acts on differently: with no refresh token or
// no device id, `logout()` ends every device's session (`{all:true}`) instead of
// this one's, and a refresh goes without the device's proof. A failed read of
// one of them is thrown, never answered as "not there".
const READ_FAILURE_THROWS = new Set(["refreshToken", "deviceId"]);
const SECURE_KEYS = new Set(["refreshToken"]);

const SECURE_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const SECURE_REGISTRY_KEY = "@network/sdk:secure-roots";
const SECURE_LEGACY_ROOT = "__global__";

const sanitizeSecureKey = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, "_");

export class AsyncStorageAdapter implements StorageAdapter {
  private prefix = "@network/sdk:";
  private acctPrefix = "@network/sdk:acct:";
  private sessionRootId: string | null = null;

  setSessionRootId(rootId: string | null): void {
    this.sessionRootId = rootId && rootId.length > 0 ? rootId : null;
  }

  getSessionRootId(): string | null {
    return this.sessionRootId;
  }

  private keyFor(key: string): string {
    if (this.sessionRootId && SESSION_KEYS.has(key)) {
      return `${this.acctPrefix}${this.sessionRootId}:${key}`;
    }
    return this.prefix + key;
  }

  private secureKeyFor(key: string, rootId: string | null): string {
    return sanitizeSecureKey(`net_sdk_${rootId ?? SECURE_LEGACY_ROOT}_${key}`);
  }

  async get(key: string): Promise<string | null> {
    if (SECURE_KEYS.has(key)) {
      const name = this.secureKeyFor(key, this.sessionRootId);
      try {
        const v = await SecureStore.getItemAsync(name);
        return v && v.length > 0 ? v : null;
      } catch (error) {
        console.warn(`[AsyncStorageAdapter] secure get failed for ${key}:`, error);
        if (READ_FAILURE_THROWS.has(key)) throw error;
        return null;
      }
    }
    try {
      return await AsyncStorage.getItem(this.keyFor(key));
    } catch (error) {
      console.error("[AsyncStorageAdapter] Error getting item:", error);
      if (READ_FAILURE_THROWS.has(key)) throw error;
      return null;
    }
  }

  async set(key: string, value: string): Promise<void> {
    if (SECURE_KEYS.has(key)) {
      const rootId = this.sessionRootId;
      const name = this.secureKeyFor(key, rootId);
      try {
        if (!value) {
          // "" is the clear sentinel (see ConnectionLayer.clearJwt): delete the
          // Keychain entry rather than storing an empty string.
          await SecureStore.deleteItemAsync(name);
          await this.deregisterSecureRoot(rootId ?? SECURE_LEGACY_ROOT);
        } else {
          await secureStoreSetItem(name, value, SECURE_OPTS);
          await this.registerSecureRoot(rootId ?? SECURE_LEGACY_ROOT);
        }
      } catch (error) {
        console.error(`[AsyncStorageAdapter] secure set failed for ${key}:`, error);
        throw error;
      }
      return;
    }
    try {
      await AsyncStorage.setItem(this.keyFor(key), value);
    } catch (error) {
      console.error("[AsyncStorageAdapter] Error setting item:", error);
      throw error;
    }
  }

  /**
   * ONE-TIME boot migration (ConnectionLayer.initialize only; active account
   * known). (a) legacy global → per-account for AsyncStorage session keys (jwt).
   * (b) plaintext AsyncStorage → SecureStore for secure keys (refreshToken), so
   * existing users keep their session across the update. No-op without a rootId.
   */
  async migrateLegacyGlobalSession(): Promise<void> {
    if (!this.sessionRootId) return;
    try {
      // (a) AsyncStorage-only session keys: legacy global → scoped.
      for (const key of SESSION_KEYS) {
        if (SECURE_KEYS.has(key)) continue;
        const scoped = await AsyncStorage.getItem(this.keyFor(key));
        if (scoped !== null && scoped.length > 0) continue;
        const legacy = await AsyncStorage.getItem(this.prefix + key);
        if (legacy !== null && legacy.length > 0) {
          await AsyncStorage.setItem(this.keyFor(key), legacy);
          await AsyncStorage.setItem(this.prefix + key, "");
        }
      }

      // (b) Secure keys: AsyncStorage (per-account OR legacy global) → SecureStore.
      for (const key of SECURE_KEYS) {
        const name = this.secureKeyFor(key, this.sessionRootId);
        const already = await SecureStore.getItemAsync(name);
        if (already !== null && already.length > 0) continue; // already migrated
        const scopedSlot = `${this.acctPrefix}${this.sessionRootId}:${key}`;
        const scoped = await AsyncStorage.getItem(scopedSlot);
        const legacy = await AsyncStorage.getItem(this.prefix + key);
        const existing =
          scoped && scoped.length > 0 ? scoped : legacy && legacy.length > 0 ? legacy : null;
        if (!existing) continue; // nothing to migrate
        await secureStoreSetItem(name, existing, SECURE_OPTS);
        await this.registerSecureRoot(this.sessionRootId);
        if (scoped && scoped.length > 0) await AsyncStorage.setItem(scopedSlot, "");
        if (legacy && legacy.length > 0) await AsyncStorage.setItem(this.prefix + key, "");
      }
    } catch (error) {
      console.error("[AsyncStorageAdapter] refreshToken migration failed:", error);
    }
  }

  async clear(): Promise<void> {
    let secureRoots: string[] = [];
    try {
      const raw = await AsyncStorage.getItem(SECURE_REGISTRY_KEY);
      secureRoots = raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      secureRoots = [];
    }

    try {
      const keys = await AsyncStorage.getAllKeys();
      const ours = keys.filter(k => k.startsWith(this.prefix));
      if (ours.length > 0) await AsyncStorage.multiRemove(ours);
    } catch (error) {
      console.error("[AsyncStorageAdapter] Error clearing items:", error);
    }

    const roots = new Set<string>([
      ...secureRoots,
      SECURE_LEGACY_ROOT,
      ...(this.sessionRootId ? [this.sessionRootId] : []),
    ]);
    try {
      await Promise.all(
        [...roots].flatMap(root =>
          [...SECURE_KEYS].map(k => SecureStore.deleteItemAsync(this.secureKeyFor(k, root))),
        ),
      );
    } catch (error) {
      console.error("[AsyncStorageAdapter] Error clearing secure items:", error);
    }
  }

  async clearSessionKeysForRootId(rootId: string): Promise<void> {
    if (!rootId) return;
    try {
      await Promise.all(
        [...SESSION_KEYS]
          .filter(k => !SECURE_KEYS.has(k))
          .map(k => AsyncStorage.setItem(`${this.acctPrefix}${rootId}:${k}`, "")),
      );
    } catch (error) {
      console.error("[AsyncStorageAdapter] Error clearing session keys:", error);
    }
    try {
      await Promise.all(
        [...SECURE_KEYS].map(k => SecureStore.deleteItemAsync(this.secureKeyFor(k, rootId))),
      );
      await this.deregisterSecureRoot(rootId);
    } catch (error) {
      console.error("[AsyncStorageAdapter] Error clearing secure session keys:", error);
    }
  }

  private async registerSecureRoot(root: string): Promise<void> {
    try {
      const raw = await AsyncStorage.getItem(SECURE_REGISTRY_KEY);
      const roots: string[] = raw ? (JSON.parse(raw) as string[]) : [];
      if (!roots.includes(root)) {
        roots.push(root);
        await AsyncStorage.setItem(SECURE_REGISTRY_KEY, JSON.stringify(roots));
      }
    } catch {
      /* best-effort registry */
    }
  }

  private async deregisterSecureRoot(root: string): Promise<void> {
    try {
      const raw = await AsyncStorage.getItem(SECURE_REGISTRY_KEY);
      if (!raw) return;
      const roots = (JSON.parse(raw) as string[]).filter(r => r !== root);
      await AsyncStorage.setItem(SECURE_REGISTRY_KEY, JSON.stringify(roots));
    } catch {
      /* best-effort */
    }
  }
}
