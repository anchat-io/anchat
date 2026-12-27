/**
 * The phone store: what the app keeps outside any account, encrypted at rest.
 *
 * The one storage the app imports for it, with the signatures of the key-value storage it
 * replaced (`getItem`, `setItem`, `removeItem`, `multiGet`, `multiSet`, `multiRemove`,
 * `getAllKeys`), plus `ready()` and `compact()`. Behind it, one SQLCipher database for the
 * phone keyed from one random key in the secure store (`phoneStoreEngine.ts`, `phoneStoreKey.ts`);
 * the first open carries over what the retired storage held, then removes it
 * (`retiredAsyncStorage.ts`).
 *
 * After an erase removes an account's rows, `compact()` truncates the write-ahead log, so no
 * earlier image of a removed row stays in it.
 */
import { createPhoneStore, nativePlatform, type PhoneStore } from "./phoneStoreEngine";

const phoneStorage: PhoneStore = createPhoneStore(nativePlatform());

export default phoneStorage;
export type { PhoneStore };
