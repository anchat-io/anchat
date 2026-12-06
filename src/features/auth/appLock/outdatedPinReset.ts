/**
 * A PIN record of the old shape, set again from the recovery phrase.
 *
 * A phone that upgraded from a build before the hardware-bound PIN holds a
 * PBKDF2 record this build can never check (`pin.record_outdated`). The only
 * way off its lock screen used to be removing the account from the phone. Now
 * the owner proves themselves with the recovery phrase — the 12 words checked
 * against the seed this phone stores, `SeedStorage.seedMatchesStored` — and sets
 * a new PIN in the v2 record (`resetOutdatedPin`, which counts a wrong phrase as
 * a wrong PIN). The old record is never read: it stays refused, and is only
 * overwritten.
 *
 * An account with no stored seed (imported from a private key, before that was
 * removed) has no words to prove itself with: its screen offers the removal only.
 */

import { MnemonicManager, SeedStorage } from "@/data/crypto";
import { resetOutdatedPin, type OutdatedPinReset } from "./pinLock";
import type { PinLength } from "./types";

/** The reset's outcome, or the words not being a recovery phrase at all. */
export type PhrasePinReset = OutdatedPinReset | { kind: "not_a_phrase" };

/** Whether the 12 words are a BIP-39 phrase at all: the one rule, for the screen and the reset. */
export function isRecoveryPhrase(words: readonly string[]): boolean {
  return MnemonicManager.validateMnemonic(MnemonicManager.normalizeMnemonic(words.join(" ")));
}

/**
 * Whether this account can prove itself with words: it has a seed on this
 * phone. A store that cannot be read throws (it is not "no words").
 */
export function accountHasRecoveryPhrase(rootId: string): Promise<boolean> {
  return SeedStorage.hasSeed(rootId);
}

/**
 * Set a new PIN from the recovery phrase. Words that are not a BIP-39 phrase
 * (wrong count, a word off the list, a checksum that fails) are refused
 * `not_a_phrase` and NOT counted: nothing secret is compared, as a PIN pad does
 * not count a PIN of the wrong length. A phrase is counted, and compared through
 * its seed (the core's PBKDF2, off the JS thread), zeroed after.
 */
export async function setPinFromRecoveryPhrase(
  rootId: string,
  words: readonly string[],
  pin: string,
  length: PinLength,
  now?: number,
): Promise<PhrasePinReset> {
  if (!isRecoveryPhrase(words)) return { kind: "not_a_phrase" };
  const phrase = MnemonicManager.normalizeMnemonic(words.join(" "));
  return resetOutdatedPin(
    rootId,
    async () => {
      const seed = await MnemonicManager.mnemonicToSeed(phrase);
      try {
        return await SeedStorage.seedMatchesStored(rootId, seed);
      } finally {
        seed.fill(0);
      }
    },
    pin,
    length,
    now,
  );
}
