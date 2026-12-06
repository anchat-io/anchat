/**
 * THIS ACCOUNT'S ADDRESSES: what the wallet derives from the seed, recorded as
 * the account's own rows of `wallets` on every device.
 *
 * The addresses are the seed's: Solana (the account's identity), EVM and
 * Bitcoin, all at the account's HD index (`UnifiedAccount.addresses`). The
 * device reads them through ONE record, its own rows of `wallets`, and this is
 * that record's only writer. Every reader in a transaction (the answer to a
 * contact's `wallets.want`, the announcement of a change, the profile hero)
 * reads the rows; none derives.
 *
 * Why the rows and not the derivation itself: a contact's want is answered in
 * the apply transaction of a deposit, where the only way to anything is `tx`;
 * the derivation lives in the unlocked wallet SDK's memory, and may not be
 * unlocked when the deposit lands. So the wallet writes what it derived the
 * moment it has it (every sign-in unlocks it, `useOwnWalletAddresses`), and the
 * answer reads it whenever it runs.
 *
 * Before this, the own rows came from the `user.created` event alone (and from
 * `user.snapshot`, only on a device holding no users row): a device admitted
 * later, a recovered one, or any device past the events log's 7 days held no
 * own row, so the primary answered every contact nothing ("none-held") and the send picker listed nobody. Those two writers are gone:
 * one fact, one writer.
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";

/** The chains a `wallets` row of this account names, in the wallet's terms. */
export interface DerivedAddresses {
  /** The Solana address: the account's identity. */
  solana: string;
  evm: string | null;
  bitcoin: string | null;
}

/** The account's addresses by `wallets.chain_type`, one per chain. */
export type OwnAddressRows = Partial<Record<"SOL" | "ETH" | "BTC", string>>;

/** The event a change of the own rows emits (the announce listens for it). */
export const OWN_WALLETS_CHANGED = "wallets_changed";

type Reader = Pick<Tx, "getAll">;

/** The account's own rows, one per chain (the primary first): the one read of them. */
export async function readOwnAddressRows(r: Reader, userId: string): Promise<OwnAddressRows> {
  const rows = await r.getAll<{ chain_type: string | null; wallet_address: string }>(
    `SELECT chain_type, wallet_address FROM wallets
      WHERE user_id = ? AND deleted_at IS NULL
      ORDER BY is_primary DESC, created_at ASC`,
    [userId],
  );
  const out: OwnAddressRows = {};
  for (const row of rows) {
    const chain = row.chain_type;
    if ((chain === "SOL" || chain === "ETH" || chain === "BTC") && !(chain in out)) {
      out[chain] = row.wallet_address;
    }
  }
  return out;
}

function rowsOf(d: DerivedAddresses): OwnAddressRows {
  const out: OwnAddressRows = { SOL: d.solana };
  if (d.evm) out.ETH = d.evm;
  if (d.bitcoin) out.BTC = d.bitcoin;
  return out;
}

function sameRows(a: OwnAddressRows, b: OwnAddressRows): boolean {
  return a.SOL === b.SOL && a.ETH === b.ETH && a.BTC === b.BTC;
}

export type RecordOwnAddressesOutcome = "recorded" | "unchanged" | "another-account";

/**
 * Record what the wallet derived as the account's own rows, in one transaction.
 *
 * `identity` is the Solana address the account signed in with: an unlocked
 * wallet whose active account is another one (an imported key, another index)
 * derives someone else's addresses, and nothing of it is written. A change
 * replaces the rows whole and emits `wallets_changed`, which the account's
 * primary announces to its contacts (`announceWallets`).
 */
export async function recordOwnAddresses(
  input: { userId: string; identity: string; derived: DerivedAddresses },
  deps: { db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> }; now?: () => number },
): Promise<RecordOwnAddressesOutcome> {
  // MUTATION: no identity check — the active account of another seed index is recorded as ours.
  if (input.derived.solana !== input.identity) {
    logger.warn("wallets.own_not_this_account", {});
    return "another-account";
  }
  const next = rowsOf(input.derived);
  const at = new Date(deps.now?.() ?? Date.now()).toISOString();
  return deps.db.runInTransaction(async tx => {
    // MUTATION: written on every unlock — each boot announces to every contact anew.
    if (sameRows(await readOwnAddressRows(tx, input.userId), next)) return "unchanged";
    await tx.execute(`DELETE FROM wallets WHERE user_id = ?`, [input.userId]);
    // The derivation is the truth of this account's Solana address: a contact's answer that
    // claimed it (stored before this device recorded its own) goes, and the own row is written.
    // Evidence, not an index (local 0265): a contact never draws this
    // account's own address as its own.
    // MUTATION: not removed — the contact is drawn, and paid, at this account's own address.
    const claimed = await tx.getAll<{ user_id: string }>(
      `SELECT user_id FROM wallets WHERE chain_type = 'SOL' AND wallet_address = ? AND user_id != ?`,
      [input.derived.solana, input.userId],
    );
    for (const { user_id } of claimed) {
      await tx.execute(`DELETE FROM wallets WHERE user_id = ? AND chain_type = 'SOL'`, [user_id]);
      logger.warn("wallets.peer_claim_of_own_address_dropped", {});
      tx.emit(OWN_WALLETS_CHANGED, { userId: user_id });
    }
    for (const [chain, address] of Object.entries(next)) {
      await tx.execute(
        `INSERT INTO wallets
          (wallet_id, user_id, chain_type, wallet_address, is_primary, verified_at, signature, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [`${input.userId}:${chain}`, input.userId, chain, address, chain === "SOL" ? 1 : 0, at],
      );
    }
    tx.emit(OWN_WALLETS_CHANGED, { userId: input.userId });
    logger.info("wallets.own_recorded", { chains: Object.keys(next).length });
    return "recorded";
  });
}
