/**
 * The wallet's writes of the kept known-recipient set, from the places a send is learned: the
 * send sheets when the wallet hands
 * back a hash, and the activity hooks after a page is proven.
 *
 * The write goes to the database of the account the caller names, and only
 * while that account's stack is the live one (`appInfraState`): in a switch the
 * wallet can already be the next account's while the last stack is current, and
 * a send must never land in another account's database. A write that cannot be
 * made is named (`wallet.known_recipients_unwritten`, with why); a write that
 * fails is logged as an error. Neither is thrown to a caller whose money has
 * already left: the activity rows prove the send again at the next refresh (EVM,
 * Solana), and only a Bitcoin send learned during a switch stays unrecorded.
 */
import { logger } from "@/infrastructure/logger";
import { appInfraState } from "@/infrastructure/infraLifecycle";
import { recordKnownRecipients } from "@/core/use-cases/wallets/knownRecipients";
import type {
  KnownRecipientChain,
  KnownRecipientEntry,
} from "@/data/repositories/WalletKnownRecipientRepository";
import type { ActivityItem } from "./hooks/useSolanaActivity";
import { knownRecipientChain, ownSendEntry, provenSendEntries } from "./knownRecipients";

async function record(
  userId: string,
  entries: KnownRecipientEntry[],
  origin: "send" | "activity",
): Promise<void> {
  if (entries.length === 0) return;
  const app = appInfraState();
  if (app.state !== "live" || app.userId !== userId) {
    logger.warn("wallet.known_recipients_unwritten", {
      origin,
      why: app.state === "live" ? "another_account_live" : `infra_${app.state}`,
      entries: entries.length,
    });
    return;
  }
  try {
    const added = await recordKnownRecipients(
      { userId, entries, nowMs: Date.now() },
      { db: app.infra.db, walletKnownRecipientRepo: app.infra.walletKnownRecipientRepo },
    );
    if (added > 0) logger.info("wallet.known_recipients_recorded", { origin, added });
  } catch (err) {
    logger.error("wallet.known_recipients_write_failed", err, { origin });
  }
}

/** This device's own send to `recipient`, signed here: recorded when its hash comes back. */
export function recordOwnSend(input: {
  userId: string | null;
  /** The send's chain, as the SDK or the sheet names it. */
  chain: string | number;
  ownAddress: string | null;
  recipient: string;
  txHash: string;
}): Promise<void> {
  const chain = knownRecipientChain(input.chain);
  const entry =
    chain && input.ownAddress
      ? ownSendEntry(chain, input.ownAddress, input.recipient, input.txHash)
      : null;
  if (!entry || !input.userId) {
    logger.warn("wallet.known_recipients_unwritten", {
      origin: "send",
      why: !input.userId
        ? "no_account"
        : !chain
          ? "unknown_chain"
          : input.ownAddress
            ? "not_an_address"
            : "no_own_address",
      entries: 1,
    });
    return Promise.resolve();
  }
  return record(input.userId, [entry], "send");
}

/** The activity rows the chain proves this account signed to their recipient. */
export function recordProvenSends(
  userId: string,
  chain: KnownRecipientChain,
  ownAddress: string,
  items: readonly ActivityItem[],
): Promise<void> {
  return record(userId, provenSendEntries(chain, ownAddress, items), "activity");
}
