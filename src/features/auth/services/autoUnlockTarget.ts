/**
 * Which account the login screen may unlock without being asked.
 *
 * The active-wallet pointer means one thing: the account signed in on this
 * device. Every sign-out clears it (Forget and vanish through
 * `purgeWalletArtifacts`, a plain logout through the sign-out sweep), every
 * sign-in sets it. So the answer is a fact read from storage, not a one-shot
 * flag a teardown raises and whichever screen mounts first consumes: a second
 * mount after a teardown used to find the flag spent and ask the SDK for a
 * wallet that was just erased.
 *
 * It must also be an account this device still lists: a pointer to a root that
 * is no longer registered names nothing that can be unlocked.
 */

import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { logger } from "@/infrastructure/logger";

/** The rootId to unlock, or null when no registered account is signed in here. */
export async function autoUnlockTarget(): Promise<string | null> {
  const pointed = await SeedStorage.getActiveWallet();
  if (!pointed) {
    logger.debug("auth.auto_unlock_skipped", { reason: "no_active_account" });
    return null;
  }
  const accounts = await SeedStorage.readDeviceAccountsStrict();
  if (!accounts.some(account => account.rootId === pointed)) {
    logger.debug("auth.auto_unlock_skipped", { reason: "not_registered" });
    return null;
  }
  return pointed;
}
