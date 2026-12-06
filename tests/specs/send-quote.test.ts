/**
 * The cost of a send and its Max are the wallet SDK's, and the wallet's internal password is one the
 * SDK accepts as new (its 0.3 password policy).
 *
 * The confirmation draws the quote of THIS send and the send is handed that same
 * object; Max is `maxSendable`, read to the last unit. No fee is computed in the
 * app: every figure drawn is a field of the SDK's answer.
 */
import type { MaxSendable, SendQuote } from "@rootwallet-io/root";
import { passwordPolicyProblem } from "@rootwallet-io/root";

jest.mock("@/infrastructure/sdk/client", () => ({ getClient: () => ({}) }));
jest.mock("expo-crypto", () => ({}));

import {
  absorbedChangeNote,
  costLines,
  tokenFeeNote,
  maxAmount,
  quoteSend,
  sdkChainOf,
  type SendCostSource,
} from "@/features/wallet/sendQuote";
import {
  drawInternalPassword,
  INTERNAL_PASSWORD_MAX_DRAWS,
} from "@/features/auth/services/WalletAuthService";

/** A quote as the SDK 0.9 returns it; `commitment` is opaque and only passed back. */
function quote(fields: Partial<SendQuote>): SendQuote {
  return {
    chain: "solana",
    from: "From1111",
    to: "To111111",
    speed: "standard",
    amount: "1.5",
    amountRaw: "1500000000",
    symbol: "SOL",
    fee: "0.000005",
    feeRaw: "5000",
    feeSymbol: "SOL",
    setupCost: "0",
    setupCostRaw: "0",
    total: "1.500005",
    totalRaw: "1500005000",
    commitment: { kind: "fee" } as unknown as SendQuote["commitment"],
    ...fields,
  };
}

function max(fields: Partial<MaxSendable>): MaxSendable {
  return {
    amount: "0",
    amountRaw: "0",
    symbol: "SOL",
    fee: "0.000005",
    feeRaw: "5000",
    feeSymbol: "SOL",
    setupCost: "0",
    setupCostRaw: "0",
    feeCovered: true,
    feeShortfall: "0",
    feeShortfallRaw: "0",
    ...fields,
  };
}

function walletWith(answers: { quote?: SendQuote; max?: MaxSendable }) {
  const calls: { quoteSend: unknown[]; maxSendable: unknown[] } = {
    quoteSend: [],
    maxSendable: [],
  };
  const wallet: SendCostSource = {
    quoteSend: async options => {
      calls.quoteSend.push(options);
      if (!answers.quote) throw new Error("no quote");
      return answers.quote;
    },
    maxSendable: async options => {
      calls.maxSendable.push(options);
      if (!answers.max) throw new Error("no max");
      return answers.max;
    },
  };
  return { wallet, calls };
}

describe("the SDK's chain for a send", () => {
  it("EVM by numeric id, the others by name", () => {
    // MUTATION: the string "ethereum" — the SDK throws "Chain ID ethereum is not registered".
    expect(sdkChainOf("ethereum")).toBe(1);
    expect(sdkChainOf("base")).toBe(8453);
    expect(sdkChainOf("solana")).toBe("solana");
    expect(sdkChainOf("bitcoin")).toBe("bitcoin");
    expect(sdkChainOf(null)).toBeNull();
  });
});

describe("the confirmation draws the SDK's quote of this send", () => {
  it("quotes exactly the send that will be made, and returns the SDK's object itself", async () => {
    const q = quote({});
    const { wallet, calls } = walletWith({ quote: q });
    const got = await quoteSend(wallet, { chain: "solana", to: "To111111", amount: "1.5" });
    // The very object: send({ quote }) holds the transaction to it.
    expect(got).toBe(q);
    // No token key for the native coin: a quote of "token: undefined" is the same send.
    expect(calls.quoteSend).toEqual([{ chain: "solana", to: "To111111", amount: "1.5" }]);
    await quoteSend(wallet, { chain: 1, to: "0xabc", amount: "2", token: "0xusdc" });
    expect(calls.quoteSend[1]).toEqual({ chain: 1, to: "0xabc", amount: "2", token: "0xusdc" });
  });

  it("a native send: the fee and the total, both the quote's own figures", () => {
    expect(costLines(quote({}), 9)).toEqual([
      { label: "Network fee", values: ["0.000005 SOL"] },
      { label: "Total", values: ["1.500005 SOL"] },
    ]);
  });

  it("an SPL send that creates the recipient's token account names that cost", () => {
    const spl = quote({
      token: "Mint1111",
      amount: "25",
      amountRaw: "25000000",
      symbol: "USDC",
      setupCost: "0.00203928",
      setupCostRaw: "2039280",
      total: "0.00204428",
      totalRaw: "2044280",
    });
    // MUTATION: the setup cost left out — the user pays ~0.002 SOL they were not shown.
    expect(costLines(spl, 6)).toEqual([
      { label: "Network fee", values: ["0.000005 SOL"] },
      { label: "Account setup", values: ["0.00203928 SOL"] },
      { label: "Total", values: ["25 USDC", "+ 0.00204428 SOL"] },
    ]);
  });

  it("a Token-2022 mint's transfer fee is named, and that the recipient receives less (0.9.3)", () => {
    const fee2022 = quote({
      token: "Mint2022",
      amount: "100",
      amountRaw: "100000000",
      symbol: "GLD",
      tokenFee: "0.5",
      tokenFeeRaw: "500000",
      total: "0.000005",
      totalRaw: "5000",
    });
    // MUTATION: the token fee left out — the recipient gets 99.5 and the user was shown 100.
    expect(costLines(fee2022, 6)).toEqual([
      { label: "Network fee", values: ["0.000005 SOL"] },
      { label: "Token fee", values: ["0.5 GLD"] },
      { label: "Total", values: ["100 GLD", "+ 0.000005 SOL"] },
    ]);
    expect(tokenFeeNote(fee2022)).toMatch(/recipient receives the amount minus the token fee/);
    // A mint that takes none (or a quote of the coin) says nothing.
    const none = quote({ token: "Mint1111", symbol: "USDC", tokenFee: "0", tokenFeeRaw: "0" });
    expect(costLines(none, 6).map(l => l.label)).toEqual(["Network fee", "Total"]);
    expect(tokenFeeNote(none)).toBeNull();
    expect(tokenFeeNote(quote({}))).toBeNull();
  });

  it("Bitcoin change too small to keep is said: it is already in the fee", () => {
    // README's own example: 1665 sat sending 832 at 4 sat/vB — an 833-sat fee.
    const btc = quote({
      chain: "bitcoin",
      symbol: "BTC",
      feeSymbol: "BTC",
      amount: "0.00000832",
      amountRaw: "832",
      fee: "0.00000833",
      feeRaw: "833",
      total: "0.00001665",
      totalRaw: "1665",
      bitcoin: {
        feeRate: 4,
        vsize: 110,
        inputCount: 1,
        changeKept: false,
        changeRaw: "0",
        changeAbsorbed: true,
        absorbedRaw: "393",
      },
    });
    expect(costLines(btc, 8)).toEqual([
      { label: "Network fee", values: ["0.00000833 BTC"] },
      { label: "Total", values: ["0.00001665 BTC"] },
    ]);
    expect(absorbedChangeNote(btc)).toBe(
      "The fee includes 0.00000393 BTC of change too small to send back.",
    );
    expect(
      absorbedChangeNote(
        quote({
          bitcoin: { ...btc.bitcoin!, changeAbsorbed: false, changeKept: true, absorbedRaw: "0" },
        }),
      ),
    ).toBeNull();
  });
});

describe("Max is the SDK's maxSendable", () => {
  it("a native coin: the SDK's figure net of the fee, to the last unit", async () => {
    // Solana: 1 SOL minus the 5000-lamport fee minus the 890880 rent-exempt minimum.
    const { wallet, calls } = walletWith({
      max: max({ amount: "0.99910412", amountRaw: "999104120" }),
    });
    const got = await maxAmount(wallet, { chain: "solana", to: "To111111" }, 9);
    // MUTATION: the rounded balance drawn on screen — more than can be sent.
    expect(got).toEqual({ amount: "0.99910412", feeShortfall: null });
    expect(calls.maxSendable).toEqual([{ chain: "solana", to: "To111111" }]);
  });

  it("reads the raw figure in the token's decimals, every digit", async () => {
    const { wallet } = walletWith({
      max: max({ amount: "1.234567890123456789", amountRaw: "1234567890123456789" }),
    });
    expect((await maxAmount(wallet, { chain: 1, to: "0xabc" }, 18)).amount).toBe(
      "1.234567890123456789",
    );
    // A 0-decimal token's whole units stay whole (the SDK's own formatter has no
    // case for 0 decimals; the raw figure is read here instead).
    const { wallet: zero } = walletWith({ max: max({ amount: "0.100", amountRaw: "100" }) });
    expect((await maxAmount(zero, { chain: 1, to: "0xabc", token: "0xt" }, 0)).amount).toBe("100");
  });

  it("a token whose chain coin is short for the fee says how much is missing", async () => {
    const { wallet, calls } = walletWith({
      max: max({
        amount: "25",
        amountRaw: "25000000",
        symbol: "USDC",
        feeSymbol: "ETH",
        feeCovered: false,
        feeShortfall: "0.0004",
        feeShortfallRaw: "400000000000000",
      }),
    });
    expect(await maxAmount(wallet, { chain: 1, to: "0xabc", token: "0xusdc" }, 6)).toEqual({
      amount: "25",
      feeShortfall: "0.0004 ETH",
    });
    expect(calls.maxSendable).toEqual([{ chain: 1, to: "0xabc", token: "0xusdc" }]);
  });

  it("a balance that cannot pay its own fee is the SDK's error, passed on", async () => {
    const short = Object.assign(new Error("insufficient"), { name: "InsufficientBalanceError" });
    const wallet: SendCostSource = {
      quoteSend: async () => {
        throw short;
      },
      maxSendable: async () => {
        throw short;
      },
    };
    await expect(maxAmount(wallet, { chain: "bitcoin", to: "bc1q" }, 8)).rejects.toBe(short);
  });
});

describe("the internal wallet password is one the SDK accepts as new (0.3 policy)", () => {
  it("a draw the policy refuses is drawn again", () => {
    // A run of six code points stepping by one ("abcdef", "012345") is refused.
    const draws = ["0123456789abcdef".repeat(4), "9f3c7a1e5b2d8f40".repeat(4)];
    expect(passwordPolicyProblem(draws[0])).not.toBeNull();
    expect(passwordPolicyProblem(draws[1])).toBeNull();
    let i = 0;
    // MUTATION: returning the first draw hands `create` a password it refuses.
    expect(drawInternalPassword(() => draws[i++])).toBe(draws[1]);
    expect(i).toBe(2);
  });

  it("a source that never gives an acceptable draw is named, bounded", () => {
    let n = 0;
    expect(() =>
      drawInternalPassword(() => {
        n++;
        return "abcdefabcdefabcdef";
      }),
    ).toThrow(/random source is broken/);
    expect(n).toBe(INTERNAL_PASSWORD_MAX_DRAWS);
  });

  it("random 32-byte draws pass", () => {
    for (let k = 0; k < 200; k++) {
      const pwd = drawInternalPassword(() =>
        Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
      );
      expect(passwordPolicyProblem(pwd)).toBeNull();
    }
  });
});

describe("a 0-decimal token's amount on the confirmation", () => {
  it("is read from amountRaw: the SDK's formatter writes 100 units as 0.1", () => {
    const q = quote({
      chain: 1,
      token: "0xgold",
      symbol: "GLD",
      feeSymbol: "ETH",
      amount: "0.1",
      amountRaw: "100",
      fee: "0.0002",
      total: "0.0002",
    });
    // MUTATION: `quote.amount` — "0.1 GLD" for a send of 100.
    expect(costLines(q, 0)[1]).toEqual({ label: "Total", values: ["100 GLD", "+ 0.0002 ETH"] });
  });
});
