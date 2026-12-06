/**
 * A send of a Solana NFT that the chain confirmed asks the server to reconcile
 * the sender's tier.
 *
 * The tier is granted by what the wallet holds, and the server decides it
 * (`nft-reconcile`, Apple 3.1.1: the app never unlocks anything itself). Until
 * then the server was asked at boot only, so a tier NFT moved from inside the
 * app left the profile and the chat list's banner on the old tier until the next
 * one. The moment this app learns that such a transfer was confirmed is the
 * moment the answer can have changed, so that moment asks (cause `own-send`;
 * an NFT that ARRIVES is asked about by the sign-in wallet's set,
 * nftHoldingsWatch.ts).
 *
 * Which collections grant a tier is the server's secret (the owner
 * edits NFT_TIER_COLLECTIONS, nft-reconcile reads it); the app never learns
 * them, so it cannot tell a tier NFT from another. Every confirmed Solana NFT
 * send asks, and the server answers from the chain: one reconcile per send
 * (coalesced into one still waiting), a no-op when the tier did not change.
 *
 * It is tied to that one event: no polling, no listener on wallet refreshes.
 * The ask is the ordinary `nft.reconcile` outbox op, so it is durable and goes
 * out when the network allows; the chain
 * confirmation itself needed the network, but the app may be killed or lose the
 * connection between the confirmation and the flush.
 */

import type { PendingTxRecord } from "./pendingTxStore";
import type { TxFinalStatus } from "./txFinality";

/**
 * Whether `record` moved a Solana NFT: the only kind of send that can change
 * the sign-in wallet's NFT tier (the tier collections are Solana's, and the
 * server reads the sign-in wallet alone).
 */
export function isSolanaNftTransfer(record: Pick<PendingTxRecord, "kind" | "chain">): boolean {
  return record.kind === "send-nft" && record.chain === "solana";
}

export interface TierNftTransferDeps {
  /**
   * Enqueue the reconcile for the signed-in account (the use case
   * `reconcileNftTier`, cause `own-send`). Throws when there is no account or
   * no infra to enqueue on.
   */
  reconcile: () => Promise<void>;
}

/**
 * The chain said where `record` ended. A confirmed Solana NFT transfer asks
 * ONE reconcile; a send that failed, was never sent, or is not a Solana
 * NFT enqueues none. Resolves true when it enqueued.
 *
 * A rejection is the caller's to leave the record pending on: the record is
 * only marked final once this has returned, so the enqueue is never skipped
 * and never made twice (a final record is not looked at again).
 */
export async function reconcileAfterNftTransfer(
  record: Pick<PendingTxRecord, "kind" | "chain">,
  final: TxFinalStatus,
  deps: TierNftTransferDeps,
): Promise<boolean> {
  if (final !== "confirmed" || !isSolanaNftTransfer(record)) return false;
  await deps.reconcile();
  return true;
}
