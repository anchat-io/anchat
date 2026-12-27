/**
 * Starts the phone store's open when the bundle loads (`index.js`, right after the crypto core).
 *
 * The key read and the database open run on native threads while the rest of the bundle is still
 * evaluating, so the session's restore, the first read of a headless task and the login picker
 * find the store open or opening, never start it. An open that fails is said by the store
 * (`phone_store.open_failed`, or `phone_store.open_waits_for_unlock`) and not remembered: the first
 * real read opens again.
 *
 * The same open feeds the process's verdict (`phoneStoreVerdict.ts`): no second open, no second
 * key read. What the app's tree starts at launch (`onPhoneStoreOpen`), its gate
 * (`PhoneStoreGate`) and the headless tasks read that verdict before anything of theirs reads
 * the store.
 */
import { startPhoneStoreVerdict } from "./phoneStoreVerdict";

startPhoneStoreVerdict();
