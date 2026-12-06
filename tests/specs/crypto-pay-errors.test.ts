/**
 * The Plans screen's own words for a wallet failure: a plan has a FIXED price, so "send a little less" is never said, and
 * three facts are three messages — the price above the holding, the fee above
 * what is left after the price, a SOL payment under the rent minimum.
 */
import { humanizePayError, priceShortError } from "@/channels/direct/payErrors";
import { ERROR_CODES } from "@/shared/errorMessages";

class InsufficientBalanceError extends Error {
  constructor(
    readonly required: bigint,
    readonly available: bigint,
  ) {
    super(`Insufficient native token balance. Required: ${required}, Available: ${available}`);
    this.name = "InsufficientBalanceError";
  }
}
class TokenError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "TokenError";
  }
}
class SolanaRentError extends Error {
  constructor(
    readonly party: string,
    readonly amount: bigint,
    readonly minimum: bigint,
  ) {
    super("rent");
    this.name = "SolanaRentError";
  }
}

const SOL = { currency: "SOL", amountRaw: "70199630", decimals: 9 } as const;
const ANCHAT = { currency: "ANCHAT", amountRaw: "18000000000", decimals: 6 } as const;

describe("SOL: the price, the fee, the rent", () => {
  test("the device's case: 0.0702 SOL asked of a wallet holding 0.01 is the price", () => {
    // Seen on a Pixel: Required 70199630 (the price), Available 10000000.
    const f = humanizePayError(new InsufficientBalanceError(70199630n, 10000000n), SOL);
    // MUTATION: the wallet's WALLET-023 — "Send a little less" for a fixed price.
    expect(f).toEqual({
      message: "This costs 0.07019963 SOL; this wallet holds 0.01 SOL. Nothing was sent.",
      code: "BUY-008",
    });
  });

  test("required above the price: the fee, said with the price, never 'send less'", () => {
    const f = humanizePayError(new InsufficientBalanceError(70204630n, 70200000n), SOL);
    expect(f.code).toBe("BUY-010");
    expect(f.message).toBe(
      "This costs 0.07019963 SOL plus the network fee; this wallet holds 0.0702 SOL. Nothing was sent.",
    );
    // MUTATION: `<` for `<=` — a shortfall of exactly the price read as the fee.
    expect(humanizePayError(new InsufficientBalanceError(70199630n, 0n), SOL).code).toBe("BUY-008");
  });

  test("under the rent minimum: the fixed price, never 'send a little less'", () => {
    const f = humanizePayError(new SolanaRentError("sender", 100n, 890880n), SOL);
    expect(f.code).toBe("BUY-011");
    expect(f.message).toContain("0.00089088 SOL");
    expect(f.message).not.toMatch(/less\.|Max/);
  });

  test("no SOL message tells a buyer to send less", () => {
    for (const err of [
      new InsufficientBalanceError(70199630n, 1n),
      new InsufficientBalanceError(80000000n, 75000000n),
      new SolanaRentError("sender", 1n, 890880n),
    ]) {
      expect(humanizePayError(err, SOL).message).not.toMatch(/[Ss]end (a little )?less|use Max/);
    }
  });
});

describe("a token: the price, or SOL for the fee", () => {
  test("too few tokens is the price, with what the wallet holds", () => {
    const err = new TokenError(
      "Insufficient token balance. Required: 18000000000, Available: 0",
      "INSUFFICIENT_BALANCE",
    );
    // MUTATION: the wallet's WALLET-022 "You don't have enough for this amount."
    expect(humanizePayError(err, ANCHAT)).toEqual({
      message: "This costs 18000 ANCHAT; this wallet holds 0 ANCHAT. Nothing was sent.",
      code: "BUY-008",
    });
  });

  test("the price covered, SOL for the fee not: WALLET-021", () => {
    expect(humanizePayError(new InsufficientBalanceError(5000n, 0n), ANCHAT)).toEqual({
      message: "You need some SOL in this wallet to pay the network fee.",
      code: "WALLET-021",
    });
  });
});

test("a holding the error did not state is said as 'less', never as 0", () => {
  expect(priceShortError(ANCHAT, null).message).toBe(
    "This costs 18000 ANCHAT; this wallet holds less. Nothing was sent.",
  );
});

test("every code this screen says is registered", () => {
  for (const code of ["BUY-008", "BUY-010", "BUY-011", "WALLET-021"]) {
    expect([code, code in ERROR_CODES]).toEqual([code, true]);
  }
});
