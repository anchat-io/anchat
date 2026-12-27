/**
 * Breaks the phone store's key item (the development build only), so the screen a store that
 * cannot be opened draws (`PhoneStoreRefusedScreen`) can be brought up on a phone.
 *
 *   - `delete`: the item goes; the file stays. The next launch: `phone_store.key_lost`.
 *   - `replace`: 32 other random bytes; the next launch: `phone_store.key_wrong`.
 *   - `shorten`: 16 random bytes; the next launch: `phone_store.key_malformed`.
 *
 * The store this process holds open keeps working: the break is met at the next launch. Refuses
 * in any build but the development one, before it touches anything.
 */
import * as SecureStore from "expo-secure-store";

import { ENV } from "@/config/env";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { logger } from "@/infrastructure/logger";

import { PHONE_STORE_KEY_ITEM } from "@/infrastructure/phoneStore/phoneStoreKey";

export type KeyBreak = "delete" | "replace" | "shorten";

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

function randomBytes(n: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

export async function breakPhoneStoreKeyForTesting(how: KeyBreak): Promise<void> {
  // MUTATION: the gate dropped — a store build carries a way to lose the phone's data.
  if (!ENV.IS_DEVELOPMENT_VARIANT) {
    throw new Error("breakPhoneStoreKey: a test tool of the development build only");
  }
  switch (how) {
    case "delete":
      await SecureStore.deleteItemAsync(PHONE_STORE_KEY_ITEM, OPTIONS);
      break;
    case "replace":
      await secureStoreSetItem(PHONE_STORE_KEY_ITEM, toBase64(randomBytes(32)), OPTIONS);
      break;
    case "shorten":
      await secureStoreSetItem(PHONE_STORE_KEY_ITEM, toBase64(randomBytes(16)), OPTIONS);
      break;
  }
  logger.info("phone_store.key_broken_for_testing", { how });
}
