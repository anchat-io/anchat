/**
 * F18 (Pixel): a received Solana NFT never showed on a Free account.
 * rpc-evm refused the Ethereum and Base NFT reads for the tier (TIER_GATE), so
 * `useCachedNFTs` never settled and drew the last full cache, written before the
 * NFT arrived, over a good Solana read. The device proved it: the NFT appeared
 * the moment the account became Premium.
 *
 * Held here, through the REAL hook rendered with its effects (react-dom/client
 * on a stub container, as presence-lock-provider.test.ts) and the pure rules:
 *
 *  - each chain settles and is cached on its own; a locked chain is not read
 *    and is not an error; a Solana success with EVM locked shows the live list;
 *  - a failed chain shows Retry of that chain while another chain holds NFTs;
 *  - the section and Manage stay reachable with every NFT hidden ("N hidden");
 *  - a chain's slot belongs to its address: another account starts afresh, and
 *    a late answer for the old one lands nothing;
 *  - a new confirmed incoming transfer on the chain's activity read re-reads
 *    that chain's NFTs, once, by its own event (never `wallet:refresh`).
 */
import * as React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Listener = (payload?: unknown) => void;
const mockListeners = new Map<string, Set<Listener>>();
jest.mock("react-native", () => ({
  DeviceEventEmitter: {
    addListener: (name: string, l: Listener) => {
      if (!mockListeners.has(name)) mockListeners.set(name, new Set());
      mockListeners.get(name)!.add(l);
      return { remove: () => mockListeners.get(name)!.delete(l) };
    },
    emit: (name: string, payload?: unknown) => {
      for (const l of [...(mockListeners.get(name) ?? [])]) l(payload);
    },
  },
}));

const mockAccount: { current: any } = { current: null };
jest.mock("@rootwallet-io/root/react", () => ({
  useAccount: () => ({ activeAccount: mockAccount.current }),
}));

const mockLock: { current: { tier: string; tierKnown: boolean; serverRefusedTier: null } } = {
  current: { tier: "FREE", tierKnown: true, serverRefusedTier: null },
};
jest.mock("@/features/wallet/hooks/useWalletChainLockView", () => ({
  useWalletChainLockView: () => mockLock.current,
}));

const mockFetchSol = jest.fn();
const mockFetchEvm = jest.fn();
jest.mock("@/features/wallet/rpc/walletRpc", () => {
  class WalletChainLockedError extends Error {
    constructor(_c: string) {
      super("This wallet needs Premium or VIP.");
      this.name = "WalletChainLockedError";
    }
  }
  return {
    fetchSolanaNftsByOwner: (...a: unknown[]) => mockFetchSol(...a),
    fetchEvmNftsByOwner: (...a: unknown[]) => mockFetchEvm(...a),
    WalletChainLockedError,
    WALLET_CHAIN_LOCKED_EVENT: "wallet:chain-locked",
  };
});
jest.mock("@/features/wallet/relayPause", () => {
  class WalletRelayPausedError extends Error {
    constructor(_at: number) {
      super("paused");
      this.name = "WalletRelayPausedError";
    }
  }
  return { WalletRelayPausedError };
});
const mockLog = { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() };
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (...a: unknown[]) => mockLog.info(...a),
    warn: (...a: unknown[]) => mockLog.warn(...a),
    debug: (...a: unknown[]) => mockLog.debug(...a),
    error: (...a: unknown[]) => mockLog.error(...a),
  },
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import { DeviceEventEmitter } from "react-native";
import { useCachedNFTs } from "@/features/wallet/hooks/useCachedNFTs";
import { WalletChainLockedError } from "@/features/wallet/rpc/walletRpc";
import {
  activityShowsNewIncoming,
  initialNftChainsState,
  nftCacheKey,
  nftChainsReducer,
  nftSectionState,
  nftsView,
  WALLET_CHAIN_RECEIVED_EVENT,
} from "@/features/wallet/nftChains";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void> | void): Promise<void> }).act;

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

const nft = (id: string, chain: string | number = "solana", extra: object = {}) => ({
  contractAddress: id,
  tokenId: "",
  chain,
  name: `NFT ${id}`,
  imageUri: "https://img.example/x.png",
  collectionName: null,
  collectionAddress: null,
  description: null,
  attributes: null,
  standard: null,
  ...extra,
});
const read = (items: ReturnType<typeof nft>[]) => ({ nfts: items, raw: items.length, dropped: [] });

type Hook = ReturnType<typeof useCachedNFTs>;
let hook: Hook;
function Probe(): null {
  hook = useCachedNFTs();
  return null;
}

let root: { render(el: React.ReactElement): void; unmount(): void };
const flush = () =>
  act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
async function mount() {
  root = createRoot(fakeContainer());
  await act(async () => root.render(React.createElement(Probe)));
  await flush();
}
async function rerender() {
  await act(async () => root.render(React.createElement(Probe)));
  await flush();
}

/** A promise the test resolves by hand. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => (resolve = r));
  return { promise, resolve };
}

beforeAll(() => {
  (globalThis as any).window = { event: undefined, HTMLIFrameElement: class {} };
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(async () => {
  mockListeners.clear();
  mockFetchSol.mockReset();
  mockFetchEvm.mockReset();
  mockLog.info.mockReset();
  await AsyncStorage.clear();
  mockAccount.current = { id: "acct-a", addresses: { solana: "SolA", evm: "0xA" } };
  mockLock.current = { tier: "FREE", tierKnown: true, serverRefusedTier: null };
});

afterEach(async () => {
  await act(async () => root?.unmount());
});

describe("each chain settles on its own (the hook, rendered)", () => {
  it("a Solana success with EVM locked shows the live Solana list over a stale cache", async () => {
    // The cache written before the NFT arrived, and an EVM cache from a paid past.
    await AsyncStorage.setItem(nftCacheKey("solana", "SolA"), JSON.stringify([nft("old")]));
    await AsyncStorage.setItem(nftCacheKey("ethereum", "0xA"), JSON.stringify([nft("e", 1)]));
    mockFetchSol.mockResolvedValue(read([nft("old"), nft("received")]));

    await mount();

    // MUTATION: settle only when every chain succeeded → the stale cache is shown.
    expect(hook.nfts.map(n => n.contractAddress)).toEqual(["old", "received"]);
    expect(hook.chains.solana.source).toBe("live");
    // A locked chain is not read, is not an error, and draws nothing.
    // MUTATION: read every chain whatever the tier → fetchEvm called.
    expect(mockFetchEvm).not.toHaveBeenCalled();
    expect(hook.chains.ethereum.phase).toBe("locked");
    expect(hook.chainErrors).toEqual({});
    expect(hook.loading).toBe(false);
    // The good read is the chain's cache now.
    expect(JSON.parse((await AsyncStorage.getItem(nftCacheKey("solana", "SolA")))!)).toHaveLength(
      2,
    );
    expect(mockLog.info).toHaveBeenCalledWith(
      "wallet.nfts_chain_read",
      expect.objectContaining({ chain: "solana", outcome: "ok", raw_count: 2, mapped_count: 2 }),
    );
  });

  it("the server's TIER_GATE on a read is the locked state, never a failure", async () => {
    mockLock.current = { tier: "PREMIUM", tierKnown: true, serverRefusedTier: null };
    mockFetchSol.mockResolvedValue(read([]));
    mockFetchEvm.mockRejectedValue(new WalletChainLockedError("ethereum"));
    await mount();
    expect(hook.chains.ethereum.phase).toBe("locked");
    expect(hook.chains.base.phase).toBe("locked");
    expect(hook.chainErrors).toEqual({});
  });

  it("while the tier is not known a paid chain waits: not read, nothing drawn", async () => {
    mockLock.current = { tier: "FREE", tierKnown: false, serverRefusedTier: null };
    mockFetchSol.mockResolvedValue(read([nft("s")]));
    await mount();
    expect(mockFetchEvm).not.toHaveBeenCalled();
    expect(hook.chains.ethereum.phase).toBe("waiting");
    // The tier resolves to Premium: the chain is read.
    mockLock.current = { tier: "PREMIUM", tierKnown: true, serverRefusedTier: null };
    mockFetchEvm.mockResolvedValue(read([]));
    await rerender();
    expect(mockFetchEvm).toHaveBeenCalledTimes(2);
    expect(hook.chains.ethereum.phase).toBe("ok");
  });

  it("a failed chain falls back to its own cache, and a failed chain with nothing shows Retry while others hold NFTs", async () => {
    mockLock.current = { tier: "PREMIUM", tierKnown: true, serverRefusedTier: null };
    await AsyncStorage.setItem(nftCacheKey("base", "0xA"), JSON.stringify([nft("b", 8453)]));
    mockFetchSol.mockRejectedValue(new Error("helius down"));
    mockFetchEvm.mockImplementation((_a: string, chain: string) =>
      chain === "ethereum"
        ? Promise.resolve(read([nft("e", 1)]))
        : Promise.reject(new Error("alchemy down")),
    );
    await mount();

    expect(hook.chains.base.source).toBe("cache");
    expect(hook.nfts.map(n => n.contractAddress).sort()).toEqual(["b", "e"]);
    expect(Object.keys(hook.chainErrors).sort()).toEqual(["8453", "solana"]);
    // The Solana screen: its own failure, nothing to show → Retry, though
    // Ethereum and Base hold NFTs (MUTATION: the old `allNfts.length === 0`).
    const sol = hook.nfts.filter(n => n.chain === "solana");
    expect(
      nftSectionState({ phase: hook.chains.solana.phase, chainCount: sol.length, visibleCount: 0 })
        .state,
    ).toEqual({ kind: "failed" });

    // Its Retry reads that chain alone.
    mockFetchSol.mockResolvedValue(read([nft("s")]));
    await act(async () => hook.refetch("solana"));
    await flush();
    expect(mockFetchSol).toHaveBeenCalledTimes(2);
    expect(mockFetchEvm).toHaveBeenCalledTimes(2);
    expect(hook.chains.solana.phase).toBe("ok");
  });

  it("another account starts every chain afresh, and a late answer for the old one lands nothing", async () => {
    mockFetchSol.mockResolvedValueOnce(read([nft("a1")]));
    await mount();
    expect(hook.nfts.map(n => n.contractAddress)).toEqual(["a1"]);

    // A re-read for A is in flight when the account changes to B.
    const lateA = deferred<ReturnType<typeof read>>();
    mockFetchSol.mockReturnValueOnce(lateA.promise);
    await act(async () => hook.refetch("solana"));
    const bRead = deferred<ReturnType<typeof read>>();
    mockFetchSol.mockReturnValueOnce(bRead.promise);
    mockAccount.current = { id: "acct-b", addresses: { solana: "SolB", evm: "0xB" } };
    await rerender();

    // MUTATION: keep the slot across addresses → A's NFT is drawn for B.
    expect(hook.nfts).toEqual([]);
    expect(hook.chains.solana.phase).toBe("loading");
    lateA.resolve(read([nft("a2")]));
    await flush();
    expect(hook.nfts).toEqual([]);
    bRead.resolve(read([nft("b1")]));
    await flush();
    expect(hook.nfts.map(n => n.contractAddress)).toEqual(["b1"]);
    // A's late answer wrote nothing over A's cache either.
    expect(JSON.parse((await AsyncStorage.getItem(nftCacheKey("solana", "SolA")))!)).toEqual([
      nft("a1"),
    ]);
  });

  it("a new incoming transfer on the chain's activity re-reads that chain's NFTs once", async () => {
    mockFetchSol.mockResolvedValue(read([]));
    await mount();
    expect(mockFetchSol).toHaveBeenCalledTimes(1);
    mockFetchSol.mockResolvedValue(read([nft("received")]));
    await act(async () => DeviceEventEmitter.emit(WALLET_CHAIN_RECEIVED_EVENT, "solana"));
    await flush();
    // MUTATION: the hook not listening → still 1 and no NFT.
    expect(mockFetchSol).toHaveBeenCalledTimes(2);
    expect(mockFetchEvm).not.toHaveBeenCalled();
    expect(hook.nfts.map(n => n.contractAddress)).toEqual(["received"]);
  });
});

describe("what is news on an activity read", () => {
  const row = (direction: string, status: string) => ({ direction, status });
  it("a confirmed incoming row the device did not hold, after a first read", () => {
    expect(activityShowsNewIncoming(3, [row("in", "confirmed")])).toBe(true);
    // MUTATION: drop each condition.
    expect(activityShowsNewIncoming(0, [row("in", "confirmed")])).toBe(false);
    expect(activityShowsNewIncoming(3, [row("out", "confirmed")])).toBe(false);
    expect(activityShowsNewIncoming(3, [row("in", "pending")])).toBe(false);
    expect(activityShowsNewIncoming(3, [])).toBe(false);
  });

  it("both activity readers say it on the dedicated event, never on wallet:refresh", () => {
    const src = (f: string) =>
      readFileSync(join(__dirname, "../../src/features/wallet/hooks", f), "utf8");
    const sol = src("useSolanaActivity.ts");
    expect(sol).toContain("activityShowsNewIncoming(currentItems.length, fresh)");
    expect(sol).toContain('DeviceEventEmitter.emit(WALLET_CHAIN_RECEIVED_EVENT, "solana")');
    const evm = src("useEvmActivity.ts");
    expect(evm).toContain("DeviceEventEmitter.emit(WALLET_CHAIN_RECEIVED_EVENT, nftChain)");
    for (const s of [sol, evm]) expect(s).not.toContain('emit("wallet:refresh"');
  });
});

describe("the chain screen's NFT section", () => {
  it("is reachable with every NFT hidden, reading how many, with Manage", () => {
    // MUTATION: "No NFTs on this chain" when the chain holds hidden ones.
    expect(nftSectionState({ phase: "ok", chainCount: 2, visibleCount: 0 })).toEqual({
      state: { kind: "all-hidden", hidden: 2 },
      manage: true,
    });
    // A failed re-read over cached, all hidden NFTs still says they are hidden.
    expect(nftSectionState({ phase: "error", chainCount: 1, visibleCount: 0 }).state).toEqual({
      kind: "all-hidden",
      hidden: 1,
    });
    expect(nftSectionState({ phase: "ok", chainCount: 3, visibleCount: 1 })).toEqual({
      state: { kind: "list", hidden: 2 },
      manage: true,
    });
    expect(nftSectionState({ phase: "ok", chainCount: 0, visibleCount: 0 })).toEqual({
      state: { kind: "empty" },
      manage: false,
    });
    expect(nftSectionState({ phase: "loading", chainCount: 0, visibleCount: 0 }).state).toEqual({
      kind: "loading",
    });
  });

  it("the screen draws the states, Manage on the chain's count, and Retry of its own chain", () => {
    const src = readFileSync(
      join(__dirname, "../../src/features/wallet/screens/ChainDetailScreen.tsx"),
      "utf8",
    );
    expect(src).toContain("chainCount: chainNfts.length,");
    expect(src).toContain("{nftSection.manage && (");
    expect(src).toContain('nftSection.state.kind === "all-hidden"');
    expect(src).toContain("`All ${nftSection.state.hidden} NFTs hidden`");
    expect(src).toContain("onPress={() => refetchNfts(nftChain ?? undefined)}");
    // The old rule that hid a failure behind another chain's NFTs is gone.
    expect(src).not.toContain("allNfts.length === 0");
  });
});

describe("the pure per-chain state", () => {
  it("prefers this session's read, then the chain's cache; locked and waiting draw nothing", () => {
    let s = initialNftChainsState();
    s = nftChainsReducer(s, { type: "address", chain: "solana", address: "S" });
    s = nftChainsReducer(s, {
      type: "cache",
      chain: "solana",
      address: "S",
      items: [nft("c") as any],
    });
    expect(nftsView(s).chains.solana.source).toBe("cache");
    s = nftChainsReducer(s, {
      type: "settle",
      chain: "solana",
      address: "S",
      outcome: { kind: "ok", items: [] },
    });
    // An empty successful read is the truth, not a reason to show the cache.
    expect(nftsView(s).nfts).toEqual([]);
    expect(nftsView(s).chains.solana.source).toBe("live");
    s = nftChainsReducer(s, { type: "address", chain: "ethereum", address: "E" });
    s = nftChainsReducer(s, {
      type: "cache",
      chain: "ethereum",
      address: "E",
      items: [nft("e", 1) as any],
    });
    s = nftChainsReducer(s, { type: "gate", chain: "ethereum", address: "E", gate: "locked" });
    expect(nftsView(s).chains.ethereum.shown).toEqual([]);
    expect(nftsView(s).chainErrors).toEqual({});
  });
});

describe("refetch handed to an onPress", () => {
  it("a press event is every chain, never a broken tick", async () => {
    mockLock.current = { tier: "PREMIUM", tierKnown: true, serverRefusedTier: null };
    mockFetchSol.mockResolvedValue(read([]));
    mockFetchEvm.mockResolvedValue(read([]));
    await mount();
    await act(async () => (hook.refetch as (e: unknown) => void)({ nativeEvent: {} }));
    await flush();
    expect(mockFetchSol).toHaveBeenCalledTimes(2);
    expect(mockFetchEvm).toHaveBeenCalledTimes(4);
  });
});
