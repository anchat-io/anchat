/**
 * useNftTierReconciliation — the boot's half of the NFT tier.
 *
 * The tier an NFT grants lives in `users.preferences.nft_collection_type`, which
 * only the server writes (`nft-reconcile`, Apple 3.1.1: the app never unlocks
 * anything itself); the app reflects it by sync.
 *
 * Each time `ready` (the device serves the account: live, a member, bound) turns
 * true for an account, once (`bootNftTier`, nftHoldingsWatch.ts):
 *
 *  1. the sign-in wallet's Solana NFTs are read ONCE and noted: a set never
 *     recorded, or one that changed while the app was closed, asks a reconcile
 *     (cause `holdings-changed`), and that row answers the boot too;
 *  2. otherwise one reconcile is asked (cause `boot`) unless the server acked one
 *     of this device within 12 hours (`nft_reconcile_state.acked_at`).
 *
 * `ready` turning false clears the mark, so the next time it turns true asks
 * again; so does a boot ask that threw (said by name). Nothing runs on a timer; a
 * later change of the set is caught by the wallet's own reads (F18b) and an own
 * NFT send by PendingTxWatcher.
 */

import { useEffect, useRef } from "react";
import { logger } from "@/infrastructure/logger";
import { bootNftTierNow } from "@/features/wallet/nftHoldingsWatch";

interface UseNftTierReconciliationOptions {
  userId: string | undefined;
  /** The device serves the account (live, a member, bound). */
  ready: boolean;
}

export function useNftTierReconciliation({ userId, ready }: UseNftTierReconciliationOptions): void {
  // The account this serving spell has asked for; null when not serving.
  const ranForRef = useRef<string | null>(null);

  useEffect(() => {
    if (!userId || !ready) {
      ranForRef.current = null;
      return;
    }
    if (ranForRef.current === userId) return;
    ranForRef.current = userId;

    bootNftTierNow(userId).catch((err: unknown) => {
      logger.warn("nft.reconcile.boot_failed", {
        error: err instanceof Error ? err.name : typeof err,
      });
      // Asked again at the next time `ready` turns true for this account.
      if (ranForRef.current === userId) ranForRef.current = null;
    });
  }, [userId, ready]);
}
