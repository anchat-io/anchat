/**
 * Pending transaction store — module-level state, persists to the phone store.
 *
 * Pattern matches `balancesVisibilityStore.ts` (`useSyncExternalStore` + listener Set).
 *
 * `trackTransaction(...)` is the imperative entry point called by SendSheet/SendNFTSheet
 * after `wallet.send()` returns a hash. The PendingTxWatcher component (mounted near
 * root) follows every `pending` record by asking the chain where it stands
 * (txChainLookup.ts, txFinality.ts).
 *
 * Persistence: one JSON array per account (`pendingTxStorageKey(rootId)`), capped at 20
 * records, debounced 50ms; only the signed-in account's records are held.
 */

import { useMemo, useSyncExternalStore } from "react";
import phoneStorage from "@/infrastructure/phoneStore/phoneStorage";
import type { ActivityItem } from "../hooks/useSolanaActivity";
import type { TxProof } from "./txFinality";

/** Before records were kept per account: one list for every account on the
 *  device, whose records cannot be told apart. Removed, not migrated. */
const LEGACY_SHARED_KEY = "@anchat:pending-txs:v1";

/** One account's sends. Forget / Vanish remove it with the account
 *  (walletArtifacts). */
export function pendingTxStorageKey(rootId: string): string {
  return `@anchat:pending-txs:v2:${rootId}`;
}
const MAX_RECORDS = 20;
const STALE_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Where a send stands. `not_sent` is said only on the chain's proof
 * (txFinality.ts): the EVM nonce it was signed with was taken by another
 * transaction, or a Bitcoin input it spends funds another transaction.
 */
type PendingTxStatus = "pending" | "confirmed" | "failed" | "not_sent";
type PendingTxKind = "send" | "send-nft";
/** Matches the SDK's `ChainId` shape — string for Solana/Bitcoin/Ethereum, number for EVM chain IDs. */
export type PendingTxChain = "solana" | "bitcoin" | "ethereum" | number;

export interface PendingTxRecord {
  id: string; // hash + chain
  hash: string;
  chain: PendingTxChain;
  status: PendingTxStatus;
  kind: PendingTxKind;
  amount: string; // human-readable count ("1" for kind="send-nft")
  tokenSymbol: string;
  /** Contract / mint address — required for non-native tokens so per-token
   *  activity filters (TokenDetailScreen) can match the pending row. */
  tokenMint?: string;
  /** NFT token id — set only for kind="send-nft". Together with `tokenMint`
   *  (contract) + `chain` it uniquely identifies the in-flight NFT so the
   *  gallery can mark that exact item "Sending…" until the tx confirms. */
  tokenId?: string;
  recipient?: string; // display name
  recipientAddress: string;
  iconUrl?: string;
  explorerUrl: string;
  errorMessage?: string;
  /** The facts the chain's proof needs, gathered by the watcher (txFinality.ts). */
  proof?: TxProof;
  /** A lookup well after the send found no trace of it on the network yet — a
   *  different fact from "not sent", which needs proof. */
  unseen?: boolean;
  createdAt: number;
  updatedAt: number;
}

/** The signed-in account these records belong to; null when none is. */
let accountRootId: string | null = null;
let state: PendingTxRecord[] = [];
const listeners = new Set<() => void>();
function emit() {
  listeners.forEach(l => l());
}

// A write is bound to the account it was made for, so a switch while one is
// waiting never lands one account's list under another's key.
let pendingWrite: { timer: ReturnType<typeof setTimeout>; run: () => void } | null = null;
/** Set while the signed-in account's list is being read: a write then would
 *  replace the stored list with what is in memory so far. */
let loading = false;
/** Accounts whose list Forget / Vanish removed: nothing is written for them
 *  again until one signs in afresh. */
const forgotten = new Set<string>();

function persist() {
  if (pendingWrite) clearTimeout(pendingWrite.timer);
  pendingWrite = null;
  const rootId = accountRootId;
  if (!rootId || loading) return;
  const snapshot = JSON.stringify(state.slice(0, MAX_RECORDS));
  const run = () => {
    pendingWrite = null;
    phoneStorage
      .setItem(pendingTxStorageKey(rootId), snapshot)
      .catch(err => console.warn("[pendingTxStore] persist failed:", err));
  };
  pendingWrite = { timer: setTimeout(run, 50), run };
}
function flushPendingWrite() {
  if (!pendingWrite) return;
  clearTimeout(pendingWrite.timer);
  pendingWrite.run();
}

function prune(records: PendingTxRecord[], now: number): PendingTxRecord[] {
  return records.filter(r => {
    if (r.status !== "pending") return now - r.updatedAt < STALE_MS;
    // A pending send stays until the chain proves where it ended.
    return true;
  });
}

function makeId(hash: string, chain: PendingTxChain): string {
  return `${chain}:${hash}`;
}

/** Build a chain-appropriate block-explorer URL when the SDK doesn't provide
 *  one (or returns an empty string). The hosts here must match the substrings
 *  that `ChainActivityRow` uses to derive the explorer label. */
function buildExplorerUrl(chain: PendingTxChain, hash: string): string {
  if (chain === "solana") return `https://solscan.io/tx/${hash}`;
  if (chain === "bitcoin") return `https://mempool.space/tx/${hash}`;
  if (chain === 8453) return `https://basescan.org/tx/${hash}`;
  // Default to Etherscan for chainId 1 and any other unknown EVM chain
  return `https://etherscan.io/tx/${hash}`;
}

/**
 * Normalize chain identifier to the canonical ChainId form (numeric for EVM,
 * string for Solana/Bitcoin) so SendSheet's "ethereum" / "base" labels match
 * the numeric chainIds passed by useEvmActivity.
 */
function normalizeChain(c: PendingTxChain | string | number): PendingTxChain {
  if (c === "ethereum") return 1;
  if (c === "base") return 8453;
  if (c === "solana" || c === "bitcoin") return c;
  if (typeof c === "string") {
    const n = Number(c);
    if (!isNaN(n)) return n;
    return c as PendingTxChain;
  }
  return c;
}

export const pendingTxStore = {
  getState: () => state,

  subscribe(cb: () => void): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },

  /**
   * Record a send for the account that made it — named by the caller when the
   * send started, not read now: a late answer (the 30 s race) can arrive after
   * a switch or a sign-out. Shown when that account is the signed-in one,
   * otherwise written into its own list. Never throws: the money has left.
   */
  async add(rootId: string, record: PendingTxRecord): Promise<void> {
    if (forgotten.has(rootId)) return;
    if (rootId === accountRootId) {
      if (state.some(r => r.id === record.id)) return;
      state = [record, ...state].slice(0, MAX_RECORDS);
      persist();
      emit();
      return;
    }
    try {
      const key = pendingTxStorageKey(rootId);
      const raw = await phoneStorage.getItem(key);
      const list = raw ? (JSON.parse(raw) as PendingTxRecord[]) : [];
      if (list.some(r => r.id === record.id) || forgotten.has(rootId)) return;
      await phoneStorage.setItem(key, JSON.stringify([record, ...list].slice(0, MAX_RECORDS)));
    } catch (err) {
      console.warn("[pendingTxStore] recording a send for another account failed:", err);
    }
  },

  /**
   * Forget / Vanish: this account's list is gone and stays gone — a write
   * waiting for it is dropped and none is made for it again until it signs in
   * afresh (a lookup still in flight during the teardown would recreate it).
   */
  async forget(rootId: string): Promise<void> {
    forgotten.add(rootId);
    if (rootId === accountRootId) {
      if (pendingWrite) clearTimeout(pendingWrite.timer);
      pendingWrite = null;
      state = [];
      emit();
    }
    await phoneStorage.removeItem(pendingTxStorageKey(rootId));
  },

  /** Update an existing record's status and optional fields. */
  update(id: string, status: PendingTxStatus, patch?: Partial<PendingTxRecord>): void {
    let changed = false;
    state = state.map(r => {
      if (r.id !== id) return r;
      changed = true;
      return { ...r, ...patch, status, updatedAt: Date.now() };
    });
    if (changed) {
      persist();
      emit();
    }
  },

  /** Remove a record (e.g., user dismissed). Currently unused but exposed for future. */
  dismiss(id: string): void {
    const next = state.filter(r => r.id !== id);
    if (next.length === state.length) return;
    state = next;
    persist();
    emit();
  },

  /**
   * Show the sends of `rootId` (the signed-in account) and only those; null
   * when no account is signed in. Called when the account changes — a switch
   * neither shows one account's sends under another nor looks them up with the
   * other account's session.
   */
  async setAccount(rootId: string | null): Promise<void> {
    if (rootId === accountRootId) return;
    flushPendingWrite();
    accountRootId = rootId;
    state = [];
    emit();
    phoneStorage.removeItem(LEGACY_SHARED_KEY).catch(() => {});
    loading = false;
    if (!rootId) return;
    // Signing in again after a Forget starts a new list.
    forgotten.delete(rootId);
    loading = true;
    let stored: PendingTxRecord[] = [];
    try {
      const raw = await phoneStorage.getItem(pendingTxStorageKey(rootId));
      stored = raw ? (JSON.parse(raw) as PendingTxRecord[]) : [];
    } catch (err) {
      console.warn("[pendingTxStore] load failed:", err);
    }
    if (accountRootId !== rootId) return; // switched again while reading
    loading = false;
    // Forgotten while its list was being read (a teardown right after boot):
    // what was read is not brought back.
    if (forgotten.has(rootId)) return;
    // A send recorded while the list was being read stays.
    const added = state.filter(r => !stored.some(s => s.id === r.id));
    state = [...added, ...prune(stored, Date.now())].slice(0, MAX_RECORDS);
    persist();
    emit();
  },

  /** The account the records belong to (tests and the watcher). */
  account(): string | null {
    return accountRootId;
  },
};

/** Imperative entry point — call from anywhere (sheets, orchestrators).
 *  The block-explorer URL is constructed internally from chain + hash so the
 *  caller doesn't need to plumb one through. */
export function trackTransaction(payload: {
  /** The account that made the send — read when the send started. */
  rootId: string;
  hash: string;
  chain: PendingTxChain | string | number;
  kind: PendingTxKind;
  amount: string;
  tokenSymbol: string;
  tokenMint?: string;
  tokenId?: string;
  recipient?: string;
  recipientAddress: string;
  iconUrl?: string;
}): void {
  if (!payload.hash) return; // can't track a tx without a hash
  const chain = normalizeChain(payload.chain);
  const now = Date.now();
  const record: PendingTxRecord = {
    id: makeId(payload.hash, chain),
    hash: payload.hash,
    chain,
    status: "pending",
    kind: payload.kind,
    amount: payload.amount,
    tokenSymbol: payload.tokenSymbol,
    tokenMint: payload.tokenMint,
    tokenId: payload.tokenId,
    recipient: payload.recipient,
    recipientAddress: payload.recipientAddress,
    iconUrl: payload.iconUrl,
    explorerUrl: buildExplorerUrl(chain, payload.hash),
    createdAt: now,
    updatedAt: now,
  };
  void pendingTxStore.add(payload.rootId, record);
}

// ── React hooks ─────────────────────────────────────────────────────────────

function usePendingTxs(): PendingTxRecord[] {
  return useSyncExternalStore(
    pendingTxStore.subscribe,
    pendingTxStore.getState,
    pendingTxStore.getState,
  );
}

/** Canonical identity key for one NFT across the pending store and the gallery.
 *  Chain is normalized (numeric for EVM) and the contract is lowercased so an
 *  EVM address casing difference between the send-time value and the by-address
 *  read can't miss the match. tokenId defaults to "" (Solana NFTs carry none). */
export function nftPendingKey(
  chain: PendingTxChain | string | number,
  contract: string,
  tokenId: string | null | undefined,
): string {
  return `${normalizeChain(chain)}:${(contract || "").toLowerCase()}:${tokenId || ""}`;
}

/** Set of nftPendingKey(...) for every NFT with an in-flight (status "pending")
 *  send-nft tx. The gallery uses this to render that item "Sending…" + disable
 *  re-send until the tx confirms — a transient overlay reconciled by the
 *  on-chain by-address read (which drops the NFT once it lands). */
export function usePendingNftSendKeys(): Set<string> {
  const all = usePendingTxs();
  return useMemo(() => {
    const keys = new Set<string>();
    for (const r of all) {
      if (r.kind === "send-nft" && r.status === "pending" && r.tokenMint) {
        keys.add(nftPendingKey(r.chain, r.tokenMint, r.tokenId));
      }
    }
    return keys;
  }, [all]);
}

/**
 * Returns pending records for a given chain, mapped to ActivityItem shape so
 * activity hooks can prepend them directly to their list.
 *
 * The chain comparison is loose because the SDK uses string for SOL/BTC/ETH and
 * number for L2s — we accept both forms and normalize.
 */
export function usePendingTxsForChain(chain: PendingTxChain | string | number): ActivityItem[] {
  const all = usePendingTxs();
  return useMemo(() => {
    const target = normalizeChain(chain);
    return all
      .filter(r => r.chain === target)
      .map<ActivityItem>(r => ({
        hash: r.hash,
        timestamp: r.createdAt,
        direction: "out",
        counterparty: r.recipientAddress,
        // This device signed it: a send the account proved it made.
        signedByAccount: true,
        tokenSymbol: r.tokenSymbol,
        tokenMint: r.tokenMint,
        amount: r.amount,
        status: r.status === "pending" && r.unseen ? "unseen" : r.status,
        explorerUrl: r.explorerUrl,
      }));
  }, [all, chain]);
}
