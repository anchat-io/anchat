/**
 * The wallet spinner can stay on for ever, and a corrupt balance cache
 * looked exactly like no cache.
 *
 * - `loading` is up only while the CURRENT fetch that raised it is in flight: an
 *   empty address set lowers it and moves the epoch (a fetch in flight for the old
 *   addresses lands nothing), and is logged by name with how each chain was absent;
 *   a superseded fetch finishing late neither lands nor lowers the spinner under
 *   the fetch that replaced it.
 * - The cache read names four facts: rows, absent, corrupt (logged by chain,
 *   never the content, and removed), and a storage that could not be read.
 */
const mockLogWarn = jest.fn();
const mockLogInfo = jest.fn();

jest.mock("react-native", () => ({ DeviceEventEmitter: { addListener: jest.fn() } }));
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  useSyncExternalStore: jest.fn(),
}));
jest.mock("@rootwallet-io/root/react", () => ({}));
jest.mock("@/shared/proxyClient", () => ({ proxyFetch: jest.fn(), proxyFetchImage: jest.fn() }));
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (...a: unknown[]) => mockLogInfo(...a),
    warn: (...a: unknown[]) => mockLogWarn(...a),
    error: jest.fn(),
  },
}));
jest.mock("@/features/wallet/state/hiddenItemsStore", () => ({
  isVisibleWithPref: jest.fn(),
  tokenKey: jest.fn(),
  useVisibilityPrefs: jest.fn(),
}));
jest.mock("@/features/wallet/rpc/walletRpc", () => {
  class WalletChainLockedError extends Error {}
  return {
    solanaRpc: jest.fn(),
    evmRpc: jest.fn(),
    evmChainName: jest.fn(),
    fetchEvmTokensByOwner: jest.fn(),
    fetchSolanaTokenPrices: jest.fn(),
    fetchEvmTokenPrices: jest.fn(),
    WalletChainLockedError,
  };
});

import AsyncStorage from "@react-native-async-storage/async-storage";
import { absentAddresses, BalanceFetchGate } from "@/features/wallet/balanceFetchGate";
import {
  loadBalanceCache,
  readBalanceCache,
  saveBalanceCache,
  type TokenBalance,
} from "@/features/wallet/hooks/useWalletBalance";

const storage = AsyncStorage as unknown as {
  __store: Map<string, string>;
  __failReads: (m: string | null) => void;
};

function makeGate() {
  const loading: boolean[] = [];
  const info = jest.fn();
  const warn = jest.fn();
  const gate = new BalanceFetchGate(v => loading.push(v), { info, warn });
  return { gate, loading, info, warn, now: () => loading[loading.length - 1] ?? false };
}

beforeEach(() => {
  storage.__store.clear();
  storage.__failReads(null);
  mockLogWarn.mockReset();
  mockLogInfo.mockReset();
});

describe("the empty address set", () => {
  it("is named per chain, and a set with any address is not empty", () => {
    expect(absentAddresses({ sol: null, evm: undefined, btc: "" })).toEqual({
      sol: "null",
      evm: "undefined",
      btc: "empty",
    });
    expect(absentAddresses({})).toEqual({ sol: "undefined", evm: "undefined", btc: "undefined" });
    expect(absentAddresses({ sol: "So1", evm: null, btc: null })).toBeNull();
  });

  it("lowers the spinner a fetch raised, and says a fetch was in flight", () => {
    const g = makeGate();
    const first = g.gate.begin(true);
    expect(g.now()).toBe(true);
    g.gate.noAddresses({ sol: "undefined", evm: "undefined", btc: "null" });
    // MUTATION: the old early return touched nothing — the spinner stayed up.
    expect(g.now()).toBe(false);
    expect(g.warn).toHaveBeenCalledWith("wallet.balance.no_addresses", {
      absent: { sol: "undefined", evm: "undefined", btc: "null" },
      fetchWasInFlight: true,
      wentBlank: true,
    });
    // The fetch for the old addresses lands nothing, and its end changes nothing.
    expect(first.isCurrent()).toBe(false);
    first.end();
    expect(g.loading).toEqual([true, false]);
  });

  it("before any fetch is the screen waiting for its addresses: said quietly", () => {
    const g = makeGate();
    g.gate.noAddresses({ sol: "null", evm: "null", btc: "null" });
    expect(g.now()).toBe(false);
    expect(g.warn).not.toHaveBeenCalled();
    expect(g.info).toHaveBeenCalledWith("wallet.balance.no_addresses", {
      absent: { sol: "null", evm: "null", btc: "null" },
      fetchWasInFlight: false,
      wentBlank: false,
    });
  });

  it("after a settled fetch says nothing was in flight", () => {
    const g = makeGate();
    g.gate.begin(true).end();
    g.gate.noAddresses({ sol: "null", evm: "null", btc: "null" });
    expect(g.warn).toHaveBeenCalledWith(
      "wallet.balance.no_addresses",
      expect.objectContaining({ fetchWasInFlight: false, wentBlank: true }),
    );
  });
});

describe("a superseded fetch", () => {
  it("does not land, and does not lower the spinner under the current one", () => {
    const g = makeGate();
    const old = g.gate.begin(true);
    const current = g.gate.begin(true);
    expect(old.isCurrent()).toBe(false);
    expect(current.isCurrent()).toBe(true);
    old.end();
    // MUTATION: the old `finally { setLoading(false) }` lowered it here.
    expect(g.now()).toBe(true);
    current.end();
    expect(g.now()).toBe(false);
  });

  it("a later fetch that does not raise the spinner still lowers one left up", () => {
    const g = makeGate();
    g.gate.begin(true);
    const refresh = g.gate.begin(false);
    refresh.end();
    expect(g.now()).toBe(false);
  });
});

const ROW: TokenBalance = {
  symbol: "SOL",
  name: "Solana",
  balance: "1.5",
  balanceRaw: "1500000000",
  usdValue: 210,
  priceUsd: 140,
  priceChange24h: null,
  iconUrl: null,
  isNative: true,
  verified: true,
  decimals: 9,
  chain: "sol",
};
const KEY = "@anchat:wallet-balance:v1:sol:So1";

describe("the balance cache (three facts besides rows)", () => {
  it("rows written are rows read", async () => {
    await saveBalanceCache("sol", "So1", [ROW]);
    expect(await readBalanceCache("sol", "So1")).toEqual({ kind: "rows", rows: [ROW] });
    expect(await loadBalanceCache("sol", "So1")).toEqual([ROW]);
  });

  it("no entry is absent, and logs nothing", async () => {
    expect(await readBalanceCache("sol", "So1")).toEqual({ kind: "absent" });
    expect(mockLogWarn).not.toHaveBeenCalled();
  });

  it("an entry that is not JSON is corrupt: logged by chain, never the content, not removed", async () => {
    storage.__store.set(KEY, "{not json");
    expect(await readBalanceCache("sol", "So1")).toEqual({ kind: "corrupt" });
    expect(mockLogWarn).toHaveBeenCalledWith("wallet.balance_cache_corrupt", {
      chain: "sol",
      json: false,
    });
    expect(JSON.stringify(mockLogWarn.mock.calls)).not.toContain("not json");
    // Not removed: a good entry saved since the read would go with it. The hook
    // overwrites it at the next fetch (cacheOwed), and the overwrite reads as rows.
    expect(storage.__store.has(KEY)).toBe(true);
    await saveBalanceCache("sol", "So1", [ROW]);
    expect(await readBalanceCache("sol", "So1")).toEqual({ kind: "rows", rows: [ROW] });
  });

  it("valid JSON that is not a list of token rows is corrupt too", async () => {
    for (const bad of [
      "{}",
      "null",
      '"x"',
      JSON.stringify([{ symbol: "SOL" }]),
      JSON.stringify([{ ...ROW, balanceRaw: 15 }]),
      JSON.stringify([{ ...ROW, chain: "doge" }]),
    ]) {
      storage.__store.set(KEY, bad);
      expect(await readBalanceCache("sol", "So1")).toEqual({ kind: "corrupt" });
    }
    expect(mockLogWarn).toHaveBeenCalledWith("wallet.balance_cache_corrupt", {
      chain: "sol",
      json: true,
    });
  });

  it("a storage that cannot be read is its own fact, and keeps the entry", async () => {
    await saveBalanceCache("sol", "So1", [ROW]);
    storage.__failReads("native module gone");
    expect(await readBalanceCache("sol", "So1")).toEqual({ kind: "unreadable" });
    expect(mockLogWarn).toHaveBeenCalledWith("wallet.balance_cache_unreadable", {
      chain: "sol",
      error: "Error",
    });
    expect(storage.__store.has(KEY)).toBe(true);
  });

  it("the screen shows nothing for absent, corrupt and unreadable alike", async () => {
    expect(await loadBalanceCache("sol", "So1")).toBeNull();
    storage.__store.set(KEY, "[1]");
    expect(await loadBalanceCache("sol", "So1")).toBeNull();
    storage.__failReads("gone");
    expect(await loadBalanceCache("sol", "So1")).toBeNull();
  });
});
