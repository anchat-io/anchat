/**
 * useEvmActivity Hook
 *
 * Fetches EVM transaction history via Alchemy's `alchemy_getAssetTransfers`.
 * Supports Ethereum mainnet (1) and Base (8453).
 *
 * Two parallel calls per refresh (incoming + outgoing), merged and sorted desc.
 * No ATA gymnastics — ERC-20 Transfer events reference user addresses directly.
 *
 * API docs: https://docs.alchemy.com/reference/alchemy-getassettransfers
 */

import { activityShowsNewIncoming, WALLET_CHAIN_RECEIVED_EVENT } from "../nftChains";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { relayPausedUntil, useRelayPauseVersion, WalletRelayPausedError } from "../relayPause";
import { DeviceEventEmitter } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { evmRpc, evmChainName } from "@/features/wallet/rpc/walletRpc";
import { formatUserError } from "@/shared/errorMessages";
import type { ActivityItem } from "./useSolanaActivity";
import { usePendingTxsForChain } from "../state/pendingTxStore";
import { markLookalikes } from "../activityLookalike";
import { knownRecipientChain, proveOwnSends, type EvmTxFacts } from "../knownRecipients";
import { recordProvenSends } from "../knownRecipientStore";
import { useKnownRecipients } from "./useKnownRecipients";
import { authStore } from "@/state/stores/authStore";
import { logger } from "@/infrastructure/logger";
import { retireActivityCaches } from "../activityCacheRetire";

const PAGE_SIZE = 10;
// v2: v1 rows may hold zero-value bait the screen no longer draws.
// v3: v2 rows do not say whether this account signed them
// (`signedByAccount`), and a cached row is never parsed again.
// v4: a v3 row stored "no such transaction" as not
// signed, and proved a token row by its sender alone, not by the recipient its
// calldata names.
const ACTIVITY_CACHE_PREFIX = "evm-activity-v4:";
const RETIRED_CACHE_PREFIXES = ["evm-activity-v2:", "evm-activity-v3:"] as const;
const ACTIVITY_CACHE_MAX_ITEMS = 200;
/** Signer questions in flight at once (bounded, never serial). */
const PROOF_CONCURRENCY = 3;
/** Held rows whose signer is still unknown, asked again per refresh at most. */
const PROOF_RETRY_MAX = 10;

interface PersistedActivity {
  items: ActivityItem[];
  updatedAt: number;
}

/** What the disk holds, or null; an unreadable cache is logged and drawn as none, then fetched. */
async function loadActivityCache(key: string): Promise<PersistedActivity | null> {
  retireActivityCaches(RETIRED_CACHE_PREFIXES);
  try {
    const raw = await AsyncStorage.getItem(ACTIVITY_CACHE_PREFIX + key);
    return raw ? (JSON.parse(raw) as PersistedActivity) : null;
  } catch (err) {
    logger.warn("wallet.activity_cache_unread", { chain: "evm", error: String(err) });
    return null;
  }
}

async function saveActivityCache(key: string, data: PersistedActivity): Promise<void> {
  try {
    const trimmed: PersistedActivity = {
      ...data,
      items: data.items.slice(0, ACTIVITY_CACHE_MAX_ITEMS),
    };
    await AsyncStorage.setItem(ACTIVITY_CACHE_PREFIX + key, JSON.stringify(trimmed));
  } catch (err) {
    // The rows on screen stand; the next refresh writes them again.
    logger.warn("wallet.activity_cache_unwritten", { chain: "evm", error: String(err) });
  }
}

export interface AlchemyTransfer {
  blockNum: string;
  uniqueId?: string;
  hash: string;
  from: string;
  to: string;
  value: number | null;
  asset: string | null;
  category: "external" | "erc20" | "erc721" | "erc1155" | "internal" | "specialnft";
  rawContract?: { address?: string | null; decimal?: string | null; value?: string | null };
  metadata?: { blockTimestamp?: string };
  erc721TokenId?: string | null;
  erc1155Metadata?: Array<{ tokenId: string; value: string }> | null;
}

const CATEGORIES_MAINNET = ["external", "erc20", "erc721", "erc1155"];
// Base and other L2s don't support the "internal" category — Alchemy errors
// if we pass it, so we stick to external/erc20/nfts there too.

function chainExplorer(chainId: number, hash: string): string {
  if (chainId === 8453) return `https://basescan.org/tx/${hash}`;
  return `https://etherscan.io/tx/${hash}`;
}

async function getAssetTransfers(
  chainId: number,
  params: Record<string, unknown>,
): Promise<{ transfers: AlchemyTransfer[]; pageKey?: string }> {
  const chain = evmChainName(chainId);
  if (!chain)
    throw new Error(
      formatUserError({ message: "Couldn't load transactions. Try again.", code: "WALLET-011" }),
    );
  // Routed through the JWT-gated rpc-evm serverless proxy (Alchemy key in
  // namespace secrets, never in the bundle) instead of a key-bearing direct URL.
  const data = await evmRpc<{
    error?: { message?: string };
    result?: { transfers?: AlchemyTransfer[]; pageKey?: string };
  }>(chain, {
    jsonrpc: "2.0",
    id: "transfers",
    method: "alchemy_getAssetTransfers",
    params: [params],
  });
  if (data?.error)
    throw new Error(
      formatUserError({ message: "Couldn't load transactions. Try again.", code: "WALLET-011" }),
    );
  return {
    transfers: Array.isArray(data?.result?.transfers) ? data.result.transfers : [],
    pageKey: data?.result?.pageKey,
  };
}

/**
 * A transfer that moved nothing. Proven from the amount the chain recorded
 * (`rawContract.value`, a hex integer, whatever the token's decimals) or, failing
 * that, from the value Alchemy computed. An amount that is ABSENT is not zero:
 * such a transfer is kept, and says what it can.
 */
function movedNothing(t: AlchemyTransfer): boolean {
  if (t.category === "erc721") return false;
  if (t.category === "erc1155") {
    const meta = Array.isArray(t.erc1155Metadata) ? t.erc1155Metadata[0] : null;
    return meta != null && /^0x0*$/i.test(meta.value || "0x0");
  }
  const raw = t.rawContract?.value;
  if (raw != null) return /^0x0*$/i.test(raw);
  return t.value === 0;
}

export function parseTransfer(
  t: AlchemyTransfer,
  walletAddress: string,
  chainId: number,
): ActivityItem | null {
  const myAddr = walletAddress.toLowerCase();
  const isOut = t.from?.toLowerCase() === myAddr;
  const isIn = t.to?.toLowerCase() === myAddr;
  if (!isOut && !isIn) return null;

  // A zero-value transfer is the bait of address poisoning: a bot emits
  // one FROM the victim's address TO a lookalike of the friend they just paid, and
  // the row reads "you sent 0 to 0x6a35…fb23". Anyone can emit it, so it is never
  // one of the user's sends or receives, and it is not drawn. `excludeZeroValue`
  // is asked of Alchemy too, and did not keep this one out.
  if (movedNothing(t)) return null;

  // Timestamp: Alchemy returns ISO string in metadata.blockTimestamp, else derive from blockNum.
  const ts = t.metadata?.blockTimestamp ? Date.parse(t.metadata.blockTimestamp) : Date.now();

  // Amount: for NFTs we show "1", else use transfer value.
  let amount = "0";
  let symbol = t.asset || "TOKEN";
  if (t.category === "erc721") {
    amount = "1";
    symbol = t.asset || "NFT";
  } else if (t.category === "erc1155") {
    const meta = Array.isArray(t.erc1155Metadata) ? t.erc1155Metadata[0] : null;
    amount = meta ? String(parseInt(meta.value || "0x0", 16)) : "1";
    symbol = t.asset || "NFT";
  } else if (t.value != null) {
    amount = String(t.value);
  }

  return {
    hash: t.hash,
    timestamp: ts,
    // An `external` transfer IS the transaction, its `from` the key that signed
    // it. Any other row's `from` is what a contract's event says, which a
    // counterfeit token emits at will: its signer is settled by `proveOwnSends`
    // from the transaction itself.
    ...(t.category === "external" ? { signedByAccount: isOut } : {}),
    direction: isOut ? "out" : "in",
    counterparty: (isOut ? t.to : t.from) || "",
    tokenSymbol: symbol,
    tokenMint: t.rawContract?.address || undefined,
    amount,
    status: "confirmed",
    explorerUrl: chainExplorer(chainId, t.hash),
  };
}

/**
 * What the chain says of transaction `hash` — its sender (`from`, the key that
 * signed it), what it calls (`to`) and its calldata (`input`) — or null when the
 * network has no such transaction. An error answer or a malformed one throws.
 */
export async function transactionFacts(chainId: number, hash: string): Promise<EvmTxFacts | null> {
  const chain = evmChainName(chainId);
  if (!chain) throw new Error(`no EVM endpoint for chain ${chainId}`);
  const res = await evmRpc<{
    result?: { from?: unknown; to?: unknown; input?: unknown } | null;
    error?: { message?: string };
  }>(chain, {
    jsonrpc: "2.0",
    id: "tx-sender",
    method: "eth_getTransactionByHash",
    params: [hash],
  });
  if (res?.error) {
    throw new Error(`eth_getTransactionByHash on ${chain}: ${res.error.message ?? "error"}`);
  }
  if (res?.result === null) return null;
  const { from, to, input } = res?.result ?? {};
  if (typeof from !== "string") {
    throw new Error(`eth_getTransactionByHash on ${chain}: no sender in the answer`);
  }
  if ((to !== null && typeof to !== "string") || typeof input !== "string") {
    throw new Error(`eth_getTransactionByHash on ${chain}: no call in the answer`);
  }
  return { from, to, input };
}

/**
 * One row per transaction, the outgoing one first: the in and out queries can
 * both name a transaction (a swap, a transfer to self), and the row this
 * account sent is the one that proves a recipient.
 */
export function oneRowPerTransaction(
  transfers: readonly AlchemyTransfer[],
  walletAddress: string,
): AlchemyTransfer[] {
  const own = walletAddress.toLowerCase();
  const byHash = new Map<string, AlchemyTransfer>();
  for (const t of transfers) {
    const held = byHash.get(t.hash);
    if (!held || (held.from?.toLowerCase() !== own && t.from?.toLowerCase() === own)) {
      byHash.set(t.hash, t);
    }
  }
  return [...byHash.values()];
}

interface UseEvmActivityReturn {
  items: ActivityItem[];
  loading: boolean;
  hasMore: boolean;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  error: string | null;
  /**
   * The alchemy relay budget is spent until this instant (ms), or null: a pause
   * with an end, not a failed read (relayPause.ts). Nothing is asked before it.
   */
  pausedUntil: number | null;
}

export function useEvmActivity(
  walletAddress: string | null,
  chainId: number,
): UseEvmActivityReturn {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);

  const loadingRef = useRef(false);
  const pageKeyInRef = useRef<string | null>(null);
  const pageKeyOutRef = useRef<string | null>(null);
  const hydratedRef = useRef(false);

  const cacheKey = walletAddress ? `${chainId}:${walletAddress.toLowerCase()}` : "";

  /** Fetch one batch: incoming + outgoing in parallel, merge + sort desc. */
  const fetchBatch = useCallback(
    async (opts: { fresh: boolean }): Promise<{ items: ActivityItem[]; done: boolean }> => {
      if (!walletAddress) return { items: [], done: true };
      const baseParams: Record<string, unknown> = {
        fromBlock: "0x0",
        toBlock: "latest",
        category: CATEGORIES_MAINNET,
        order: "desc",
        maxCount: `0x${PAGE_SIZE.toString(16)}`,
        withMetadata: true,
        excludeZeroValue: true,
      };

      const inParams: Record<string, unknown> = { ...baseParams, toAddress: walletAddress };
      const outParams: Record<string, unknown> = { ...baseParams, fromAddress: walletAddress };
      if (!opts.fresh && pageKeyInRef.current) inParams.pageKey = pageKeyInRef.current;
      if (!opts.fresh && pageKeyOutRef.current) outParams.pageKey = pageKeyOutRef.current;

      // A failed half fails the batch: an RPC error answered as "no transfers" is
      // what drew "No activity yet" over an unread wallet.
      const [inRes, outRes] = await Promise.all([
        getAssetTransfers(chainId, inParams),
        getAssetTransfers(chainId, outParams),
      ]);

      pageKeyInRef.current = inRes.pageKey ?? null;
      pageKeyOutRef.current = outRes.pageKey ?? null;

      // Every row of both pages is kept: both page keys moved past them, so a
      // row cut here would never be fetched again.
      const parsed: ActivityItem[] = [];
      for (const t of oneRowPerTransaction(
        [...outRes.transfers, ...inRes.transfers],
        walletAddress,
      )) {
        const item = parseTransfer(t, walletAddress, chainId);
        if (item) parsed.push(item);
      }
      parsed.sort((a, b) => b.timestamp - a.timestamp);
      const done = !inRes.pageKey && !outRes.pageKey;
      return { items: parsed, done };
    },
    [walletAddress, chainId],
  );

  /**
   * Settles the signer of every outgoing row of `rows`: from the row
   * `held` already settled, else asked of the chain, bounded in parallel. An
   * unanswered row stays unproven, named, and is asked again at the next
   * refresh; it fails nothing.
   */
  const settle = useCallback(
    (rows: ActivityItem[], held: ReadonlyMap<string, ActivityItem>) => {
      if (!walletAddress) return Promise.resolve(rows);
      return proveOwnSends(rows, walletAddress, hash => transactionFacts(chainId, hash), {
        held,
        concurrency: PROOF_CONCURRENCY,
        onLookupFailed: (_hash, err) =>
          logger.warn("wallet.signer_lookup_failed", {
            chain_id: chainId,
            paused: err instanceof WalletRelayPausedError,
            error: err instanceof Error ? err.message : String(err),
          }),
      });
    },
    [walletAddress, chainId],
  );

  /** The proven sends of `rows` go to the account's kept set. */
  const keepProvenSends = useCallback(
    (userId: string | null, rows: readonly ActivityItem[]) => {
      const chain = knownRecipientChain(chainId);
      if (!walletAddress || !userId || !chain) return;
      void recordProvenSends(userId, chain, walletAddress, rows);
    },
    [walletAddress, chainId],
  );

  const refresh = useCallback(async () => {
    if (!walletAddress || !cacheKey || loadingRef.current) return;
    const userId = authStore.getState().userId;
    loadingRef.current = true;
    setError(null);

    let currentItems = items;
    if (!hydratedRef.current) {
      const cache = await loadActivityCache(cacheKey);
      if (cache?.items?.length) {
        currentItems = cache.items;
        setItems(cache.items);
        keepProvenSends(userId, cache.items);
      }
      hydratedRef.current = true;
    }

    // Not before the pause ends: the doors would refuse it anyway, and the
    // screen keeps saying when (relayPause.ts). What the disk holds is shown.
    const pausedAt = relayPausedUntil("alchemy", Date.now());
    setPausedUntil(pausedAt);
    if (pausedAt !== null) {
      loadingRef.current = false;
      return;
    }
    setLoading(true);
    try {
      pageKeyInRef.current = null;
      pageKeyOutRef.current = null;
      const batch = await fetchBatch({ fresh: true });

      // Only rows this device does not hold are proven; a held row carries its
      // verdict, and a held row still unproven is asked again.
      const held = new Map(currentItems.map(i => [i.hash, i]));
      const fresh = batch.items.filter(i => !held.has(i.hash));
      const retry = currentItems
        .filter(i => i.direction === "out" && i.signedByAccount === undefined)
        .slice(0, PROOF_RETRY_MAX);
      const settled = await settle([...fresh, ...retry], held);
      const settledByHash = new Map(settled.map(i => [i.hash, i]));

      // Merge fresh with existing, sort desc, persist.
      const merged = [
        ...settled.filter(i => !held.has(i.hash)),
        ...currentItems.map(i => settledByHash.get(i.hash) ?? i),
      ].sort((a, b) => b.timestamp - a.timestamp);
      setItems(merged);
      keepProvenSends(userId, settled);
      // A new confirmed incoming transfer: the chain's NFTs are read again.
      const nftChain = evmChainName(chainId);
      if (
        nftChain &&
        activityShowsNewIncoming(
          currentItems.length,
          settled.filter(i => !held.has(i.hash)),
        )
      ) {
        DeviceEventEmitter.emit(WALLET_CHAIN_RECEIVED_EVENT, nftChain);
      }
      if (currentItems.length === 0) setHasMore(!batch.done);
      await saveActivityCache(cacheKey, { items: merged, updatedAt: Date.now() });
    } catch (err) {
      if (err instanceof WalletRelayPausedError) {
        setPausedUntil(err.resumeAt);
      } else {
        console.warn("[useEvmActivity] refresh failed:", err);
        setError(err instanceof Error ? err.message : "Failed to fetch activity");
      }
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [walletAddress, cacheKey, items, fetchBatch, settle, keepProvenSends]);

  const loadMore = useCallback(async () => {
    if (!walletAddress || !cacheKey || loadingRef.current || !hasMore) return;
    if (relayPausedUntil("alchemy", Date.now()) !== null) return;
    if (!pageKeyInRef.current && !pageKeyOutRef.current) {
      setHasMore(false);
      return;
    }
    const userId = authStore.getState().userId;
    loadingRef.current = true;
    setLoading(true);
    try {
      const batch = await fetchBatch({ fresh: false });
      const held = new Map(items.map(i => [i.hash, i]));
      const unseen = batch.items.filter(i => !held.has(i.hash));
      if (unseen.length === 0) {
        setHasMore(false);
        return;
      }
      const fresh = await settle(unseen, held);
      keepProvenSends(userId, fresh);
      const merged = [...items, ...fresh].sort((a, b) => b.timestamp - a.timestamp);
      setItems(merged);
      setHasMore(!batch.done);
      await saveActivityCache(cacheKey, { items: merged, updatedAt: Date.now() });
    } catch (err) {
      console.warn("[useEvmActivity] loadMore failed:", err);
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [walletAddress, cacheKey, hasMore, items, fetchBatch, settle, keepProvenSends]);

  useEffect(() => {
    if (!walletAddress) return;
    hydratedRef.current = false;
    pageKeyInRef.current = null;
    pageKeyOutRef.current = null;
    setItems([]);
    setHasMore(true);
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress, chainId]);

  // Auto-refresh on "wallet:refresh" event (PendingTxWatcher confirm,
  // balance refresh, pull-to-refresh, etc.)
  useEffect(() => {
    if (!walletAddress) return;
    // `refresh` names its own failures (the error state, the pause).
    const sub = DeviceEventEmitter.addListener("wallet:refresh", () => void refresh());
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress, chainId]);

  // A pause that ended is asked again: its end re-renders here
  // (useRelayPauseVersion), and nothing else would ask.
  const pauseVersion = useRelayPauseVersion();
  useEffect(() => {
    if (pausedUntil !== null && Date.now() >= pausedUntil) void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pauseVersion]);

  // Merge pending txs at the top, dedupe by hash (RPC version wins).
  const pending = usePendingTxsForChain(chainId);
  const mergedItems = useMemo(() => {
    if (pending.length === 0) return items;
    const rpcHashes = new Set(items.map(i => i.hash.toLowerCase()));
    const onlyPending = pending.filter(p => !rpcHashes.has(p.hash.toLowerCase()));
    return [...onlyPending, ...items].sort((a, b) => b.timestamp - a.timestamp);
  }, [items, pending]);

  // Marked on what is drawn, against the account's kept set, its own address
  // and the proven sends on screen. Until the kept
  // set is read, the screen's own proven sends are what can be said.
  const kept = useKnownRecipients("evm", walletAddress, true);
  const marked = useMemo(() => {
    const compared = [
      ...(kept.state === "read" ? kept.addresses : []),
      ...(walletAddress ? [walletAddress] : []),
    ];
    return markLookalikes(mergedItems, "evm", compared);
  }, [mergedItems, kept, walletAddress]);

  return { items: marked, loading, hasMore, refresh, loadMore, error, pausedUntil };
}
