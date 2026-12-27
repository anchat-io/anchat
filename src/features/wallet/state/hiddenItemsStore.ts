/**
 * Per-item visibility preferences for tokens + NFTs.
 *
 * Each item has one of three states:
 *   • explicit "shown"  — user overrode auto-hide
 *   • explicit "hidden" — user manually hid it
 *   • no preference     — fall back to spam auto-detection
 *
 * Persisted in the phone store so preferences survive app restarts.
 */

import { useSyncExternalStore, useCallback } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import type { WalletChain } from "@/features/subscription/gates";

const STORAGE_KEY = "@anchat:wallet-item-visibility-v1";

type Pref = "shown" | "hidden";

interface State {
  tokens: Record<string, Pref>;
  nfts: Record<string, Pref>;
  /**
   * A whole chain hidden from the wallet: the same two preferences as
   * a token, keyed by the chain. Only the paid chains are ever written (Solana has
   * no switch).
   */
  chains: Partial<Record<WalletChain, Pref>>;
}

let state: State = { tokens: {}, nfts: {}, chains: {} };
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach(l => l());
}
function persist() {
  phoneStorage.setItem(STORAGE_KEY, JSON.stringify(state)).catch(() => {});
}

phoneStorage
  .getItem(STORAGE_KEY)
  .then(raw => {
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as State;
      if (parsed && typeof parsed === "object") {
        state = {
          tokens: parsed.tokens || {},
          nfts: parsed.nfts || {},
          chains: parsed.chains || {},
        };
        emit();
      }
    } catch {}
  })
  .catch(() => {});

/** Build a stable key for a token across chains. */
export function tokenKey(t: {
  chain?: string;
  contractAddress?: string;
  symbol: string;
  isNative: boolean;
}): string {
  const chain = t.chain ?? "sol";
  if (t.isNative) return `native:${chain}:${t.symbol}`;
  return `${chain}:${(t.contractAddress || t.symbol).toLowerCase()}`;
}

/** Build a stable key for an NFT. */
export function nftKey(n: {
  chain: string | number;
  contractAddress: string;
  tokenId: string;
}): string {
  return `${n.chain}:${n.contractAddress.toLowerCase()}:${n.tokenId}`;
}

const hiddenItemsStore = {
  getState: () => state,
  getTokenPref: (key: string): Pref | undefined => state.tokens[key],
  getNftPref: (key: string): Pref | undefined => state.nfts[key],
  setTokenPref: (key: string, pref: Pref | null) => {
    const next = { ...state.tokens };
    if (pref === null) delete next[key];
    else next[key] = pref;
    state = { ...state, tokens: next };
    persist();
    emit();
  },
  setNftPref: (key: string, pref: Pref | null) => {
    const next = { ...state.nfts };
    if (pref === null) delete next[key];
    else next[key] = pref;
    state = { ...state, nfts: next };
    persist();
    emit();
  },
  getChainPref: (chain: WalletChain): Pref | undefined => state.chains[chain],
  setChainPref: (chain: WalletChain, pref: Pref | null) => {
    const next = { ...state.chains };
    if (pref === null) delete next[chain];
    else next[chain] = pref;
    state = { ...state, chains: next };
    persist();
    emit();
  },
  subscribe: (cb: () => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
};

export function useVisibilityPrefs() {
  return useSyncExternalStore(
    hiddenItemsStore.subscribe,
    hiddenItemsStore.getState,
    hiddenItemsStore.getState,
  );
}

/**
 * The visibility rule itself: an explicit user preference always wins, and
 * absent one the auto spam detection decides.
 *
 * Pure and pref-in, so a caller holding a REACTIVE prefs snapshot can apply the
 * same rule without going through `getState()` — which is why the rule had been
 * hand-copied into every list that renders tokens, and why those lists had
 * quietly drifted apart (the chain page filters NFTs by preference and tokens
 * not at all). One rule, every caller.
 */
export function isVisibleWithPref(pref: Pref | undefined, autoHidden: boolean): boolean {
  if (pref === "hidden") return false;
  if (pref === "shown") return true;
  return !autoHidden;
}

/** Hook form for reactive recalculation. */
export function useItemVisibility(
  key: string,
  kind: "token" | "nft",
  autoHidden: boolean,
): {
  visible: boolean;
  pref: Pref | undefined;
  toggle: () => void;
} {
  const prefs = useVisibilityPrefs();
  const pref = kind === "token" ? prefs.tokens[key] : prefs.nfts[key];
  const visible = isVisibleWithPref(pref, autoHidden);
  const toggle = useCallback(() => {
    // Next state after toggling visibility. Writes the explicit opposite choice.
    const next: Pref = visible ? "hidden" : "shown";
    if (kind === "token") hiddenItemsStore.setTokenPref(key, next);
    else hiddenItemsStore.setNftPref(key, next);
  }, [key, kind, visible]);
  return { visible, pref, toggle };
}

/** A chain's visibility switch: on = shown. Writes the explicit opposite choice. */
export function useChainVisibility(chain: WalletChain): { visible: boolean; toggle: () => void } {
  const prefs = useVisibilityPrefs();
  const visible = prefs.chains[chain] !== "hidden";
  const toggle = useCallback(() => {
    hiddenItemsStore.setChainPref(chain, visible ? "hidden" : "shown");
  }, [chain, visible]);
  return { visible, toggle };
}
