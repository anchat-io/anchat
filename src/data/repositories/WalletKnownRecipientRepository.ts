/**
 * The addresses this account has sent to, as a durable local record (migration
 * 0280).
 *
 * One row per (account, chain, own wallet address, recipient). Written only for a
 * send this account signed: this device's own send (`sent`) or an activity row
 * the chain proves it signed to that recipient (`proven`). Never by an incoming
 * transfer, and never trimmed by a page window or a cache size: the lookalike
 * check compares with all of it.
 *
 * Every method takes the caller's `tx` (the rule: inside a transaction the
 * only way to the database is `tx`; a read here must see the send just recorded,
 * so it runs on the write connection too). The writer is
 * `core/use-cases/wallets/knownRecipients.ts`.
 */

import type { Tx } from "@/infrastructure/db";

/** The chains a row names (the CHECK of migration 0280). */
export type KnownRecipientChain = "solana" | "ethereum" | "base" | "bitcoin";

/** Why this account is known to have sent to the address. */
export type KnownRecipientSource = "sent" | "proven";

export interface KnownRecipientEntry {
  chain: KnownRecipientChain;
  /** The wallet address that sent, canonical. */
  ownAddress: string;
  /** The recipient, canonical. */
  recipient: string;
  source: KnownRecipientSource;
  txHash: string;
}

/** The event a write that added a row emits (the readers re-read on it). */
export const WALLET_KNOWN_RECIPIENTS_CHANGED = "wallet_known_recipients_changed";

export class WalletKnownRecipientRepository {
  /**
   * Records each entry not recorded yet; the first proof of an address is kept.
   * Returns how many rows were added.
   */
  async record(
    userId: string,
    entries: readonly KnownRecipientEntry[],
    recordedAtMs: number,
    tx: Tx,
  ): Promise<number> {
    let added = 0;
    for (const e of entries) {
      const res = await tx.execute(
        `INSERT INTO wallet_known_recipients
           (user_id, chain, own_address, recipient, source, tx_hash, recorded_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, chain, own_address, recipient) DO NOTHING`,
        [userId, e.chain, e.ownAddress, e.recipient, e.source, e.txHash, recordedAtMs],
      );
      added += res.rowsAffected;
    }
    return added;
  }

  /**
   * Every recipient `ownAddress` (canonical) has sent to on `chains`: one chain,
   * or the two EVM chains read together (one address on both). A fixed statement:
   * one chain is asked as itself twice.
   */
  async list(
    userId: string,
    chains: readonly [KnownRecipientChain] | readonly [KnownRecipientChain, KnownRecipientChain],
    ownAddress: string,
    tx: Tx,
  ): Promise<string[]> {
    const rows = await tx.getAll<{ recipient: string }>(
      `SELECT DISTINCT recipient FROM wallet_known_recipients
        WHERE user_id = ? AND own_address = ? AND chain IN (?, ?)`,
      [userId, ownAddress, chains[0], chains[1] ?? chains[0]],
    );
    return rows.map(r => r.recipient);
  }
}
