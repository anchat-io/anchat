/**
 * Wallet selection store
 *
 * Simple module-level state that holds the currently-selected chain/token/NFT
 * while the user drills down into detail screens. Pages read from this store
 * via `useWalletSelection()`, so we don't need to stringify entities into URL params.
 */

import { useSyncExternalStore } from "react";
import type { TokenBalance } from "../hooks/useWalletBalance";

type ChainKey = "sol" | "evm" | "base" | "btc";

export interface SelectedNft {
  name?: string;
  description?: string;
  imageUri?: string;
  contractAddress: string;
  tokenId: string;
  collectionName?: string;
  /** The collection as the chain names it; see `WalletNft.collectionAddress`. */
  collectionAddress?: string | null;
  standard?: string;
  chain: string | number;
  attributes?: Array<{ trait_type: string; value: string | number }>;
}

interface WalletSelection {
  chain: ChainKey | null;
  token: TokenBalance | null;
  nft: SelectedNft | null;
}

let state: WalletSelection = { chain: null, token: null, nft: null };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach(l => l());
}

export const walletSelectionStore = {
  getState: (): WalletSelection => state,
  setChain: (chain: ChainKey | null) => {
    state = { ...state, chain };
    emit();
  },
  setToken: (token: TokenBalance | null) => {
    state = { ...state, token };
    emit();
  },
  setNft: (nft: SelectedNft | null) => {
    state = { ...state, nft };
    emit();
  },
  clear: () => {
    state = { chain: null, token: null, nft: null };
    emit();
  },
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};

export function useWalletSelection(): WalletSelection {
  return useSyncExternalStore(
    walletSelectionStore.subscribe,
    walletSelectionStore.getState,
    walletSelectionStore.getState,
  );
}
