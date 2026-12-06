/**
 * An EVM token's balance (src/features/wallet/evmTokenBalance.ts).
 *
 * `human.toFixed(Math.min(decimals, 6)).replace(/\.?0+$/, "")` with decimals 0 has
 * no decimal point, so the pattern ate the integer's own zeros: 100 showed as "1"
 * and Max sent 1. And a token without metadata was read at 18 decimals.
 */
import { evmTokenBalance, type EvmHolding } from "@/features/wallet/evmTokenBalance";
import { formatTokenAmount } from "@/features/wallet/sendAmount";

const ADDR = "0x1111111111111111111111111111111111111111";
const hex = (n: bigint) => "0x" + n.toString(16);

function holding(raw: bigint, decimals: number | null | undefined, priced = true): EvmHolding {
  return {
    tokenBalance: hex(raw),
    tokenMetadata: { symbol: "TKN", name: "Token", decimals },
    tokenPrices: priced ? [{ currency: "usd", value: "2" }] : [],
  };
}

describe("a 0-decimal token", () => {
  it("100 is 100 and 2500 is 2500", () => {
    // MUTATION: the old toFixed + replace(/\.?0+$/) pattern.
    expect(evmTokenBalance(holding(100n, 0), ADDR, 1)?.balance).toBe("100");
    expect(evmTokenBalance(holding(2500n, 0), ADDR, 1)?.balance).toBe("2500");
    expect(evmTokenBalance(holding(10n, 0), ADDR, 1)?.balance).toBe("10");
  });

  it("carries its decimals and raw amount", () => {
    expect(evmTokenBalance(holding(100n, 0), ADDR, 1)).toMatchObject({
      decimals: 0,
      balanceRaw: "100",
      usdValue: 200,
    });
  });
});

describe("an 18-decimal token reads as before", () => {
  it("whole, fractional and 6-digit amounts", () => {
    const e18 = 10n ** 18n;
    expect(evmTokenBalance(holding(5n * e18, 18), ADDR, 1)?.balance).toBe("5");
    expect(evmTokenBalance(holding(100n * e18, 18), ADDR, 1)?.balance).toBe("100");
    expect(evmTokenBalance(holding(15n * 10n ** 17n, 18), ADDR, 1)?.balance).toBe("1.5");
    // The fraction is cut at six digits, down, so what is drawn is never more than is held.
    expect(evmTokenBalance(holding(1234567890123456789n, 18), ADDR, 1)?.balance).toBe("1.234567");
  });
});

describe("a token whose decimals are unknown", () => {
  it.each([null, undefined])("is unknown (%s), never an 18-decimal guess", missing => {
    // MUTATION: `decimals ?? 18`.
    const token = evmTokenBalance(holding(5n * 10n ** 18n, missing), ADDR, 1);
    expect(token).not.toBeNull();
    expect(token?.decimals).toBeNull();
    expect(token?.balance).toBeNull();
    expect(token?.usdValue).toBeNull();
    // The raw amount is still known; only what it stands for is not.
    expect(token?.balanceRaw).toBe((5n * 10n ** 18n).toString());
  });

  it("no metadata at all is the same state", () => {
    const token = evmTokenBalance(
      {
        tokenBalance: hex(7n),
        tokenMetadata: null,
        tokenPrices: [{ currency: "usd", value: "1" }],
      },
      ADDR,
      1,
    );
    expect(token).toMatchObject({ decimals: null, balance: null });
  });

  it("a token held at zero is not listed, known decimals or not", () => {
    expect(evmTokenBalance(holding(0n, 6), ADDR, 1)).toBeNull();
    expect(evmTokenBalance(holding(0n, null), ADDR, 1)).toBeNull();
  });
});

describe("formatTokenAmount", () => {
  it("never trims the integer's zeros", () => {
    expect(formatTokenAmount("100", 0)).toBe("100");
    expect(formatTokenAmount("1000000", 6)).toBe("1");
    expect(formatTokenAmount("100000000", 6)).toBe("100");
    expect(formatTokenAmount("2500000000", 6)).toBe("2500");
    expect(formatTokenAmount("0", 0)).toBe("0");
  });

  it("cuts the fraction down at the digits asked for", () => {
    expect(formatTokenAmount("1999999999", 9)).toBe("1.999999");
    expect(formatTokenAmount("1000000100", 9)).toBe("1");
    expect(formatTokenAmount("1999999999", 9, 9)).toBe("1.999999999");
  });

  it("refuses what is not a raw amount", () => {
    expect(() => formatTokenAmount("1.5", 6)).toThrow();
    expect(() => formatTokenAmount("5", -1)).toThrow();
  });
});
