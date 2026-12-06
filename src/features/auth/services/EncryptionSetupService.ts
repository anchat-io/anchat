/**
 * EncryptionSetupService — the seed checks the auth flow makes.
 *
 * There is no key to set up here any more: every v2 key is derived from the
 * seed where it is used, and nothing is published from it (the account-level
 * key pair and its upload are gone). What the auth flow still
 * needs to know is whether the seed for an account is stored and loads.
 */

import { SeedStorage } from "@/data/crypto";

/**
 * Does the seed for `rootId` load? Present AND readable — a stored entry that
 * will not load (wrong length, a failed read) is not a seed this device can
 * use. The copy read here is wiped; nothing is kept in memory.
 */
export async function seedLoads(rootId: string): Promise<boolean> {
  try {
    const seed = await SeedStorage.loadSeed(rootId);
    if (!seed) return false;
    seed.fill(0);
    return true;
  } catch (err) {
    console.error(`[Auth] The seed for rootId:${rootId} did not load:`, err);
    return false;
  }
}
