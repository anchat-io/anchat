/**
 * The one way the app writes a SecureStore (Keychain / Keystore) item.
 *
 * An iOS Keychain item holds about 2048 bytes; a write past it fails on the device and nowhere
 * else. A DEVELOPMENT build logs every write as `secure_store.write { key, bytes }`: the item's
 * NAME and the value's UTF-8 length, never the value (a seed, a password, a key). A release build
 * logs nothing. `tests/specs/secure-store-write.test.ts` holds every writer to this function.
 */
import * as SecureStore from "expo-secure-store";
import { logger } from "@/infrastructure/logger";

/** The value's length as the Keychain stores it: UTF-8 bytes, not UTF-16 code units. */
export function secureStoreByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export async function secureStoreSetItem(
  key: string,
  value: string,
  options?: SecureStore.SecureStoreOptions,
): Promise<void> {
  // MUTATION: the value logged, or logged in a release build.
  if (__DEV__) logger.info("secure_store.write", { key, bytes: secureStoreByteLength(value) });
  await SecureStore.setItemAsync(key, value, options);
}
