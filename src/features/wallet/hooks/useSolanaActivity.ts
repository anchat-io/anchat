/**
 * useSolanaActivity Hook
 *
 * Fetches Solana transaction history via Helius Enhanced Transactions API.
 * Returns ALREADY PARSED transactions (type, token transfers, from/to) — no
 * per-tx RPC round-trips or rate-limit loops like the SDK path.
 *
 * API docs: https://docs.helius.dev/api-reference/enhanced-transactions-api
 */

import { activityShowsNewIncoming, WALLET_CHAIN_RECEIVED_EVENT } from "../nftChains";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { relayPausedUntil, useRelayPauseVersion, WalletRelayPausedError } from "../relayPause";
import { DeviceEventEmitter } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { solanaRpc, solanaParse } from "@/features/wallet/rpc/walletRpc";
import { usePendingTxsForChain } from "../state/pendingTxStore";
import { markLookalikes } from "../activityLookalike";
import { withoutFractionZeros } from "../sendAmount";
import type { UnprovenReason } from "../knownRecipients";
import { retireActivityCaches } from "../activityCacheRetire";
import { recordProvenSends } from "../knownRecipientStore";
import { useKnownRecipients } from "./useKnownRecipients";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";

// Solana RPC + Enhanced-Transactions parse route through the JWT-gated
// rpc-solana serverless proxy (Helius key in namespace secrets, never in the
// bundle) via solanaRpc/solanaParse. Each helper returns the upstream JSON body
// verbatim — same shape the old `proxyFetch(...).json()` returned.

// In-memory cache of resolved mint → symbol (persists across re-renders for session lifetime)
const symbolCache = new Map<string, string>();

// Persisted activity cache — survives app restarts, keyed per wallet.
// Saves Helius API calls on cold start (show cached immediately, then fetch only new sigs).
// v2: v1 rows may hold zero-value bait the screen no longer draws.
// v3: v2 rows do not say whether this account signed them
// (`signedByAccount`), and a cached row is never parsed again.
const ACTIVITY_CACHE_PREFIX = "sol-activity-v3:";
const RETIRED_CACHE_PREFIXES = ["sol-activity-v2:"] as const;
const ACTIVITY_CACHE_MAX_ITEMS = 200; // cap to avoid unbounded growth
interface PersistedActivity {
  items: ActivityItem[];
  newestSig: string | null;
  updatedAt: number;
}

/** What the disk holds, or null; an unreadable cache is logged and drawn as none, then fetched. */
async function loadActivityCache(wallet: string): Promise<PersistedActivity | null> {
  retireActivityCaches(RETIRED_CACHE_PREFIXES);
  try {
    const raw = await AsyncStorage.getItem(ACTIVITY_CACHE_PREFIX + wallet);
    if (!raw) return null;
    return JSON.parse(raw) as PersistedActivity;
  } catch (err) {
    logger.warn("wallet.activity_cache_unread", { chain: "solana", error: String(err) });
    return null;
  }
}

async function saveActivityCache(wallet: string, data: PersistedActivity): Promise<void> {
  try {
    const trimmed: PersistedActivity = {
      ...data,
      items: data.items.slice(0, ACTIVITY_CACHE_MAX_ITEMS),
    };
    await AsyncStorage.setItem(ACTIVITY_CACHE_PREFIX + wallet, JSON.stringify(trimmed));
  } catch (err) {
    // The rows on screen stand; the next refresh writes them again.
    logger.warn("wallet.activity_cache_unwritten", { chain: "solana", error: String(err) });
  }
}

type ActivityDirection = "in" | "out" | "self" | "swap";

export interface ActivityItem {
  hash: string;
  timestamp: number; // unix ms
  direction: ActivityDirection;
  counterparty: string; // the OTHER address (from if we received, to if we sent)
  tokenSymbol: string;
  tokenMint?: string;
  /** Human-readable amount (non-negative). Prefix +/- derived from direction. */
  amount: string;
  /** Fee in SOL (human-readable) */
  fee?: string;
  /** `unseen` and `not_sent` come only from this device's own sends
   *  (pendingTxStore): no trace on the network yet, and proven never to land. */
  status: "pending" | "unseen" | "confirmed" | "failed" | "not_sent";
  /** Solscan URL for the tx */
  explorerUrl: string;
  /**
   * Set (never persisted) when `counterparty` is a lookalike of an address this
   * account has sent to: that address. The row is drawn as suspicious and its
   * address is not offered (activityLookalike.ts).
   */
  lookalikeOf?: string;
  /**
   * True when this account SIGNED the row's transaction, proven by the chain (a
   * Solana fee payer, an EVM transaction's `from`) or by this device having sent
   * it. Absent or false: not proven, and the row's counterparty is never taken
   * for an address the user sent to (knownRecipients.ts) — an "out" row
   * says only that an event named this wallet as the sender, which a counterfeit
   * token can emit without its key.
   */
  signedByAccount?: boolean;
  /**
   * Set with `signedByAccount: true` when this account signed the transaction
   * but its calldata does not name the row's counterparty as the one paid (a
   * router, a multicall): drawn as its send, never taken for an address it sent
   * to (knownRecipients.ts).
   */
  recipientUnproven?: true;
  /**
   * Why an outgoing row's signer is not settled yet (`signedByAccount`
   * undefined): the network had no such transaction (`signer-unknown`) or the
   * question failed (`lookup-failed`). Asked again at the next refresh; never
   * stored as "not signed".
   */
  unproven?: UnprovenReason;
  /** For swaps: the asset that was sent out */
  swapFrom?: { symbol: string; amount: string };
  /** For swaps: the asset that was received */
  swapTo?: { symbol: string; amount: string };
}

interface HeliusTx {
  signature: string;
  timestamp: number; // unix seconds
  fee: number; // lamports
  feePayer: string;
  transactionError?: { error: string } | null;
  type: string;
  source?: string;
  description?: string;
  nativeTransfers?: Array<{
    fromUserAccount: string;
    toUserAccount: string;
    amount: number; // lamports
  }>;
  tokenTransfers?: Array<{
    fromUserAccount: string;
    toUserAccount: string;
    tokenAmount: number; // human-readable
    mint: string;
    tokenStandard?: string;
  }>;
  events?: {
    compressed?: Array<{
      type?: string;
      newLeafOwner?: string;
      oldLeafOwner?: string;
      assetId?: string;
    }>;
    nft?: {
      buyer?: string;
      seller?: string;
      amount?: number;
      nfts?: Array<{ mint: string; tokenStandard?: string }>;
    };
  };
}

const PAGE_SIZE = 10;
const SIG_BATCH_SIZE = 30; // per-address fetch size (wallet + ATAs)

// Session cache: wallet -> list of owned token account (ATA) pubkeys (with TTL)
interface AtaCacheEntry {
  atas: string[];
  fetchedAt: number;
}
const ataCache = new Map<string, AtaCacheEntry>();
const ATA_TTL_MS = 5 * 60 * 1000;

async function fetchTokenAccounts(walletAddress: string): Promise<string[]> {
  const cached = ataCache.get(walletAddress);
  if (cached && Date.now() - cached.fetchedAt < ATA_TTL_MS) return cached.atas;
  const programs = [
    "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // Token
    "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", // Token-2022
  ];
  // A failed read throws: an ATA list answered as "none" would drop the token
  // transfers from Recent Activity without a word.
  const results = await Promise.all(
    programs.map(async programId => {
      const data = await solanaRpc<{ result?: { value?: { pubkey: string }[] } }>({
        jsonrpc: "2.0",
        id: "atas",
        method: "getTokenAccountsByOwner",
        params: [walletAddress, { programId }, { encoding: "jsonParsed" }],
      });
      const value = data?.result?.value;
      return Array.isArray(value) ? value.map((a: { pubkey: string }) => a.pubkey) : [];
    }),
  );
  const atas = Array.from(new Set(results.flat()));
  ataCache.set(walletAddress, { atas, fetchedAt: Date.now() });
  return atas;
}

interface SigEntry {
  signature: string;
  slot: number;
}

interface SigQuery {
  before?: string;
  until?: string;
  limit?: number;
}

async function fetchSigsForAddress(address: string, q: SigQuery = {}): Promise<SigEntry[]> {
  const options: Record<string, unknown> = { limit: q.limit ?? SIG_BATCH_SIZE };
  if (q.before) options.before = q.before;
  if (q.until) options.until = q.until;
  const data = await solanaRpc<{ result?: unknown }>({
    jsonrpc: "2.0",
    id: "getSigs",
    method: "getSignaturesForAddress",
    params: [address, options],
  });
  const result = Array.isArray(data.result) ? data.result : [];
  return result
    .map((s: { signature: string; slot: number }) => ({ signature: s.signature, slot: s.slot }))
    .filter((s: SigEntry) => s.signature);
}

/**
 * Fetch signatures for wallet + all its ATAs, merged and deduplicated.
 * - `before`: paginate older than this signature
 * - `until`: stop when reaching this signature (incremental fetch of new txs)
 * - `max`: cap output size (default PAGE_SIZE)
 */
async function fetchSignatures(
  walletAddress: string,
  q: { before?: string; until?: string; max?: number } = {},
): Promise<string[]> {
  const atas = await fetchTokenAccounts(walletAddress);
  const addresses = [walletAddress, ...atas];
  const batches = await Promise.all(
    addresses.map(a => fetchSigsForAddress(a, { before: q.before, until: q.until })),
  );
  const dedup = new Map<string, SigEntry>();
  for (const batch of batches) {
    for (const s of batch) if (!dedup.has(s.signature)) dedup.set(s.signature, s);
  }
  const merged = Array.from(dedup.values()).sort((a, b) => (b.slot || 0) - (a.slot || 0));
  return merged.slice(0, q.max ?? PAGE_SIZE).map(s => s.signature);
}

async function parseTransactions(signatures: string[]): Promise<HeliusTx[]> {
  if (signatures.length === 0) return [];
  const data = await solanaParse<HeliusTx[]>(signatures);
  return Array.isArray(data) ? data : [];
}

/** Map common mints → symbol for known stablecoins etc. */
const KNOWN_MINTS: Record<string, string> = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  So11111111111111111111111111111111111111112: "SOL",
};

/**
 * Resolve unknown mints → symbols via Helius DAS `getAssetBatch` (single request).
 * Results cached in-memory for session lifetime.
 */
async function resolveSymbols(mints: string[]): Promise<void> {
  const missing = mints.filter(m => !KNOWN_MINTS[m] && !symbolCache.has(m));
  if (missing.length === 0) return;

  try {
    const data = await solanaRpc<{ result?: unknown }>({
      jsonrpc: "2.0",
      id: "getAssetBatch",
      method: "getAssetBatch",
      params: { ids: missing },
    });
    const results = Array.isArray(data.result) ? data.result : [];
    for (const asset of results) {
      if (!asset?.id) continue;
      const symbol =
        asset?.content?.metadata?.symbol ||
        asset?.token_info?.symbol ||
        asset?.content?.metadata?.name ||
        "TOKEN";
      symbolCache.set(asset.id, symbol);
    }
    // Mark mints not returned as TOKEN so we don't re-query them
    for (const m of missing) {
      if (!symbolCache.has(m)) symbolCache.set(m, "TOKEN");
    }
  } catch (err) {
    console.warn("[useSolanaActivity] resolveSymbols failed:", err);
  }
}

function symbolFor(mint: string): string {
  return KNOWN_MINTS[mint] || symbolCache.get(mint) || "TOKEN";
}

export function parseHeliusTx(tx: HeliusTx, walletAddress: string): ActivityItem | null {
  const isFailed = !!tx.transactionError;
  const timestamp = tx.timestamp * 1000;
  // A Solana transaction's fee payer is always one of its signers: this account
  // signed it when it paid the fee. Base58 compares exactly.
  const signedByAccount = tx.feePayer === walletAddress;

  // Prefer token transfer if present (SPL); fall back to native SOL transfer.
  const myAddr = walletAddress.toLowerCase();

  // A token transfer of ZERO moves nothing and is how address poisoning is
  // planted: anyone can emit one from or to any address, so it is never one of the
  // user's sends or receives. Native dust is cut below (DUST_LAMPORTS).
  const tokenTxs = (tx.tokenTransfers || []).filter(t => t.tokenAmount !== 0);
  const nativeTxs = tx.nativeTransfers || [];

  // SWAP detection: user has both outgoing AND incoming assets (different mints).
  // Prefer largest amount on each side so fee-dust doesn't pollute the detection.
  const myOutToken = tokenTxs
    .filter(t => t.fromUserAccount?.toLowerCase() === myAddr)
    .sort((a, b) => (b.tokenAmount || 0) - (a.tokenAmount || 0))[0];
  const myInToken = tokenTxs
    .filter(t => t.toUserAccount?.toLowerCase() === myAddr)
    .sort((a, b) => (b.tokenAmount || 0) - (a.tokenAmount || 0))[0];
  // Ignore tiny lamport transfers (rent-exempt top-ups, MEV-protection dust, spam)
  const DUST_LAMPORTS = 1_000_000; // 0.001 SOL
  const myOutNative = nativeTxs
    .filter(t => t.fromUserAccount?.toLowerCase() === myAddr && t.amount > DUST_LAMPORTS)
    .sort((a, b) => b.amount - a.amount)[0];
  const myInNative = nativeTxs
    .filter(t => t.toUserAccount?.toLowerCase() === myAddr && t.amount > DUST_LAMPORTS)
    .sort((a, b) => b.amount - a.amount)[0];

  const outAsset = myOutToken
    ? {
        mint: myOutToken.mint,
        symbol: symbolFor(myOutToken.mint),
        amount: String(myOutToken.tokenAmount),
      }
    : myOutNative
      ? {
          mint: "SOL",
          symbol: "SOL",
          amount: withoutFractionZeros((myOutNative.amount / 1e9).toFixed(9)),
        }
      : null;
  const inAsset = myInToken
    ? {
        mint: myInToken.mint,
        symbol: symbolFor(myInToken.mint),
        amount: String(myInToken.tokenAmount),
      }
    : myInNative
      ? {
          mint: "SOL",
          symbol: "SOL",
          amount: withoutFractionZeros((myInNative.amount / 1e9).toFixed(9)),
        }
      : null;

  if (outAsset && inAsset && outAsset.mint !== inAsset.mint) {
    return {
      hash: tx.signature,
      timestamp,
      direction: "swap",
      counterparty: tx.source || tx.type || "",
      tokenSymbol: inAsset.symbol,
      tokenMint: inAsset.mint === "SOL" ? undefined : inAsset.mint,
      amount: inAsset.amount,
      swapFrom: { symbol: outAsset.symbol, amount: outAsset.amount },
      swapTo: { symbol: inAsset.symbol, amount: inAsset.amount },
      fee: withoutFractionZeros((tx.fee / 1e9).toFixed(9)),
      status: isFailed ? "failed" : "confirmed",
      explorerUrl: `https://solscan.io/tx/${tx.signature}`,
      signedByAccount,
    };
  }

  // Only treat as plain Received/Sent when Helius explicitly classified it as TRANSFER.
  // Otherwise (SWAP/UNKNOWN with a stray transfer), it's usually a routing side-effect
  // and showing it as "Received X" is misleading.
  const isExplicitTransfer = !tx.type || tx.type === "TRANSFER";

  // Find a relevant token transfer
  const myTokenTx = tokenTxs.find(
    t => t.fromUserAccount?.toLowerCase() === myAddr || t.toUserAccount?.toLowerCase() === myAddr,
  );

  if (myTokenTx && isExplicitTransfer) {
    const isOut = myTokenTx.fromUserAccount?.toLowerCase() === myAddr;
    const counterparty = isOut ? myTokenTx.toUserAccount : myTokenTx.fromUserAccount;
    return {
      hash: tx.signature,
      timestamp,
      direction: isOut ? "out" : "in",
      counterparty: counterparty || "",
      tokenSymbol: symbolFor(myTokenTx.mint),
      tokenMint: myTokenTx.mint,
      amount: String(myTokenTx.tokenAmount),
      fee: withoutFractionZeros((tx.fee / 1e9).toFixed(9)),
      status: isFailed ? "failed" : "confirmed",
      explorerUrl: `https://solscan.io/tx/${tx.signature}`,
      signedByAccount,
    };
  }

  // Native SOL transfer — ignore dust (1-lamport spam transfers)
  const myNativeTx = nativeTxs.find(
    t =>
      (t.fromUserAccount?.toLowerCase() === myAddr || t.toUserAccount?.toLowerCase() === myAddr) &&
      t.amount > DUST_LAMPORTS,
  );

  if (myNativeTx && isExplicitTransfer) {
    const isOut = myNativeTx.fromUserAccount?.toLowerCase() === myAddr;
    const counterparty = isOut ? myNativeTx.toUserAccount : myNativeTx.fromUserAccount;
    return {
      hash: tx.signature,
      timestamp,
      direction: isOut ? "out" : "in",
      counterparty: counterparty || "",
      tokenSymbol: "SOL",
      amount: withoutFractionZeros((myNativeTx.amount / 1e9).toFixed(9)),
      fee: withoutFractionZeros((tx.fee / 1e9).toFixed(9)),
      status: isFailed ? "failed" : "confirmed",
      explorerUrl: `https://solscan.io/tx/${tx.signature}`,
      signedByAccount,
    };
  }

  // Compressed NFT transfer (cNFT)
  const cNft = tx.events?.compressed?.find(
    c => c.oldLeafOwner?.toLowerCase() === myAddr || c.newLeafOwner?.toLowerCase() === myAddr,
  );
  if (cNft) {
    const isOut = cNft.oldLeafOwner?.toLowerCase() === myAddr;
    const counterparty = isOut ? cNft.newLeafOwner : cNft.oldLeafOwner;
    return {
      hash: tx.signature,
      timestamp,
      direction: isOut ? "out" : "in",
      counterparty: counterparty || "",
      tokenSymbol: "cNFT",
      tokenMint: cNft.assetId,
      amount: "1",
      fee: withoutFractionZeros((tx.fee / 1e9).toFixed(9)),
      status: isFailed ? "failed" : "confirmed",
      explorerUrl: `https://solscan.io/tx/${tx.signature}`,
      signedByAccount,
    };
  }

  // NFT sale/listing/purchase
  const nftEvt = tx.events?.nft;
  if (nftEvt && (nftEvt.buyer || nftEvt.seller)) {
    const isBuyer = nftEvt.buyer?.toLowerCase() === myAddr;
    const isSeller = nftEvt.seller?.toLowerCase() === myAddr;
    if (isBuyer || isSeller) {
      const counterparty = isBuyer ? nftEvt.seller : nftEvt.buyer;
      const mint = nftEvt.nfts?.[0]?.mint;
      return {
        hash: tx.signature,
        timestamp,
        direction: isBuyer ? "in" : "out",
        counterparty: counterparty || "",
        tokenSymbol: "NFT",
        tokenMint: mint,
        amount: nftEvt.amount ? withoutFractionZeros((nftEvt.amount / 1e9).toFixed(9)) : "1",
        fee: withoutFractionZeros((tx.fee / 1e9).toFixed(9)),
        status: isFailed ? "failed" : "confirmed",
        explorerUrl: `https://solscan.io/tx/${tx.signature}`,
        signedByAccount,
      };
    }
  }

  console.log(
    `[useSolanaActivity] skipping tx (type=${tx.type}, nativeTx=${tx.nativeTransfers?.length ?? 0}, tokenTx=${tx.tokenTransfers?.length ?? 0})`,
  );
  return null;
}

interface UseSolanaActivityReturn {
  items: ActivityItem[];
  loading: boolean;
  hasMore: boolean;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  error: string | null;
  /**
   * The helius relay budget is spent until this instant (ms), or null: a pause
   * with an end, not a failed read (relayPause.ts). Nothing is asked before it.
   */
  pausedUntil: number | null;
}

export function useSolanaActivity(walletAddress: string | null): UseSolanaActivityReturn {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const loadingRef = useRef(false);
  const oldestSigRef = useRef<string | null>(null);
  const newestSigRef = useRef<string | null>(null);
  const hydratedRef = useRef(false);

  /** Parse a batch of signatures → ActivityItems (also pre-resolves token symbols). */
  const parseSignatures = useCallback(
    async (sigs: string[]): Promise<ActivityItem[]> => {
      if (!walletAddress || sigs.length === 0) return [];
      const raw = await parseTransactions(sigs);

      const lowerAddr = walletAddress.toLowerCase();
      const mintsNeeded = new Set<string>();
      for (const tx of raw) {
        for (const t of tx.tokenTransfers || []) {
          if (
            t.mint &&
            (t.fromUserAccount?.toLowerCase() === lowerAddr ||
              t.toUserAccount?.toLowerCase() === lowerAddr)
          ) {
            mintsNeeded.add(t.mint);
          }
        }
      }
      if (mintsNeeded.size > 0) await resolveSymbols(Array.from(mintsNeeded));

      const parsed: ActivityItem[] = [];
      for (const tx of raw) {
        const item = parseHeliusTx(tx, walletAddress);
        if (item) parsed.push(item);
      }
      return parsed;
    },
    [walletAddress],
  );

  /** Full refresh: load persisted cache → fetch only NEW sigs via `until` → prepend. */
  const refresh = useCallback(async () => {
    if (!walletAddress || loadingRef.current) return;
    const userId = authStore.getState().userId;
    loadingRef.current = true;
    setError(null);

    // Hydrate from disk on first call so the user sees something immediately.
    let currentItems: ActivityItem[] = items;
    if (!hydratedRef.current) {
      const cache = await loadActivityCache(walletAddress);
      if (cache?.items?.length) {
        currentItems = cache.items;
        setItems(cache.items);
        newestSigRef.current = cache.newestSig ?? cache.items[0]?.hash ?? null;
        oldestSigRef.current = cache.items[cache.items.length - 1]?.hash ?? null;
        // Rows stored before the kept set existed feed it too (once; a row
        // already recorded changes nothing).
        if (userId) void recordProvenSends(userId, "solana", walletAddress, cache.items);
      }
      hydratedRef.current = true;
    }

    // Not before the pause ends: the doors would refuse it anyway, and the
    // screen keeps saying when (relayPause.ts). What the disk holds is shown.
    const pausedAt = relayPausedUntil("helius", Date.now());
    setPausedUntil(pausedAt);
    if (pausedAt !== null) {
      loadingRef.current = false;
      return;
    }
    setLoading(true);
    try {
      const until = newestSigRef.current ?? undefined;
      console.log(`[useSolanaActivity] refresh${until ? " (incremental)" : " (full)"}`);
      const sigs = await fetchSignatures(walletAddress, {
        until,
        max: until ? SIG_BATCH_SIZE : PAGE_SIZE,
      });
      console.log(`[useSolanaActivity] ${sigs.length} new signatures`);
      if (sigs.length === 0) {
        if (!until) setHasMore(false);
        return;
      }

      const newParsed = await parseSignatures(sigs);

      // Dedupe against existing (handles edge cases at the `until` boundary).
      const seen = new Set(currentItems.map(i => i.hash));
      const fresh = newParsed.filter(i => !seen.has(i.hash));
      if (fresh.length === 0) return;
      // A new confirmed incoming transfer: the chain's NFTs are read again.
      if (activityShowsNewIncoming(currentItems.length, fresh)) {
        DeviceEventEmitter.emit(WALLET_CHAIN_RECEIVED_EVENT, "solana");
      }
      // The fee payer's sends go to the account's kept set.
      if (userId) void recordProvenSends(userId, "solana", walletAddress, fresh);

      const merged = [...fresh, ...currentItems].sort((a, b) => b.timestamp - a.timestamp);
      setItems(merged);
      newestSigRef.current = merged[0]?.hash ?? newestSigRef.current;
      oldestSigRef.current = merged[merged.length - 1]?.hash ?? oldestSigRef.current;
      if (currentItems.length === 0) setHasMore(sigs.length === PAGE_SIZE);

      await saveActivityCache(walletAddress, {
        items: merged,
        newestSig: newestSigRef.current,
        updatedAt: Date.now(),
      });
    } catch (err) {
      if (err instanceof WalletRelayPausedError) {
        setPausedUntil(err.resumeAt);
      } else {
        console.warn("[useSolanaActivity] refresh failed:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch activity");
      }
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [walletAddress, items, parseSignatures]);

  /** Load older txs: fetch with `before=oldestSig`. */
  const loadMore = useCallback(async () => {
    if (!walletAddress || !hasMore || loadingRef.current || !oldestSigRef.current) return;
    if (relayPausedUntil("helius", Date.now()) !== null) return;
    const userId = authStore.getState().userId;
    loadingRef.current = true;
    setLoading(true);
    try {
      const sigs = await fetchSignatures(walletAddress, {
        before: oldestSigRef.current,
        max: PAGE_SIZE,
      });
      if (sigs.length === 0) {
        setHasMore(false);
        return;
      }
      const newParsed = await parseSignatures(sigs);
      const seen = new Set(items.map(i => i.hash));
      const fresh = newParsed.filter(i => !seen.has(i.hash));
      if (fresh.length === 0) {
        setHasMore(false);
        return;
      }
      if (userId) void recordProvenSends(userId, "solana", walletAddress, fresh);
      const merged = [...items, ...fresh].sort((a, b) => b.timestamp - a.timestamp);
      setItems(merged);
      oldestSigRef.current = merged[merged.length - 1]?.hash ?? oldestSigRef.current;
      setHasMore(sigs.length === PAGE_SIZE);

      await saveActivityCache(walletAddress, {
        items: merged,
        newestSig: newestSigRef.current,
        updatedAt: Date.now(),
      });
    } catch (err) {
      console.warn("[useSolanaActivity] loadMore failed:", err);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [walletAddress, hasMore, items, parseSignatures]);

  // Initial fetch on mount / address change
  useEffect(() => {
    if (!walletAddress) return;
    hydratedRef.current = false;
    newestSigRef.current = null;
    oldestSigRef.current = null;
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress]);

  // Auto-refresh when PendingTxWatcher confirms a tx and emits "wallet:refresh"
  // (also fires on user pull-to-refresh, balance refresh, etc.)
  useEffect(() => {
    if (!walletAddress) return;
    // `refresh` names its own failures (the error state, the pause).
    const sub = DeviceEventEmitter.addListener("wallet:refresh", () => void refresh());
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress]);

  // A pause that ended is asked again: its end re-renders here
  // (useRelayPauseVersion), and nothing else would ask.
  const pauseVersion = useRelayPauseVersion();
  useEffect(() => {
    if (pausedUntil !== null && Date.now() >= pausedUntil) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pauseVersion]);

  // Merge pending txs at the top, dedupe by hash (RPC version wins so confirmed
  // entries from Helius supersede any in-flight pending records).
  const pending = usePendingTxsForChain("solana");
  const mergedItems = useMemo(() => {
    if (pending.length === 0) return items;
    const rpcHashes = new Set(items.map(i => i.hash));
    const onlyPending = pending.filter(p => !rpcHashes.has(p.hash));
    return [...onlyPending, ...items].sort((a, b) => b.timestamp - a.timestamp);
  }, [items, pending]);

  // Marked on what is drawn, against the account's kept set, its own address
  // and the proven sends on screen.
  const kept = useKnownRecipients("solana", walletAddress, true);
  const marked = useMemo(() => {
    const compared = [
      ...(kept.state === "read" ? kept.addresses : []),
      ...(walletAddress ? [walletAddress] : []),
    ];
    return markLookalikes(mergedItems, "solana", compared);
  }, [mergedItems, kept, walletAddress]);

  return { items: marked, loading, hasMore, refresh, loadMore, error, pausedUntil };
}
