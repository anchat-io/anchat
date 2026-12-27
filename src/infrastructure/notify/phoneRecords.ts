/**
 * The phone's sealed records of rings, notification taps and pushes (Android: `PhoneRecords.kt`,
 * anchat-ntfy) go with the accounts that leave this phone.
 *
 * Six small records, each sealed at rest under a Keystore key of its own: the ring memory, an
 * Accept or Open pressed on a ring's notification, a tapped message notification, the account the
 * wake dispatch works for, the APK's push subscription, and each account's told feed position. An account's sign-out, Forget, Vanish
 * and device removal erase what names it (and what names no account); the launch sweep erases
 * what names an account no longer on this phone. When a record is left empty its file and its key
 * go. iOS keeps none of them: everything here is a no-op there.
 */
import { Platform } from "react-native";
import { eraseNtfyPhoneRecords } from "anchat-ntfy";

/**
 * `accountId` leaves this phone: what its rings, taps and pushes left in the records goes. A no-op
 * on iOS. Throws when the native erase failed: the account's erase says it, as it says a directory
 * it could not erase.
 */
export async function erasePhoneRecordsOf(accountId: string): Promise<void> {
  if (Platform.OS !== "android") return;
  await eraseNtfyPhoneRecords(accountId, null);
}

/**
 * The launch sweep: what the records hold of every account not on this phone goes
 * (`accountsOnDevice`, read from the device's account registry, never "nobody"); what names no
 * account stays. A no-op on iOS.
 */
export async function erasePhoneRecordsOfUnknownAccounts(
  accountsOnDevice: ReadonlySet<string>,
): Promise<void> {
  if (Platform.OS !== "android") return;
  await eraseNtfyPhoneRecords(null, [...accountsOnDevice]);
}
