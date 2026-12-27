/**
 * PrefixedWalletStorage
 *
 * Storage adapter that prefixes all keys with a rootId namespace.
 * Allows multiple wallets to coexist in the same phone store.
 *
 * Each rootId gets its own namespace:
 *   wallet_{rootId}:data
 *   wallet_{rootId}:accounts
 *   wallet_{rootId}:key_params
 *   wallet_{rootId}:salt
 *
 * The instance's methods are the wallet SDK's storage: its provider probes it as it mounts and
 * throws the probe's failure into React. They answer once the phone store is open
 * (`afterPhoneStoreOpen`): the app's tree mounts while the store is still opening, and a store
 * that does not open is drawn by its gate (`PhoneStoreGate`), never thrown by the wallet. The
 * static helpers (account creation, the erase and the launch's sweeps) read the store directly:
 * a reset sweeps before the store is open again, and must not wait for it.
 */

import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { afterPhoneStoreOpen } from "@/infrastructure/phoneStore/phoneStoreVerdict";

export class PrefixedWalletStorage {
  private prefix = "wallet_default:";

  // Serializes prefix-then-unlock critical sections. `setPrefix`
  // mutates a single shared field, so an interleaving read between setPrefix(B)
  // and unlock() could span two account namespaces. Callers that switch the
  // prefix and then read/unlock against it (SessionRecoveryController,
  // handleAccountTap) wrap the whole sequence in runExclusive so no other
  // prefix-dependent operation runs in the middle.
  private mutex: Promise<unknown> = Promise.resolve();

  /** Switch to a different rootId namespace */
  setPrefix(rootId: string): void {
    this.prefix = `wallet_${rootId}:`;
    console.log("[PrefixedWalletStorage] Prefix set");
  }

  /**
   * Run `fn` as an exclusive critical section against this storage. Keep the
   * body SHORT (local setPrefix + read + unlock) — never hold the mutex across
   * a long network call, or you serialize unrelated wallet work behind it.
   */
  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutex.then(fn, fn);
    // Keep the chain alive regardless of fn's outcome; swallow here so a
    // rejected section doesn't poison the next waiter's `.then`.
    this.mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** Get current prefix */
  getPrefix(): string {
    return this.prefix;
  }

  /** Get current rootId (without wallet_ prefix and : suffix) */
  getRootId(): string {
    return this.prefix.replace("wallet_", "").replace(":", "");
  }

  async setItem(key: string, value: string): Promise<void> {
    const name = this.prefix + key;
    await afterPhoneStoreOpen(() => phoneStorage.setItem(name, value));
  }

  async getItem(key: string): Promise<string | null> {
    const name = this.prefix + key;
    return afterPhoneStoreOpen(() => phoneStorage.getItem(name));
  }

  async removeItem(key: string): Promise<void> {
    const name = this.prefix + key;
    await afterPhoneStoreOpen(() => phoneStorage.removeItem(name));
  }

  async hasItem(key: string): Promise<boolean> {
    const value = await this.getItem(key);
    return value !== null;
  }

  async getAllKeys(prefix?: string): Promise<string[]> {
    const own = this.prefix;
    const allKeys = await afterPhoneStoreOpen(() => phoneStorage.getAllKeys());
    const ours = allKeys.filter(k => k.startsWith(own));
    const stripped = ours.map(k => k.substring(own.length));
    return prefix ? stripped.filter(k => k.startsWith(prefix)) : stripped;
  }

  async clear(): Promise<void> {
    const own = this.prefix;
    await afterPhoneStoreOpen(async () => {
      const allKeys = await phoneStorage.getAllKeys();
      const ours = allKeys.filter(k => k.startsWith(own));
      if (ours.length > 0) {
        await phoneStorage.multiRemove(ours);
        console.log(`[PrefixedWalletStorage] Cleared ${ours.length} keys`);
      }
    });
  }

  async checkHealth(): Promise<{
    isAvailable: boolean;
    biometricAvailable: boolean;
    error?: string;
  }> {
    return { isAvailable: true, biometricAvailable: false };
  }

  /**
   * Rename all keys from one prefix to another.
   * Used after create() to move from temp namespace to rootId namespace.
   */
  static async renamePrefix(fromPrefix: string, toPrefix: string): Promise<void> {
    const allKeys = await phoneStorage.getAllKeys();
    const matching = allKeys.filter(k => k.startsWith(fromPrefix));

    if (matching.length === 0) return;

    // Read all values, write under new prefix, delete old
    const pairs = await phoneStorage.multiGet(matching);
    const newPairs: [string, string][] = [];
    for (const [key, value] of pairs) {
      if (value !== null) {
        newPairs.push([key.replace(fromPrefix, toPrefix), value]);
      }
    }

    if (newPairs.length > 0) {
      await phoneStorage.multiSet(newPairs);
    }
    await phoneStorage.multiRemove(matching);

    console.log(`[PrefixedWalletStorage] Renamed ${matching.length} keys`);
  }

  /**
   * Check if any wallet data exists for a given rootId.
   */
  static async hasWalletData(rootId: string): Promise<boolean> {
    const allKeys = await phoneStorage.getAllKeys();
    return allKeys.some(k => k.startsWith(`wallet_${rootId}:`));
  }

  /**
   * Clear wallet data for a specific rootId (without changing current prefix).
   */
  static async clearForRootId(rootId: string): Promise<void> {
    const prefix = `wallet_${rootId}:`;
    const allKeys = await phoneStorage.getAllKeys();
    const matching = allKeys.filter(k => k.startsWith(prefix));
    if (matching.length > 0) {
      await phoneStorage.multiRemove(matching);
      console.log(`[PrefixedWalletStorage] Cleared ${matching.length} keys for rootId`);
    }
  }
}

/** Singleton instance — exported for use across the app */
export const walletStorage = new PrefixedWalletStorage();
