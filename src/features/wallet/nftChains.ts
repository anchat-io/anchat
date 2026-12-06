/**
 * The wallet's NFT list, chain by chain.
 *
 * The list used to settle only when EVERY chain answered: a Free account's
 * Ethereum and Base reads are refused for its tier, so the hook never settled and
 * drew `cached ?? live` — a good Solana read was thrown away for a cache written
 * before the NFT arrived, and a received NFT never showed (Pixel). Here
 * each chain is its own fact:
 *
 *  - a chain whose read succeeded shows that read, and it is written down as the
 *    chain's cache (even empty);
 *  - a chain whose read failed (or whose relay budget is paused) shows its OWN
 *    cache, and its failure is its own (Retry on that chain alone);
 *  - a chain the account's tier does not open is LOCKED: it is not read, it is
 *    not an error, and it shows nothing (a cache that can never be refreshed is
 *    not shown);
 *  - while the tier is not known yet a paid chain WAITS: not read, nothing shown;
 *  - a chain's slot belongs to one address: a new address (another account, the
 *    account erased) starts the slot afresh, and an answer for the old address
 *    lands nothing.
 *
 * Pure — tested in tests/specs/wallet-nft-chains.test.ts. The hook is
 * `useCachedNFTs`; the section the chain screen draws is {@link nftSectionState}.
 */
import type { WalletNft } from "./rpc/walletRpc";

export type NftChain = "solana" | "ethereum" | "base";
export const NFT_CHAINS: readonly NftChain[] = ["solana", "ethereum", "base"];

/** The id `WalletNft.chain` carries and the chain screen filters on. */
export const NFT_CHAIN_SDK_ID: Record<NftChain, string | number> = {
  solana: "solana",
  ethereum: 1,
  base: 8453,
};

export function nftChainOfSdkId(id: string | number): NftChain | null {
  if (id === "solana") return "solana";
  if (id === 1 || id === "1") return "ethereum";
  if (id === 8453 || id === "8453") return "base";
  return null;
}

/**
 * A chain's NFT cache, keyed by the chain and the ADDRESS it was read for, as the
 * balance caches are (`@anchat:wallet-balance:v1:<chain>:<address>`), so the
 * account erase removes it through the same address index
 * (walletArtifacts.ts `clearAddressAndBalanceCaches`).
 */
export function nftCacheKey(chain: NftChain, address: string): string {
  const slot = chain === "solana" ? "sol" : chain === "ethereum" ? "evm" : "base";
  return `@anchat:wallet-nfts:v3:${slot}:${address}`;
}

/**
 * Emitted (payload: the {@link NftChain}) when a chain's activity read finds a
 * new confirmed INCOMING transfer: that chain's NFTs and the wallet's token
 * balances are read again (an ANCHAT transfer did
 * not show until a pull). Not `wallet:refresh`: the activity hooks listen to it,
 * and answering it here would loop through the activity read.
 */
export const WALLET_CHAIN_RECEIVED_EVENT = "wallet:chain-received";

/**
 * Emitted (no payload) at the app's foreground edge by the app-level live read
 * (nftLiveReread.ts): every mounted NFT list reads again as
 * at an edge — it joins a read in flight, and a chain its tier does not open
 * stays locked.
 */
export const WALLET_NFTS_EDGE_EVENT = "wallet:nfts-edge";

/**
 * Whether an activity read's NEW rows (rows the device did not hold) name a
 * confirmed incoming transfer worth a re-read of the chain's NFTs. A read with
 * nothing held before (`heldBefore` 0: the first read on this device) is not
 * news: the NFT read that runs beside it at mount already saw the same chain.
 */
export function activityShowsNewIncoming(
  heldBefore: number,
  fresh: readonly { direction: string; status: string }[],
): boolean {
  return heldBefore > 0 && fresh.some(i => i.direction === "in" && i.status === "confirmed");
}

export type NftReadOutcome =
  | { kind: "ok"; items: WalletNft[] }
  | { kind: "locked" }
  | { kind: "paused"; error: unknown }
  | { kind: "error"; error: unknown };

/**
 * absent: no address for the chain. waiting: the tier is not known yet (a paid
 * chain is not read). loading: a read is in flight. ok / locked / paused /
 * error: how the last read ended.
 */
export type NftChainPhase = "absent" | "waiting" | "loading" | "ok" | "locked" | "paused" | "error";

export interface NftChainSlot {
  address: string | null;
  phase: NftChainPhase;
  /** The last successful read for this address in this session, or null. */
  live: WalletNft[] | null;
  /** The chain's cache as read from the device for this address, or null (none yet / none). */
  cached: WalletNft[] | null;
  error: unknown;
}

export type NftChainsState = Record<NftChain, NftChainSlot>;

export type NftChainsAction =
  | { type: "address"; chain: NftChain; address: string | null }
  | { type: "cache"; chain: NftChain; address: string; items: WalletNft[] | null }
  | { type: "gate"; chain: NftChain; address: string; gate: "locked" | "waiting" }
  | { type: "start"; chain: NftChain; address: string }
  | { type: "settle"; chain: NftChain; address: string; outcome: NftReadOutcome };

function freshSlot(address: string | null): NftChainSlot {
  return {
    address,
    phase: address ? "loading" : "absent",
    live: null,
    cached: null,
    error: null,
  };
}

export function initialNftChainsState(): NftChainsState {
  return { solana: freshSlot(null), ethereum: freshSlot(null), base: freshSlot(null) };
}

export function nftChainsReducer(state: NftChainsState, action: NftChainsAction): NftChainsState {
  const slot = state[action.chain];
  if (action.type === "address") {
    if (slot.address === action.address) return state;
    return { ...state, [action.chain]: freshSlot(action.address) };
  }
  // Anything for another address than the slot's is late: it lands nothing.
  if (slot.address !== action.address) return state;
  let next: NftChainSlot;
  switch (action.type) {
    case "cache":
      next = { ...slot, cached: action.items };
      break;
    case "gate":
      next = { ...slot, phase: action.gate, error: null };
      break;
    case "start":
      next = { ...slot, phase: "loading", error: null };
      break;
    case "settle": {
      const o = action.outcome;
      if (o.kind === "ok") next = { ...slot, phase: "ok", live: o.items, error: null };
      else if (o.kind === "locked") next = { ...slot, phase: "locked", error: null };
      else next = { ...slot, phase: o.kind, error: o.error };
      break;
    }
  }
  return { ...state, [action.chain]: next };
}

export interface NftChainView {
  phase: NftChainPhase;
  /** Where `shown` comes from: this session's read, the device's cache, or nothing. */
  source: "live" | "cache" | "none";
  shown: WalletNft[];
  error: unknown;
}

export function nftChainView(slot: NftChainSlot): NftChainView {
  const view = (source: NftChainView["source"], shown: WalletNft[]): NftChainView => ({
    phase: slot.phase,
    source,
    shown,
    error: slot.phase === "error" || slot.phase === "paused" ? slot.error : null,
  });
  if (slot.phase === "absent" || slot.phase === "locked" || slot.phase === "waiting") {
    return view("none", []);
  }
  if (slot.live) return view("live", slot.live);
  if (slot.cached) return view("cache", slot.cached);
  return view("none", []);
}

export interface NftsView {
  /** Every chain's shown NFTs, Solana first. */
  nfts: WalletNft[];
  /** A chain is reading, or waiting for the tier. */
  loading: boolean;
  /** The chains whose last read failed or is paused, keyed by the sdk chain id. */
  chainErrors: Record<string, unknown>;
  chains: Record<NftChain, NftChainView>;
}

export function nftsView(state: NftChainsState): NftsView {
  const chains = {
    solana: nftChainView(state.solana),
    ethereum: nftChainView(state.ethereum),
    base: nftChainView(state.base),
  };
  const chainErrors: Record<string, unknown> = {};
  let loading = false;
  const nfts: WalletNft[] = [];
  for (const c of NFT_CHAINS) {
    const v = chains[c];
    nfts.push(...v.shown);
    if (v.phase === "loading" || v.phase === "waiting") loading = true;
    if (v.phase === "error" || v.phase === "paused") {
      chainErrors[String(NFT_CHAIN_SDK_ID[c])] = v.error;
    }
  }
  return { nfts, loading, chainErrors, chains };
}

/**
 * What the chain screen's NFT section draws. The section is drawn on every chain
 * that has NFTs (not Bitcoin) unless the chain is locked for the tier:
 *
 *  - list: some NFTs are visible (`hidden` of the chain's NFTs are not);
 *  - all-hidden: the chain holds NFTs and every one is hidden (spam or the
 *    person's choice) — never "No NFTs on this chain";
 *  - loading: nothing to show yet and a read is on its way;
 *  - failed: THIS chain's read failed with nothing to show (Retry), whatever the
 *    other chains hold;
 *  - empty: the chain's read succeeded and holds none.
 *
 * Manage is reachable whenever the chain holds an NFT, hidden or not.
 */
export type NftSectionState =
  | { kind: "none" }
  | { kind: "loading" }
  | { kind: "failed" }
  | { kind: "empty" }
  | { kind: "all-hidden"; hidden: number }
  | { kind: "list"; hidden: number };

export function nftSectionState(input: {
  phase: NftChainPhase;
  /** The chain's NFTs before the spam filter and the hidden preferences. */
  chainCount: number;
  /** The ones drawn. */
  visibleCount: number;
}): { state: NftSectionState; manage: boolean } {
  const { phase, chainCount, visibleCount } = input;
  const manage = chainCount > 0;
  const hidden = chainCount - visibleCount;
  if (visibleCount > 0) return { state: { kind: "list", hidden }, manage };
  if (chainCount > 0) return { state: { kind: "all-hidden", hidden }, manage };
  switch (phase) {
    case "locked":
    case "absent":
      return { state: { kind: "none" }, manage };
    case "loading":
    case "waiting":
      return { state: { kind: "loading" }, manage };
    case "error":
    case "paused":
      return { state: { kind: "failed" }, manage };
    case "ok":
      return { state: { kind: "empty" }, manage };
  }
}
