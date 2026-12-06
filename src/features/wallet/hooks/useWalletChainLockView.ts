/**
 * The signed-in account's wallet chain lock view: its tier, whether
 * the tier is known yet, and the tier the server refused a wallet read for
 * (`wallet:chain-locked`). The rule over it is `walletChainOpen` (chainLock.ts).
 *
 * One reader for every place that decides whether a paid chain is read: the
 * Wallet screen (rows, balances) and the NFT list (`useCachedNFTs`), so the two
 * cannot disagree about a chain. Each instance hears the refusals from its own
 * mount on; a read that is refused before that is refused again, and the reader
 * takes the refusal itself as the locked state (`WalletChainLockedError`).
 */
import { useEffect, useRef, useState } from "react";
import { DeviceEventEmitter } from "react-native";
import { useAuthUser } from "@/shared/hooks";
import { useSubscription, type Tier } from "@/features/subscription";
import { WALLET_CHAIN_LOCKED_EVENT } from "../rpc/walletRpc";
import type { ChainLockView } from "../chainLock";

export function useWalletChainLockView(): ChainLockView {
  const { userId } = useAuthUser();
  const { tier, tierKnown } = useSubscription(userId || undefined);
  // `serverRefusedTier` is the server's own word: rpc-evm answered TIER_GATE while
  // this phone's rows said otherwise; the chain stays locked until the tier changes.
  const [serverRefusedTier, setServerRefusedTier] = useState<Tier | null>(null);
  const tierRef = useRef(tier);
  tierRef.current = tier;
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(WALLET_CHAIN_LOCKED_EVENT, () => {
      setServerRefusedTier(tierRef.current);
    });
    return () => sub.remove();
  }, []);
  return { tier, tierKnown, serverRefusedTier };
}
