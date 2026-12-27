/**
 * useWalletBalance Hook
 * Fetches native + token balances for the connected wallet.
 * - EVM: native via wagmi useBalance, ERC-20 via useReadContracts multicall
 * - Solana: native via Helius getBalance, SPL tokens via Helius DAS getAssetsByOwner
 */

import { useState, useCallback, useEffect, useMemo, useRef } from "react";
import { DeviceEventEmitter } from "react-native";
import type { Wallet } from "@rootwallet-io/root";
import { logger } from "@/infrastructure/logger";
import { useAccount, useWallet, useWalletContext } from "@rootwallet-io/root/react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import { proxyFetchImage } from "@/shared/proxyClient";
// Blockchain RPC (Helius Solana + Alchemy EVM) routes through the JWT-gated
// rpc-solana/rpc-evm serverless proxy (paid keys in namespace secrets, never in the
// bundle) via these helpers, token and Bitcoin prices included (no
// third-party price API is called from the device). Token-icon images still go
// through proxyFetchImage; Bitcoin goes through rpc-btc-http.
import {
  solanaRpc,
  evmRpc,
  evmChainName,
  WalletChainLockedError,
  lockedFromRawTierGate,
  fetchEvmTokensByOwner,
  fetchSolanaTokenPrices,
  fetchBtcPrice,
  fetchEvmTokenPrices,
} from "@/features/wallet/rpc/walletRpc";
import { isSpamToken } from "@/features/wallet/utils/spamFilter";
import {
  isVisibleWithPref,
  tokenKey,
  useVisibilityPrefs,
} from "@/features/wallet/state/hiddenItemsStore";
import { evmTokenBalance } from "../evmTokenBalance";
import { formatTokenAmount } from "../sendAmount";
import { chainHidden, walletChainOfBalance } from "../chainLock";
import {
  clearChainFailures,
  clearFailure,
  failureOf,
  recordFailure,
  recordPaused,
  shouldAsk,
  useChainFailureVersion,
  type BalanceChain,
  type BalanceFailureKind,
} from "../chainBalanceState";
import {
  relayPausedUntil,
  useRelayPauseVersion,
  WalletRelayPausedError,
  type RelayProvider,
} from "../relayPause";

/** The upstream key each chain's balance read is relayed under (oh.RelayProvider). */
const RELAY_OF: Record<BalanceChain, RelayProvider> = {
  sol: "helius",
  evm: "alchemy",
  base: "alchemy",
  btc: "esplora",
};
import { splTokenFromAccount, splTokenFromAsset, type HeliusAsset } from "../splTokenBalance";
import { logFungibleNftCandidates } from "../nftDiagnostics";
import { WALLET_CHAIN_RECEIVED_EVENT } from "../nftChains";
import { absentAddresses, BalanceFetchGate } from "../balanceFetchGate";
import { joinWalletRead, walletReadKey, type WalletReadMode } from "../walletReadFlight";
import { createBtcLedgerScanner, type BtcLedgerScanner } from "../btcLedgerScan";

// ─── Per-chain balance cache (phone store) ─────────────────────────
// Lets the user see last-known balances + prices instantly on app open,
// before the network fetch finishes — same pattern as Phantom/MetaMask.
const BALANCE_CACHE_PREFIX = "@anchat:wallet-balance:v1:";
export type CachedChain = "sol" | "evm" | "base" | "btc";

/**
 * What the balance cache holds for a chain and address: rows, nothing,
 * an entry that is not a list of token rows, or a storage that could not be read.
 * Four facts; a screen shows rows for the first only, and the log tells the other
 * three apart (they used to be one `null`).
 */
export type BalanceCacheRead =
  | { kind: "rows"; rows: TokenBalance[] }
  | { kind: "absent" }
  | { kind: "corrupt" }
  | { kind: "unreadable" };

const isStringOrNull = (v: unknown): boolean => v === null || typeof v === "string";
const isNumberOrNull = (v: unknown): boolean => v === null || typeof v === "number";
const isOptional = (v: unknown, check: (v: unknown) => boolean): boolean =>
  v === undefined || check(v);
const CACHED_TOKEN_CHAINS: ReadonlySet<unknown> = new Set(["sol", "evm", "btc", "base"]);

/** A parsed cache entry is a list of token rows as `saveBalanceCache` writes them. */
export function isCachedTokenRows(value: unknown): value is TokenBalance[] {
  if (!Array.isArray(value)) return false;
  return value.every(row => {
    if (typeof row !== "object" || row === null) return false;
    const t = row as Record<string, unknown>;
    return (
      typeof t.symbol === "string" &&
      typeof t.name === "string" &&
      isStringOrNull(t.balance) &&
      typeof t.balanceRaw === "string" &&
      isNumberOrNull(t.usdValue) &&
      isOptional(t.priceUsd, isNumberOrNull) &&
      isOptional(t.priceChange24h, isNumberOrNull) &&
      isStringOrNull(t.iconUrl) &&
      typeof t.isNative === "boolean" &&
      typeof t.verified === "boolean" &&
      isOptional(t.contractAddress, v => typeof v === "string") &&
      isNumberOrNull(t.decimals) &&
      isOptional(t.chain, v => CACHED_TOKEN_CHAINS.has(v))
    );
  });
}

export async function readBalanceCache(
  chain: CachedChain,
  address: string,
): Promise<BalanceCacheRead> {
  const key = `${BALANCE_CACHE_PREFIX}${chain}:${address}`;
  let raw: string | null;
  try {
    raw = await phoneStorage.getItem(key);
  } catch (err) {
    logger.warn("wallet.balance_cache_unreadable", {
      chain,
      error: err instanceof Error ? err.name : typeof err,
    });
    return { kind: "unreadable" };
  }
  if (raw === null) return { kind: "absent" };
  let parsed: unknown;
  let parses = true;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parses = false;
  }
  if (parses && isCachedTokenRows(parsed)) return { kind: "rows", rows: parsed };
  // The chain and whether it was JSON at all; never the content (balances, addresses).
  // Not removed: a fetch may have saved good rows since this read, and a remove
  // would delete them. The hook OVERWRITES it instead — the next fetch of the chain
  // saves its rows even when they equal what is on screen (`cacheOwed`).
  logger.warn("wallet.balance_cache_corrupt", { chain, json: parses });
  return { kind: "corrupt" };
}

/**
 * The cached rows to show, or null when there are none to show: absent, corrupt
 * and unreadable alike on screen (readBalanceCache has logged which it was).
 */
export async function loadBalanceCache(
  chain: CachedChain,
  address: string,
): Promise<TokenBalance[] | null> {
  const read = await readBalanceCache(chain, address);
  return read.kind === "rows" ? read.rows : null;
}

export async function saveBalanceCache(
  chain: CachedChain,
  address: string,
  tokens: TokenBalance[],
): Promise<void> {
  try {
    await phoneStorage.setItem(
      `${BALANCE_CACHE_PREFIX}${chain}:${address}`,
      JSON.stringify(tokens),
    );
  } catch {
    /* best-effort */
  }
}

/** Merge a fresh fetch result against the previous state, preserving the
 *  last-known price when the fresh response failed to get one. This avoids
 *  flicker / "lost price" when a price API (Jupiter, DexScreener) is
 *  rate-limited or down on a particular refresh. The new balance always wins. */
export function mergePreservingPrice(
  fresh: TokenBalance[],
  prev: TokenBalance[] | null,
): TokenBalance[] {
  if (!prev || prev.length === 0) return fresh;
  return fresh.map(n => {
    const key = n.contractAddress?.toLowerCase() || n.symbol;
    const old = prev.find(o => (o.contractAddress?.toLowerCase() || o.symbol) === key);
    if (!old) return n;
    const priceUsd = n.priceUsd ?? old.priceUsd ?? null;
    const priceChange24h = n.priceChange24h ?? old.priceChange24h ?? null;
    const numericBalance = n.balance == null ? NaN : Number(n.balance);
    const usdValue =
      n.usdValue ?? (priceUsd != null && !isNaN(numericBalance) ? numericBalance * priceUsd : null);
    return { ...n, priceUsd, priceChange24h, usdValue };
  });
}

// Render-affecting equality: the SDK's activeAccount.addresses arrives in stages
// (sol, then evm, then btc), and a periodic re-render re-triggers the fetch — so
// fetchAll fires in bursts. Each fetch built a NEW token array (mergePreservingPrice),
// so setState always changed the ref → FlatList re-rendered → the wallet flickered
// even when nothing changed. This compares the render-relevant fields so an
// idempotent re-fetch returns the SAME array ref and React skips the re-render.
export function tokensEqual(a: TokenBalance[], b: TokenBalance[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.symbol !== y.symbol ||
      x.name !== y.name ||
      x.balance !== y.balance ||
      x.balanceRaw !== y.balanceRaw ||
      x.usdValue !== y.usdValue ||
      x.priceUsd !== y.priceUsd ||
      x.priceChange24h !== y.priceChange24h ||
      x.iconUrl !== y.iconUrl ||
      x.contractAddress !== y.contractAddress ||
      x.chain !== y.chain
    ) {
      return false;
    }
  }
  return true;
}

// BTC icon
const BTC_ICON =
  "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/bitcoin/info/logo.png";

const LAMPORTS_PER_SOL = 1_000_000_000;

// Native token icons
const ETH_ICON =
  "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/info/logo.png";
const SOL_ICON =
  "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/solana/info/logo.png";

export interface TokenBalance {
  symbol: string;
  name: string;
  /**
   * The balance as the screens show it, or null when it cannot be stated: an
   * EVM token whose decimals the network did not give. The raw
   * integer is still known then (`balanceRaw`); what it stands for is not.
   */
  balance: string | null;
  balanceRaw: string;
  /** USD value of this token holding, or null if price unavailable */
  usdValue: number | null;
  /** Per-unit USD price, or null if price unavailable. Independent of balance. */
  priceUsd?: number | null;
  /** 24h price change as percentage (+2.3 = +2.3%). Null if unavailable. */
  priceChange24h?: number | null;
  iconUrl: string | null;
  isNative: boolean;
  verified: boolean;
  /** Contract address (ERC-20) or mint address (SPL) */
  contractAddress?: string;
  /**
   * Token decimals for amount formatting, or null when the network did not give
   * them. Never a guess: a scale assumed wrong is wrong by orders of magnitude, so
   * such a token has no balance to show and no amount to send.
   */
  decimals: number | null;
  /** Which chain this token belongs to */
  chain?: "sol" | "evm" | "btc" | "base";
  /**
   * Bitcoin only: coins paid to the account by transactions not yet in a
   * block, the change of its own send included, formatted. `balance` is what a
   * send can use now (the SDK's spendable figure), so right after a send whose
   * change is still pending it can read 0 while this holds the change.
   * Absent when nothing is pending, and on every other chain.
   */
  pendingIncoming?: string;
}

interface UseWalletBalanceReturn {
  /** Native token balance (ETH/SOL) */
  nativeBalance: string | null;
  nativeSymbol: string;
  /**
   * Total portfolio value in USD — the sum of exactly the rows in `tokens`.
   * The header used to read a total computed over the UNFILTERED set while the
   * list below it rendered the filtered one, so a token the user had hidden was
   * missing from the list and still counted in the figure above it. The app
   * disagreed with itself before any third party was involved.
   */
  totalUsdValue: number | null;
  /** The tokens a user should SEE: priced/known, minus spam and hidden. */
  tokens: TokenBalance[];
  /**
   * Every token that COULD be listed, before the visibility filter — i.e. what
   * the manage sheet must render, since hiding is only reversible from a list
   * that still contains the hidden ones. Nothing else should read this.
   */
  allTokens: TokenBalance[];
  loading: boolean;
  /**
   * Every chain the account has an address for holds its rows: from the balance
   * cache or from a fetch. False while any such chain is still empty-handed
   * (a locked wallet's Bitcoin included). It is what "the wallet is fully on
   * screen" means for the first-paint line.
   */
  chainsShown: boolean;
  /**
   * Each chain whose last read failed, with WHAT failed and whether
   * the chain has rows to show anyway. A chain locked for the tier is not here.
   */
  chainErrors: Partial<Record<BalanceChain, ChainBalanceFailure>>;
  /**
   * When the account's prices budget pause ends (ms), or null when prices are
   * not paused (oh.RelayPrices). While it lasts the rows keep the prices they
   * had and the screen says prices are paused, never a row silently unpriced.
   */
  pricesPausedUntil: number | null;
  /**
   * A refresh trigger: a chain inside its backoff window is skipped. Settles when
   * every chain asked has answered (an edge's trigger: a read in flight for the
   * same chain and address is joined, `joinWalletRead`).
   */
  refresh: () => Promise<void>;
  /** The user's Retry or pull-to-refresh: asks every chain, backoff ignored once. */
  refreshNow: () => Promise<void>;
}

export interface ChainBalanceFailure {
  kind: BalanceFailureKind;
  /** The chain has rows on screen (cached, or its native balance) beside the failure. */
  hasRows: boolean;
  /** For `paused`: when the relay budget's pause ends (ms); null for a failure. */
  resumeAt: number | null;
}

// ─── Solana: Helius DAS API ────────────────────────────────────────

export async function fetchSolanaTokens(address: string): Promise<{
  nativeLamports: number;
  tokens: TokenBalance[];
}> {
  const tokens: TokenBalance[] = [];

  // 1. Fetch native SOL balance
  const balanceData = await solanaRpc<{ result?: { value?: number } }>({
    jsonrpc: "2.0",
    id: 1,
    method: "getBalance",
    params: [address],
  });
  // An answer without a balance (an RPC error body) is no balance, never 0 SOL:
  // the read fails and is said as failed.
  const nativeLamports = balanceData.result?.value;
  if (typeof nativeLamports !== "number" || !Number.isFinite(nativeLamports)) {
    throw new Error("getBalance: no balance in the answer");
  }

  const solBalance = nativeLamports / LAMPORTS_PER_SOL;
  const SOL_MINT = "So11111111111111111111111111111111111111112";

  tokens.push({
    symbol: "SOL",
    name: "Solana",
    // From the raw integer, like every balance: never a float's digits.
    balance: formatTokenAmount(String(nativeLamports), 9),
    balanceRaw: String(nativeLamports),
    usdValue: null,
    iconUrl: SOL_ICON,
    isNative: true,
    verified: true,
    contractAddress: SOL_MINT,
    decimals: 9,
    _mint: SOL_MINT,
    _humanBalance: solBalance,
  } as TokenBalance & { _mint: string; _humanBalance: number });

  // 2. Fetch all fungible tokens via DAS getAssetsByOwner
  try {
    const assetsData = await solanaRpc<{ error?: unknown; result?: { items?: HeliusAsset[] } }>({
      jsonrpc: "2.0",
      id: "wallet-tokens",
      method: "getAssetsByOwner",
      params: {
        ownerAddress: address,
        page: 1,
        limit: 1000,
        displayOptions: {
          showFungible: true,
          showNativeBalance: false,
        },
      },
    });

    if (assetsData.error) {
      console.warn("[useWalletBalance] Helius DAS error:", assetsData.error);
    }

    const items: HeliusAsset[] = assetsData.result?.items ?? [];
    console.log(`[useWalletBalance] Helius returned ${items.length} assets`);
    // F18 cause B: an NFT classed fungible by DAS is in this read, not the NFT read.
    logFungibleNftCandidates(items);

    for (const asset of items) {
      const token = splTokenFromAsset(asset);
      if (token) tokens.push(token);
    }
  } catch (err) {
    // The Helius budget paused: the fallback is a Helius relay too and would be
    // held; the read is the pause, said as one (relayPause.ts).
    if (err instanceof WalletRelayPausedError) throw err;
    console.error("[useWalletBalance] Failed to fetch SPL tokens via DAS:", err);
    // Fallback: fetch token accounts via standard RPC
    try {
      await fetchSplTokensFallback(address, tokens);
    } catch (fallbackErr) {
      if (fallbackErr instanceof WalletRelayPausedError) throw fallbackErr;
      console.error("[useWalletBalance] SPL fallback also failed:", fallbackErr);
    }
  }

  // 3. Resolve every price through the server-side proxy (Jupiter v3 ->
  //    DexScreener, cached). Jupiter DECIDES; the Helius price_info already in
  //    the response above stays as the fallback for whatever Jupiter missed.
  await resolvePricesFromServer(tokens);

  // 4. Proxy-fetch all token icons → base64 data URIs (works on Android + iOS)
  await proxyFetchTokenIcons(tokens);

  return { nativeLamports, tokens };
}

/**
 * Resolve token prices through the server-side price proxy (rpc-solana
 * `prices`: Jupiter v3 -> DexScreener, cache-first 45s). The client never calls
 * a third-party price API directly: aggregation + caching live server-side.
 *
 * ## Jupiter decides, Helius catches
 *
 * `getAssetsByOwner` returns a `price_info` for the tokens Helius happens to
 * index, and this used to keep it and only fill the gaps. That made the FEED a
 * per-token lottery: two rows in the same list could come from two different
 * books, silently, with no way to tell which.
 *
 * Jupiter is the right decider on Solana. It is the canonical feed, it is what
 * actually routes the swap, and it covers the pump.fun/pumpswap tokens Helius
 * omits — including ANCHAT itself. Decisively: it is the source the MONEY path
 * already trusts (`serverless/subscription-crypto-quote` prices ANCHAT off the
 * same Jupiter endpoint to quote a subscription). With Helius deciding here,
 * the wallet and the checkout could quote a user two different numbers the day
 * Helius started indexing the token.
 *
 * This costs nothing. Helius NEVER returns a 24h change, so every token was
 * already being sent to the proxy to fill `priceChange24h` — we fetched
 * Jupiter's price on every refresh and threw it away. Now it wins, and the
 * Helius value it overwrites remains in place for any mint Jupiter has no price
 * for, so a Jupiter outage still leaves the majors priced.
 *
 * Prices/values/changes are written as a SET: mixing a Jupiter price with a
 * Helius `total_price` would render a value that is not the balance times the
 * price shown next to it.
 */
async function resolvePricesFromServer(tokens: TokenBalance[]): Promise<void> {
  const extTokens = tokens as (TokenBalance & { _mint?: string; _humanBalance?: number })[];

  try {
    // Every mint with a known balance. The previous filter ("missing a price or
    // a 24h change") already selected all of them, since Helius never supplies a
    // change — stating it directly removes that accidental coupling.
    const mints = extTokens.filter(t => t._mint).map(t => t._mint!);
    if (mints.length === 0) return;

    const prices = await fetchSolanaTokenPrices(mints);

    for (const token of extTokens) {
      if (!token._mint) continue;
      const info = prices[token._mint];
      // No price from any rung — keep whatever Helius gave this row.
      if (!info || !(info.price_usd > 0)) continue;

      const humanBal =
        token._humanBalance ?? (token.balance == null ? NaN : parseFloat(token.balance));
      token.priceUsd = info.price_usd;
      token.priceChange24h = info.price_change_24h;
      // Recomputed from the balance, never carried over: a Helius `total_price`
      // left beside a Jupiter unit price is an internally inconsistent row.
      if (!isNaN(humanBal)) token.usdValue = humanBal * info.price_usd;
    }
  } catch (err) {
    // The prices budget paused: the rows keep the prices they have (Helius's
    // here, the last shown through the merge), and the screen names the pause
    // (`pricesPausedUntil`). Not a failed fetch.
    if (err instanceof WalletRelayPausedError) {
      logger.info("wallet.prices_paused", {
        chain: "sol",
        resume_in_ms: err.resumeAt - Date.now(),
      });
    } else {
      console.warn("[useWalletBalance] server price fetch failed:", err);
    }
  } finally {
    // Always clean up temp fields
    for (const token of extTokens) {
      delete token._mint;
      delete token._humanBalance;
    }
  }
}

/**
 * In-memory icon cache: URL → base64 data URI
 */
const iconCache = new Map<string, string>();

/**
 * Proxy-fetch all token icon URLs → base64 data URIs.
 * Uses proxyFetchImage (works through Anyone proxy, handles IPFS/Arweave/CDN).
 * Results are cached in memory.
 */
async function proxyFetchTokenIcons(tokens: TokenBalance[]): Promise<void> {
  const toFetch = tokens.filter(
    t => t.iconUrl && !t.iconUrl.startsWith("data:") && !iconCache.has(t.iconUrl),
  );

  if (toFetch.length === 0) {
    // Apply cached icons
    for (const token of tokens) {
      if (token.iconUrl && iconCache.has(token.iconUrl)) {
        token.iconUrl = iconCache.get(token.iconUrl)!;
      }
    }
    return;
  }

  // An icon the proxy could not fetch is drawn as no icon (the row's letter),
  // never loaded from its own URL: that would reach the icon's host from this
  // phone, beside the wallet's tokens. Asked again next refresh.
  const failed = new Set<string>();
  await Promise.all(
    toFetch.map(async token => {
      const url = token.iconUrl!;
      try {
        iconCache.set(url, await proxyFetchImage(url));
      } catch (err) {
        failed.add(url);
        logger.info("wallet.token_icon_unfetched", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  // Apply all results (cached + freshly fetched)
  for (const token of tokens) {
    if (!token.iconUrl) continue;
    if (iconCache.has(token.iconUrl)) token.iconUrl = iconCache.get(token.iconUrl)!;
    else if (failed.has(token.iconUrl)) token.iconUrl = null;
  }
}

/**
 * Fallback: fetch SPL token accounts using standard Solana RPC
 * (no metadata/icons, but at least shows balances)
 */
async function fetchSplTokensFallback(address: string, tokens: TokenBalance[]): Promise<void> {
  const TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

  const data = await solanaRpc<{ result?: { value?: any[] } }>({
    jsonrpc: "2.0",
    id: "spl-fallback",
    method: "getTokenAccountsByOwner",
    params: [address, { programId: TOKEN_PROGRAM_ID }, { encoding: "jsonParsed" }],
  });
  const accounts = data.result?.value ?? [];
  console.log(`[useWalletBalance] Fallback: found ${accounts.length} SPL token accounts`);

  for (const account of accounts) {
    const info = account.account?.data?.parsed?.info;
    if (!info) continue;

    const token = splTokenFromAccount(info);
    if (token) tokens.push(token);
  }
}

// ─── EVM: native from core JSON-RPC, tokens from the Alchemy Data API ──────

/**
 * What one EVM chain's read gave, part by part. The native
 * balance (`eth_getBalance`, core JSON-RPC, the surface that stays up) and the
 * token list (the Data API, which answers a failed network inside a 200) are two
 * facts from two providers' surfaces; one failing does not take the other's row
 * away. A part that failed is null with its error beside it, never an empty value.
 */
export interface EvmChainRead {
  native: TokenBalance | null;
  tokens: TokenBalance[] | null;
  nativeError: unknown | null;
  tokensError: unknown | null;
}

/** The chain's native balance, from `eth_getBalance` through rpc-evm (priced later). */
async function fetchEvmNative(address: string, chainId: number): Promise<TokenBalance> {
  const chain = evmChainName(chainId);
  if (!chain) throw new Error(`no EVM endpoint for chain ${chainId}`);
  const res = await evmRpc<{ result?: unknown; error?: { message?: string } }>(chain, {
    jsonrpc: "2.0",
    id: 1,
    method: "eth_getBalance",
    params: [address, "latest"],
  });
  if (res.error || typeof res.result !== "string") {
    throw new Error(`eth_getBalance on ${chain}: ${res.error?.message ?? "no result"}`);
  }
  const rawBal = BigInt(res.result);
  return {
    symbol: "ETH",
    name: chainId === 8453 ? "Ethereum (Base)" : "Ethereum",
    balance: formatTokenAmount(rawBal.toString(), 18),
    balanceRaw: rawBal.toString(),
    usdValue: null,
    iconUrl: ETH_ICON,
    isNative: true,
    verified: true,
    decimals: 18,
  };
}

/**
 * One EVM chain, both parts in parallel. The Data API's own native entry is
 * dropped: the native figure has ONE source, `eth_getBalance` (a native row
 * from each would be the same fact twice, possibly differing). A chain locked
 * for the tier throws {@link WalletChainLockedError}; a read where BOTH parts
 * failed throws the native error; a read where one failed returns the other.
 */
export async function fetchEvmChain(address: string, chainId: number): Promise<EvmChainRead> {
  const chain = evmChainName(chainId);
  if (!chain) throw new Error(`no EVM endpoint for chain ${chainId}`);

  const [nativeRes, tokensRes] = await Promise.allSettled([
    fetchEvmNative(address, chainId),
    fetchEvmTokensByOwner(address, chain),
  ]);
  for (const r of [nativeRes, tokensRes]) {
    if (r.status === "rejected" && r.reason instanceof WalletChainLockedError) throw r.reason;
  }
  if (nativeRes.status === "rejected" && tokensRes.status === "rejected") throw nativeRes.reason;

  const read: EvmChainRead = {
    native: nativeRes.status === "fulfilled" ? nativeRes.value : null,
    tokens: null,
    nativeError: nativeRes.status === "rejected" ? nativeRes.reason : null,
    tokensError: tokensRes.status === "rejected" ? tokensRes.reason : null,
  };

  if (tokensRes.status === "fulfilled") {
    // `verified` = has a real market price (Alchemy only prices genuine tokens) —
    // the price-as-verified model the Solana path uses. The Data API gives no 24h
    // change; fillEvmChanges adds it. The native entry (tokenAddress null) is
    // skipped: eth_getBalance is its source.
    const tokens: TokenBalance[] = [];
    for (const t of tokensRes.value) {
      if (t.tokenAddress === null) continue;
      const token = evmTokenBalance(t, t.tokenAddress, chainId);
      if (token) tokens.push(token);
    }
    read.tokens = tokens;
  }

  const rows = [...(read.native ? [read.native] : []), ...(read.tokens ?? [])];
  // Prices (and the 24h change) from the server-side price proxy; the native row's
  // price comes from here too, via WETH.
  await fillEvmChanges(rows, chainId);
  await proxyFetchTokenIcons(rows);
  return read;
}

/**
 * The rows a chain shows after a read: what was read, and for a part that failed
 * the last known rows of that part, so a failed token list leaves the cached
 * tokens (the screen says "Couldn't refresh") and a failed native read leaves the
 * cached native row. Native first. Pure.
 */
export function composeEvmRows(
  read: EvmChainRead,
  prev: TokenBalance[] | null,
  chain: "evm" | "base",
): TokenBalance[] {
  const native = read.native ?? prev?.find(t => t.isNative) ?? null;
  const tokens = read.tokens ?? prev?.filter(t => !t.isNative) ?? [];
  return [...(native ? [native] : []), ...tokens].map(t => ({ ...t, chain }));
}

/**
 * A COMPLETE read of one EVM chain, or it throws: the background warm caches only
 * a whole picture. (The hook uses {@link fetchEvmChain} and keeps the part that
 * was read.)
 */
export async function fetchEvmTokens(address: string, chainId: number): Promise<TokenBalance[]> {
  const read = await fetchEvmChain(address, chainId);
  if (read.nativeError) throw read.nativeError;
  if (read.tokensError) throw read.tokensError;
  return [read.native!, ...read.tokens!];
}

/** WETH per chain — the DEX-traded proxy for native ETH's price/24h change. */
const WETH_ADDRESS: Record<number, string> = {
  1: "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2",
  8453: "0x4200000000000000000000000000000000000006",
};

/**
 * Fill 24h price change (and any missing price) for EVM tokens from the
 * server-side price proxy. Native ETH is queried via its WETH address since
 * DexScreener prices tokens by contract. Keyed case-insensitively.
 */
async function fillEvmChanges(tokens: TokenBalance[], chainId: number): Promise<void> {
  const chain = evmChainName(chainId);
  if (!chain) return;

  const queryFor = new Map<TokenBalance, string>();
  for (const t of tokens) {
    if (t.priceChange24h != null) continue;
    const addr = t.isNative ? WETH_ADDRESS[chainId] : t.contractAddress;
    if (addr) queryFor.set(t, addr.toLowerCase());
  }
  const addrs = Array.from(new Set(queryFor.values()));
  if (addrs.length === 0) return;

  try {
    const prices = await fetchEvmTokenPrices(chain, addrs);
    const byAddr = new Map<string, (typeof prices)[string]>();
    for (const [k, v] of Object.entries(prices)) byAddr.set(k.toLowerCase(), v);

    for (const [token, addr] of queryFor) {
      const info = byAddr.get(addr);
      if (!info) continue;
      if (token.priceChange24h == null) token.priceChange24h = info.price_change_24h;
      if (token.priceUsd == null && info.price_usd > 0) {
        token.priceUsd = info.price_usd;
        const bal = token.balance == null ? NaN : parseFloat(token.balance);
        if (token.usdValue == null && !isNaN(bal)) token.usdValue = bal * info.price_usd;
      }
    }
  } catch (err) {
    // The prices budget paused: said by the screen (`pricesPausedUntil`), as above.
    if (err instanceof WalletRelayPausedError) {
      logger.info("wallet.prices_paused", { chain, resume_in_ms: err.resumeAt - Date.now() });
    } else {
      console.warn("[useWalletBalance] EVM 24h change fetch failed:", err);
    }
  }
}

// ─── BTC: the wallet SDK's HD ledger ─────────────────────────────

/**
 * The ledger scans, shared by every screen that runs this hook (a second caller
 * joins the scan in flight; btcLedgerScan.ts, which says what bounds a scan).
 *
 * A full rescan was ~45 requests through rpc-btc-http (a refresh asks only the used
 * addresses and the lookahead), to an explorer billed per request
 * and shared by every user (Blockstream's limit is per customer), so it runs at
 * most once per BTC_SCAN_INTERVAL_MS per account, not on every screen mount.
 * Between scans the balance is the ledger as it stands — a send through the SDK
 * refreshes the ledger itself.
 */
const BTC_SCAN_INTERVAL_MS = 2 * 60 * 1000;
let btcScannerOf: { wallet: Wallet; scanner: BtcLedgerScanner } | null = null;
function btcScanner(wallet: Wallet): BtcLedgerScanner {
  if (btcScannerOf === null || btcScannerOf.wallet !== wallet) {
    btcScannerOf = {
      wallet,
      scanner: createBtcLedgerScanner({
        // "refresh": it re-asks the addresses holding coins, always the
        // anchor (shipped in 0.3.x) and the lookahead, so coins sent to
        // the anchor after a spend are seen (the reason for "rescan"). An
        // emptied address other than the anchor is not re-asked: AnChat hands out the anchor
        // alone; a seed also used in another wallet could miss coins sent there. A
        // rescan walked from index 0 every time, ~45 requests a scan, and spent the esplora
        // relay's budget into WALLET-035 pauses on two phones in one test round.
        rescan: accountId => wallet.rescanBitcoin({ chain: "bitcoin", accountId, mode: "refresh" }),
        // The server holds the account to Free: the locked state, said by the
        // caller's WalletChainLockedError branch, not a failed scan.
        mapError: err => lockedFromRawTierGate(err, "bitcoin") ?? err,
        now: () => Date.now(),
        intervalMs: BTC_SCAN_INTERVAL_MS,
        log: {
          info: (event, fields) => logger.info(event, fields),
          warn: (event, fields) => logger.warn(event, fields),
        },
      }),
    };
  }
  return btcScannerOf.scanner;
}

/**
 * The account's Bitcoin balance: the sum over its BIP-84 ledger (wallet SDK
 * 0.200), not the one anchor address. Since 0.200 a send's change goes to a
 * fresh change address, so the anchor alone undercounts after the first send.
 *
 * `rescanBitcoin` fills the ledger (through rpc-btc-http — see the
 * WalletProvider's `fetch`; at most every two minutes, `btcScanner`), then
 * `getBalance` folds it with no network request. A balance that is
 * not complete — never scanned, or a scan cut short — is a lower bound or no
 * information at all, never a number to show: it throws, and the caller keeps
 * the last complete figure.
 *
 * The ledger is encrypted with the wallet key, so this needs it unlocked.
 */
/**
 * The account's Bitcoin ledger brought up to date by the one shared scanner (at most every
 * BTC_SCAN_INTERVAL_MS; a scan in flight is joined): what the balance and the activity
 * (useBtcActivity) both read.
 */
export function scanBtcLedger(wallet: Wallet, accountId: string): Promise<void> {
  return btcScanner(wallet).scan(accountId);
}

export async function fetchBtcBalance(wallet: Wallet, accountId: string): Promise<TokenBalance[]> {
  await btcScanner(wallet).scan(accountId);
  const { balances } = await wallet.getBalance(accountId, "bitcoin");
  const ledger = balances[0];
  if (!ledger) throw new Error("bitcoin: the wallet returned no balance for the account");
  if (ledger.completeness.kind !== "complete") {
    // Not complete: the next read scans again rather than waiting out the interval.
    btcScanner(wallet).forget(accountId);
    throw new Error(`bitcoin: the ledger balance is ${ledger.completeness.kind}, not shown`);
  }
  const totalSats = Number(ledger.raw);
  const incomingRaw = ledger.bitcoin?.unconfirmedIncoming ?? "0";
  const btcBalance = totalSats / 1e8;

  // BTC price + 24h change from the server's price path. Unknown
  // stays null: the row shows the BTC amount and no fiat value, never 0.
  let btcPrice: number | null = null;
  let btcChange24h: number | null = null;
  try {
    const quote = await fetchBtcPrice();
    btcPrice = quote.priceUsd;
    btcChange24h = quote.priceChange24h;
  } catch (priceErr) {
    logger.warn("wallet.btc_price_failed", { error: String(priceErr) });
  }

  const tokens: TokenBalance[] = [
    {
      symbol: "BTC",
      name: "Bitcoin",
      balance: formatTokenAmount(ledger.raw, 8, 8),
      balanceRaw: ledger.raw,
      ...(BigInt(incomingRaw) > 0n
        ? { pendingIncoming: formatTokenAmount(incomingRaw, 8, 8) }
        : {}),
      usdValue: btcPrice != null ? btcBalance * btcPrice : null,
      priceUsd: btcPrice,
      priceChange24h: btcChange24h,
      iconUrl: BTC_ICON,
      isNative: true,
      verified: true,
      decimals: 8,
    },
  ];
  await proxyFetchTokenIcons(tokens);
  return tokens;
}

function describeFailure(e: unknown): string {
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string") return code;
  return e instanceof Error ? e.name : typeof e;
}

// ─── Main Hook ─────────────────────────────────────────────────────

/**
 * Multichain wallet balance hook.
 * Fetches all chains in parallel and returns a unified token list.
 * Base uses the same EVM address as ethereum ⇒ single `evm` field, fetched on both chainIds.
 */
export function useMultiChainBalance(addresses: {
  sol?: string | null;
  evm?: string | null;
  btc?: string | null;
}): UseWalletBalanceReturn {
  const [solTokens, setSolTokens] = useState<TokenBalance[] | null>(null);
  const [evmTokens, setEvmTokens] = useState<TokenBalance[] | null>(null);
  const [baseTokens, setBaseTokens] = useState<TokenBalance[] | null>(null);
  const [btcTokens, setBtcTokens] = useState<TokenBalance[] | null>(null);
  // Bitcoin is read from the wallet's own ledger, not from the address.
  const { wallet } = useWalletContext();
  const { isUnlocked } = useWallet();
  const btcAccountId = useAccount().activeAccount?.id ?? null;

  const [loading, setLoading] = useState(false);
  const fetchedRef = useRef(false);
  // Monotonic fetch epoch and the spinner (balanceFetchGate.ts). Each
  // fetchAll claims a new epoch; an in-flight fetch whose epoch is no longer
  // current (the address set changed, emptied, or a newer refresh started) must
  // NOT write its result into state — otherwise a slow response for an OLD address
  // could land after, and stomp, the result for the CURRENT address — and must not
  // lower the spinner under the fetch that replaced it.
  const gateRef = useRef<BalanceFetchGate | null>(null);
  if (gateRef.current === null) {
    gateRef.current = new BalanceFetchGate(setLoading, {
      info: (event, fields) => logger.info(event, fields),
      warn: (event, fields) => logger.warn(event, fields),
    });
  }
  const gate = gateRef.current;
  // Chain caches whose last read was not rows (absent, corrupt, unreadable): the
  // next fetch of that chain saves its rows even when they equal the rows shown,
  // so a corrupt entry is overwritten rather than read and refused on every open.
  const cacheOwedRef = useRef(new Set<string>());

  const fetchAll = useCallback(
    // `mode`: an edge joins a chain read in flight; a change gets one read after it
    // (walletReadFlight.ts). `force` ignores a chain's backoff once (the pull).
    async (force: boolean, mode: WalletReadMode) => {
      const { sol, evm, btc } = addresses;
      const absent = absentAddresses({ sol, evm, btc });
      if (absent !== null) {
        gate.noAddresses(absent);
        return;
      }

      const current = gate.begin(!fetchedRef.current);
      const isCurrent = current.isCurrent;
      // Everything the fetch builds is inside the try: a throw while building the
      // chain tasks still ends it, or the spinner and "in flight" would stay up.
      try {
        // One chain: skip it inside its backoff window (a trigger only; `force` is
        // the user's own ask), read it, and say what happened. A failed read is
        // recorded and shown, never swallowed; a locked chain is neither. The result
        // lands in this chain's state alone — no chain blocks another — and is
        // persisted so the next app open shows last-known balances instantly.
        const runChain = (
          chain: BalanceChain,
          address: string,
          setter: (update: (prev: TokenBalance[] | null) => TokenBalance[] | null) => void,
          read: () => Promise<{
            rows: (prev: TokenBalance[] | null) => TokenBalance[];
            partial: { kind: BalanceFailureKind; error: unknown } | null;
          }>,
        ): Promise<void> => {
          if (!shouldAsk(chain, address, Date.now(), force)) return Promise.resolve();
          // A read that failed while its provider's relay budget is paused failed
          // for the pause: every door to that key holds its relays then
          // (relayPause.ts). Said as the pause, with its end — never a failed read
          // with a backoff of its own.
          const pausedFor = (): boolean => {
            const until = relayPausedUntil(RELAY_OF[chain], Date.now());
            if (until === null) return false;
            recordPaused(chain, address, until);
            logger.info("wallet.chain_paused", { chain, resume_in_ms: until - Date.now() });
            return true;
          };
          return read().then(
            r => {
              // A part that failed for the pause: the part read is shown, the
              // other waits out the pause.
              if (r.partial) {
                if (!pausedFor()) {
                  recordFailure(chain, address, r.partial.kind, Date.now());
                  logger.warn("wallet.chain_partial", {
                    chain,
                    kind: r.partial.kind,
                    error: describeFailure(r.partial.error),
                  });
                }
              } else {
                clearFailure(chain, address);
              }
              if (!isCurrent()) return;
              setter(prev => {
                const merged = mergePreservingPrice(r.rows(prev), prev);
                const owed = cacheOwedRef.current.delete(`${chain}:${address}`);
                if (prev && tokensEqual(prev, merged)) {
                  if (owed) saveBalanceCache(chain, address, prev).catch(() => {});
                  return prev;
                }
                saveBalanceCache(chain, address, merged).catch(() => {});
                return merged;
              });
            },
            (e: unknown) => {
              if (e instanceof WalletChainLockedError) {
                clearFailure(chain, address);
                return;
              }
              if (pausedFor()) return;
              recordFailure(chain, address, "balance", Date.now());
              logger.warn("wallet.chain_failed", { chain, error: describeFailure(e) });
            },
          );
        };

        const tasks: Promise<void>[] = [];
        if (sol)
          tasks.push(
            runChain("sol", sol, setSolTokens, async () => {
              const r = await joinWalletRead(
                walletReadKey("balance", "sol", sol),
                () => fetchSolanaTokens(sol),
                mode,
              );
              const fresh = r.tokens.map(x => ({ ...x, chain: "sol" as const }));
              return { rows: () => fresh, partial: null };
            }),
          );
        for (const [chain, chainId, setter] of [
          ["evm", 1, setEvmTokens],
          ["base", 8453, setBaseTokens],
        ] as const) {
          if (evm)
            tasks.push(
              runChain(chain, evm, setter, async () => {
                const read = await joinWalletRead(
                  walletReadKey("balance", chain, evm),
                  () => fetchEvmChain(evm, chainId),
                  mode,
                );
                return {
                  rows: prev => composeEvmRows(read, prev, chain),
                  // One part failing reaches here (both failing threw): which one
                  // is told by what is null, and the row of the other is shown.
                  partial: read.nativeError
                    ? { kind: "balance" as const, error: read.nativeError }
                    : read.tokensError
                      ? { kind: "tokens" as const, error: read.tokensError }
                      : null,
                };
              }),
            );
        }
        // The ledger needs the wallet unlocked; until then the last known balance
        // stays, and unlocking runs this again (isUnlocked is a dependency).
        if (btc && btcAccountId && isUnlocked)
          tasks.push(
            runChain("btc", btc, setBtcTokens, async () => {
              const tokens = await joinWalletRead(
                walletReadKey("balance", "btc", btc),
                () => fetchBtcBalance(wallet, btcAccountId),
                mode,
              );
              const fresh = tokens.map(x => ({ ...x, chain: "btc" as const }));
              return { rows: () => fresh, partial: null };
            }),
          );

        await Promise.allSettled(tasks);
        if (isCurrent()) fetchedRef.current = true;
      } finally {
        current.end();
      }
    },
    [addresses.sol, addresses.evm, addresses.btc, wallet, btcAccountId, isUnlocked, gate],
  );

  // An edge's read (a focus, a foreground, a pause's end) joins one in flight; the
  // person's pull is a change: it gets a read sent after it.
  const refresh = useCallback(() => fetchAll(false, "join"), [fetchAll]);
  const refreshNow = useCallback(() => fetchAll(true, "fresh"), [fetchAll]);

  // The prices budget's pause (oh.RelayPrices): read again whenever a pause
  // starts or ends (useRelayPauseVersion), and when one ENDS the balances are
  // asked again, so the prices it held come back without a pull.
  const pauseVersion = useRelayPauseVersion();
  const pricesPausedUntil = useMemo(
    () => relayPausedUntil("prices", Date.now()),
    // pauseVersion is the store's change counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pauseVersion],
  );
  const pricesWerePaused = useRef(false);
  useEffect(() => {
    const paused = pricesPausedUntil !== null;
    if (pricesWerePaused.current && !paused) void refresh();
    pricesWerePaused.current = paused;
  }, [pricesPausedUntil, refresh]);

  // A chain whose address is withdrawn shows nothing: the screen passes null for a
  // chain the tier does not unlock, and a plan that ends mid-session
  // must take that chain's rows off the screen, not leave the last read on it.
  // A withdrawn chain also forgets what its last read failed with: an
  // UNLOCK finds no stale error and no backoff window, and the address coming back
  // fetches it at once.
  useEffect(() => {
    if (!addresses.sol) setSolTokens(null);
    if (!addresses.evm) {
      setEvmTokens(null);
      setBaseTokens(null);
      clearChainFailures("evm");
      clearChainFailures("base");
    }
    if (!addresses.btc) {
      setBtcTokens(null);
      clearChainFailures("btc");
    }
  }, [addresses.sol, addresses.evm, addresses.btc]);

  // Rehydrate last-known balances from the phone store when the address set
  // changes. Fire-and-forget — uses functional setState so a fetch that
  // resolves first wins (we never overwrite fresh data with stale cache).
  useEffect(() => {
    const { sol, evm, btc } = addresses;
    const rehydrate = (
      chain: CachedChain,
      address: string,
      setter: (update: (prev: TokenBalance[] | null) => TokenBalance[] | null) => void,
    ) =>
      readBalanceCache(chain, address).then(read => {
        if (read.kind === "rows") setter(prev => prev ?? read.rows);
        else cacheOwedRef.current.add(`${chain}:${address}`);
      });
    if (sol) void rehydrate("sol", sol, setSolTokens);
    if (evm) void rehydrate("evm", evm, setEvmTokens);
    if (evm) void rehydrate("base", evm, setBaseTokens);
    if (btc) void rehydrate("btc", btc, setBtcTokens);
  }, [addresses.sol, addresses.evm, addresses.btc]);

  // Re-fetch whenever the address set changes. The SDK's `activeAccount.addresses`
  // populates per-chain in stages (especially on Android), so a single mount-only
  // fetch would miss EVM/BTC addresses that arrive after the initial render.
  //
  // The FIRST fetch fires immediately (instant feedback + spinner on a cold open
  // with no cache); subsequent re-fires (staged per-chain arrival fires this
  // effect several times within ~500ms) are debounced so the burst coalesces
  // into one fetch instead of N. The epoch guard in fetchAll makes the stale
  // first fetch harmless when the debounced one supersedes it.
  const didInitialFetchRef = useRef(false);
  useEffect(() => {
    // The first fetch that actually HAS an address fires immediately. Don't burn
    // the "initial" flag on the no-op mount where addresses are still null (the
    // normal WalletScreen path — they arrive only after the tier resolves), or
    // the first real fetch would wrongly take the debounced branch.
    const hasAddr = !!(addresses.sol || addresses.evm || addresses.btc);
    if (hasAddr && !didInitialFetchRef.current) {
      didInitialFetchRef.current = true;
      void fetchAll(false, "join");
      return;
    }
    const t = setTimeout(() => void fetchAll(false, "join"), 350);
    return () => clearTimeout(t);
  }, [fetchAll, addresses.sol, addresses.evm, addresses.btc]);

  // Manual refresh via event
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener("wallet:refresh", () => {
      fetchedRef.current = false;
      // This device's own confirmed transfer: a change, read after any read in flight.
      void fetchAll(false, "fresh");
    });
    return () => sub.remove();
  }, [fetchAll]);

  // A chain's activity read saw a new confirmed incoming transfer (F18 extension):
  // the balances are read again. Every chain, each in its backoff (the fetch's
  // epoch is all chains: a read of one chain alone would retire the others'
  // fetch in flight). Never `wallet:refresh`, which the activity hooks answer.
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(WALLET_CHAIN_RECEIVED_EVENT, () => {
      // A change: never answered by a read sent before it (walletReadFlight.ts).
      void fetchAll(false, "fresh");
    });
    return () => sub.remove();
  }, [fetchAll]);

  // Unified token list. Each chain's slot is `null` until either the cache
  // hydrates (instant on subsequent opens) or the fresh fetch resolves.
  const combined = useMemo(() => {
    return [
      ...(solTokens ?? []),
      ...(evmTokens ?? []),
      ...(baseTokens ?? []),
      ...(btcTokens ?? []),
    ];
  }, [solTokens, evmTokens, baseTokens, btcTokens]);

  // Everything that could be listed, sorted: natives first (SOL→ETH→Base→BTC),
  // then by USD value desc.
  const allTokens = useMemo(() => {
    const chainOrder = { sol: 0, evm: 1, base: 2, btc: 3 };
    return combined
      .filter(t => t.isNative || t.verified)
      .sort((a, b) => {
        if (a.isNative && b.isNative)
          return (chainOrder[a.chain || "sol"] ?? 9) - (chainOrder[b.chain || "sol"] ?? 9);
        if (a.isNative) return -1;
        if (b.isNative) return 1;
        return (b.usdValue ?? 0) - (a.usdValue ?? 0);
      });
  }, [combined]);

  // The visibility decision lives HERE, once, so every surface that renders
  // tokens agrees. It used to sit inside WalletScreen, which meant the chain
  // page — reading the same hook — showed tokens the wallet page had hidden,
  // and the header total counted rows neither page was showing.
  const prefs = useVisibilityPrefs();
  const tokens = useMemo(
    () =>
      allTokens.filter(
        t =>
          // A chain the person hid takes its rows with it, locked or not.
          !chainHidden(prefs.chains, walletChainOfBalance(t.chain)) &&
          isVisibleWithPref(prefs.tokens[tokenKey(t)], isSpamToken(t)),
      ),
    [allTokens, prefs.tokens, prefs.chains],
  );

  const chainsShown =
    (!addresses.sol || solTokens !== null) &&
    (!addresses.evm || (evmTokens !== null && baseTokens !== null)) &&
    (!addresses.btc || btcTokens !== null);

  // Each chain's failure, from the module-level record (shared by every screen
  // running this hook, so a failing chain is told once and asked on one schedule).
  const failureVersion = useChainFailureVersion();
  const chainErrors = useMemo(() => {
    const out: Partial<Record<BalanceChain, ChainBalanceFailure>> = {};
    const slots: [BalanceChain, string | null | undefined, TokenBalance[] | null][] = [
      ["sol", addresses.sol, solTokens],
      ["evm", addresses.evm, evmTokens],
      ["base", addresses.evm, baseTokens],
      ["btc", addresses.btc, btcTokens],
    ];
    for (const [chain, address, rows] of slots) {
      const f =
        address && !chainHidden(prefs.chains, walletChainOfBalance(chain))
          ? failureOf(chain, address)
          : null;
      if (f) {
        out[chain] = {
          kind: f.kind,
          hasRows: (rows ?? []).length > 0,
          resumeAt: f.kind === "paused" ? f.nextAllowedAt : null,
        };
      }
    }
    return out;
    // failureVersion is the store's change counter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    failureVersion,
    addresses.sol,
    addresses.evm,
    addresses.btc,
    solTokens,
    evmTokens,
    baseTokens,
    btcTokens,
    prefs.chains,
  ]);

  const totalUsdValue = tokens.reduce((sum, t) => sum + (t.usdValue ?? 0), 0);
  const hasAnyPrice = tokens.some(t => t.usdValue != null);

  return {
    nativeBalance: null,
    nativeSymbol: "USD",
    totalUsdValue: hasAnyPrice ? totalUsdValue : null,
    tokens,
    allTokens,
    loading,
    chainsShown,
    chainErrors,
    pricesPausedUntil,
    refresh,
    refreshNow,
  };
}
