/**
 * The storage the phone store replaced, as the carry-over reads it once and then removes it.
 *
 * The only file that may import `@react-native-async-storage/async-storage` (ESLint and
 * `js-plaintext-stores.test.ts` hold it), and it imports it only when called: once the phone store
 * has carried everything and removed the old storage, this file is never loaded and the library's
 * native side is never touched again.
 *
 * Removal takes the storage's FILE, not only its rows:
 *   - Android: the library's own `clear` deletes rows and leaves their values on the database
 *     file's free pages, so the database is deleted natively (`databases/RKStorage` with its
 *     journal), the way the platform deletes a database.
 *   - iPhone: the library's `clear` removes its whole directory, manifest and value files.
 */
import { Platform } from "react-native";
import { eraseRetiredKeyValueStore } from "anchat-notify";

import type { RetiredStorage } from "./phoneStoreEngine";

export async function retiredAsyncStorage(): Promise<RetiredStorage> {
  const AsyncStorage = (await import("@react-native-async-storage/async-storage")).default;
  return {
    getAllKeys: () => AsyncStorage.getAllKeys(),
    multiGet: keys => AsyncStorage.multiGet(keys),
    remove: async () => {
      if (Platform.OS === "android") await eraseRetiredKeyValueStore();
      else await AsyncStorage.clear();
    },
  };
}
