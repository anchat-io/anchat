/**
 * useBtcActivity Hook
 *
 * The account's Bitcoin activity from the wallet SDK's ledger-wide history
 * (`getTransactionHistoryReport`): every address of the HD
 * ledger, change included, so a send's change is never counted as sent and a spend from a change
 * address is listed. The SDK reads the explorer through rpc-btc-http (the WalletProvider's
 * `fetch`), so the explorer sees the gateway, never the phone's IP next to an address. It reads the ledger the balance's scan fills (`scanBtcLedger`, shared, at most
 * every two minutes): no scan of its own. The read itself asks the explorer once per address the
 * ledger has used, so a mount within READ_FRESH_MS of the last read asks nothing.
 *
 * A ledger only partly scanned can lack transactions: the list then says so (`partial`), never
 * passing a short list off as the account's whole history.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { relayPausedUntil, useRelayPauseVersion, WalletRelayPausedError } from "../relayPause";
import { DeviceEventEmitter } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ActivityItem } from "./useSolanaActivity";
import { usePendingTxsForChain } from "../state/pendingTxStore";
import { useAccount, useWallet, useWalletContext } from "@rootwallet-io/root/react";
import { btcRowOfHistory, type BtcHistoryItem } from "../btcHistory";
import { scanBtcLedger } from "./useWalletBalance";
import { markLookalikes } from "../activityLookalike";
import { retireActivityCaches } from "../activityCacheRetire";
import { useKnownRecipients } from "./useKnownRecipients";
import { logger } from "@/infrastructure/logger";

const PAGE_SIZE = 10;

/** Said above the list while the ledger is only partly scanned (a short list is not the whole). */
export const BTC_ACTIVITY_PARTIAL =
  "Your Bitcoin addresses are still being checked: older activity may not be listed yet.";
// v2: v1 rows do not say who signed an outgoing row.
// v3: v2 rows came from the anchor alone and counted a send's change as sent.
const ACTIVITY_CACHE_PREFIX = "btc-activity-v3:";
const RETIRED_CACHE_PREFIXES = ["btc-activity-v1:", "btc-activity-v2:"] as const;
const ACTIVITY_CACHE_MAX_ITEMS = 200;

/**
 * A history read asks the explorer once per address the ledger has used:
 * one an account read in the last READ_FRESH_MS is not asked again on a mount, only on an ask
 * (pull to refresh, a confirmed send, load more). The scan's own bound, the same two minutes.
 */
const READ_FRESH_MS = 2 * 60 * 1000;
const lastReadAt = new Map<string, number>();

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
    logger.warn("wallet.activity_cache_unread", { chain: "bitcoin", error: String(err) });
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
    logger.warn("wallet.activity_cache_unwritten", { chain: "bitcoin", error: String(err) });
  }
}

/** The account's newest `limit` rows, and whether the ledger they come from is complete. */
async function fetchLedgerRows(
  wallet: ReturnType<typeof useWalletContext>["wallet"],
  accountId: string,
  limit: number,
): Promise<{ rows: ActivityItem[]; complete: boolean; got: number }> {
  await scanBtcLedger(wallet, accountId);
  const report = await wallet.getTransactionHistoryReport(accountId, { chain: "bitcoin", limit });
  const completeness = report.completeness.find(c => c.chain === "bitcoin")?.completeness;
  const rows = report.transactions
    .map(t => btcRowOfHistory(t as unknown as BtcHistoryItem))
    .filter((x): x is ActivityItem => x !== null)
    .sort((a, b) => b.timestamp - a.timestamp);
  return { rows, complete: completeness?.kind === "complete", got: report.transactions.length };
}

interface UseBtcActivityReturn {
  items: ActivityItem[];
  loading: boolean;
  hasMore: boolean;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  error: string | null;
  /**
   * The esplora relay budget is spent until this instant (ms), or null: a pause
   * with an end, not a failed read (relayPause.ts). Nothing is asked before it.
   */
  pausedUntil: number | null;
  /** The ledger is only partly scanned: older activity may be missing from the list. */
  partial: boolean;
}

export function useBtcActivity(walletAddress: string | null): UseBtcActivityReturn {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pausedUntil, setPausedUntil] = useState<number | null>(null);
  const [partial, setPartial] = useState(false);
  const loadingRef = useRef(false);
  const hydratedRef = useRef(false);
  // How many of the newest rows the list holds: a page more each "load more" (the SDK's history
  // is the newest `limit`, so a page is asking for more).
  const limitRef = useRef(PAGE_SIZE);
  const { wallet } = useWalletContext();
  const { isUnlocked } = useWallet();
  const accountId = useAccount().activeAccount?.id ?? null;

  const read = useCallback(
    async (limit: number): Promise<boolean> => {
      if (!walletAddress || !accountId || !isUnlocked) return false;
      // Not before the pause ends: the doors would refuse it anyway, and the
      // screen keeps saying when (relayPause.ts). What the disk holds is shown.
      const pausedAt = relayPausedUntil("esplora", Date.now());
      setPausedUntil(pausedAt);
      if (pausedAt !== null) return false;
      setLoading(true);
      try {
        const { rows, complete, got } = await fetchLedgerRows(wallet, accountId, limit);
        // The ledger's rows replace what the list held (the cache drawn meanwhile included);
        // this device's own sends not yet on the chain are merged below (pending).
        setItems(rows);
        setPartial(!complete);
        setHasMore(got >= limit);
        lastReadAt.set(accountId, Date.now());
        await saveActivityCache(walletAddress, { items: rows, updatedAt: Date.now() });
        return true;
      } catch (err) {
        if (err instanceof WalletRelayPausedError) {
          setPausedUntil(err.resumeAt);
        } else {
          logger.warn("wallet.activity_read_failed", { chain: "bitcoin", error: String(err) });
          setError(err instanceof Error ? err.message : "Failed to fetch activity");
        }
        return false;
      } finally {
        setLoading(false);
      }
    },
    [walletAddress, accountId, isUnlocked, wallet],
  );

  /** `asked`: a person's or an event's ask; a mount reads only past READ_FRESH_MS. */
  const refresh = useCallback(
    async (asked: boolean = true) => {
      if (!walletAddress || loadingRef.current) return;
      loadingRef.current = true;
      setError(null);
      try {
        if (!hydratedRef.current) {
          const cache = await loadActivityCache(walletAddress);
          if (cache?.items?.length) setItems(cache.items);
          hydratedRef.current = true;
        }
        const last = accountId ? lastReadAt.get(accountId) : undefined;
        if (!asked && last !== undefined && Date.now() - last < READ_FRESH_MS) return;
        await read(limitRef.current);
      } finally {
        loadingRef.current = false;
      }
    },
    [walletAddress, accountId, read],
  );
  // The listeners below outlive a render: they call the newest refresh, never one closed over a
  // locked wallet or another account.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  const loadMore = useCallback(async () => {
    if (!walletAddress || !hasMore || loadingRef.current) return;
    if (relayPausedUntil("esplora", Date.now()) !== null) return;
    loadingRef.current = true;
    try {
      const next = limitRef.current + PAGE_SIZE;
      if (await read(next)) limitRef.current = next;
    } finally {
      loadingRef.current = false;
    }
  }, [walletAddress, hasMore, read]);

  useEffect(() => {
    if (!walletAddress) return;
    hydratedRef.current = false;
    limitRef.current = PAGE_SIZE;
    setItems([]);
    setHasMore(true);
    void refresh(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress, accountId, isUnlocked]);

  // Auto-refresh on "wallet:refresh" event (PendingTxWatcher confirm,
  // balance refresh, pull-to-refresh, etc.)
  useEffect(() => {
    if (!walletAddress) return;
    // `refresh` names its own failures (the error state, the pause).
    const sub = DeviceEventEmitter.addListener("wallet:refresh", () => void refreshRef.current());
    return () => sub.remove();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [walletAddress]);

  // A pause that ended is asked again: its end re-renders here
  // (useRelayPauseVersion), and nothing else would ask.
  const pauseVersion = useRelayPauseVersion();
  useEffect(() => {
    if (pausedUntil !== null && Date.now() >= pausedUntil) void refreshRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pauseVersion]);

  // Merge pending txs at the top, dedupe by hash (RPC version wins).
  const pending = usePendingTxsForChain("bitcoin");
  const mergedItems = useMemo(() => {
    if (pending.length === 0) return items;
    const rpcHashes = new Set(items.map(i => i.hash));
    const onlyPending = pending.filter(p => !rpcHashes.has(p.hash));
    return [...onlyPending, ...items].sort((a, b) => b.timestamp - a.timestamp);
  }, [items, pending]);

  // Marked on what is drawn: against the addresses this
  // device sent to and the account's own address. The history's own outgoing
  // rows prove no recipient, so they mark nothing.
  const kept = useKnownRecipients("bitcoin", walletAddress, true);
  const marked = useMemo(() => {
    const compared = [
      ...(kept.state === "read" ? kept.addresses : []),
      ...(walletAddress ? [walletAddress] : []),
    ];
    return markLookalikes(mergedItems, "bitcoin", compared);
  }, [mergedItems, kept, walletAddress]);

  return { items: marked, loading, hasMore, refresh, loadMore, error, partial, pausedUntil };
}
