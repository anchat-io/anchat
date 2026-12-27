/**
 * useCachedNFTs — the wallet's NFT source, chain by chain.
 *
 * ROOT FIX: NFTs are PUBLIC on-chain data, so every chain is read by
 * its public address through the JWT-gated proxies — Solana via Helius
 * `getAssetsByOwner` (`fetchSolanaNftsByOwner`), Ethereum and Base via Alchemy
 * NFT v3 `getNFTsForOwner` (`fetchEvmNftsByOwner`) — and never needs an unlock.
 *
 * Each chain settles and is cached on its own (`nftChains.ts`): a successful
 * read is that chain's truth and its cache (even empty); a failed read shows the
 * chain's own cache; a chain the tier does not open is LOCKED — not read, not an
 * error. The list used to settle only when every chain succeeded, so a Free
 * account (Ethereum and Base refused TIER_GATE) never settled and drew a stale
 * cache over a good Solana read: a received NFT never showed (Pixel).
 *
 * A chain's slot and cache belong to its address: another account starts afresh,
 * and the account erase removes the caches (walletArtifacts.ts).
 *
 * Read again: on `wallet:refresh` (every chain), on `wallet:chain-received` (one
 * chain: its activity read found a new confirmed incoming transfer), and on
 * `refetch` (the Retry of one chain, or all) — each a CHANGE, read after any read
 * in flight — and on `rereadOnEdge` (a screen's focus or foreground edge, F18b),
 * which joins a read in flight; the app's own foreground edge reaches every
 * mounted list the same way (`wallet:nfts-edge`), so a list on
 * a screen not in front is not left with what it read before the background.
 * A mounted list is counted (`nftListMounted`): while one is, the app-level live
 * read leaves `wallet:chain-received` to it (nftLiveReread.ts).
 */
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { DeviceEventEmitter } from "react-native";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { useAccount } from "@rootwallet-io/root/react";
import {
  fetchEvmNftsByOwner,
  WalletChainLockedError,
  type NftRead,
  type WalletNft,
} from "@/features/wallet/rpc/walletRpc";
import { WalletRelayPausedError } from "@/features/wallet/relayPause";
import { walletChainOpen } from "@/features/wallet/chainLock";
import { logger } from "@/infrastructure/logger";
import {
  initialNftChainsState,
  NFT_CHAINS,
  nftCacheKey,
  nftChainOfSdkId,
  nftChainsReducer,
  nftsView,
  WALLET_CHAIN_RECEIVED_EVENT,
  WALLET_NFTS_EDGE_EVENT,
  type NftChain,
  type NftChainsAction,
  type NftChainView,
  type NftReadOutcome,
} from "@/features/wallet/nftChains";
import { logNftChainRead, logNftChainShown } from "@/features/wallet/nftDiagnostics";
import {
  joinWalletRead,
  walletReadKey,
  type WalletReadMode,
} from "@/features/wallet/walletReadFlight";
import { readSolanaNfts } from "@/features/wallet/nftHoldingsWatch";
import { nftListMounted } from "@/features/wallet/nftLiveReread";
import { useWalletChainLockView } from "./useWalletChainLockView";

/** How a read's failure is held: the tier's refusal is the locked state, a paused budget is a pause. */
export function nftReadOutcomeOf(err: unknown): NftReadOutcome {
  if (err instanceof WalletChainLockedError) return { kind: "locked" };
  if (err instanceof WalletRelayPausedError) return { kind: "paused", error: err };
  return { kind: "error", error: err };
}

/**
 * One read per chain and address in flight: a read already asked is joined (F18b).
 * Solana's is the one read that also notes the sign-in wallet's NFT set when it
 * settles (`readSolanaNfts`).
 */
function readChain(chain: NftChain, address: string, mode: WalletReadMode): Promise<NftRead> {
  if (chain === "solana") return readSolanaNfts(address, mode);
  return joinWalletRead(
    walletReadKey("nfts", chain, address),
    () => fetchEvmNftsByOwner(address, chain),
    mode,
  );
}

/** A chain's cache: the list, null when there is none, and a corrupt one removed and said. */
async function loadNftCache(chain: NftChain, address: string): Promise<WalletNft[] | null> {
  const key = nftCacheKey(chain, address);
  const raw = await phoneStorage.getItem(key);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed as WalletNft[];
  } catch {
    // fall through: not a list
  }
  logger.warn("wallet.nfts_cache_corrupt", { chain });
  await phoneStorage.removeItem(key);
  return null;
}

type Ticks = Record<NftChain, number>;

export function useCachedNFTs(): {
  nfts: WalletNft[];
  loading: boolean;
  /** Per-chain fetch error keyed by sdk chain id ("solana" | 1 | 8453); a locked chain is none. */
  chainErrors: Record<string, unknown>;
  /** Each chain's phase and where its shown list comes from. */
  chains: Record<NftChain, NftChainView>;
  /** Read one chain again (its Retry), or every chain: a change, read after any read in flight. */
  refetch: (chain?: NftChain) => void;
  /** A focus or foreground edge (F18b): joins a read in flight. */
  rereadOnEdge: (chain?: NftChain) => void;
} {
  const { activeAccount } = useAccount();
  const solAddress = activeAccount?.addresses?.solana || null;
  const evmAddress = activeAccount?.addresses?.evm || null;
  const lockView = useWalletChainLockView();
  // Open, or "waiting" while the tier is not known (nothing drawn locked, nothing read).
  const evmGate: "open" | "locked" | "waiting" = !lockView.tierKnown
    ? "waiting"
    : walletChainOpen("ethereum", lockView)
      ? "open"
      : "locked";

  const [state, dispatch] = useReducer(nftChainsReducer, undefined, initialNftChainsState);
  const [ticks, setTicks] = useState<Ticks>({ solana: 0, ethereum: 0, base: 0 });
  // How each chain's next read asks (walletReadFlight.ts): a change since the last
  // read makes it "fresh"; only edges since leave it "join". Taken by the read.
  const freshRef = useRef<Record<NftChain, boolean>>({
    solana: false,
    ethereum: false,
    base: false,
  });
  const takeMode = useCallback((chain: NftChain): WalletReadMode => {
    const fresh = freshRef.current[chain];
    freshRef.current[chain] = false;
    return fresh ? "fresh" : "join";
  }, []);
  // `chain` is checked: a caller may hand `refetch` straight to an onPress, which
  // passes its press event (the avatar picker's Retry) — that is "every chain".
  const bumpAs = useCallback((chain: unknown, mode: WalletReadMode) => {
    const one = (NFT_CHAINS as readonly unknown[]).includes(chain) ? (chain as NftChain) : null;
    if (mode === "fresh") {
      for (const c of one ? [one] : NFT_CHAINS) freshRef.current[c] = true;
    }
    setTicks(t =>
      one
        ? { ...t, [one]: t[one] + 1 }
        : { solana: t.solana + 1, ethereum: t.ethereum + 1, base: t.base + 1 },
    );
  }, []);
  const bump = useCallback((chain?: unknown) => bumpAs(chain, "fresh"), [bumpAs]);
  const rereadOnEdge = useCallback((chain?: unknown) => bumpAs(chain, "join"), [bumpAs]);

  useEffect(() => {
    // PendingTxWatcher's confirmation and the wallet's own refreshes: every chain.
    const all = DeviceEventEmitter.addListener("wallet:refresh", () => bump());
    // A chain's activity read saw a new confirmed incoming transfer: that chain.
    const one = DeviceEventEmitter.addListener(WALLET_CHAIN_RECEIVED_EVENT, (chain: unknown) => {
      const c =
        typeof chain === "string" || typeof chain === "number"
          ? (NFT_CHAINS as readonly unknown[]).includes(chain)
            ? (chain as NftChain)
            : nftChainOfSdkId(chain)
          : null;
      if (c) bump(c);
    });
    // The app came to the front (useNftLiveReread): an edge, every chain.
    const edge = DeviceEventEmitter.addListener(WALLET_NFTS_EDGE_EVENT, () => rereadOnEdge());
    const unmount = nftListMounted();
    return () => {
      all.remove();
      one.remove();
      edge.remove();
      unmount();
    };
  }, [bump, rereadOnEdge]);

  const addresses: Record<NftChain, string | null> = {
    solana: solAddress,
    ethereum: evmAddress,
    base: evmAddress,
  };
  const gates: Record<NftChain, "open" | "locked" | "waiting"> = {
    solana: "open",
    ethereum: evmGate,
    base: evmGate,
  };

  useNftChainRead("solana", addresses.solana, gates.solana, ticks.solana, takeMode, dispatch);
  useNftChainRead(
    "ethereum",
    addresses.ethereum,
    gates.ethereum,
    ticks.ethereum,
    takeMode,
    dispatch,
  );
  useNftChainRead("base", addresses.base, gates.base, ticks.base, takeMode, dispatch);

  const view = useMemo(() => nftsView(state), [state]);

  // Diagnostics: what each chain draws, said when it changes.
  const shownSig = useRef<Record<string, string>>({});
  useEffect(() => {
    for (const c of NFT_CHAINS) {
      const v = view.chains[c];
      const slot = state[c];
      const sizes = { live: slot.live?.length ?? null, cached: slot.cached?.length ?? null };
      const sig = `${v.phase}|${v.source}|${v.shown.length}|${sizes.live}|${sizes.cached}`;
      if (shownSig.current[c] === sig) continue;
      shownSig.current[c] = sig;
      logNftChainShown(c, v, sizes);
    }
  }, [view, state]);

  return {
    nfts: view.nfts,
    loading: view.loading,
    chainErrors: view.chainErrors,
    chains: view.chains,
    refetch: bump,
    rereadOnEdge,
  };
}

/**
 * One chain: its slot follows its address (a new address starts it afresh), its
 * cache is read for that address, and it is read whenever it is open and its
 * address, gate or tick changes. A locked or waiting chain is not read.
 */
function useNftChainRead(
  chain: NftChain,
  address: string | null,
  gate: "open" | "locked" | "waiting",
  tick: number,
  takeMode: (chain: NftChain) => WalletReadMode,
  dispatch: (a: NftChainsAction) => void,
): void {
  // The address first: every later action names it, so an answer for an old one lands nothing.
  useEffect(() => {
    dispatch({ type: "address", chain, address });
    if (!address) return;
    let alive = true;
    loadNftCache(chain, address)
      .then(items => {
        if (alive) dispatch({ type: "cache", chain, address, items });
      })
      .catch((err: unknown) => {
        logger.warn("wallet.nfts_cache_unreadable", { chain, error: String(err) });
      });
    return () => {
      alive = false;
    };
  }, [chain, address, dispatch]);

  useEffect(() => {
    if (!address) return;
    if (gate !== "open") {
      dispatch({ type: "gate", chain, address, gate });
      if (gate === "locked") logNftChainRead(chain, { kind: "locked" }, null);
      return;
    }
    let alive = true;
    dispatch({ type: "start", chain, address });
    readChain(chain, address, takeMode(chain)).then(
      read => {
        logNftChainRead(chain, { kind: "ok", items: read.nfts }, read);
        if (!alive) return;
        dispatch({ type: "settle", chain, address, outcome: { kind: "ok", items: read.nfts } });
        // The chain's truth, written down as its cache (even empty).
        phoneStorage
          .setItem(nftCacheKey(chain, address), JSON.stringify(read.nfts))
          .catch((err: unknown) => {
            logger.warn("wallet.nfts_cache_unwritten", { chain, error: String(err) });
          },
        );
      },
      (err: unknown) => {
        const outcome = nftReadOutcomeOf(err);
        logNftChainRead(chain, outcome, null);
        if (alive) dispatch({ type: "settle", chain, address, outcome });
      },
    );
    return () => {
      alive = false;
    };
  }, [chain, address, gate, tick, takeMode, dispatch]);
}
