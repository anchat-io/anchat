/**
 * The carry-over's read of the retired storage: every key and value, a batch at a time, leaving
 * out only a key the storage itself refuses (`readRetired`).
 */
import type { RetiredStorage } from "./phoneStoreEngine";
import { PhoneStoreError } from "./phoneStoreKey";

/** Keys read from the retired storage per call. */
const RETIRED_READ_BATCH = 50;

/**
 * The keys whose absence the app acts on, by prefix: read as "never written", each would make it
 * erase, forget or sign out (the registry read as empty lets the launch sweeps erase every
 * account's files; a ledger read as empty drops a wipe owed; a seed or group key index read as
 * empty leaves its Keychain items for ever; the session, the last account, the active root and
 * the device's ids read as empty sign out or register the phone as a new device; the wallet's
 * data and key read as empty lose it). None of them is large. A refusal of one fails the open.
 */
export const ESSENTIAL_RETIRED_PREFIXES: readonly string[] = [
  "@anchat:auth_state",
  "@anchat:last_account",
  "@anchat_registration_pending",
  "anchat-active-wallet-v5",
  "anchat-device-accounts-v5",
  "anchat-wallet-list-v5",
  "anchat-wallet-key",
  "anchat-seed-v5_",
  "anchat-seed-afu-v1_",
  "anchat-confirmed-v5_",
  "anchat-fingerprint-v5_",
  "wallet_",
  "wallet:",
  "@anchat:pending-purge:v1",
  "@anchat:pending-erase:v1",
  "@anchat:pending-vanish:v1",
  "@anchat:pending-self-revoke:v1",
  "@anchat:group-key-list",
  "@anchat:device-key:v1:",
  "@anchat:device-key-end:v1:",
  "@anchat/device_id",
  "@network/sdk:secure-roots",
  "@network/sdk:acct:",
];

/** Whether the carry-over may leave `key` out when the retired storage refuses it. */
export function mayLeaveOut(key: string): boolean {
  return !ESSENTIAL_RETIRED_PREFIXES.some(prefix => key.startsWith(prefix));
}

/** `retired.multiGet` of one key; null when the storage refused it twice in a row. */
async function readOneKey(
  retired: RetiredStorage,
  key: string,
): Promise<readonly [string, string | null] | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const [pair] = await retired.multiGet([key]);
      return pair ?? [key, null];
    } catch {
      // Read once more: a refusal that does not repeat is not the key's own.
    }
  }
  return null;
}

/**
 * Every key and value of the retired storage, `RETIRED_READ_BATCH` keys a call.
 *
 * On Android the retired storage answers a whole batch with an error when one of its values does
 * not fit the platform's cursor window (about 2 MB): a value that size could be written and never
 * read back, by the build before either. So a batch that fails is read key by key, and a key
 * refused twice in a row is left out and counted (never named) when it is not essential
 * (`mayLeaveOut`; an essential one fails the open by name), provided the storage still answers
 * a key it answered before: when it does not, or nothing was answered yet, the storage itself is
 * failing and the batch's error is thrown (nothing is left out on a failure that is not the key's).
 */
export async function readRetired(
  retired: RetiredStorage,
): Promise<{ source: Map<string, string>; refused: number }> {
  const source = new Map<string, string>();
  let answered: string | null = null;
  let refused = 0;
  const all = await retired.getAllKeys();
  for (let at = 0; at < all.length; at += RETIRED_READ_BATCH) {
    const keys = all.slice(at, at + RETIRED_READ_BATCH);
    let pairs: readonly (readonly [string, string | null])[];
    try {
      pairs = await retired.multiGet(keys);
    } catch (batchError) {
      const read: (readonly [string, string | null])[] = [];
      let left = 0;
      for (const key of keys) {
        const pair = await readOneKey(retired, key);
        if (pair) {
          read.push(pair);
          answered = key;
          continue;
        }
        // MUTATION: an essential key left out — the registry reads as empty and the launch sweeps
        //   erase every account's files, for good (the retired storage is removed next).
        if (!mayLeaveOut(key)) {
          throw new PhoneStoreError(
            "phone_store.carry_refused",
            "the retired storage refused a key the app cannot do without",
          );
        }
        left += 1;
      }
      // MUTATION: no proof the storage still answers — a storage that fails as a whole is read
      //   as every key refused, carried as nothing, and then removed.
      if (left > 0 && (answered === null || (await readOneKey(retired, answered)) === null)) {
        throw batchError;
      }
      refused += left;
      pairs = read;
    }
    for (const [k, v] of pairs) {
      answered = k;
      if (v !== null) source.set(k, v);
    }
  }
  return { source, refused };
}
