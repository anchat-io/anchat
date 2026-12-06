/**
 * A chain's balance failure is a failure, shown and backed off; the
 * ETH and Base native balance comes from eth_getBalance and survives a token-list
 * failure; the Data API's native entry is never a second row.
 */
const mockEvmRpc = jest.fn();
const mockTokensByOwner = jest.fn();
const mockPrices = jest.fn();
const mockLogWarn = jest.fn();

jest.mock("react-native", () => ({ DeviceEventEmitter: { addListener: jest.fn() } }));
import { readFileSync } from "node:fs";
import { join } from "node:path";
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  useSyncExternalStore: jest.fn(),
}));
jest.mock("@rootwallet-io/root/react", () => ({}));
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/shared/proxyClient", () => ({ proxyFetch: jest.fn(), proxyFetchImage: jest.fn() }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: (...a: unknown[]) => mockLogWarn(...a), error: jest.fn() },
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
    evmRpc: (...a: unknown[]) => mockEvmRpc(...a),
    evmChainName: (id: number) => (id === 1 ? "ethereum" : id === 8453 ? "base" : null),
    fetchEvmTokensByOwner: (...a: unknown[]) => mockTokensByOwner(...a),
    fetchSolanaTokenPrices: jest.fn(),
    fetchEvmTokenPrices: (...a: unknown[]) => mockPrices(...a),
    WalletChainLockedError,
  };
});

import {
  BACKOFF_STEPS_MS,
  backoffMs,
  clearChainFailures,
  clearFailure,
  createRetryGate,
  failureOf,
  isBackedOff,
  recordFailure,
  resetChainBalanceState,
  shouldAsk,
} from "@/features/wallet/chainBalanceState";
import {
  composeEvmRows,
  fetchEvmChain,
  fetchEvmTokens,
  type TokenBalance,
} from "@/features/wallet/hooks/useWalletBalance";
import { WalletChainLockedError } from "@/features/wallet/rpc/walletRpc";
import { formatUserError, walletBalanceFailed } from "@/shared/errorMessages";

const ADDR = "0x0000000000000000000000000000000000000001";

beforeEach(() => {
  resetChainBalanceState();
  mockEvmRpc.mockReset();
  mockTokensByOwner.mockReset();
  mockPrices.mockReset().mockResolvedValue({});
  mockLogWarn.mockReset();
});

describe("an unlock and the Retry button", () => {
  it("clearing a chain forgets its error and its window for every address", () => {
    recordFailure("btc", "bc1a", "balance", 0);
    recordFailure("btc", "bc1b", "balance", 0);
    recordFailure("evm", ADDR, "balance", 0);
    clearChainFailures("btc");
    // MUTATION: the prefix match dropped — the stale error survives the upgrade.
    expect(failureOf("btc", "bc1a")).toBeNull();
    expect(failureOf("btc", "bc1b")).toBeNull();
    expect(shouldAsk("btc", "bc1a", 1000, false)).toBe(true);
    // another chain (and "base" vs "evm" prefixes) untouched
    expect(failureOf("evm", ADDR)).not.toBeNull();
  });

  it("a real network failure is still an error with a backoff", () => {
    const f = recordFailure("btc", "bc1a", "balance", 0);
    expect(f.nextAllowedAt).toBe(15_000);
    expect(isBackedOff("btc", "bc1a", 1)).toBe(true);
  });

  it("the hook clears a withdrawn chain's failures so the returning address is asked at once", () => {
    const hook = readFileSync(
      join(__dirname, "../../src/features/wallet/hooks/useWalletBalance.ts"),
      "utf8",
    );
    expect(hook).toContain('clearChainFailures("btc")');
    expect(hook).toContain('clearChainFailures("evm")');
    expect(hook).toContain('clearChainFailures("base")');
  });

  it("Retry is busy while the read runs and a second tap does nothing", async () => {
    const states: boolean[] = [];
    const gate = createRetryGate(b => states.push(b));
    let finish!: () => void;
    const run = jest.fn(() => new Promise<void>(r => (finish = r)));
    const first = gate(run);
    await gate(run); // MUTATION: the busy check dropped — runs twice
    expect(run).toHaveBeenCalledTimes(1);
    expect(states).toEqual([true]);
    finish();
    await first;
    expect(states).toEqual([true, false]);
    await gate(async () => {});
    expect(states).toEqual([true, false, true, false]);
  });

  it("a failing read still frees the button and surfaces the error", async () => {
    const states: boolean[] = [];
    const gate = createRetryGate(b => states.push(b));
    await expect(
      gate(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(states).toEqual([true, false]);
  });

  it("the notice lines Retry up with the fiat values and shows it working", () => {
    const notice = readFileSync(
      join(__dirname, "../../src/features/wallet/components/ChainBalanceNotice.tsx"),
      "utf8",
    );
    expect(notice).toContain("paddingHorizontal: inset");
    // The one spinner replaces the system indicator the notice drew.
    expect(notice).toContain("<Spinner");
    expect(notice).toContain("Refreshing…");
    expect(notice).not.toMatch(/rgba\(255,\s*255,\s*255/);
    const home = readFileSync(
      join(__dirname, "../../src/features/wallet/screens/WalletScreen.tsx"),
      "utf8",
    );
    const chain = readFileSync(
      join(__dirname, "../../src/features/wallet/screens/ChainDetailScreen.tsx"),
      "utf8",
    );
    expect(home).toContain("inset={4}"); // tokenListRow's paddingHorizontal
    expect(chain).toContain("inset={0}");
  });
});

describe("backoff", () => {
  it("is 15 s, 30 s, 60 s, 120 s and stays at the cap", () => {
    expect([1, 2, 3, 4, 5, 9].map(backoffMs)).toEqual([
      15000, 30000, 60000, 120000, 120000, 120000,
    ]);
    expect(BACKOFF_STEPS_MS).toEqual([15000, 30000, 60000, 120000]);
  });

  it("skips a trigger inside the window, not after it, and a success resets it", () => {
    recordFailure("base", ADDR, "balance", 1000);
    expect(isBackedOff("base", ADDR, 1000 + 14_999)).toBe(true);
    expect(isBackedOff("base", ADDR, 1000 + 15_000)).toBe(false);
    recordFailure("base", ADDR, "balance", 20_000);
    expect(failureOf("base", ADDR)?.attempt).toBe(2);
    expect(isBackedOff("base", ADDR, 20_000 + 29_999)).toBe(true);
    clearFailure("base", ADDR);
    expect(failureOf("base", ADDR)).toBeNull();
    expect(isBackedOff("base", ADDR, 20_001)).toBe(false);
    recordFailure("base", ADDR, "balance", 30_000);
    expect(failureOf("base", ADDR)?.attempt).toBe(1); // reset by the success
  });

  it("a trigger inside the window skips the chain; a user's Retry or pull asks, once", () => {
    recordFailure("evm", ADDR, "balance", 0);
    expect(shouldAsk("evm", ADDR, 1000, false)).toBe(false);
    expect(shouldAsk("evm", ADDR, 1000, true)).toBe(true);
    // the forced ask did not clear the window: the next trigger is still skipped
    expect(shouldAsk("evm", ADDR, 2000, false)).toBe(false);
    expect(shouldAsk("evm", ADDR, 15_000, false)).toBe(true);
  });

  it("is per chain and per address", () => {
    recordFailure("evm", ADDR, "balance", 0);
    expect(isBackedOff("base", ADDR, 1)).toBe(false);
    expect(isBackedOff("evm", "0xother", 1)).toBe(false);
  });

  it("says wallet.chain_backoff once per failure, and schedules nothing", () => {
    jest.useFakeTimers();
    recordFailure("evm", ADDR, "balance", 0);
    recordFailure("evm", ADDR, "balance", 20_000);
    expect(mockLogWarn.mock.calls).toEqual([
      ["wallet.chain_backoff", { chain: "evm", attempt: 1, next_in_ms: 15000 }],
      ["wallet.chain_backoff", { chain: "evm", attempt: 2, next_in_ms: 30000 }],
    ]);
    expect(jest.getTimerCount()).toBe(0);
    jest.useRealTimers();
  });
});

describe("the EVM chain read", () => {
  const nativeAnswer = (hex: string) => ({ result: hex });
  const dataApiNative = {
    tokenAddress: null,
    tokenBalance: "0x99",
    tokenMetadata: {},
    tokenPrices: [{ currency: "usd", value: "3000" }],
  };
  const usdc = {
    tokenAddress: "0x00000000000000000000000000000000000000aa",
    tokenBalance: "0xf4240",
    tokenMetadata: { symbol: "USDC", decimals: 6, name: "USD Coin", logo: null },
    tokenPrices: [{ currency: "usd", value: "1" }],
  };

  it("reads native from eth_getBalance and drops the Data API's native entry", async () => {
    mockEvmRpc.mockResolvedValue(nativeAnswer("0xde0b6b3a7640000")); // 1 ETH
    mockTokensByOwner.mockResolvedValue([dataApiNative, usdc]);
    const read = await fetchEvmChain(ADDR, 1);
    expect(mockEvmRpc).toHaveBeenCalledWith(
      "ethereum",
      expect.objectContaining({ method: "eth_getBalance", params: [ADDR, "latest"] }),
    );
    const rows = composeEvmRows(read, null, "evm");
    expect(rows.filter(r => r.isNative)).toHaveLength(1);
    expect(rows[0].balanceRaw).toBe("1000000000000000000"); // not the Data API's 0x99
    expect(rows[1].symbol).toBe("USDC");
  });

  it("keeps the native row when the token list failed, and says tokens failed", async () => {
    mockEvmRpc.mockResolvedValue(nativeAnswer("0xde0b6b3a7640000"));
    const boom = new Error("UPSTREAM_PARTIAL");
    mockTokensByOwner.mockRejectedValue(boom);
    const read = await fetchEvmChain(ADDR, 8453);
    expect(read.native?.symbol).toBe("ETH");
    expect(read.tokens).toBeNull();
    expect(read.tokensError).toBe(boom);
    expect(read.nativeError).toBeNull();
    const prev = [
      { ...(read.native as TokenBalance), balanceRaw: "1" },
      { symbol: "USDC", isNative: false, balanceRaw: "5" } as TokenBalance,
    ];
    const rows = composeEvmRows(read, prev, "base");
    expect(rows.map(r => r.symbol)).toEqual(["ETH", "USDC"]); // cached tokens kept
    expect(rows[0].balanceRaw).toBe("1000000000000000000"); // native is fresh
  });

  it("keeps the cached native row when only the native read failed", async () => {
    mockEvmRpc.mockRejectedValue(new Error("rpc down"));
    mockTokensByOwner.mockResolvedValue([usdc]);
    const read = await fetchEvmChain(ADDR, 1);
    expect(read.native).toBeNull();
    expect(read.nativeError).toBeInstanceOf(Error);
    const cachedEth = { symbol: "ETH", isNative: true, balanceRaw: "7" } as TokenBalance;
    const rows = composeEvmRows(read, [cachedEth], "evm");
    expect(rows.map(r => r.balanceRaw)).toEqual(["7", "1000000"]);
  });

  it("a JSON-RPC error answer is a failure, not a zero balance", async () => {
    mockEvmRpc.mockResolvedValue({ error: { message: "limit" }, result: "0x5" });
    mockTokensByOwner.mockResolvedValue([]);
    const read = await fetchEvmChain(ADDR, 1);
    expect(read.native).toBeNull();
    expect(read.nativeError).toBeInstanceOf(Error);
    expect(String(read.nativeError)).toContain("limit");
  });

  it("both parts failing throws; a locked chain throws the locked error", async () => {
    mockEvmRpc.mockRejectedValue(new Error("a"));
    mockTokensByOwner.mockRejectedValue(new Error("b"));
    await expect(fetchEvmChain(ADDR, 1)).rejects.toThrow("a");
    mockEvmRpc.mockRejectedValue(new (WalletChainLockedError as any)("evm"));
    await expect(fetchEvmChain(ADDR, 1)).rejects.toBeInstanceOf(WalletChainLockedError);
  });

  it("the warm path caches only a whole picture", async () => {
    mockEvmRpc.mockResolvedValue(nativeAnswer("0x0"));
    mockTokensByOwner.mockRejectedValue(new Error("partial"));
    await expect(fetchEvmTokens(ADDR, 1)).rejects.toThrow("partial");
  });
});

describe("what the screens say", () => {
  it("tells a refresh failure, a load failure and a token failure apart, each coded", () => {
    expect(formatUserError(walletBalanceFailed("balance", true))).toBe(
      "Couldn't refresh. (WALLET-032)",
    );
    expect(formatUserError(walletBalanceFailed("balance", false))).toBe(
      "Couldn't load balance. (WALLET-033)",
    );
    expect(formatUserError(walletBalanceFailed("tokens", true))).toBe(
      "Couldn't refresh tokens. (WALLET-034)",
    );
    expect(walletBalanceFailed("balance", false).retryable).toBe(true);
  });
});
