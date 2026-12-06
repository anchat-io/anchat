/**
 * Every wallet formatter a balance passes through.
 *
 * The defect: `x.toFixed(n).replace(/\.?0+$/, "")` trims "trailing zeros" off the
 * whole string, so a figure with no decimal point — `toFixed(0)` of a 0-decimal
 * token's 100 — lost its integer's own zeros and read "1" (and Max sent 1). The
 * fix built one correct path (`exactAmount` / `formatTokenAmount` from
 * the raw integer); this holds every formatter to it:
 *
 * - the fraction trim itself (`withoutFractionZeros`);
 * - `formatTokenAmount` (ERC-20 via `evmTokenBalance`, SPL via `splTokenBalance`,
 *   and now the three native balances: SOL, ETH, BTC, which used float digits);
 * - `compactAmount`, the one compact formatter the token row, the token page and
 *   the chain page draw balances and activity amounts with (three copies before);
 * - the send sheet draws `token.balance` as it is (`SendSheet.tsx` amount step).
 *
 * And no copy of the pattern is left in the wallet's code.
 */
jest.mock("react-native", () => ({ DeviceEventEmitter: { addListener: jest.fn() } }));
jest.mock("react", () => ({
  ...jest.requireActual("react"),
  useSyncExternalStore: jest.fn(),
}));
jest.mock("@rootwallet-io/root/react", () => ({}));
jest.mock("@react-native-async-storage/async-storage", () => ({}));
jest.mock("@/shared/proxyClient", () => ({
  proxyFetch: jest.fn(),
  proxyFetchImage: jest.fn(() => Promise.reject(new Error("no icons in a spec"))),
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock("@/features/wallet/state/hiddenItemsStore", () => ({
  isVisibleWithPref: jest.fn(),
  tokenKey: jest.fn(),
  useVisibilityPrefs: jest.fn(),
}));
const mockSolanaRpc = jest.fn();
const mockEvmRpc = jest.fn();
const mockBtcPrice = jest.fn();
jest.mock("@/features/wallet/rpc/walletRpc", () => {
  class WalletChainLockedError extends Error {}
  return {
    solanaRpc: (...a: unknown[]) => mockSolanaRpc(...a),
    evmRpc: (...a: unknown[]) => mockEvmRpc(...a),
    evmChainName: (id: number) => (id === 1 ? "ethereum" : id === 8453 ? "base" : null),
    fetchEvmTokensByOwner: jest.fn(() => Promise.resolve([])),
    fetchSolanaTokenPrices: jest.fn(() => Promise.resolve({})),
    fetchEvmTokenPrices: jest.fn(() => Promise.resolve({})),
    fetchBtcPrice: (...a: unknown[]) => mockBtcPrice(...a),
    lockedFromRawTierGate: jest.fn(() => null),
    WalletChainLockedError,
  };
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Wallet } from "@rootwallet-io/root";
import { compactAmount, pendingIncomingLabel } from "@/features/wallet/compactAmount";
import { evmTokenBalance } from "@/features/wallet/evmTokenBalance";
import { splTokenFromAccount, splTokenFromAsset } from "@/features/wallet/splTokenBalance";
import { formatTokenAmount, withoutFractionZeros } from "@/features/wallet/sendAmount";
import {
  fetchBtcBalance,
  fetchEvmChain,
  fetchSolanaTokens,
} from "@/features/wallet/hooks/useWalletBalance";

const EVM_ADDR = "0x1111111111111111111111111111111111111111";
const SOL_ADDR = "GraUjrFEA5J4n25cX3pxZ2QNdZGjKkB2wyCWpVCGLdXP";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("the fraction trim", () => {
  it("drops only the fraction's trailing zeros", () => {
    // MUTATION: `decimal.replace(/\.?0+$/, "")` — "100" becomes "1".
    expect(withoutFractionZeros("100")).toBe("100");
    expect(withoutFractionZeros("2500")).toBe("2500");
    expect(withoutFractionZeros("100.00")).toBe("100");
    expect(withoutFractionZeros("100.50")).toBe("100.5");
    expect(withoutFractionZeros("0.000100")).toBe("0.0001");
    // A float past 1e21 has no point at all: left as it is, never cut.
    expect(withoutFractionZeros("1e+30")).toBe("1e+30");
  });
});

describe("a 0-decimal token's 100 stays 100 through every formatter that can reach it", () => {
  it("formatTokenAmount", () => {
    expect(formatTokenAmount("100", 0)).toBe("100");
    expect(formatTokenAmount("2500", 0)).toBe("2500");
    expect(formatTokenAmount("10", 0, 0)).toBe("10");
  });

  it("an ERC-20 holding, then the row, token page and chain page", () => {
    const token = evmTokenBalance(
      { tokenBalance: "0x64", tokenMetadata: { symbol: "TKN", name: "Token", decimals: 0 } },
      EVM_ADDR,
      1,
    );
    expect(token?.balance).toBe("100");
    // MUTATION: a compactAmount that trims with the old pattern.
    expect(compactAmount(token!.balance!)).toBe("100");
  });

  it("an SPL holding (DAS and the RPC fallback), then the row", () => {
    const fromAsset = splTokenFromAsset({
      id: MINT,
      interface: "FungibleToken",
      content: { metadata: { name: "Token", symbol: "TKN" } },
      token_info: { balance: 100, decimals: 0, symbol: "TKN" },
    });
    expect(fromAsset?.balance).toBe("100");
    expect(compactAmount(fromAsset!.balance!)).toBe("100");
    const fromAccount = splTokenFromAccount({
      mint: MINT,
      tokenAmount: { amount: "100", decimals: 0, uiAmount: 100, uiAmountString: "100" },
    } as never);
    expect(fromAccount?.balance).toBe("100");
  });

  it("compactAmount on every figure a 0-decimal token can hold", () => {
    expect(compactAmount("1")).toBe("1");
    expect(compactAmount("10")).toBe("10");
    expect(compactAmount("100")).toBe("100");
    expect(compactAmount("2500")).toBe("2.5K");
    expect(compactAmount("100000")).toBe("100K");
    expect(compactAmount("1000000000")).toBe("1B");
    // An activity amount of a 0-decimal token (Alchemy's `value`) reads the same.
    expect(compactAmount(100)).toBe("100");
    expect(compactAmount("0")).toBe("0");
  });

  it("never draws more than is held: the figure is cut, never rounded up", () => {
    // MUTATION: `toFixed(2)` again — 1.999 draws "2", 999 999 draws "1000K".
    expect(compactAmount("1.999")).toBe("1.99");
    expect(compactAmount("999999")).toBe("999.99K");
    expect(compactAmount("1999999999")).toBe("1.99B");
    expect(compactAmount("0.000499999")).toBe("0.0004999");
    // Cut from the decimal form, not the binary value just under it.
    expect(compactAmount("0.29")).toBe("0.29");
    expect(compactAmount(290)).toBe("290");
    expect(compactAmount("607320")).toBe("607.32K");
    expect(compactAmount(1e-7)).toBe("0.0000001");
  });
});

describe("native balances are stated from the raw integer, cut down, never a float's digits", () => {
  beforeEach(() => {
    mockSolanaRpc.mockReset();
    mockEvmRpc.mockReset();
    mockBtcPrice.mockReset().mockResolvedValue({ priceUsd: null, priceChange24h: null });
  });

  it("SOL", async () => {
    mockSolanaRpc.mockImplementation(async (body: { method: string }) =>
      body.method === "getBalance"
        ? { result: { value: 1_234_567_800 } }
        : { result: { items: [] } },
    );
    const { tokens } = await fetchSolanaTokens(SOL_ADDR);
    // MUTATION: `toFixed(6)` of the float — rounds UP to "1.234568", more than is held.
    expect(tokens[0]).toMatchObject({ symbol: "SOL", balance: "1.234567" });
    mockSolanaRpc.mockImplementation(async (body: { method: string }) =>
      body.method === "getBalance"
        ? { result: { value: 100_000_000_000 } }
        : { result: { items: [] } },
    );
    expect((await fetchSolanaTokens(SOL_ADDR)).tokens[0].balance).toBe("100");
  });

  it("ETH", async () => {
    mockEvmRpc.mockResolvedValue({ result: "0x" + (100n * 10n ** 18n).toString(16) });
    expect((await fetchEvmChain(EVM_ADDR, 1)).native?.balance).toBe("100");
    // 1.2345678 ETH plus one wei: a float cannot even hold it.
    mockEvmRpc.mockResolvedValue({ result: "0x" + (12345678n * 10n ** 11n + 1n).toString(16) });
    expect((await fetchEvmChain(EVM_ADDR, 1)).native?.balance).toBe("1.234567");
  });

  it("BTC, to the satoshi", async () => {
    const wallet = (raw: string) =>
      ({
        rescanBitcoin: jest.fn(() => Promise.resolve()),
        getBalance: jest.fn(() =>
          Promise.resolve({ balances: [{ raw, completeness: { kind: "complete" } }] }),
        ),
      }) as unknown as Wallet;
    expect((await fetchBtcBalance(wallet("10000000000"), "a1"))[0].balance).toBe("100");
    expect((await fetchBtcBalance(wallet("12345678"), "a2"))[0].balance).toBe("0.12345678");
  });
});

describe("no copy of the pattern is left", () => {
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.tsx?$/.test(name) ? [path] : [];
    });
  }

  it("in the wallet's code, nothing trims zeros off a whole figure", () => {
    const root = join(__dirname, "../../src");
    const files = [...sources(join(root, "features/wallet")), ...sources(join(root, "app/wallet"))];
    // MUTATION: put `formatTokenBalance`'s `.replace(/\.?0+$/, "")` back.
    const offenders = files.filter(f =>
      readFileSync(f, "utf8")
        .split("\n")
        .some(line => line.includes('.replace(/\\.?0+$/, "")') && !/^\s*(\*|\/\/)/.test(line)),
    );
    expect(offenders).toEqual([]);
  });
});

describe("a Bitcoin balance's pending coins", () => {
  it("are named beside the spendable figure, never added to it", () => {
    expect(pendingIncomingLabel("0.00003272", "BTC")).toBe(
      `+${compactAmount("0.00003272")} BTC pending`,
    );
  });
});
