/**
 * The wallet's background warm: fill the balance cache the Wallet
 * screen renders from, before the person opens it.
 *
 * The screen's first frame is whatever `useMultiChainBalance` rehydrates from
 * the per-chain balance cache (`wallet-balance:v1:<chain>:<address>`), and its
 * own fetch then replaces it. This pass runs that same fetch and writes that
 * same cache, with the same price-preserving merge, so the rehydrate finds the
 * current balances instead of last session's. It writes to no other place.
 *
 * What it asks, in order: which chains the account's tier unlocks (Solana is
 * every account's, Ethereum/Base/Bitcoin are Premium and VIP; a
 * locked chain is a row that fetches nothing, so neither does this; the tier is
 * read from the local rows), then which addresses (the ones
 * the screen itself latched at its last open, `wallet-addresses:v1:<rootId>`;
 * none yet means the screen has never opened and there is nothing it would have
 * rehydrated), then every chain in parallel. A chain that fails is logged by
 * name and the others are kept.
 *
 * Bitcoin is NOT warmed (seen on a Seeker): its balance is a full ledger
 * rescan through the wallet SDK, ~45 rpc-btc-http round trips each answered and
 * folded on the JS thread, ~21 s. Run by every foreground, it sat in the
 * foreground burst — first paint, sync, the archive reopen — and every read and
 * lane turn of that burst, scheduled on the same thread, ran 3-6x slower (window
 * reads 600-980 ms for ~150, the reopen waiting 10 s for the write lane). The
 * scan holds no lane turn itself (the SDK's ledger lives in the phone store,
 * `PrefixedWalletStorage`); it holds the thread the lane is driven from. Bitcoin
 * is the wallet screen's: it scans when the wallet is opened (`fetchBtcBalance`,
 * at most once per `BTC_SCAN_INTERVAL_MS`), and until then the screen shows the
 * cached balance. Solana and EVM stay: one request each.
 *
 * Deps are injected so the orchestration is run by a spec without the wallet
 * SDK; the hook (`providers/useBackgroundWarm`) wires the real ones.
 */

import { createWarmGate } from "@/shared/warm/warmGate";
import { canUseWalletChain } from "@/features/subscription/gates";
import type { Tier } from "@/features/subscription/types";
import type { TokenBalance, CachedChain } from "../hooks/useWalletBalance";

/**
 * How old a completed wallet warm may be before a foreground warms it again: two
 * minutes. It is the coarsest freshness the wallet already holds itself to — the
 * Bitcoin ledger scan runs at most once per `BTC_SCAN_INTERVAL_MS` (2 min) because
 * it is the dearest read — and it is ~3x the price proxy's own 45 s cache, so a
 * pass inside the window would read the same cached prices. The screen's
 * on-focus refresh (5 s throttle) stays what keeps an OPEN wallet current; this
 * window only decides whether returning to the app is worth a background pass.
 */
export const WALLET_WARM_STALE_MS = 2 * 60 * 1000;

export const walletWarmGate = createWarmGate({ staleMs: WALLET_WARM_STALE_MS, now: Date.now });

/** The warm gate's key for an account's wallet. */
export const walletWarmKey = (userId: string): string => `wallet:${userId}`;

/** The screen's own key for the addresses it latched, by wallet root: one owner, read by the screen and the warm. */
export function walletAddressesCacheKey(rootId: string): string {
  return `@anchat:wallet-addresses:v1:${rootId}`;
}

export interface WalletWarmAddresses {
  sol: string | null;
  evm: string | null;
  btc: string | null;
}

export interface WalletWarmDeps {
  /** The account's tier, from the local rows: it decides which chains are warmed. */
  tier: () => Promise<Tier>;
  /** The addresses the screen last latched, or null when it never ran. */
  cachedAddresses: () => Promise<WalletWarmAddresses | null>;
  fetchSol: (address: string) => Promise<TokenBalance[]>;
  fetchEvm: (address: string, chainId: number) => Promise<TokenBalance[]>;
  loadCache: (chain: CachedChain, address: string) => Promise<TokenBalance[] | null>;
  saveCache: (chain: CachedChain, address: string, tokens: TokenBalance[]) => Promise<void>;
  merge: (fresh: TokenBalance[], prev: TokenBalance[] | null) => TokenBalance[];
  equal: (a: TokenBalance[], b: TokenBalance[]) => boolean;
  log: {
    info: (event: string, fields: Record<string, unknown>) => void;
    warn: (event: string, fields: Record<string, unknown>) => void;
  };
}

/** What a pass ended as. `skipped` is a decision, `warmed` a result: they are not one value. */
export type WalletWarmOutcome =
  | { kind: "skipped"; reason: "no_cached_addresses" }
  | { kind: "warmed"; chains: CachedChain[]; failed: CachedChain[] };

export async function warmWallet(deps: WalletWarmDeps): Promise<WalletWarmOutcome> {
  const startedAt = Date.now();
  const tier = await deps.tier();
  const addresses = await deps.cachedAddresses();
  if (!addresses || (!addresses.sol && !addresses.evm && !addresses.btc)) {
    deps.log.info("wallet.warm_skipped", { reason: "no_cached_addresses" });
    return { kind: "skipped", reason: "no_cached_addresses" };
  }

  const chains: CachedChain[] = [];
  const failed: CachedChain[] = [];

  // One chain: fetch, merge over what the cache holds, write only a change. The
  // same three steps the screen's fetch takes, so a warm result and a screen
  // result are the same bytes.
  const warmChain = async (
    chain: CachedChain,
    address: string,
    fetchTokens: () => Promise<TokenBalance[]>,
  ): Promise<void> => {
    try {
      const fresh = (await fetchTokens()).map(t => ({ ...t, chain }));
      const prev = await deps.loadCache(chain, address);
      const merged = deps.merge(fresh, prev);
      if (!prev || !deps.equal(prev, merged)) await deps.saveCache(chain, address, merged);
      chains.push(chain);
    } catch (err) {
      // The server holds the account to Free while the local rows say otherwise:
      // the locked state, not a failed warm.
      if (err instanceof Error && err.name === "WalletChainLockedError") {
        deps.log.info("wallet.warm_chains_locked", { chains: [chain], tier });
        return;
      }
      failed.push(chain);
      deps.log.warn("wallet.warm_chain_failed", {
        chain,
        error: err instanceof Error ? err.name : typeof err,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const tasks: Promise<void>[] = [];
  if (addresses.sol) {
    const sol = addresses.sol;
    tasks.push(warmChain("sol", sol, () => deps.fetchSol(sol)));
  }
  const locked: CachedChain[] = [];
  if (addresses.evm) {
    const evm = addresses.evm;
    if (canUseWalletChain(tier, "ethereum")) {
      tasks.push(warmChain("evm", evm, () => deps.fetchEvm(evm, 1)));
    } else locked.push("evm");
    if (canUseWalletChain(tier, "base")) {
      tasks.push(warmChain("base", evm, () => deps.fetchEvm(evm, 8453)));
    } else locked.push("base");
  }
  if (addresses.btc && !canUseWalletChain(tier, "bitcoin")) locked.push("btc");
  // A chain the tier does not unlock is left alone, and said so: not a failure.
  if (locked.length > 0) deps.log.info("wallet.warm_chains_locked", { chains: locked, tier });
  // MUTATION: Bitcoin warmed again — its ~21 s rescan back in the foreground burst.
  if (addresses.btc && canUseWalletChain(tier, "bitcoin")) {
    deps.log.info("wallet.warm_btc_skipped", { reason: "left_to_wallet_screen" });
  }
  await Promise.all(tasks);

  deps.log.info("wallet.warmed", { ms: Date.now() - startedAt, chains, failed });
  // A pass in which every chain it tried failed warmed nothing: it is not "warm".
  // (A pass that tried none, every address being a locked chain's, failed nothing.)
  if (chains.length === 0 && failed.length > 0) {
    throw new Error(`wallet warm: every chain failed (${failed.join(", ")})`);
  }
  return { kind: "warmed", chains, failed };
}
