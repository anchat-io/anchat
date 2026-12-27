/**
 * The phone store's key: 32 random bytes in the secure store, one item for the phone.
 *
 * The key belongs to the phone, not to an account: the store holds what is read before any
 * account is open (who is signed in, the registry the login picker draws, the wipe ledgers), so
 * its key cannot be an account's. After the first unlock, this device only, like the seed
 * (Android: sealed by the secure store's Keystore key; iPhone: the Keychain), so a locked phone
 * that was unlocked once since boot reads it, and an iPhone before its first unlock does not, as
 * it could not read the plain storage this replaces either.
 *
 * The key is MADE only when there is no database file: a file that is there is opened with the key
 * that exists, and a missing key is `phone_store.key_lost`. A key made now would open nothing and
 * would read as "a phone with nothing on it". An erase never deletes this key (it removes rows,
 * then truncates the log). The ONE delete is the reset of a store that cannot be opened, asked
 * for by the person (`resetUnopenable`): this key first, read back as gone, then the files. So a
 * key lost any other way means the secure store lost an item.
 *
 * The item's 32 bytes ARE the database's raw key (`PRAGMA key`'s hex form). They are drawn for this
 * one use and used for nothing else, so no derivation separates them from another use: an
 * account's database is keyed by HKDF only because its wrap key has other uses (`dbKey.ts`). The
 * bytes are drawn from the platform's global CSPRNG (the core's, behind its health gate,
 * `core/globalCrypto.ts`), so no export of the core that carries key material is imported here.
 */
import * as SecureStore from "expo-secure-store";

import { requireHealthyRng } from "@/data/crypto/rng/healthCheck";
import { fromBase64, toBase64, toHex } from "@/data/crypto/utils/encoding";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";

/** The item's name: fixed, no account in it. */
export const PHONE_STORE_KEY_ITEM = "anchat-phone-store-key-v1";
const KEY_BYTES = 32;
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * Why the phone store did not open or answer, one name per fact. None is ever read as "empty".
 * (A phone locked before its first unlock is not one of these: the secure store's own lock error
 * is passed on unchanged, so `isKeychainLockError` knows it.)
 */
export type PhoneStoreFailure =
  /** The database file is here and its key is not. Nothing is made. */
  | "phone_store.key_lost"
  /** A key is here and does not open the file. */
  | "phone_store.key_wrong"
  /** The key item is not 32 bytes: nothing it opens, and it is never replaced. */
  | "phone_store.key_malformed"
  /** A key just written could not be read back as written. */
  | "phone_store.key_not_kept"
  /** One operation held the store past its bound; it failed and the next one went on. */
  | "phone_store.lane_stalled"
  /** Opening the store did not settle within the bound. */
  | "phone_store.open_stalled"
  /** A key or value that is not a string (the storage keeps strings only). */
  | "phone_store.value_refused"
  /** What was carried from the retired storage did not read back as it was. */
  | "phone_store.carry_mismatch"
  /** The retired storage refused a key the app cannot do without; nothing was carried or removed. */
  | "phone_store.carry_refused"
  /** The reset deleted the key item and it still read back: nothing else was deleted. */
  | "phone_store.reset_refused";

/** A named refusal of the phone store. Never carries a key, a key name or a value. */
export class PhoneStoreError extends Error {
  readonly code: PhoneStoreFailure;
  constructor(code: PhoneStoreFailure, message: string) {
    super(`${code}: ${message}`);
    this.name = "PhoneStoreError";
    this.code = code;
  }
}

function decode(stored: string): Uint8Array {
  const key = fromBase64(stored);
  if (key.length !== KEY_BYTES) {
    throw new PhoneStoreError(
      "phone_store.key_malformed",
      `the key item is ${key.length} bytes, expected ${KEY_BYTES}`,
    );
  }
  return key;
}

/**
 * The key the database file is opened (or made) with, as 64 hex characters (`PRAGMA key`'s form).
 *
 * `fileExists` decides: with a file, only an existing key is used (none: `phone_store.key_lost`);
 * without one, an existing key is kept (a phone restored from a backup carries the item and not the
 * file) and a missing one is made, written, and read back before anything is keyed with it.
 */
export async function resolvePhoneStoreKey(fileExists: boolean): Promise<string> {
  const stored = await SecureStore.getItemAsync(PHONE_STORE_KEY_ITEM, OPTIONS);
  if (stored !== null) return toHex(decode(stored));
  // MUTATION: a key made for a file that is there — the file reads as a phone with nothing on it.
  if (fileExists) {
    throw new PhoneStoreError(
      "phone_store.key_lost",
      "the phone store's file is here and its key is not; nothing was made",
    );
  }
  const made = toBase64(drawKey());
  await secureStoreSetItem(PHONE_STORE_KEY_ITEM, made, OPTIONS);
  // A database keyed with a key the store did not keep could never be opened again.
  if ((await SecureStore.getItemAsync(PHONE_STORE_KEY_ITEM, OPTIONS)) !== made) {
    throw new PhoneStoreError("phone_store.key_not_kept", "the key just written did not read back");
  }
  return toHex(decode(made));
}

/** 32 fresh bytes from the global CSPRNG, after the health gate. */
function drawKey(): Uint8Array {
  requireHealthyRng();
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== "function") {
    throw new Error("phone_store: crypto.getRandomValues is unavailable");
  }
  return c.getRandomValues(new Uint8Array(KEY_BYTES));
}

/** Whether the key item is there, before any open makes one. */
export async function phoneStoreKeyExists(): Promise<boolean> {
  return (await SecureStore.getItemAsync(PHONE_STORE_KEY_ITEM, OPTIONS)) !== null;
}

/**
 * Deletes the key item and reads it back: the first step of the reset of a store that cannot be
 * opened. A key that still reads back is `phone_store.reset_refused`, and the files stay.
 */
export async function destroyPhoneStoreKey(): Promise<void> {
  await SecureStore.deleteItemAsync(PHONE_STORE_KEY_ITEM, OPTIONS);
  // MUTATION: no read-back — the files go while the key that opens them stays.
  if ((await SecureStore.getItemAsync(PHONE_STORE_KEY_ITEM, OPTIONS)) !== null) {
    throw new PhoneStoreError(
      "phone_store.reset_refused",
      "the phone store's key was deleted and still reads back; nothing else was deleted",
    );
  }
}

/**
 * The note that a phone store is being made under a key item that was already there (an iPhone
 * reinstalled). Written before the store's directory, consumed when its tables are made
 * (`phoneStoreEngine.ts`, MADE UNDER A KEPT KEY): the fact survives a cut in between. Its value is
 * no fact of anyone's: a fixed "1". The key item's class.
 */
export const KEPT_KEY_NOTE_ITEM = "anchat-phone-store-kept-key-v1";

export async function noteKeptPhoneStoreKey(): Promise<void> {
  await secureStoreSetItem(KEPT_KEY_NOTE_ITEM, "1", OPTIONS);
}

export async function keptPhoneStoreKeyNoted(): Promise<boolean> {
  return (await SecureStore.getItemAsync(KEPT_KEY_NOTE_ITEM, OPTIONS)) !== null;
}

export async function forgetKeptPhoneStoreKeyNote(): Promise<void> {
  await SecureStore.deleteItemAsync(KEPT_KEY_NOTE_ITEM, OPTIONS);
}
