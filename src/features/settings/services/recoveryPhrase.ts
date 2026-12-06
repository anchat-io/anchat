/**
 * Reading the recovery phrase for "Show recovery phrase".
 *
 * The app keeps no copy of the phrase. The Root Wallet SDK holds it, encrypted
 * under the wallet password (the per-device internal password the app already
 * uses to unlock), and answers `getMnemonic(password)`. This is the one reader.
 *
 * Two outcomes the caller must tell apart, and the screen does:
 *   - `phrase`: the words;
 *   - `no-phrase`: the SDK says the wallet holds none (`NO_MNEMONIC`). That is
 *     an account imported from a private key: a fact about the account, not a
 *     failure, so it is a value and not a thrown error. Every OTHER refusal (a
 *     wrong password, a wallet that will not unlock) is rethrown unchanged.
 *
 * Logic apart from the hook so it is specified without rendering one.
 */

import { isNoRecoveryPhrase } from "@/shared/errorMessages";

/** The slice of the SDK's `useWallet()` this read needs. */
export interface PhraseWallet {
  isUnlocked: boolean;
  unlock: (password: string) => Promise<void>;
  getMnemonic: (password: string) => Promise<string>;
}

export type RecoveryPhraseRead = { kind: "phrase"; words: string[] } | { kind: "no-phrase" };

export async function readRecoveryPhrase(
  wallet: PhraseWallet,
  getPassword: () => Promise<string>,
): Promise<RecoveryPhraseRead> {
  const password = await getPassword();
  // getMnemonic refuses a locked wallet (WALLET_LOCKED). The session keeps it
  // unlocked; when it is not, unlock it here with the same password, as the send
  // sheets do, and let a real failure surface.
  if (!wallet.isUnlocked) await wallet.unlock(password);
  let phrase: string;
  try {
    phrase = await wallet.getMnemonic(password);
  } catch (err) {
    if (isNoRecoveryPhrase(err)) return { kind: "no-phrase" };
    throw err;
  }
  if (phrase.trim() === "") {
    throw new Error("the wallet answered a recovery phrase with no words");
  }
  return { kind: "phrase", words: phrase.trim().split(/\s+/) };
}
