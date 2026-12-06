/**
 * The keys a phone needs from the seed, kept apart from the seed, each in the tier its readers need.
 *
 * The BIP-39 seed is what lets anyone take the account over on another phone: the
 * recovery words, the wallet that signs the gateway in, the recovery vault. It is
 * readable only while the device is unlocked (sealed under the history key,
 * `SeedStorage.ts`). What the stack signs and opens with is narrower, and derived:
 *
 *  - `I_acct`, the account identity (`deriveAccountIdentitySeed`): it signs rosters,
 *    credentials, group-state links, departures, re-keys, the private groups' log
 *    entries and removal evidence. It CANNOT ROTATE (the 12 words never change), so
 *    whoever holds its secret, the device key and a session can sign a roster that
 *    adds a device of their own, for good. So only its PUBLIC half is kept after the
 *    first unlock (`anchat-account-identity-pub-v1_`, what every verifier and every
 *    screen reads); its 32-byte seed is SEALED UNDER THE HISTORY KEY
 *    (`anchat-account-identity-v2_`, `idh1:` + the local blob under H), readable only
 *    while the device is unlocked, like the seed itself. Every signer unseals it at
 *    the signature (`loadAccountIdentity`, `AccountSigner.unseal`), uses it and
 *    zeroes it; nothing holds it for a stack's life. While the device is locked a
 *    signer throws `AccountIdentityLockedError` (a `HistoryLockedError`: the outbox
 *    holds the row `HISTORY_LOCKED`, and every other signer waits for the unlock by
 *    name, its owed row kept).
 *  - the account records' root (`deriveRecordsRoot`): kept AFTER THE FIRST UNLOCK
 *    (`anchat-records-root-v1_`), because locked paths truly need it: every ring key
 *    derives from it, and a ring is opened on a locked phone — an
 *    Android incoming call (`CallKeepService.android.ts`, `openRingSeal`), an iPhone's
 *    `ring.end` wake (`iosBackgroundWakeDeps.ts`), the extension's ring directory
 *    (`ringDirectory.ts`), and a door hand-over the background door pass queues with
 *    the contact's ring key (`doorKeeper.ts` `queueHandover`). It opens the account's
 *    records and derives ring keys; it signs nothing and cannot give the seed back.
 *
 * All three are written whenever the seed is saved (unlocked by definition: a
 * signup, a recovery, a sign-in) and destroyed with it. None can give the seed back
 * (HKDF is one way), nor the wallet's key, nor the recovery key.
 *
 * Absent and locked are two facts: an item that is not there answers null; a
 * Keychain that refuses the read before the first unlock throws
 * `KeychainLockedError` (the public key, the records root) or
 * `AccountIdentityLockedError` (the identity's secret, whose history key is the
 * later of the two locks).
 */

import * as SecureStore from "expo-secure-store";

import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { nativeHistoryKeySource } from "@/infrastructure/keychain/historyKeyNative";
import { KeychainLockedError, isKeychainLockError } from "@/shared/keychain/keychainLock";
import { fromBase64, toBase64 } from "../utils/encoding";
import {
  accountIdentityFromIdentitySeed,
  deriveAccountIdentitySeed,
  type AccountIdentityKeyPair,
} from "./accountIdentity";
import { deriveRecordsRoot } from "./accountRecord";
import { HistoryLockedError, type HistoryKeySource } from "./historyVault";
import { openSealed, sealBytes } from "./secretStore";

const OPTS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

const publicItem = (rootId: string) => `anchat-account-identity-pub-v1_${rootId}`;
const sealedIdentityItem = (rootId: string) => `anchat-account-identity-v2_${rootId}`;
const recordsItem = (rootId: string) => `anchat-records-root-v1_${rootId}`;
/** The identity seed in the clear: only ever deleted. */
const leftoverPlainIdentityItem = (rootId: string) => `anchat-account-identity-v1_${rootId}`;

/** The stored form of the identity's seed: `idh1:` + the local blob under the root's history key. */
export const SEALED_IDENTITY_PREFIX = "idh1:";

const IDENTITY_SEED_BYTES = 32;

/**
 * The account identity's secret waits for the device to be unlocked. A
 * `HistoryLockedError`, so the outbox holds a row that needs it (`HISTORY_LOCKED`)
 * and the unlock releases it; every other signer catches it by this name and waits.
 */
export class AccountIdentityLockedError extends HistoryLockedError {
  constructor(cause?: unknown) {
    super("the account identity");
    this.name = "AccountIdentityLockedError";
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

/** The kept identity is not what this device's account is (layout 1, or a damaged item). */
export class AccountIdentityStoreError extends Error {
  constructor(message: string) {
    super(`account-identity-store: ${message}`);
    this.name = "AccountIdentityStoreError";
  }
}

/**
 * Write the seed-derived keys of `rootId` (beside every save of its seed, under the
 * history key the seed itself is sealed with).
 */
export async function storeSeedDerivedKeys(
  rootId: string,
  seed: Uint8Array,
  historyKey: Uint8Array,
): Promise<void> {
  const identitySeed = deriveAccountIdentitySeed(seed);
  const recordsRoot = deriveRecordsRoot(seed);
  const identity = accountIdentityFromIdentitySeed(identitySeed);
  try {
    await secureStoreSetItem(publicItem(rootId), toBase64(identity.publicKey), OPTS);
    await secureStoreSetItem(
      sealedIdentityItem(rootId),
      SEALED_IDENTITY_PREFIX + sealBytes(identitySeed, historyKey),
      OPTS,
    );
    await secureStoreSetItem(recordsItem(rootId), toBase64(recordsRoot), OPTS);
    // A build that kept the identity's seed in the clear left it here: it goes now.
    await SecureStore.deleteItemAsync(leftoverPlainIdentityItem(rootId), OPTS);
  } finally {
    identitySeed.fill(0);
    recordsRoot.fill(0);
    identity.secretKey.fill(0);
  }
}

async function readRaw(name: string): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(name, OPTS);
  } catch (err) {
    if (isKeychainLockError(err)) throw new KeychainLockedError(err);
    throw err;
  }
}

/**
 * `I_acct`'s PUBLIC half of `rootId`, or null when none is kept. Readable after the
 * first unlock: what verifiers, safety numbers and every "is this our own" check read.
 */
export async function loadAccountPublicKey(rootId: string): Promise<Uint8Array | null> {
  const raw = await readRaw(publicItem(rootId));
  if (raw === null) return null;
  const key = fromBase64(raw);
  if (key.length !== 32) {
    throw new AccountIdentityStoreError(`the kept account public key is ${key.length} bytes`);
  }
  return key;
}

/**
 * Whether this device keeps `rootId`'s account identity (its public half and its
 * sealed secret), without opening the secret: what a boot asks, locked or not.
 */
export async function hasAccountIdentity(rootId: string): Promise<boolean> {
  const pub = await readRaw(publicItem(rootId));
  const sealed = await readRaw(sealedIdentityItem(rootId));
  return pub !== null && sealed !== null;
}

/**
 * `I_acct` of `rootId`, its secret opened under the history key NOW, or null when
 * none is kept. The caller zeroes `secretKey` when the signature is made (or uses
 * `withAccountIdentity`). Throws `AccountIdentityLockedError` while the device is
 * locked (and before its first unlock).
 */
export async function loadAccountIdentity(
  rootId: string,
  source: HistoryKeySource = nativeHistoryKeySource,
): Promise<AccountIdentityKeyPair | null> {
  let sealed: string | null;
  let publicKey: Uint8Array | null;
  try {
    sealed = await readRaw(sealedIdentityItem(rootId));
    publicKey = await loadAccountPublicKey(rootId);
  } catch (err) {
    if (err instanceof KeychainLockedError) throw new AccountIdentityLockedError(err);
    throw err;
  }
  if (sealed === null || publicKey === null) return null;
  if (!sealed.startsWith(SEALED_IDENTITY_PREFIX)) {
    throw new AccountIdentityStoreError("the kept account identity is not sealed (layout 1)");
  }
  let historyKey: Uint8Array | null;
  try {
    historyKey = await source.read(rootId);
  } catch (err) {
    if (err instanceof HistoryLockedError) throw new AccountIdentityLockedError(err);
    throw err;
  }
  if (historyKey === null) {
    throw new AccountIdentityStoreError(
      "atrest.history_key_lost: the account identity is on the device and its history key is not",
    );
  }
  let identitySeed: Uint8Array | null = null;
  try {
    identitySeed = openSealed(
      sealed.slice(SEALED_IDENTITY_PREFIX.length),
      historyKey,
      "account identity",
    );
    if (identitySeed.length !== IDENTITY_SEED_BYTES) {
      throw new AccountIdentityStoreError(
        `the sealed account identity opened to ${identitySeed.length} bytes`,
      );
    }
    const identity = accountIdentityFromIdentitySeed(identitySeed);
    if (!equalBytes(identity.publicKey, publicKey)) {
      identity.secretKey.fill(0);
      throw new AccountIdentityStoreError("the sealed account identity is not the kept public key");
    }
    return identity;
  } finally {
    historyKey.fill(0);
    identitySeed?.fill(0);
  }
}

/**
 * Run `sign` with `I_acct` of `rootId` opened now, and zero its secret when it
 * settles. Throws `AccountIdentityLockedError` while locked, and a named
 * `AccountIdentityStoreError` when none is kept.
 */
export async function withAccountIdentity<T>(
  rootId: string,
  sign: (identity: AccountIdentityKeyPair) => T | Promise<T>,
): Promise<T> {
  const identity = await loadAccountIdentity(rootId);
  if (!identity) {
    throw new AccountIdentityStoreError("this account's identity is not kept on this device");
  }
  try {
    return await sign(identity);
  } finally {
    identity.secretKey.fill(0);
  }
}

/**
 * The account identity for a holder that lives as long as a stack (the private
 * groups' log, the group crypto): the PUBLIC half, held; the secret, unsealed at
 * each use (`unseal`, throws `AccountIdentityLockedError` while locked) and zeroed
 * by the caller after it. Never a key pair held for a stack's life.
 */
export interface AccountSigner {
  readonly publicKey: Uint8Array;
  /** The key pair, opened now. The caller zeroes `secretKey` after the signature. */
  unseal(): Promise<AccountIdentityKeyPair>;
}

/** The signer of `rootId`, or null when this device keeps no identity for it. */
export async function accountSignerOf(rootId: string): Promise<AccountSigner | null> {
  const publicKey = await loadAccountPublicKey(rootId);
  if (!publicKey) return null;
  return {
    publicKey,
    async unseal() {
      const identity = await loadAccountIdentity(rootId);
      if (!identity) {
        throw new AccountIdentityStoreError("this account's identity is no longer kept");
      }
      if (!equalBytes(identity.publicKey, publicKey)) {
        identity.secretKey.fill(0);
        throw new AccountIdentityStoreError("the kept account identity changed under its signer");
      }
      return identity;
    },
  };
}

/** The account records' root of `rootId` (after the first unlock), or null when none is kept. */
export async function loadRecordsRoot(rootId: string): Promise<Uint8Array | null> {
  const raw = await readRaw(recordsItem(rootId));
  if (raw === null) return null;
  const root = fromBase64(raw);
  if (root.length !== 32) {
    root.fill(0);
    throw new Error(`the kept records root of ${rootId} is ${root.length} bytes, expected 32`);
  }
  return root;
}

/** Destroy all of them (with the seed). One that is not there is already destroyed. */
export async function destroySeedDerivedKeys(rootId: string): Promise<void> {
  await SecureStore.deleteItemAsync(sealedIdentityItem(rootId), OPTS);
  await SecureStore.deleteItemAsync(leftoverPlainIdentityItem(rootId), OPTS);
  await SecureStore.deleteItemAsync(publicItem(rootId), OPTS);
  await SecureStore.deleteItemAsync(recordsItem(rootId), OPTS);
}

function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}
