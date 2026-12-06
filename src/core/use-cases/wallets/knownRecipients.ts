/**
 * THE ADDRESSES THIS ACCOUNT HAS SENT TO: written and read through one
 * transaction each (migration 0280).
 *
 * The writer is called with the rows `features/wallet/knownRecipients.ts`
 * builds: this device's own send (`ownSendEntry`) and the activity rows the
 * chain proves this account signed to their recipient (`provenSendEntries`).
 * A write that added a row emits `wallet_known_recipients_changed`, after the
 * commit, and the readers (the send sheet, the activity screens) read again.
 */
import type { Tx } from "@/infrastructure/db";
import {
  WALLET_KNOWN_RECIPIENTS_CHANGED,
  type KnownRecipientChain,
  type KnownRecipientEntry,
  type WalletKnownRecipientRepository,
} from "@/data/repositories/WalletKnownRecipientRepository";

export interface KnownRecipientsDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  walletKnownRecipientRepo: WalletKnownRecipientRepository;
}

/** Records the entries for `userId`; returns how many were new. */
export async function recordKnownRecipients(
  input: { userId: string; entries: readonly KnownRecipientEntry[]; nowMs: number },
  deps: KnownRecipientsDeps,
): Promise<number> {
  if (input.entries.length === 0) return 0;
  return deps.db.runInTransaction(async tx => {
    const added = await deps.walletKnownRecipientRepo.record(
      input.userId,
      input.entries,
      input.nowMs,
      tx,
    );
    if (added > 0) tx.emit(WALLET_KNOWN_RECIPIENTS_CHANGED);
    return added;
  });
}

/** Every recipient `ownAddress` (canonical) has sent to on `chains`. */
export async function readKnownRecipients(
  input: {
    userId: string;
    chains: readonly [KnownRecipientChain] | readonly [KnownRecipientChain, KnownRecipientChain];
    ownAddress: string;
  },
  deps: KnownRecipientsDeps,
): Promise<string[]> {
  return deps.db.runInTransaction(tx =>
    deps.walletKnownRecipientRepo.list(input.userId, input.chains, input.ownAddress, tx),
  );
}
