/**
 * A Bitcoin account's activity rows, from the wallet SDK's ledger-wide history (delivered in 0.9.3: `getTransactionHistoryReport`).
 *
 * The rows used to be read from Esplora for the account's ANCHOR address alone and judged
 * "my inputs - my outputs - fee" over that one address. Since SDK 0.200 a send's change goes
 * to a fresh change address, so the change was counted as sent (the sender's
 * Sent row larger than the amount the recipient got) and spends from change addresses were not
 * listed. The SDK describes each transaction from the whole HD ledger: an output to any of the
 * account's addresses is change, an input from any of them is the account's own.
 *
 * Pure: the mapping a spec holds (tests/specs/wallet-known-recipients.test.ts,
 * tests/specs/btc-history.test.ts).
 */
import type { ActivityItem } from "./hooks/useSolanaActivity";
import { withoutFractionZeros } from "./sendAmount";

/** The fields of the SDK's history item a row is made of. */
export interface BtcHistoryItem {
  hash: string;
  type: string;
  status: "pending" | "confirmed" | "failed";
  from: string;
  to: string;
  /**
   * Satoshis, base 10. A receive: what reached the account. A send: what LEFT it, the amount to
   * others PLUS the fee (core's `spent - received`, own change already out); a transfer to the
   * account's own addresses is a send whose value is the fee alone.
   */
  value: string;
  /** Satoshis, when known. */
  fee?: string;
  /**
   * When it was mined. Core writes the explorer's `block_time` in SECONDS for a Bitcoin history
   * entry (its .d.ts says ms); a journaled send of this device's is in ms. Read by magnitude.
   */
  timestamp: number;
}

function btcOfSats(sats: bigint): string {
  return withoutFractionZeros((Number(sats) / 1e8).toFixed(8));
}

/** Seconds and milliseconds told apart: any time in ms since 1973 is above 1e11. */
function msOf(t: number): number {
  return t < 1e11 ? t * 1000 : t;
}

/**
 * One row, or null for a kind of transaction an account's Bitcoin activity does not draw (the
 * SDK names only sends and receives on Bitcoin; anything else would be a row with no meaning).
 */
export function btcRowOfHistory(item: BtcHistoryItem): ActivityItem | null {
  if (item.type !== "send" && item.type !== "receive") return null;
  const out = item.type === "send";
  const value = BigInt(item.value);
  const fee = item.fee !== undefined ? BigInt(item.fee) : null;
  // A send to the account's own addresses moved nothing to anyone: only its fee left.
  const self = out && fee !== null && value === fee;
  // What reached the recipient (the Sent row counted the fee in, the
  // recipient's Received row did not).
  const amount = out && fee !== null ? value - fee : value;
  return {
    hash: item.hash,
    timestamp: msOf(item.timestamp),
    direction: self ? "self" : out ? "out" : "in",
    // A send spends the account's own coins, which only its keys sign. Its recipient
    // is still not taken for an address the user sent to: the kept set is fed by this device's
    // own sends alone.
    ...(out ? { signedByAccount: true, recipientUnproven: true as const } : {}),
    counterparty: out ? item.to : item.from,
    tokenSymbol: "BTC",
    amount: btcOfSats(self ? 0n : amount),
    ...(fee !== null ? { fee: btcOfSats(fee) } : {}),
    status:
      item.status === "failed" ? "failed" : item.status === "pending" ? "pending" : "confirmed",
    explorerUrl: `https://mempool.space/tx/${item.hash}`,
  };
}
