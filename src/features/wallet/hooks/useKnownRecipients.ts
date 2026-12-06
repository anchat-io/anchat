/**
 * The addresses this account has sent to on a kind of chain, as the account's
 * database keeps them (`wallet_known_recipients`):
 * the send sheet compares a recipient with it, the activity screens mark the
 * lookalikes of it. Local only, no network request.
 *
 * EVM reads Ethereum's and Base's rows together: one address on both, and a
 * lookalike copied from either history is the same danger on the other.
 *
 * Three facts, never one empty list: `reading` until the first
 * read answers (and while there is no infra or no own address to read for),
 * `read-failed` after a read that failed (logged
 * `wallet.known_recipients_unread`), `read` with the addresses. A write that
 * adds a row is read again on its emit.
 */
import { useEffect, useState } from "react";
import { canonicalAddress, type AddressKind } from "@/shared/addressLookalike";
import { logger } from "@/infrastructure/logger";
import { useInfra } from "@/presentation/hooks/useInfraReactivity";
import { readKnownRecipients } from "@/core/use-cases/wallets/knownRecipients";
import { WALLET_KNOWN_RECIPIENTS_CHANGED } from "@/data/repositories/WalletKnownRecipientRepository";
import { chainsOfKind, type KnownSetRead } from "../knownRecipients";

const READING: KnownSetRead = { state: "reading" };

export function useKnownRecipients(
  kind: AddressKind | null,
  ownAddress: string | null,
  active: boolean,
): KnownSetRead {
  const infra = useInfra();
  const [read, setRead] = useState<KnownSetRead>(READING);

  useEffect(() => {
    setRead(READING);
    const userId = infra?.selfUserId() ?? null;
    const own = kind && ownAddress ? canonicalAddress(kind, ownAddress) : null;
    if (!active || !infra || !kind || !userId || !own) return;
    let live = true;
    const load = () => {
      readKnownRecipients(
        { userId, chains: chainsOfKind(kind), ownAddress: own },
        { db: infra.db, walletKnownRecipientRepo: infra.walletKnownRecipientRepo },
      ).then(
        addresses => {
          if (live) setRead({ state: "read", addresses });
        },
        (err: unknown) => {
          logger.warn("wallet.known_recipients_unread", {
            kind,
            error: err instanceof Error ? err.message : String(err),
          });
          if (live) setRead({ state: "read-failed" });
        },
      );
    };
    load();
    const dispose = infra.emitter.on(WALLET_KNOWN_RECIPIENTS_CHANGED, load);
    return () => {
      live = false;
      dispose();
    };
  }, [infra, active, kind, ownAddress]);

  return read;
}
