/**
 * What a sign-out keeps in the phone store (`clearAllCaches`): everything else is
 * swept. Its own module so the rule can be read — and held by a spec — without
 * the teardown and everything it reaches (a phone signed out from
 * its admission screen must come back on the same device key, so the key's
 * record is among what stays).
 */

import { GROUP_KEY_LIST_KEY } from "@/data/crypto/keys/groupKeyListKey";
import {
  PENDING_ERASE_KEY,
  PENDING_PURGE_KEY,
  PENDING_SELF_REVOKE_KEY,
} from "@/shared/purgeLedger";
import { PERMISSIONS_SETUP_PREFIX } from "@/features/permissions/setupMark";
import {
  DEVICE_USED_TOLD_PREFIX,
  INTRO_OFFER_SEEN_PREFIX,
  PENDING_WELCOME_PREFIX,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import { PENDING_VANISH_KEY } from "@/shared/pendingVanish";
import {
  DEVICE_KEY_END_PREFIX,
  DEVICE_KEY_RECORD_PREFIX,
} from "@/infrastructure/auth/deviceSessionKey";

// Not kept: the active-wallet pointer. It names the account signed in on this
// device, so a sign-out sweeps it; the registry keeps the account for
// the picker, and a sign-in or a picker tap sets it again.
export const KEPT_PREFIXES: readonly string[] = [
  "wallet:", // Root Wallet SDK data (legacy)
  "wallet_", // Root Wallet SDK data (prefixed per rootId)
  "anchat-device-accounts-v5", // Device account registry of older builds (migrated on read)
  "anchat-device-attributes-v1", // What the account list shows (tier, waiting), by root id
  "anchat-confirmed-v5_", // Seed confirmation flags
  "anchat-fingerprint-v5_", // Encryption key fingerprints
  "anchat-wallet-list-v5", // Wallet list
  "anchat-wallet-key", // Wallet internal password
  "anchat-seed-v5_", // Seeds (in SecureStore, but just in case)
  PENDING_PURGE_KEY, // Unfinished wipes — deleting this drops the retry silently
  PENDING_ERASE_KEY, // Directories still owed an erase — the same
  PENDING_SELF_REVOKE_KEY, // Signed removals a Forget owes the roster — they must outlive the wipe
  PENDING_VANISH_KEY, // A Vanish waiting for a connection — removed by rootId with the account
  // Each account's "Set up your phone" mark — a sign-out does not reset the OS permissions;
  // removed with its account on Forget / Vanish / removal (walletArtifacts).
  PERMISSIONS_SETUP_PREFIX,
  // The Keychain items clearPersisted could not delete, for the launch sweep
  // to finish — the only index of them.
  GROUP_KEY_LIST_KEY,
  // Each account's sends in flight — kept across a switch, removed with the
  // account on Forget / Vanish (walletArtifacts).
  "@anchat:pending-txs:v2:",
  // Each account's record of the gateway key it made: removed
  // with its key (forgetDeviceKey). Swept here, an account whose device is
  // not made yet would have to make its key again — and one waiting for an
  // approval or a recovery would come back as a device nothing
  // admits: the session the request recorded runs on the old key.
  DEVICE_KEY_RECORD_PREFIX,
  // Its retirement of a key no identity may take:
  // swept, a key whose gateway session ended would sign in again as a
  // revoked device, and one whose end is owed would be retired afresh.
  DEVICE_KEY_END_PREFIX,
  // The trial welcome an account has not seen yet, and its "told" mark: a sign-out must not lose a welcome nobody saw. Removed with
  // the account on Forget / Vanish / removal (walletArtifacts).
  PENDING_WELCOME_PREFIX,
  DEVICE_USED_TOLD_PREFIX,
  // Whether the store's free-trial welcome was shown (store builds): swept,
  // a sign-out would show the invitation again to the same account.
  INTRO_OFFER_SEEN_PREFIX,
];

/** Does a sign-out keep this phone-store key? */
export function keptBySignOut(key: string): boolean {
  return KEPT_PREFIXES.some(prefix => key.startsWith(prefix));
}
