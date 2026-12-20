/**
 * Seed Storage (v5 - Root ID based)
 * Secure storage for the BIP-39 seed using native Keychain (iOS) / Keystore (Android)
 *
 * THE ONE COPY OF THE SEED THE APP KEEPS. The recovery phrase is
 * NOT stored here: the Root Wallet SDK keeps it, encrypted under the wallet
 * password, and "Show recovery phrase" asks the SDK for it. The app used to write
 * a second, plaintext copy of the phrase (`anchat-mnemonic-v5_{rootId}`,
 * WHEN_UNLOCKED, backup-migratable); its only reader was that screen, and it was
 * the one item in the app that gave up the words to anyone who could read an
 * encrypted device backup. It is gone, and `clearSeed` still deletes one a
 * device holds from an older build.
 *
 * AT-REST LAYOUT 2. The seed is what lets anyone take
 * the account over on another phone, so it is readable ONLY WHILE THE DEVICE IS
 * UNLOCKED: the item holds the seed sealed under the root's history key
 * (`historyVault.ts`, `SEALED_SEED_PREFIX`), and the history key is released by
 * the OS only while the device is unlocked. What the stack signs and opens with is
 * kept apart and derived (`accountIdentityStore.ts`, written with every save here):
 * `I_acct`'s secret sealed under the same history key (a locked phone does not sign
 * as the account: its signers wait for the unlock), its public half and the records'
 * root after the first unlock (a ring is opened on a locked phone). A read while
 * locked throws `KeychainLockedError` (the same "wait for the unlock" every caller
 * already handles); a stored seed that is not sealed (layout 1) is refused by name,
 * never converted.
 *
 * (Before layout 2:) Why THIS copy stays when that one went: the 64-byte seed is what ~20 key
 * derivation sites read (device identity, account identity, group-state and
 * device-admission signing, the gateway device key), and a VoIP push cold-boots
 * the app on a LOCKED phone, before any wallet unlock, and those sites must run
 * to seat the call. The SDK's phrase opens only with the wallet password and an
 * unlocked wallet, so it cannot serve that boot; this item, at
 * AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY, can. Seed copies after this change: this
 * one (read by the derivation sites above) and the SDK's encrypted phrase (read
 * by the SDK for chain accounts and by the recovery-phrase screen).
 *
 * V5: Chain-agnostic storage keyed by rootId (deterministic hash of BIP-39 seed).
 * One seed per rootId, chains are sub-entries in the wallet registry.
 * Adding new chains never requires re-storing the seed.
 *
 * rootId = hex(computeIdentityHash(seed)).substring(0, 16)
 *   where computeIdentityHash = HKDF(seed, "rootwallet-identity-v1", "", 32)
 */

import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import type { Tier } from "@/features/subscription/types";
import { MnemonicManager } from "./MnemonicManager";
import {
  KeychainLockedError,
  isDeviceLockWait,
  isKeychainLockError,
} from "@/shared/keychain/keychainLock";
import { cancelPendingPurge } from "@/shared/purgeLedger";
import { ensureHistoryKey, HistoryLockedError } from "@/data/crypto/v2/historyVault";
import { openSealed, sealBytes } from "@/data/crypto/v2/secretStore";
import {
  destroySeedDerivedKeys,
  storeSeedDerivedKeys,
} from "@/data/crypto/v2/accountIdentityStore";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { logger } from "@/infrastructure/logger";

// V5 keys are namespaced by rootId
const WALLET_LIST_KEY = "anchat-wallet-list-v5";
// Exported so teardown code clears the pointer by the same name SeedStorage
// writes it under, instead of re-typing the literal.
export const ACTIVE_WALLET_KEY = "anchat-active-wallet-v5";

// iOS Keychain accessibility for the SEED only: a VoIP push (incoming call)
// cold-boots the app while the device is locked, and the silent JWT re-sign
// path must load the seed to authenticate the WS and seat the call.
// kSecAttrAccessibleAfterFirstUnlock is Apple's documented pattern for
// VoIP-woken apps. THIS_DEVICE_ONLY variant (the standard posture for
// identity keys): identical lock-state behavior, but the seed never rides
// iCloud Keychain sync or device backups — recovery on a new device flows
// through the recovery words, never the keychain item. There is no mnemonic
// item beside it any more: a restore of an encrypted backup to a
// new phone never re-derived the seed from one (nothing read it but the display
// screen), so the new phone asks for the words as it always did. Android
// ignores the option (iOS-only attribute).
const SEED_KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

// The plaintext mnemonic item that older builds wrote beside the seed.
// Nothing writes or reads it now; clearSeed deletes it so a device that still
// holds one loses it with the account. Keyed like the seed: anchat-<suffix>-v5_<rootId>.
const LEFTOVER_MNEMONIC_SUFFIX = "mnemonic";

// The record that a seed of this root was saved on this device (`listSeedRootIds`).
const SEED_AFU_MARKER_PREFIX = "anchat-seed-afu-v1_";

/**
 * The stored form of a seed at at-rest layout 2: `seedh1:` + the local blob of the
 * 64 bytes under the root's history key. Anything else in the item is layout 1.
 */
export const SEALED_SEED_PREFIX = "seedh1:";

/** A seed stored before at-rest layout 2 (in the clear in its item): refused, never converted. */
export class SeedLayoutUnsupportedError extends Error {
  readonly code = "atrest.layout_unsupported" as const;
  constructor() {
    super("atrest.layout_unsupported: at-rest layout 1 not supported, create a new account");
    this.name = "SeedLayoutUnsupportedError";
  }
}

/** The root's history key, read for the seed: locked is the Keychain's own lock error. */
async function historyKeyForSeed(rootId: string, mint: boolean): Promise<Uint8Array> {
  try {
    if (mint) return await ensureHistoryKey(nativeHistoryKeySource, rootId);
    const key = await nativeHistoryKeySource.read(rootId);
    if (key === null) {
      throw new Error(
        "atrest.history_key_lost: this account's seed is on the device and its history key is not",
      );
    }
    return key;
  } catch (err) {
    if (err instanceof HistoryLockedError) throw new KeychainLockedError(err);
    throw err;
  }
}

/**
 * A device account's names are sealed under the history key and the device is locked:
 * a write that would rewrite its profile item waits for the unlock (written now, the
 * item would lose the names it holds).
 */
export class DeviceAccountNamesLockedError extends Error {
  readonly code = "device_account.names_locked" as const;
  constructor() {
    super(
      "device_account.names_locked: the account's names are sealed while the device is locked; the profile waits for the unlock",
    );
    this.name = "DeviceAccountNamesLockedError";
  }
}

export type ChainType = "SOL" | "ETH" | "BTC";

export class SeedStorage {
  /**
   * Generate storage key for a wallet by rootId
   * Note: SecureStore keys only allow alphanumeric, ".", "-", "_"
   */
  private static getStorageKey(rootId: string, suffix: string): string {
    return `anchat-${suffix}-v5_${rootId}`;
  }

  /**
   * Read the raw base64 seed, recovering from an interrupted accessibility
   * migration: migrateSeedAccessibility parks the value under
   * `<key>-migrating` BEFORE deleting the main item, so a crash in that
   * window leaves the seed only under the temp key. Restore it here.
   */
  private static async getSeedBase64WithRecovery(
    rootId: string,
    key: string,
  ): Promise<string | null> {
    let seedBase64 = await SecureStore.getItemAsync(key);
    if (!seedBase64) {
      const parked = await SecureStore.getItemAsync(`${key}-migrating`);
      if (parked) {
        console.warn(`[SeedStorage] Recovering seed from interrupted accessibility migration`);
        await secureStoreSetItem(key, parked, SEED_KEYCHAIN_OPTS);
        await SecureStore.deleteItemAsync(`${key}-migrating`);
        // The parked temp was written WITH the AFTER_FIRST_UNLOCK attribute, so
        // the item we just restored is ALREADY at the target accessibility —
        // mark the migration DONE. Re-running the delete/re-add migration would
        // be a pointless (and risky) extra seed mutation, and skipping it stops
        // the recover→migrate→recover cycle that fired on every boot.
        await AsyncStorage.setItem(SEED_AFU_MARKER_PREFIX + rootId, "true");
        seedBase64 = parked;
      } else {
        // Both main and temp read as absent. A CONCURRENT recovery on another
        // boot-time loadSeed may have restored main and deleted temp in the
        // window between our two reads — re-read main once before concluding the
        // seed is genuinely absent (avoids a spurious "Seed not found" → recovery
        // prompt on the one convergence boot). A truly-absent seed stays null.
        seedBase64 = await SecureStore.getItemAsync(key);
      }
    }
    return seedBase64;
  }

  /**
   * Check if seed exists in secure storage
   */
  static async hasSeed(rootId: string): Promise<boolean> {
    try {
      const key = this.getStorageKey(rootId, "seed");
      const seed = await this.getSeedBase64WithRecovery(rootId, key);
      const exists = seed !== null;
      console.log(`[SeedStorage] ${exists ? "✅" : "⚠️"} Seed ${exists ? "found" : "not found"}`);
      return exists;
    } catch (error) {
      // LOCKED (device not unlocked yet) is NOT the same as ABSENT: rethrow it
      // typed so the recovery controller waits + retries instead of treating a
      // locked keychain as "no seed → re-onboard" and clearing the session.
      if (isKeychainLockError(error)) throw new KeychainLockedError(error);
      console.error(`[SeedStorage] ❌ Error checking seed:`, error);
      return false;
    }
  }

  /**
   * The root ids whose seed is stored on this device. The Keychain cannot be
   * listed, so the candidates are the root ids `saveSeed` (the accessibility
   * marker) and `markSeedConfirmed` record in AsyncStorage, each confirmed by
   * reading its seed item. THROWS when the keys cannot be listed or a seed read
   * fails: "could not tell" is never "none" (the orphan-seed sweep). A
   * seed from a build older than the marker that has never been read since has
   * no record and is not listed.
   */
  static async listSeedRootIds(): Promise<string[]> {
    const keys = await AsyncStorage.getAllKeys();
    const confirmedPrefix = this.getStorageKey("", "confirmed");
    const candidates = new Set<string>();
    for (const k of keys) {
      if (k.startsWith(SEED_AFU_MARKER_PREFIX))
        candidates.add(k.slice(SEED_AFU_MARKER_PREFIX.length));
      else if (k.startsWith(confirmedPrefix)) candidates.add(k.slice(confirmedPrefix.length));
    }
    const held: string[] = [];
    for (const rootId of candidates) {
      if (!rootId) continue;
      const key = this.getStorageKey(rootId, "seed");
      if ((await this.getSeedBase64WithRecovery(rootId, key)) !== null) held.push(rootId);
    }
    return held;
  }

  /**
   * Check if seed has been confirmed by user
   */
  static async isSeedConfirmed(rootId: string): Promise<boolean> {
    try {
      const key = this.getStorageKey(rootId, "confirmed");
      const confirmed = await AsyncStorage.getItem(key);
      return confirmed === "true";
    } catch {
      return false;
    }
  }

  /**
   * Save seed to secure storage (Keychain/Keystore)
   * @param rootId - Deterministic wallet root ID
   * @param seed - 64-byte BIP-39 seed
   */
  static async saveSeed(rootId: string, seed: Uint8Array): Promise<void> {
    if (seed.length !== 64) {
      throw new Error(`Invalid seed length: expected 64 bytes, got ${seed.length}`);
    }

    // CANCEL ANY PENDING WIPE OF THIS ACCOUNT, BEFORE WRITING.
    //
    // rootId is deterministic from the seed, so "Logout & Forget" — documented
    // as reversible via re-import — followed by a failed teardown step leaves a
    // ledger entry naming a rootId the user may re-import minutes later. The
    // retry would then delete the seed THIS call is about to
    // write: permanent loss of identity keys and funds, silently, because the
    // retry never speaks.
    //
    // Before, not after: the cancel queues on the ledger's serialization chain,
    // so if a purge is already running it finishes first, the cancel lands, and
    // only then does the write below happen — the restored seed survives. The
    // reverse order would write into a purge that is still deleting.
    //
    // "Skip the purge if a seed exists" is NOT an alternative: the surviving
    // seed is exactly what the purge is for.
    await cancelPendingPurge(rootId);

    try {
      const key = this.getStorageKey(rootId, "seed");
      // Sealed under the root's history key (layout 2), minted now for a new root:
      // a seed is saved in the signup, the recovery or the sign-in, all unlocked.
      const historyKey = await historyKeyForSeed(rootId, true);
      let sealed: string;
      try {
        sealed = SEALED_SEED_PREFIX + sealBytes(seed, historyKey);
        // What the stack signs and opens with, derived and kept apart (accountIdentityStore.ts):
        // the account identity's secret sealed under the same history key, its public half and
        // the records' root after the first unlock.
        await storeSeedDerivedKeys(rootId, seed, historyKey);
      } finally {
        historyKey.fill(0);
      }
      // Delete-then-add: keychain accessibility applies only at SecItemAdd. delete
      // on a missing key is a no-op.
      await SecureStore.deleteItemAsync(key);
      await secureStoreSetItem(key, sealed, SEED_KEYCHAIN_OPTS);
      // The record that a seed of this root was saved here (`listSeedRootIds`).
      await AsyncStorage.setItem(SEED_AFU_MARKER_PREFIX + rootId, "true");
      console.log(`[SeedStorage] ✅ Seed saved`);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : "unknown error";
      console.error(`[SeedStorage] ❌ Failed to save seed:`, error);
      throw new Error(`Failed to save seed: ${errorMsg}`);
    }
  }

  /**
   * Derive the seed from a mnemonic phrase and save THE SEED ONLY. The phrase
   * is not written anywhere by the app: the Root Wallet SDK holds
   * it, and the recovery-phrase screen reads it from there.
   * @param rootId - Deterministic wallet root ID
   * @param mnemonic - BIP-39 mnemonic phrase
   */
  static async saveSeedFromMnemonic(
    rootId: string,
    mnemonic: string,
    passphrase: string = "",
  ): Promise<void> {
    console.log(`[SeedStorage] 📝 saveSeedFromMnemonic`);

    // For a phrase whose seed nothing has computed yet (the words screen's own
    // new phrase). A flow that already holds the seed saves it with `saveSeed`
    // and does not derive it a second time.
    const seed = await MnemonicManager.mnemonicToSeed(mnemonic, passphrase);
    try {
      await this.saveSeed(rootId, seed);
    } finally {
      seed.fill(0);
    }

    console.log(`[SeedStorage] 🎉 saveSeedFromMnemonic FINISHED`);
  }

  /**
   * Load seed from secure storage
   * @returns 64-byte seed or null if not found
   */
  static async loadSeed(rootId: string): Promise<Uint8Array | null> {
    let stored: string | null;
    try {
      const key = this.getStorageKey(rootId, "seed");
      stored = await this.getSeedBase64WithRecovery(rootId, key);
    } catch (error) {
      // LOCKED (before the first unlock) is not ABSENT: rethrown typed, so the
      // caller waits and retries and never clears the session.
      if (isKeychainLockError(error)) throw new KeychainLockedError(error);
      console.error(`[SeedStorage] ❌ Failed to load seed:`, error);
      return null;
    }
    if (!stored) {
      console.warn(`[SeedStorage] ⚠️ Seed not found`);
      return null;
    }
    if (!stored.startsWith(SEALED_SEED_PREFIX)) throw new SeedLayoutUnsupportedError();
    // Locked: KeychainLockedError (the history key waits for the unlock).
    const historyKey = await historyKeyForSeed(rootId, false);
    let seed: Uint8Array;
    try {
      seed = openSealed(stored.slice(SEALED_SEED_PREFIX.length), historyKey, "seed");
    } finally {
      historyKey.fill(0);
    }
    if (seed.length !== 64) {
      seed.fill(0);
      throw new Error(`[SeedStorage] the sealed seed opened to ${seed.length} bytes, expected 64`);
    }
    return seed;
  }

  /**
   * Mark seed as confirmed by user
   */
  static async markSeedConfirmed(rootId: string): Promise<void> {
    try {
      const key = this.getStorageKey(rootId, "confirmed");
      await AsyncStorage.setItem(key, "true");
      console.log(`[SeedStorage] ✅ Seed confirmed`);
    } catch (error) {
      throw new Error(
        `Failed to mark seed as confirmed: ${error instanceof Error ? error.message : "unknown error"}`,
      );
    }
  }

  /**
   * Delete this rootId's seed, any mnemonic item an older build left, and the
   * metadata that hangs off them.
   *
   * Each item is deleted INDEPENDENTLY, and this is the whole point. The previous shape wrapped all seven awaits in one try/catch:
   * a Keychain error on the seed — the FIRST item — skipped the mnemonic delete
   * four lines below it, and the catch then returned normally, so the caller was
   * told the wipe succeeded. That is a duress destruct leaving the plaintext
   * mnemonic on the device and reporting a clean wipe: the exact outcome the
   * whole teardown exists to prevent. Isolation means a failure costs you ONE
   * item instead of every item after it.
   *
   * Never throws — several callers (account switch, forgot-PIN, logout) treat
   * this as best-effort and a throw there would abort a teardown midway, which
   * strands more than a partial one does.
   *
   * @returns the names of the items that FAILED to delete. Empty means the
   *   account's key material is gone. A caller on a destructive path MUST look
   *   at this: it is the only signal distinguishing "cleared" from "reported
   *   cleared", and silence is not proof (see purgeWalletArtifacts).
   */
  static async clearSeed(rootId: string): Promise<string[]> {
    console.log(`[SeedStorage] 🗑️ Clearing seed`);

    const seedKey = this.getStorageKey(rootId, "seed");
    // Ordered by what must not survive: the THREE secret-grade items first
    // (the `-migrating` parking item is a copy of the seed), metadata after.
    const items: { name: string; remove: () => Promise<void> }[] = [
      { name: "seed", remove: () => SecureStore.deleteItemAsync(seedKey) },
      {
        // Erase of a leftover: no build writes this item now, but a
        // device that ran an older one may hold the plaintext phrase, and a
        // Forget / destruct that reported clean over it would be the outcome
        // this whole method exists to prevent.
        name: "mnemonic",
        remove: () =>
          SecureStore.deleteItemAsync(this.getStorageKey(rootId, LEFTOVER_MNEMONIC_SUFFIX)),
      },
      // Accessibility-migration leftovers (temp parking item + marker). The
      // parking item is a COPY of the seed, so it ranks with the secrets.
      { name: "seed-migrating", remove: () => SecureStore.deleteItemAsync(`${seedKey}-migrating`) },
      // What the stack signs and opens with, derived from the seed (accountIdentityStore.ts):
      // the account identity (sealed and public halves) and the records' root go with it.
      { name: "seed-derived-keys", remove: () => destroySeedDerivedKeys(rootId) },
      {
        name: "afu-marker",
        remove: () => AsyncStorage.removeItem(SEED_AFU_MARKER_PREFIX + rootId),
      },
      {
        name: "confirmed",
        remove: () => AsyncStorage.removeItem(this.getStorageKey(rootId, "confirmed")),
      },
      {
        // Written by older builds (the v1 encryption-key
        // fingerprint); nothing writes it now, but a device may still hold one.
        name: "fingerprint",
        remove: () => AsyncStorage.removeItem(this.getStorageKey(rootId, "fingerprint")),
      },
    ];

    const failed: string[] = [];
    for (const item of items) {
      try {
        await item.remove();
      } catch (error) {
        failed.push(item.name);
        console.error(`[SeedStorage] ❌ Failed to clear ${item.name}:`, error);
      }
    }

    if (failed.length > 0) {
      console.error(`[SeedStorage] ❌ Seed clear incomplete — still present: ${failed.join(", ")}`);
      return failed;
    }
    console.log(`[SeedStorage] ✅ Seed cleared`);
    return [];
  }

  // clearAllSeeds is GONE. It wiped every account's seed on this device and
  // its only caller was the "Forget ALL wallets" option, which the owner
  // removed — so nothing could reach it. A destructive multi-account wipe that
  // nothing can invoke is exactly the shape of an earlier bug: code that exists,
  // never runs, and would have reported success. Recoverable from git if a
  // device-wide forget is ever wanted again; it needs a caller, which is what
  // was missing.

  /**
   * Whether `seed` (the seed of a phrase the user typed, computed once by the
   * caller: E6) is the seed stored for this account. False when none is stored.
   * Constant-time over the bytes. A read that fails throws: it is not "the
   * phrase does not match" (the catch-all that answered false is gone).
   */
  static async seedMatchesStored(rootId: string, seed: Uint8Array): Promise<boolean> {
    const storedSeed = await this.loadSeed(rootId);
    if (!storedSeed) return false;
    try {
      if (storedSeed.length !== seed.length) return false;
      let result = 0;
      for (let i = 0; i < storedSeed.length; i++) {
        result |= storedSeed[i] ^ seed[i];
      }
      const isValid = result === 0;
      console.log(
        `[SeedStorage] ${isValid ? "✅" : "❌"} Mnemonic verification: ${isValid ? "VALID" : "INVALID"}`,
      );
      return isValid;
    } finally {
      storedSeed.fill(0);
    }
  }

  // The wallet registry (`anchat-wallet-list-v5`) is GONE — registerWallet,
  // unregisterWallet, updateLastUsed and listWallets with it.
  //
  // Nothing ever added an entry. registerWallet was the only function that
  // could and it had no call sites, so the array was empty on every device and
  // the other three only ever rewrote emptiness: unregisterWallet filtered a
  // list of none, updateLastUsed mapped over none, listWallets returned none.
  //
  // Two things read it and both were wrong because of that. clearAllSeeds
  // iterated it, so "Forget ALL wallets" deleted nothing and reported a clean
  // wipe. And useSettingsFlow gated the option on `length > 1`, so the option
  // never appeared at all — which is the only reason the first defect was never
  // reached in practice.
  //
  // `anchat-device-accounts-v5` is the registry that is actually written, and
  // both callers now use it. The dead key is still removed by the teardown
  // sweeps so the empty array unregisterWallet used to CREATE is cleaned up.
  //
  // Its StoredWalletInfo carried per-chain addresses that nothing consumed;
  // chain addresses are derived from the seed where they are needed. If a
  // second registry is ever genuinely wanted, it needs a writer with call
  // sites — that was the missing half here.

  /**
   * Set the active wallet rootId
   */
  static async setActiveWallet(rootId: string): Promise<void> {
    try {
      await AsyncStorage.setItem(ACTIVE_WALLET_KEY, rootId);
      console.log("[SeedStorage] ✅ Active wallet set");
    } catch (error) {
      console.error(`[SeedStorage] Failed to set active wallet:`, error);
    }
  }

  /**
   * Get the currently active wallet rootId
   */
  static async getActiveWallet(): Promise<string | null> {
    try {
      return await AsyncStorage.getItem(ACTIVE_WALLET_KEY);
    } catch {
      return null;
    }
  }

  // ========== Device Account Registry ==========
  //
  // TWO STORES, because two kinds of fact. The picker must list
  // the accounts before anyone signs in, and the launch sweeps must know them
  // before any account's stack is up: that list is read before an account is
  // open. What NAMES an account — its user id, username, display name, Solana
  // address, avatar url — is not for a copy of the app's container: AsyncStorage
  // is a plain SQLite file (Android) or plain files (iOS), readable without any
  // key. So:
  //
  //  - AsyncStorage `anchat-device-accounts-v5` keeps the SHELL: the root id
  //    (a hash of the seed, opaque), the cached tier and what a signed-out
  //    account waits for — what the list needs and nothing that names anyone;
  //  - each account's PROFILE is a Keychain / Keystore item of its own
  //    (`anchat-device-account-profile-<rootId>`, after first unlock, this device
  //    only — the seed's class: a VoIP push wakes the app locked), read and
  //    written with the shell by the methods below, so every caller still sees one
  //    `DeviceAccount`.
  //
  // The avatar's encryption key is in neither: nothing read it back from here
  // (the picker draws its own sealed copy, `mirrorOwnAvatar`), and a key outside
  // the encrypted database is a key in the clear.
  //
  // A registry written before this kept everything in the shell: the first read
  // moves each entry's profile into its item and rewrites the shell without it
  // (`device_account.registry_migrated`). Its old bytes may stay on AsyncStorage's
  // free pages on Android until SQLite reuses them; no API reaches them.

  private static readonly DEVICE_ACCOUNTS_KEY = "anchat-device-accounts-v5";
  private static readonly DEVICE_ACCOUNT_PROFILE_PREFIX = "anchat-device-account-profile-";
  private static readonly PROFILE_KEYCHAIN_OPTS: SecureStore.SecureStoreOptions = {
    keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
  };

  private static profileKey(rootId: string): string {
    // A Keychain item's name: the root id is 16 hex characters (see the header).
    return `${this.DEVICE_ACCOUNT_PROFILE_PREFIX}${rootId}`;
  }

  /**
   * The account's profile item, or null when none was written. Throws when it cannot be read.
   *
   * At-rest layout 2: the item keeps the user id after the first unlock (the
   * locked boot and the headless restore need it), and the NAMES — username, display name,
   * Solana address, avatar url — sealed under the root's history key, readable only while the
   * device is unlocked. Locked, the entry says so (`namesLocked`), never "no names". An item
   * holding names in the clear is layout 1, refused by name.
   */
  private static async readProfile(
    rootId: string,
    opts: { names?: boolean } = {},
  ): Promise<DeviceAccountProfile | null> {
    const raw = await SecureStore.getItemAsync(this.profileKey(rootId), this.PROFILE_KEYCHAIN_OPTS);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("device account profile is not an object");
    }
    const item = parsed as Record<string, unknown>;
    if (NAME_FIELDS.some(f => f in item)) throw new SeedLayoutUnsupportedError();
    const userId = typeof item.userId === "string" ? item.userId : undefined;
    const base: DeviceAccountProfile = userId !== undefined ? { userId } : {};
    if (typeof item.names !== "string") return base;
    if (!item.names.startsWith(SEALED_NAMES_PREFIX)) throw new SeedLayoutUnsupportedError();
    // The ids alone: the names stay sealed, no history key is opened.
    if (opts.names === false) return base;
    let key: Uint8Array;
    try {
      key = await historyKeyForSeed(rootId, false);
    } catch (err) {
      if (err instanceof KeychainLockedError) return { ...base, namesLocked: true };
      throw err;
    }
    let opened: Uint8Array;
    try {
      opened = openSealed(
        item.names.slice(SEALED_NAMES_PREFIX.length),
        key,
        "device account names",
      );
    } finally {
      key.fill(0);
    }
    const names: unknown = JSON.parse(new TextDecoder().decode(opened));
    if (typeof names !== "object" || names === null || Array.isArray(names)) {
      throw new Error("device account names are not an object");
    }
    return { ...pickProfile(names as Record<string, unknown>), ...base };
  }

  private static async writeProfile(rootId: string, profile: DeviceAccountProfile): Promise<void> {
    const names: Record<string, string> = {};
    for (const field of NAME_FIELDS) {
      const value = profile[field];
      if (typeof value === "string") names[field] = value;
    }
    const item: Record<string, string> = {};
    if (profile.userId !== undefined) item.userId = profile.userId;
    if (Object.keys(names).length > 0) {
      const key = await historyKeyForSeed(rootId, true);
      try {
        item.names =
          SEALED_NAMES_PREFIX + sealBytes(new TextEncoder().encode(JSON.stringify(names)), key);
      } finally {
        key.fill(0);
      }
    }
    await secureStoreSetItem(
      this.profileKey(rootId),
      JSON.stringify(item),
      this.PROFILE_KEYCHAIN_OPTS,
    );
  }

  /**
   * The shell as stored, every legacy entry's profile moved into its item first.
   * Throws when it cannot be read ("unreadable" is never "empty").
   */
  private static async readShellStrict(): Promise<DeviceAccountShell[]> {
    const stored = await AsyncStorage.getItem(this.DEVICE_ACCOUNTS_KEY);
    if (stored === null) return [];
    const parsed: unknown = JSON.parse(stored);
    if (!Array.isArray(parsed)) throw new Error("device account registry is not a list");
    const entries = parsed as Array<Record<string, unknown>>;
    const legacy = entries.filter(e => LEGACY_SHELL_FIELDS.some(f => f in e));
    if (legacy.length === 0) return entries as unknown as DeviceAccountShell[];
    // Moved before the shell is rewritten, and READ BACK: the shell loses the names
    // only once their item is proved to hold them. A failure in between leaves the
    // names in both places, never in neither.
    for (const entry of legacy) {
      const rootId = entry.rootId as string;
      const held = await this.readProfile(rootId);
      if (held?.namesLocked) throw new DeviceAccountNamesLockedError();
      const moved = { ...pickProfile(entry), ...(held ?? {}) };
      await this.writeProfile(rootId, moved);
      const back = await this.readProfile(rootId);
      if (!back || back.namesLocked || PROFILE_FIELDS.some(f => back[f] !== moved[f])) {
        throw new Error(
          "device account registry move: the profile item did not read back as written",
        );
      }
    }
    const shells = entries.map(shellOf);
    await AsyncStorage.setItem(this.DEVICE_ACCOUNTS_KEY, JSON.stringify(shells));
    logger.info("device_account.registry_migrated", { entries: legacy.length });
    return shells;
  }

  /**
   * List all accounts registered on this device — FOR DISPLAY ONLY (the account
   * picker): an unreadable registry shows as no accounts. Anything that deletes
   * or rewrites by the registry reads it with `readDeviceAccountsStrict`.
   */
  static async listDeviceAccounts(): Promise<DeviceAccount[]> {
    try {
      return await this.readDeviceAccountsStrict();
    } catch {
      return [];
    }
  }

  /**
   * The accounts registered on this device, or a throw when the registry cannot
   * be read. "Unreadable" and "empty" are two facts: read as one, a launch sweep
   * deletes every account's data, and a read-modify-write drops every other
   * account from the registry (and so from the next sweep's protection). A
   * profile item that cannot be read (a locked Keychain) is the registry
   * unreadable too; one that was never written is an entry with its root id alone.
   */
  static async readDeviceAccountsStrict(): Promise<DeviceAccount[]> {
    const shells = await this.readShellStrict();
    const accounts: DeviceAccount[] = [];
    for (const shell of shells) {
      const profile = await this.readProfile(shell.rootId);
      accounts.push({ ...(profile ?? {}), ...shell });
    }
    return accounts;
  }

  /**
   * The accounts registered on this device by their ids alone (root id, user id),
   * the names left sealed: no history key is opened, so no secure-element read. For
   * the launch sweeps that judge by ids; throws as `readDeviceAccountsStrict` does.
   */
  static async readDeviceAccountIdsStrict(): Promise<DeviceAccount[]> {
    const shells = await this.readShellStrict();
    const accounts: DeviceAccount[] = [];
    for (const shell of shells) {
      const profile = await this.readProfile(shell.rootId, { names: false });
      accounts.push({ ...(profile ?? {}), ...shell });
    }
    return accounts;
  }

  /**
   * The registry as it was WRITTEN, or null when it was never written (or was
   * removed). `readDeviceAccountsStrict` answers [] for both, which is right for
   * a list to show and wrong for a question about one account: an absent
   * registry cannot say an account is gone. Throws when it cannot be read.
   */
  static async readDeviceAccountsIfWritten(): Promise<DeviceAccount[] | null> {
    const stored = await AsyncStorage.getItem(this.DEVICE_ACCOUNTS_KEY);
    if (stored === null) return null;
    return this.readDeviceAccountsStrict();
  }

  /**
   * Add or update a device account entry. Merges non-undefined fields only —
   * a later call that passes `avatarUrl: undefined` will NOT wipe an existing
   * avatar. This matters during signup where the profile picture lands later
   * than the username; intermediate addDeviceAccount calls used to overwrite
   * the persisted avatar with undefined. An avatar the account REMOVED is
   * cleared with `clearDeviceAccountAvatar`.
   */
  static async addDeviceAccount(account: DeviceAccount): Promise<void> {
    try {
      const shells = await this.readShellStrict();
      const at = shells.findIndex(a => a.rootId === account.rootId);
      const held = at >= 0 ? await this.readProfile(account.rootId) : null;
      const given = pickProfile(account);
      const changesNames = NAME_FIELDS.some(f => given[f] !== undefined);
      const changesUser = given.userId !== undefined && given.userId !== held?.userId;
      // The profile item is rewritten only for what it holds: a new entry, a name, the user
      // id. A tier alone is the shell's. While the device is locked the item's names are
      // sealed and unread (`namesLocked`): rewriting the item then would write it WITHOUT
      // them, so a rewrite is refused by name and waits for the unlock.
      if (at < 0 || changesNames || changesUser) {
        if (held?.namesLocked) throw new DeviceAccountNamesLockedError();
        const profile = { ...(held ?? {}) } as Record<string, unknown>;
        for (const [key, value] of Object.entries(given)) {
          if (value !== undefined) profile[key] = value;
        }
        // The profile first: a shell entry is never written for names that are not stored.
        await this.writeProfile(account.rootId, profile as DeviceAccountProfile);
      }
      const shell: DeviceAccountShell = at >= 0 ? { ...shells[at] } : { rootId: account.rootId };
      if (account.tier !== undefined) shell.tier = account.tier;
      if (at >= 0) shells[at] = shell;
      else shells.push(shell);
      await AsyncStorage.setItem(this.DEVICE_ACCOUNTS_KEY, JSON.stringify(shells));
      console.log(
        `[SeedStorage] ✅ Device account registered${account.username ? `: @${account.username}` : ""}`,
      );
    } catch (error) {
      // The locked refusal is the caller's to wait on: it goes up by name.
      if (error instanceof DeviceAccountNamesLockedError) throw error;
      // The names are sealed under the history key, which the device hands over only
      // unlocked: a state, said with its reason. The next write after the unlock stores them.
      if (isDeviceLockWait(error)) {
        logger.info("device_account.add_waits_unlock", { reason: "device_locked" });
        return;
      }
      console.error(`[SeedStorage] Failed to add device account:`, error);
    }
  }

  /**
   * Drop the avatar from this account's entry: its own profile has none now (it was removed).
   *
   * Its own operation, not a value passed to `addDeviceAccount`: there an absent avatar means
   * "not known by this caller" (a signup step, a sign-in whose answer carries no profile), and
   * must keep the one held. Only a caller that holds the account's decrypted profile knows the
   * avatar is gone, and it says so by calling this. An empty string or a null in the merge
   * would have made every reader and every caller tell two meanings of one field apart.
   *
   * The same rule as `addDeviceAccount` while the device is locked: the names are sealed and
   * unread, and rewriting the item without them would lose them, so the clear is refused by
   * name (`DeviceAccountNamesLockedError`) and waits for the unlock. No entry, or no avatar
   * held: nothing is written. Throws on any other failure, so the caller can try again.
   */
  static async clearDeviceAccountAvatar(rootId: string): Promise<void> {
    const shells = await this.readShellStrict();
    if (!shells.some(a => a.rootId === rootId)) return;
    const held = await this.readProfile(rootId);
    if (held?.namesLocked) throw new DeviceAccountNamesLockedError();
    if (!held || held.avatarUrl === undefined) return;
    const profile: DeviceAccountProfile = { ...held };
    delete profile.avatarUrl;
    await this.writeProfile(rootId, profile);
  }

  /**
   * Record, or clear (`null`), what this account waits for on this phone: written when the admission cover signs out to use another
   * account, cleared when the device becomes a member. A Forget removes the
   * whole entry (`purgeWalletArtifacts` → `removeDeviceAccount`).
   *
   * Its own write, not `addDeviceAccount`: that merge skips `undefined` and so
   * cannot clear a field, and it swallows its failures — this one throws, so a
   * caller can tell a recorded wait from one that was never written.
   */
  static async setDeviceAccountWaiting(
    rootId: string,
    waiting: DeviceAccountWaiting | null,
  ): Promise<void> {
    const shells = await this.readShellStrict();
    const at = shells.findIndex(a => a.rootId === rootId);
    if (at < 0) {
      if (waiting === null) return;
      throw new Error("device account registry has no entry for this account");
    }
    // Nothing to clear: no write (a member's every bootstrap pass asks).
    if (waiting === null && shells[at].waiting === undefined) return;
    const rest = { ...shells[at] };
    delete rest.waiting;
    shells[at] = waiting === null ? rest : { ...rest, waiting };
    await AsyncStorage.setItem(this.DEVICE_ACCOUNTS_KEY, JSON.stringify(shells));
  }

  /**
   * Remove a device account: its shell entry and its profile item.
   */
  static async removeDeviceAccount(rootId: string): Promise<void> {
    try {
      const shells = await this.readShellStrict();
      const filtered = shells.filter(a => a.rootId !== rootId);
      await AsyncStorage.setItem(this.DEVICE_ACCOUNTS_KEY, JSON.stringify(filtered));
      // After the shell: an entry is never listed without the names it shows.
      await SecureStore.deleteItemAsync(this.profileKey(rootId), this.PROFILE_KEYCHAIN_OPTS);
      console.log("[SeedStorage] ✅ Device account removed");
    } catch (error) {
      console.error(`[SeedStorage] Failed to remove device account:`, error);
    }
  }
}

/** What names an account: kept in its Keychain item, never in AsyncStorage. */
type DeviceAccountProfile = Pick<
  DeviceAccount,
  "userId" | "username" | "displayName" | "solAddress" | "avatarUrl" | "namesLocked"
>;

/** What the AsyncStorage list keeps of an account. */
type DeviceAccountShell = Pick<DeviceAccount, "rootId" | "tier" | "waiting">;

const PROFILE_FIELDS = ["userId", "username", "displayName", "solAddress", "avatarUrl"] as const;

/** The fields that NAME an account: sealed under the history key. */
const NAME_FIELDS = ["username", "displayName", "solAddress", "avatarUrl"] as const;

/** The sealed names in a profile item: `profh1:` + the local blob under the history key. */
const SEALED_NAMES_PREFIX = "profh1:";

/** Fields an older shell may still carry; the avatar key goes for good. */
const LEGACY_SHELL_FIELDS = [...PROFILE_FIELDS, "avatarEncryptionKey"] as const;

function pickProfile(from: Record<string, unknown> | DeviceAccount): DeviceAccountProfile {
  const source = from as Record<string, unknown>;
  const profile: Record<string, string> = {};
  for (const field of PROFILE_FIELDS) {
    const value = source[field];
    if (typeof value === "string") profile[field] = value;
  }
  return profile as DeviceAccountProfile;
}

function shellOf(entry: Record<string, unknown>): DeviceAccountShell {
  const shell: Record<string, unknown> = { rootId: entry.rootId };
  if (entry.tier !== undefined) shell.tier = entry.tier;
  if (entry.waiting !== undefined) shell.waiting = entry.waiting;
  return shell as DeviceAccountShell;
}

export interface DeviceAccount {
  rootId: string;
  userId?: string;
  username?: string;
  displayName?: string;
  solAddress?: string;
  avatarUrl?: string;
  /**
   * The names above are sealed under the history key and the device is locked now: they are not absent, only unreadable until the unlock.
   */
  namesLocked?: true;
  /** Cached subscription tier — refreshed on every successful sign-in. */
  tier?: Tier;
  /**
   * Signed out while this phone waited to become one of the account's devices: what the account picker labels the row with. Absent for an
   * account this phone serves.
   */
  waiting?: DeviceAccountWaiting;
}

/**
 * What a signed-out account waits for on this phone: an approval from one of
 * its devices, or a recovery that completes at `executeAfterMs` (server time,
 * from the recovery's start) — null when the start's answer did not say.
 */
export type DeviceAccountWaiting =
  | { kind: "join" }
  | { kind: "recovery"; executeAfterMs: number | null };
