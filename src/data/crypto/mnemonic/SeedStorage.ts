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

import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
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
import {
  addDeviceRoots,
  deviceRootsHeld,
  DeviceRootsUnparseableError,
  readDeviceRoots,
  removeDeviceRoot,
  replaceUnparseableDeviceRoots,
  type DeviceRoots,
} from "./deviceRoots";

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

// What older builds wrote in the phone store when a seed of this root was saved: the list of
// seeds before the device roots item (`deviceRoots.ts`). Nothing writes it now; `listSeedRootIds`
// folds what a phone still holds into the list and removes it.
const SEED_AFU_MARKER_PREFIX = "anchat-seed-afu-v1_";

/** The phone store's key for the attributes a list shows (tier, waiting), by root id. */
export const DEVICE_ATTRIBUTES_KEY = "anchat-device-attributes-v1";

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
        // the item we just restored is ALREADY at the target accessibility. A seed
        // found here is listed with the roots on this phone (`deviceRoots.ts`).
        await addDeviceRoots([rootId]);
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
   * The root ids whose seed is stored on this device: the listed roots (`deviceRoots.ts`), each
   * confirmed by reading its seed item. THROWS when the list cannot be read or a seed read fails:
   * "could not tell" is never "none" (the orphan-seed sweep).
   *
   * What older builds recorded in the phone store instead (a marker per saved seed, and the
   * confirmed mark) is folded in first: a root whose seed is here is listed, then its marker is
   * removed. No mark says it was done: a marker left is a fold not finished, and repeats harmlessly.
   */
  static async listSeedRootIds(): Promise<string[]> {
    await inRegistryLane(() => this.foldLegacySeedRecords());
    const { roots } = await readDeviceRoots();
    const present = await Promise.all(
      roots.map(
        async rootId =>
          (await this.getSeedBase64WithRecovery(rootId, this.getStorageKey(rootId, "seed"))) !==
          null,
      ),
    );
    return roots.filter((_, i) => present[i]);
  }

  /**
   * Every root listed on this phone, the records of older builds folded in first: the orphan-seed
   * sweep's candidates (`sweepOrphanSeeds`), with or without a seed. Throws when the list cannot
   * be read.
   */
  static async listDeviceRoots(): Promise<readonly string[]> {
    await inRegistryLane(() => this.foldLegacySeedRecords());
    return this.readDeviceRootsStrict();
  }

  /**
   * Whether this root's seed is stored here. THROWS when it cannot be read (a locked phone, a
   * refused read): for a decision that erases, "could not tell" is never "absent" (`hasSeed`
   * answers a failed read as false, for the callers that only show something).
   */
  static async seedPresentStrict(rootId: string): Promise<boolean> {
    const key = this.getStorageKey(rootId, "seed");
    return (await this.getSeedBase64WithRecovery(rootId, key)) !== null;
  }

  /** Lists the roots older builds recorded in the phone store, then removes their markers. */
  private static async foldLegacySeedRecords(): Promise<void> {
    const keys = await phoneStorage.getAllKeys();
    const confirmedPrefix = this.getStorageKey("", "confirmed");
    const markers = keys.filter(k => k.startsWith(SEED_AFU_MARKER_PREFIX));
    const candidates = new Set<string>();
    for (const k of markers) candidates.add(k.slice(SEED_AFU_MARKER_PREFIX.length));
    for (const k of keys) {
      if (k.startsWith(confirmedPrefix)) candidates.add(k.slice(confirmedPrefix.length));
    }
    candidates.delete("");
    if (candidates.size === 0) return;
    const { roots } = await readDeviceRoots();
    const unlisted = [...candidates].filter(r => !roots.includes(r));
    const held: string[] = [];
    for (const rootId of unlisted) {
      const key = this.getStorageKey(rootId, "seed");
      if ((await this.getSeedBase64WithRecovery(rootId, key)) !== null) held.push(rootId);
    }
    // Listed (and read back) before a marker goes: a cut between the two leaves both.
    await addDeviceRoots(held);
    if (markers.length > 0) await phoneStorage.multiRemove(markers);
  }

  /**
   * Check if seed has been confirmed by user
   */
  static async isSeedConfirmed(rootId: string): Promise<boolean> {
    try {
      const key = this.getStorageKey(rootId, "confirmed");
      const confirmed = await phoneStorage.getItem(key);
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

    // LISTED FIRST, before anything of the root is written: a seed or key of a root the list
    // does not name could never be found again (the secure store cannot be listed). After the
    // cancel: a purge still running ends by unlisting the root, and must have ended.
    await inRegistryLane(() => addDeviceRoots([rootId]));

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
      await phoneStorage.setItem(key, "true");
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
        // An older build's record of the seed: nothing writes it now, a phone may still hold one.
        name: "afu-marker",
        remove: () => phoneStorage.removeItem(SEED_AFU_MARKER_PREFIX + rootId),
      },
      {
        name: "confirmed",
        remove: () => phoneStorage.removeItem(this.getStorageKey(rootId, "confirmed")),
      },
      {
        // Written by older builds (the v1 encryption-key
        // fingerprint); nothing writes it now, but a device may still hold one.
        name: "fingerprint",
        remove: () => phoneStorage.removeItem(this.getStorageKey(rootId, "fingerprint")),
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
      await phoneStorage.setItem(ACTIVE_WALLET_KEY, rootId);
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
      return await phoneStorage.getItem(ACTIVE_WALLET_KEY);
    } catch {
      return null;
    }
  }

  // ========== Device Account Registry ==========
  //
  // THREE PLACES, because three kinds of fact, and each lives where it survives.
  //
  //  - WHICH ROOTS are on this phone: the device roots item (`deviceRoots.ts`), one
  //    secure-store item beside the keys it lists. The secure store cannot be listed, and a list
  //    kept in the phone store would go with a phone store lost or made again, leaving nothing
  //    that says what the secure store holds. Kept beside the keys, membership survives wherever
  //    they do.
  //  - WHAT NAMES an account: its PROFILE, a Keychain / Keystore item of its own
  //    (`anchat-device-account-profile-<rootId>`, after first unlock, this device only — the
  //    seed's class: a VoIP push wakes the app locked): the user id, and the names sealed under
  //    the root's history key.
  //  - the ATTRIBUTES a list shows: the cached tier and what a signed-out account waits for,
  //    keyed by root id in the phone store (`anchat-device-attributes-v1`). Nothing that names
  //    anyone, and nothing that decides membership.
  //
  // REGISTERED = listed AND holding a profile item. A listed root with no profile item is an
  // import whose sign-in never landed: not an account, and the orphan-seed sweep clears it.
  //
  // THE SAFE SIDE: attributes that name a root the list lacks mean the list was lost (the order
  // below never leaves that state). The strict reads then throw, so the sweeps stop and erase
  // nothing.
  //
  // ORDERS: an account is added list first (`saveSeed`), then its profile item, then its
  // attributes; removed attributes first, then its profile item (`removeDeviceAccount`), then its
  // keys, and the list LAST (`forgetDeviceRoot`, after the erase finished).
  //
  // Every reader goes through the methods below, so every caller still sees one `DeviceAccount`.
  // The list is read in parallel with the phone store and kept in memory for the process.
  //
  // The avatar's encryption key is in none of them: nothing read it back from here (the picker
  // draws its own sealed copy, `mirrorOwnAvatar`), and a key outside the encrypted database is a
  // key in the clear.
  //
  // MIGRATION, with no mark: the list older builds kept in the phone store
  // (`anchat-device-accounts-v5`) still there means not migrated. Its roots are listed and read
  // back, a profile item is made for an entry that had none (names an even older build kept in
  // the list are moved into it, read back), the attributes are written, and only then are the old
  // list and its roots' seed markers removed (`device_account.registry_migrated`). A cut anywhere
  // leaves the old list, and the next read repeats it harmlessly.

  private static readonly LEGACY_DEVICE_ACCOUNTS_KEY = "anchat-device-accounts-v5";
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

  /** The list, the old list and the attributes, read in parallel (one phone-store read). */
  private static async readRegistryParts(): Promise<RegistryParts> {
    const [list, pairs] = await Promise.all([
      readDeviceRoots().then(
        roots => ({ kind: "list", roots }) as const,
        err => {
          // Read, and not a list: the repair's to settle. A failed read passes unchanged.
          if (err instanceof DeviceRootsUnparseableError) return { kind: "unparseable" } as const;
          throw err;
        },
      ),
      phoneStorage.multiGet([this.LEGACY_DEVICE_ACCOUNTS_KEY, DEVICE_ATTRIBUTES_KEY]),
    ]);
    const legacy = pairs.find(([k]) => k === this.LEGACY_DEVICE_ACCOUNTS_KEY)?.[1] ?? null;
    const attributes = parseAttributes(
      pairs.find(([k]) => k === DEVICE_ATTRIBUTES_KEY)?.[1] ?? null,
    );
    return { list, legacy, attributes };
  }

  /**
   * The roots, their attributes and whether the list was ever written. Throws when a part cannot
   * be read. What needs a write first (the old list to migrate; attributes naming a root the list
   * lacks; a list item that is not a list) is settled in the registry's lane, read again there:
   * `inLane` says the caller already holds the lane.
   */
  private static async readMembership(inLane = false, settled = 0): Promise<Membership> {
    const parts = await this.readRegistryParts();
    if (parts.list.kind === "list" && parts.legacy === null) {
      const listed = parts.list.roots;
      if (Object.keys(parts.attributes).every(r => listed.roots.includes(r))) {
        sayStoreNewWithRoots(listed);
        return { roots: listed.roots, written: listed.written, attributes: parts.attributes };
      }
    }
    if (!inLane) return inRegistryLane(() => this.readMembership(true));
    // Settled and still not settled: a store that does not keep what it is given.
    if (settled >= 2) throw new DeviceRootsLostError();
    if (parts.legacy !== null) {
      await this.migrateLegacyRegistry(parts.legacy, parts.attributes);
      return this.readMembership(true, settled + 1);
    }
    await this.repairList(parts);
    return this.readMembership(true, settled + 1);
  }

  /**
   * THE SAFE SIDE, repaired. Attributes that name a root the list lacks, or a list item that is
   * not a list, mean the list lost what it named (the order of every write keeps the list ahead
   * of the attributes). Each root the attributes name and the list lacks is probed: its profile
   * item and its seed, each read strictly. Either there: listed again. Neither: its stale
   * attributes entry goes (a tier, a wait: nothing of its own is erased, and nothing else is).
   * ANY read that fails, or a list item that is not a list with no attributes to rebuild it from,
   * keeps the throw: "could not tell" is never "none", and the sweeps stop.
   */
  private static async repairList(parts: RegistryParts): Promise<void> {
    const listed = parts.list.kind === "list" ? parts.list.roots.roots : [];
    const candidates = Object.keys(parts.attributes).filter(r => !listed.includes(r));
    if (parts.list.kind === "unparseable" && candidates.length === 0) {
      logger.error("device_account.roots_lost", undefined, { unparseable: true, candidates: 0 });
      throw new DeviceRootsLostError();
    }
    const relist: string[] = [];
    const drop: string[] = [];
    try {
      for (const rootId of candidates) {
        const [profile, seed] = await Promise.all([
          this.readProfile(rootId, { names: false }),
          this.seedPresentStrict(rootId),
        ]);
        (profile !== null || seed ? relist : drop).push(rootId);
      }
    } catch (err) {
      // MUTATION: a failed probe read as absent — an account's attributes dropped while its
      // keys are here, and the next sweep erases its files.
      logger.error("device_account.roots_lost", err, { candidates: candidates.length });
      throw new DeviceRootsLostError();
    }
    // Listed again first (read back), then the stale entries dropped: never an attribute
    // without its root listed.
    if (parts.list.kind === "unparseable") await replaceUnparseableDeviceRoots(relist);
    else await addDeviceRoots(relist);
    if (drop.length > 0) {
      const next = { ...parts.attributes };
      for (const r of drop) delete next[r];
      await this.writeAttributes(next);
    }
    logger.warn("device_account.roots_repaired", {
      relisted: relist.length,
      dropped: drop.length,
      unparseable: parts.list.kind === "unparseable",
    });
  }

  /** The old list folded in: see MIGRATION above. Returns the membership after it. */
  private static async migrateLegacyRegistry(
    legacy: string,
    attributes: Attributes,
  ): Promise<void> {
    const parsed: unknown = JSON.parse(legacy);
    if (!Array.isArray(parsed)) throw new Error("device account registry is not a list");
    // An entry without a root id names no key on this phone: nothing can list, read or erase it.
    // Dropped and said once (the old list goes at the end of this move, so no launch meets it
    // again), never a refusal of the move: that would leave the old list in place for ever.
    // MUTATION: thrown — every launch fails the registry's read on the same entry, for good.
    const entries = (parsed as Array<Record<string, unknown> | null>).filter(
      (e): e is Record<string, unknown> => typeof e?.rootId === "string" && e.rootId !== "",
    );
    if (entries.length < parsed.length) {
      logger.warn("device_account.legacy_entry_dropped", { count: parsed.length - entries.length });
    }
    const legacyRoots = entries.map(e => e.rootId as string);
    // 1. Listed, and read back (`addDeviceRoots`), before anything else moves.
    await addDeviceRoots(legacyRoots);
    // 2. Each entry's profile item: names an older build kept in the list moved into it, or an
    // empty one made for an entry that had none (listed without one, it would read as an import
    // cut short). READ BACK: the old list goes only once the item is proved to hold them.
    for (const entry of entries) {
      const rootId = entry.rootId as string;
      const hasLegacyNames = LEGACY_SHELL_FIELDS.some(f => f in entry);
      const held = await this.readProfile(rootId, hasLegacyNames ? {} : { names: false });
      if (held !== null && !hasLegacyNames) continue;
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
    // 3. The attributes the old list carried (a later write of this build's wins).
    const next: Attributes = { ...attributes };
    for (const entry of entries) {
      const rootId = entry.rootId as string;
      next[rootId] = { ...attributesOf(entry), ...(attributes[rootId] ?? {}) };
    }
    await phoneStorage.setItem(DEVICE_ATTRIBUTES_KEY, JSON.stringify(next));
    // 4. Last: the old list and its roots' seed markers.
    await phoneStorage.multiRemove([
      this.LEGACY_DEVICE_ACCOUNTS_KEY,
      ...legacyRoots.map(r => SEED_AFU_MARKER_PREFIX + r),
    ]);
    logger.info("device_account.registry_migrated", { entries: entries.length });
  }

  /** The registered accounts of `membership`, with their profile items read as `opts` asks. */
  private static async accountsOf(
    membership: Membership,
    opts: { names?: boolean },
  ): Promise<DeviceAccount[]> {
    const profiles = await Promise.all(membership.roots.map(r => this.readProfile(r, opts)));
    const accounts: DeviceAccount[] = [];
    membership.roots.forEach((rootId, i) => {
      const profile = profiles[i];
      // Listed with no profile item: an import cut short, not an account.
      if (profile === null) return;
      accounts.push({ ...profile, rootId, ...(membership.attributes[rootId] ?? {}) });
    });
    return accounts;
  }

  private static writeAttributes(attributes: Attributes): Promise<void> {
    return phoneStorage.setItem(DEVICE_ATTRIBUTES_KEY, JSON.stringify(attributes));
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
   * unreadable too.
   */
  static async readDeviceAccountsStrict(): Promise<DeviceAccount[]> {
    return this.accountsOf(await this.readMembership(), {});
  }

  /**
   * The accounts registered on this device by their ids alone (root id, user id),
   * the names left sealed: no history key is opened, so no secure-element read. For
   * the launch sweeps that judge by ids; throws as `readDeviceAccountsStrict` does.
   * Says how long it took (`device_account.ids_read`), and whether the list was in memory.
   */
  static async readDeviceAccountIdsStrict(): Promise<DeviceAccount[]> {
    const t0 = Date.now();
    const cached = deviceRootsHeld();
    const accounts = await this.accountsOf(await this.readMembership(), { names: false });
    logger.info("device_account.ids_read", {
      ms: Date.now() - t0,
      accounts: accounts.length,
      cached,
    });
    return accounts;
  }

  /**
   * The registry as it was WRITTEN, or null when it was never written.
   * `readDeviceAccountsStrict` answers [] for both, which is right for a list to
   * show and wrong for a question about one account: an absent registry cannot
   * say an account is gone. Throws when it cannot be read.
   */
  static async readDeviceAccountsIfWritten(): Promise<DeviceAccount[] | null> {
    const membership = await this.readMembership();
    if (!membership.written) return null;
    return this.accountsOf(membership, {});
  }

  /**
   * Whether `rootId` is a registered account (listed, with a profile item), or null when the
   * registry was never written: the question `readDeviceAccountsIfWritten` answers for one root,
   * by its ids alone (its own profile item, no name opened, no other account read). Throws when
   * the registry or the item cannot be read.
   */
  static async isDeviceAccountIfWritten(rootId: string): Promise<boolean | null> {
    const membership = await this.readMembership();
    if (!membership.written) return null;
    return this.isRegistered(membership, rootId);
  }

  /**
   * The Solana address one account's profile item holds, or null when it holds none, there is no
   * item, or its names are locked. Opens that account's names alone, under its own history key:
   * no other account is read. Throws when the item cannot be read.
   */
  static async readSolAddressOf(rootId: string): Promise<string | null> {
    return (await this.readProfile(rootId))?.solAddress ?? null;
  }

  /**
   * Every root listed on this phone, registered or not (an import cut short included). Throws
   * when the list cannot be read. For an erase that must reach every root's material.
   */
  static async readDeviceRootsStrict(): Promise<readonly string[]> {
    return (await this.readMembership()).roots;
  }

  /**
   * Register the account a sign-in is opening. THROWS when its entry is not written (a refused
   * write): the sign-in that calls it fails, and no session is published for an account the
   * registry does not list. An account signed in and unregistered is "no longer on this phone" to
   * the next launch's sweeps. The ONLY way an entry is created.
   *
   * Only the entry's EXISTENCE is strict; the names are best effort. Its profile item is read by
   * its ids alone (`names: false`: no history key, no Keystore unlock asked):
   *   - an item with this user id: the account is registered already. Its attributes are written
   *     only when the tier changed, and the item is never rewritten;
   *   - an item with no user id (an entry an older build wrote) or none: the item is written with
   *     its ids (nothing sealed, so a Keystore that is unlocked but not counted yet, or locked, does
   *     not refuse it) and READ BACK; then the names are sealed into it as a best effort, a lock
   *     wait swallowed: the own profile's sync writes them after the unlock.
   *
   * `seenUserId`: the caller read this root's item a moment ago and found this user id (the
   * resume of a known account). The item is not read again; the root is still checked as listed.
   *
   * Answers what it did, for the sign-in's timing line.
   */
  static async registerDeviceAccount(
    account: DeviceAccount,
    opts: { seenUserId?: string } = {},
  ): Promise<"existing" | "created"> {
    return inRegistryLane(() => this.registerInLane(account, opts));
  }

  private static async registerInLane(
    account: DeviceAccount,
    opts: { seenUserId?: string },
  ): Promise<"existing" | "created"> {
    const { rootId, userId } = account;
    if (!userId) throw new Error("device account registration needs the account's user id");
    const membership = await this.readMembership(true);
    const listed = membership.roots.includes(rootId);
    const heldUserId =
      listed && opts.seenUserId !== undefined
        ? opts.seenUserId
        : listed
          ? ((await this.readProfile(rootId, { names: false }))?.userId ?? null)
          : null;
    const current = membership.attributes[rootId];
    const tierChanged = account.tier !== undefined && current?.tier !== account.tier;
    if (heldUserId === userId) {
      // Registered: no Keystore work, and the attributes only for a tier that changed.
      if (!current || tierChanged) {
        await this.writeAttributes({
          ...membership.attributes,
          [rootId]: {
            ...(current ?? {}),
            ...(account.tier !== undefined ? { tier: account.tier } : {}),
          },
        });
      }
      return "existing";
    }
    // The list first, then the attributes, then the item (the order every write keeps).
    await addDeviceRoots([rootId]);
    const entry: DeviceAccountAttributes = { ...(current ?? {}) };
    if (account.tier !== undefined) entry.tier = account.tier;
    await this.writeAttributes({ ...membership.attributes, [rootId]: entry });
    // The ids, strictly: an item whose names an older write sealed keeps them as they are.
    await this.writeProfileIds(rootId, userId);
    // MUTATION: the names sealed strictly — a Keystore not counted yet fails every sign-in.
    const names = pickProfile(account);
    if (NAME_FIELDS.some(f => names[f] !== undefined)) {
      try {
        const held = await this.readProfile(rootId);
        if (held?.namesLocked) throw new DeviceAccountNamesLockedError();
        await this.writeProfile(rootId, { ...(held ?? {}), ...names, userId });
      } catch (err) {
        logger.info("device_account.names_wait", {
          reason:
            err instanceof DeviceAccountNamesLockedError || isDeviceLockWait(err)
              ? "device_locked"
              : "failed",
        });
      }
    }
    return "created";
  }

  /**
   * Write the user id into the root's profile item, keeping any names sealed in it as they are
   * (nothing is opened or sealed), and read it back. Throws when it is not kept.
   */
  private static async writeProfileIds(rootId: string, userId: string): Promise<void> {
    const raw = await SecureStore.getItemAsync(this.profileKey(rootId), this.PROFILE_KEYCHAIN_OPTS);
    const item: Record<string, unknown> =
      raw === null ? {} : (JSON.parse(raw) as Record<string, unknown>);
    if (NAME_FIELDS.some(f => f in item)) throw new SeedLayoutUnsupportedError();
    item.userId = userId;
    const text = JSON.stringify(item);
    await secureStoreSetItem(this.profileKey(rootId), text, this.PROFILE_KEYCHAIN_OPTS);
    const back = await SecureStore.getItemAsync(
      this.profileKey(rootId),
      this.PROFILE_KEYCHAIN_OPTS,
    );
    if (back !== text) {
      throw new Error("device account registration: the profile item did not read back as written");
    }
  }

  /**
   * Update an account that is ON this phone: its tier, its names, its avatar — the syncs of a
   * signed-in account. A merge of the fields given (an absent field keeps what the entry holds;
   * an avatar the account REMOVED is cleared with `clearDeviceAccountAvatar`), and it never makes
   * an entry: a root that is not a registered account when its turn of the lane comes (not
   * listed, or listed with no profile item: an erase under way or done) is refused by name and
   * nothing is written. Only `registerDeviceAccount` (the sign-in) creates an entry. While the
   * device is locked the item's names are sealed and unread: a rewrite of them is refused by name
   * (`DeviceAccountNamesLockedError`) and waits for the unlock. Answers whether it wrote.
   */
  static async updateDeviceAccount(account: DeviceAccount): Promise<boolean> {
    try {
      const written = await inRegistryLane(() => this.updateInLane(account));
      if (written) console.log("[SeedStorage] ✅ Device account updated");
      return written;
    } catch (error) {
      // The locked refusal is the caller's to wait on: it goes up by name.
      if (error instanceof DeviceAccountNamesLockedError) throw error;
      // The names are sealed under the history key, which the device hands over only
      // unlocked: a state, said with its reason. The next write after the unlock stores them.
      if (isDeviceLockWait(error)) {
        logger.info("device_account.add_waits_unlock", { reason: "device_locked" });
        return false;
      }
      console.error(`[SeedStorage] Failed to update device account:`, error);
      return false;
    }
  }

  /** `updateDeviceAccount` in the registry's lane, read and written as one. */
  private static async updateInLane(account: DeviceAccount): Promise<boolean> {
    const membership = await this.readMembership(true);
    const listed = membership.roots.includes(account.rootId);
    const held = listed ? await this.readProfile(account.rootId) : null;
    // MUTATION: an update allowed to create — a sync landing after an erase brings back a
    // profile-only entry of a root with no seed.
    if (held === null) {
      logger.info("device_account.update_refused", { reason: listed ? "no_profile" : "unlisted" });
      return false;
    }
    const given = pickProfile(account);
    // A field that CHANGES the item, by value (a name the item holds already is no change).
    // While the names are locked they are unread: any name given is a change, refused below.
    // MUTATION: by presence — every sync rewrites the sealed names, and a locked Keystore
    // refuses each.
    const changesNames = NAME_FIELDS.some(f => given[f] !== undefined && given[f] !== held[f]);
    const changesUser = given.userId !== undefined && given.userId !== held.userId;
    const rewritesProfile = changesNames || changesUser;
    if (rewritesProfile && held.namesLocked) throw new DeviceAccountNamesLockedError();
    const current = membership.attributes[account.rootId];
    if (!current || (account.tier !== undefined && current.tier !== account.tier)) {
      const entry: DeviceAccountAttributes = { ...(current ?? {}) };
      if (account.tier !== undefined) entry.tier = account.tier;
      await this.writeAttributes({ ...membership.attributes, [account.rootId]: entry });
    }
    // The profile item is rewritten only for what it holds: a name or the user id that changed.
    if (rewritesProfile) {
      const profile = { ...held } as Record<string, unknown>;
      for (const [key, value] of Object.entries(given)) {
        if (value !== undefined) profile[key] = value;
      }
      await this.writeProfile(account.rootId, profile as DeviceAccountProfile);
    }
    return true;
  }

  /** Whether `rootId` is a registered account (listed, with a profile item). */
  private static async isRegistered(membership: Membership, rootId: string): Promise<boolean> {
    if (!membership.roots.includes(rootId)) return false;
    return (await this.readProfile(rootId, { names: false })) !== null;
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
    return inRegistryLane(() => this.clearDeviceAccountAvatarInLane(rootId));
  }

  private static async clearDeviceAccountAvatarInLane(rootId: string): Promise<void> {
    const membership = await this.readMembership(true);
    const held = membership.roots.includes(rootId) ? await this.readProfile(rootId) : null;
    if (held === null) {
      // Not an account here (an erase under way or done): nothing to update, nothing written.
      logger.info("device_account.update_refused", { reason: "avatar_clear_unregistered" });
      return;
    }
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
    return inRegistryLane(() => this.setDeviceAccountWaitingInLane(rootId, waiting));
  }

  private static async setDeviceAccountWaitingInLane(
    rootId: string,
    waiting: DeviceAccountWaiting | null,
  ): Promise<void> {
    const membership = await this.readMembership(true);
    const current = membership.attributes[rootId];
    // Nothing to clear: no write (a member's every bootstrap pass asks).
    if (waiting === null && current?.waiting === undefined) return;
    if (!(await this.isRegistered(membership, rootId))) {
      logger.info("device_account.update_refused", { reason: "waiting_unregistered" });
      if (waiting === null) return;
      throw new Error("device account registry has no entry for this account");
    }
    const rest: DeviceAccountAttributes = { ...(current ?? {}) };
    delete rest.waiting;
    await this.writeAttributes({
      ...membership.attributes,
      [rootId]: waiting === null ? rest : { ...rest, waiting },
    });
  }

  /**
   * Remove a device account: its attributes, then its profile item. The root stays LISTED: the
   * erase unlists it last, once everything of it is gone (`forgetDeviceRoot`). Throws when either
   * cannot be removed, so the erase that calls it knows the account is still here.
   */
  static async removeDeviceAccount(rootId: string): Promise<void> {
    await inRegistryLane(() => this.removeEntryInLane(rootId));
    console.log("[SeedStorage] ✅ Device account removed");
  }

  /** The root's attributes, then its profile item; the list is left as it is. */
  private static async removeEntryInLane(rootId: string): Promise<void> {
    const membership = await this.readMembership(true);
    if (rootId in membership.attributes) {
      const rest = { ...membership.attributes };
      delete rest[rootId];
      await this.writeAttributes(rest);
    }
    // After the attributes: no attribute ever names a root without its profile item.
    await SecureStore.deleteItemAsync(this.profileKey(rootId), this.PROFILE_KEYCHAIN_OPTS);
  }

  /**
   * Unlist a root: the LAST step of its erase, once nothing of it is left on this phone
   * (`purgeWalletArtifacts`). In the same turn of the lane, its attributes and profile item go
   * again first: a write that landed after the erase removed them (a tier or an avatar synced
   * while the erase ran) never outlives the root. Throws when any of it cannot be written.
   */
  static async forgetDeviceRoot(rootId: string): Promise<void> {
    await inRegistryLane(async () => {
      await this.removeEntryInLane(rootId);
      await removeDeviceRoot(rootId);
    });
  }
}

/**
 * The registry cannot tell which accounts are here: the attributes name a root the device roots
 * item lacks (or the item is not a list) and a read that would settle it failed. Nothing erases by
 * it (`repairList`).
 */
export class DeviceRootsLostError extends Error {
  readonly code = "device_account.roots_lost" as const;
  constructor() {
    super("device_account.roots_lost: the attributes name a root the device roots item lacks");
    this.name = "DeviceRootsLostError";
  }
}

/**
 * ONE LANE for every write of the registry (the list, the attributes, the profile items, the
 * migration and the repair): each reads the registry again inside its turn and writes from what
 * it read, so no write lands on a registry another changed in between (a tier synced while an
 * erase unlists the root). Reads never wait for it unless they find something to settle.
 */
let registryLane: Promise<unknown> = Promise.resolve();

function inRegistryLane<T>(work: () => Promise<T>): Promise<T> {
  const run = registryLane.then(work);
  registryLane = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

interface RegistryParts {
  list: { kind: "list"; roots: DeviceRoots } | { kind: "unparseable" };
  legacy: string | null;
  attributes: Attributes;
}

/** Said once per process: the phone store was made new while the list names roots. */
let storeNewSaid = false;

function sayStoreNewWithRoots(roots: DeviceRoots): void {
  if (storeNewSaid) return;
  storeNewSaid = true;
  if (roots.roots.length > 0 && phoneStorage.openedNew?.() === true) {
    logger.warn("device_account.store_new_with_roots", { roots: roots.roots.length });
  }
}

interface Membership {
  roots: readonly string[];
  /** The device roots item was ever written. */
  written: boolean;
  attributes: Attributes;
}

/** What the phone store keeps of an account: what a list shows, nothing that names it. */
type DeviceAccountAttributes = Pick<DeviceAccount, "tier" | "waiting">;
type Attributes = Record<string, DeviceAccountAttributes>;

function parseAttributes(raw: string | null): Attributes {
  if (raw === null) return {};
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("device account attributes are not an object");
  }
  return parsed as Attributes;
}

function attributesOf(entry: Record<string, unknown>): DeviceAccountAttributes {
  const out: Record<string, unknown> = {};
  if (entry.tier !== undefined) out.tier = entry.tier;
  if (entry.waiting !== undefined) out.waiting = entry.waiting;
  return out as DeviceAccountAttributes;
}

/** What names an account: kept in its Keychain item, never in the phone store's list. */
type DeviceAccountProfile = Pick<
  DeviceAccount,
  "userId" | "username" | "displayName" | "solAddress" | "avatarUrl" | "namesLocked"
>;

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
  { kind: "join" } | { kind: "recovery"; executeAfterMs: number | null };
