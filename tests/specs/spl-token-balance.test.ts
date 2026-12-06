/**
 * An SPL token's balance (the Solana half,
 * src/features/wallet/splTokenBalance.ts). Missing decimals were read as 0, so a
 * 9-decimal token's raw units were drawn as whole tokens; and a 0-decimal 100 was
 * trimmed to "1" by a "trailing zeros" pattern.
 */
import {
  splTokenFromAccount,
  splTokenFromAsset,
  type HeliusAsset,
} from "@/features/wallet/splTokenBalance";

const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function asset(balance: number, decimals: number | undefined, price?: number): HeliusAsset {
  return {
    id: MINT,
    interface: "FungibleToken",
    content: { metadata: { name: "Token", symbol: "TKN" } },
    token_info: {
      balance,
      decimals,
      symbol: "TKN",
      price_info: price === undefined ? undefined : { price_per_token: price },
    },
  };
}

describe("DAS asset", () => {
  it("a 0-decimal 100 is 100 and 2500 is 2500", () => {
    // MUTATION: the old toFixed + replace(/\.?0+$/) pattern.
    expect(splTokenFromAsset(asset(100, 0))).toMatchObject({ balance: "100", decimals: 0 });
    expect(splTokenFromAsset(asset(2500, 0))).toMatchObject({
      balance: "2500",
      balanceRaw: "2500",
    });
  });

  it("a 6-decimal token reads as before", () => {
    expect(splTokenFromAsset(asset(1_500_000, 6, 2))).toMatchObject({
      balance: "1.5",
      balanceRaw: "1500000",
      decimals: 6,
      usdValue: 3,
    });
  });

  it("missing decimals are unknown: no balance, no value, never 0 decimals", () => {
    // MUTATION: `decimals ?? 0`.
    const token = splTokenFromAsset(asset(5_000_000_000, undefined, 2));
    expect(token).not.toBeNull();
    expect(token?.decimals).toBeNull();
    expect(token?.balance).toBeNull();
    expect(token?.usdValue).toBeNull();
    expect(token?._humanBalance).toBeUndefined();
    // The raw amount is still known; only what it stands for is not.
    expect(token?.balanceRaw).toBe("5000000000");
  });

  it("a Helius total_price is not carried onto a balance of unknown scale", () => {
    const a = asset(5_000_000_000, undefined, 2);
    a.token_info!.price_info!.total_price = 10;
    expect(splTokenFromAsset(a)?.usdValue).toBeNull();
  });

  it("what is not a held fungible is not listed", () => {
    expect(splTokenFromAsset({ ...asset(5, 0), interface: "V1_NFT" })).toBeNull();
    expect(splTokenFromAsset(asset(0, 6))).toBeNull();
  });
});

describe("token account fallback", () => {
  const info = (amount: object) => ({ mint: MINT, tokenAmount: amount });

  it("is exact from the raw amount and the decimals", () => {
    expect(
      splTokenFromAccount(
        info({ amount: "100", decimals: 0, uiAmount: 100, uiAmountString: "100" }),
      ),
    ).toMatchObject({ balance: "100", balanceRaw: "100", decimals: 0 });
    expect(
      splTokenFromAccount(info({ amount: "1500000", decimals: 6, uiAmount: 1.5 })),
    ).toMatchObject({ balance: "1.5", decimals: 6 });
  });

  it("missing decimals are unknown, not 0", () => {
    const token = splTokenFromAccount(info({ amount: "5000000000", uiAmount: 5 }));
    expect(token).toMatchObject({ decimals: null, balance: null, usdValue: null });
    expect(token?.balanceRaw).toBe("5000000000");
  });

  it("an empty account is not listed; one without a raw amount is an error, not a zero", () => {
    expect(splTokenFromAccount(info({ amount: "0", decimals: 6, uiAmount: 0 }))).toBeNull();
    expect(() => splTokenFromAccount(info({ decimals: 6, uiAmount: 5 }))).toThrow();
  });
});
