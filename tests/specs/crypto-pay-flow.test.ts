/**
 * The APK's crypto payment on the phone: what is signed, what
 * is kept, and what is asked of the server.
 *
 * - The wallet signs only EXACTLY the server's quote: the amount to the last
 *   unit, the asset, the receiving address, from the account's own wallet, and
 *   only while the price holds. Anything else is refused before anything is
 *   signed (the server would credit nothing else).
 * - The payment is kept before the wallet signs and with its signature the
 *   moment it is returned; the confirm is asked until it is answered for good.
 *   A payment the app died in the middle of is found in the wallet's journal.
 * - Each answer is its own outcome: credited (gone), waiting (kept, asked
 *   again), refused (kept, named, never sent again).
 * - The store lives under the account's wallet namespace, which the account's
 *   erase removes.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import type { SendQuote, SendStatus } from "@rootwallet-io/root";
import { RpcError } from "@/infrastructure/sync/types";
import { PrefixedWalletStorage } from "@/infrastructure/sdk/PrefixedWalletStorage";
import {
  askQuote,
  confirmPayment,
  readQuote,
  CRYPTO_OPS,
  type CryptoQuote,
} from "@/channels/direct/cryptoServer";
import {
  costMismatch,
  journalMatch,
  payQuote,
  resumePayments,
  sendOf,
  type PayDeps,
} from "@/channels/direct/payFlow";
import { PendingPayments, pendingPaymentsKey } from "@/channels/direct/pendingPayments";

const PAYER = "FU2EyjtT3vbazk95XBr54ijbppMZmKGZew6UqhDVD3x";
// A fixture receiving address (base58(sha256("ref-s"))), never the real one: the
// app pays the address its quote names, and holds none of its own.
const TREASURY = "3G38uZC9fZPjtdaQRxrURwne1qDHZaqLi7uPcxWR6oTL";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const NOW = 1_800_000_000_000;
const SIG =
  "2JszaUG7fiqamEVcbBuPUik6mzQpfVgLsa99iC816L5HQeXuLyhn6M8XzLP3BoW1ng28CyppSPHst4Qq24JuNL46";

function quote(over: Partial<CryptoQuote> = {}): CryptoQuote {
  return {
    quoteId: "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b",
    tier: "VIP",
    period: "1mo",
    currency: "USDC",
    mint: USDC,
    decimals: 6,
    amountRaw: "20000000",
    usdPrice: 20,
    recipient: TREASURY,
    payer: PAYER,
    validUntil: NOW + 600_000,
    confirmableUntil: NOW + 5_400_000,
    ...over,
  };
}

function cost(q: CryptoQuote, over: Partial<SendQuote> = {}): SendQuote {
  return {
    chain: "solana",
    from: q.payer,
    to: q.recipient,
    ...(q.mint === "SOL" ? {} : { token: q.mint }),
    speed: "standard",
    amount: "20",
    amountRaw: q.amountRaw,
    symbol: q.currency,
    fee: "0.000005",
    feeRaw: "5000",
    feeSymbol: "SOL",
    setupCost: "0",
    setupCostRaw: "0",
    total: "0.000005",
    totalRaw: "5000",
    ...over,
  } as SendQuote;
}

function journal(q: CryptoQuote, over: Partial<SendStatus> = {}): SendStatus {
  return {
    hash: SIG,
    chain: "solana",
    chainName: "solana",
    accountId: "a",
    from: q.payer,
    kind: "token",
    to: q.recipient,
    amount: q.amountRaw,
    token: q.mint,
    state: "pending",
    createdAt: NOW + 1000,
    updatedAt: NOW + 1000,
    ...over,
  } as SendStatus;
}

const rpcError = (code: string, retryable: boolean) =>
  new RpcError({ code: code as never, message: code, retryable });

interface Harness {
  deps: PayDeps;
  sent: unknown[];
  asked: Array<{ op: string; payload: unknown }>;
  store: PendingPayments;
  journalSends: SendStatus[];
  answers: Array<unknown | Error>;
  sendImpl: (o: unknown) => Promise<{ hash: string }>;
  clock: { now: number };
}

function harness(): Harness {
  const h = {
    sent: [] as unknown[],
    asked: [] as Array<{ op: string; payload: unknown }>,
    journalSends: [] as SendStatus[],
    answers: [] as Array<unknown | Error>,
    clock: { now: NOW },
    store: new PendingPayments(AsyncStorage, `root-${Math.random()}`),
  } as Harness;
  h.sendImpl = async () => ({ hash: SIG });
  h.deps = {
    wallet: {
      quoteSend: async () => {
        throw new Error("not used");
      },
      getSends: async () => h.journalSends,
    },
    send: async o => {
      // What the store holds at the moment of signing.
      h.sent.push({ o, heldAtSign: await h.store.list() });
      return h.sendImpl(o);
    },
    rpc: {
      invoke: async <Req, Res>(op: string, payload: Req): Promise<Res> => {
        h.asked.push({ op, payload });
        const a = h.answers.shift();
        if (a instanceof Error) throw a;
        return a as Res;
      },
    },
    pending: h.store,
    now: () => h.clock.now,
  };
  return h;
}

function wireOf(q: CryptoQuote): Record<string, unknown> {
  return {
    quote_id: q.quoteId,
    tier: q.tier,
    period: q.period,
    currency: q.currency,
    mint: q.mint,
    decimals: q.decimals,
    amount_base_units: q.amountRaw,
    usd_price: q.usdPrice,
    recipient: q.recipient,
    payer: q.payer,
    valid_until: q.validUntil,
    confirmable_until: q.confirmableUntil,
  };
}

const CREDITED = { source: "CRYPTO", subscription_id: "sub_crypto_x", tier: "VIP" };

describe("what the wallet signs", () => {
  test("exactly the quote: its amount to the last unit, its asset, to the receiving address", () => {
    expect(sendOf(quote())).toEqual({ chain: "solana", to: TREASURY, amount: "20", token: USDC });
    expect(
      sendOf(quote({ mint: "SOL", currency: "SOL", decimals: 9, amountRaw: "31250001" })),
    ).toEqual({
      chain: "solana",
      to: TREASURY,
      amount: "0.031250001",
    });
  });

  test("the address the quote names, never one of the app's own", async () => {
    // The owner moved the receiving address: the next quote names the new one.
    const moved = "HF3c6fQwmS19P2e1eZtmVbGraiJF46586HNuoCUecZZc";
    const q = quote({ recipient: moved });
    expect(sendOf(q).to).toBe(moved);
    const h = harness();
    h.answers.push(CREDITED);
    await payQuote(h.deps, q, cost(q), "pw");
    // MUTATION: a recipient constant in the client - paid to the old address.
    expect((h.sent[0] as { o: { to: string } }).o.to).toBe(moved);
    const sources = [
      "cryptoServer.ts",
      "payFlow.ts",
      "DirectPaywall.tsx",
      "copy.ts",
      "usePayDeps.ts",
    ]
      .map(f =>
        require("node:fs").readFileSync(`${__dirname}/../../src/channels/direct/${f}`, "utf8"),
      )
      .join("\n");
    expect(sources.match(/["'`][1-9A-HJ-NP-Za-km-z]{32,44}["'`]/g)).toBeNull();
  });

  test("a quote naming no Solana address is no quote", () => {
    expect(() =>
      readQuote(
        { ...wireOf(quote()), recipient: "0xdead" },
        { tier: "VIP", period: "1mo", currency: "USDC" },
      ),
    ).toThrow(/whole quote/);
  });

  test("a wallet quote that is not the server's is refused before signing", () => {
    const q = quote();
    expect(costMismatch(q, cost(q))).toBeNull();
    // MUTATION: a wallet quote one unit off signed - the server credits nothing.
    expect(costMismatch(q, cost(q, { amountRaw: "19999999" }))).toBe("amount");
    expect(costMismatch(q, cost(q, { amountRaw: "20000001" }))).toBe("amount");
    // MUTATION: another account of the wallet pays - WRONG_PAYER at the server.
    expect(costMismatch(q, cost(q, { from: "Another1111111111111111111111111111111111111" }))).toBe(
      "wrong_wallet",
    );
    expect(costMismatch(q, cost(q, { token: undefined }))).toBe("asset");
    expect(costMismatch(q, cost(q, { to: PAYER }))).toBe("recipient");
    // MUTATION: a Token-2022 transfer fee signed - the recipient gets less than the
    // quote, AMOUNT_MISMATCH at the server, final and no refund.
    expect(costMismatch(q, cost(q, { tokenFee: "0.01", tokenFeeRaw: "10000" }))).toBe("token_fee");
    expect(costMismatch(q, cost(q, { tokenFee: "0", tokenFeeRaw: "0" }))).toBeNull();
  });

  test.each([
    ["the wrong wallet", { from: "Another1111111111111111111111111111111111111" }, "wrong_wallet"],
    ["one unit more", { amountRaw: "20000001" }, "amount"],
    [
      "a mint that withholds a transfer fee",
      { tokenFee: "0.01", tokenFeeRaw: "10000" },
      "token_fee",
    ],
  ] as const)("%s: nothing is sent or kept", async (_n, over, reason) => {
    const h = harness();
    const q = quote();
    const r = await payQuote(h.deps, q, cost(q, over), "pw");
    expect(r).toEqual({ kind: "not_sent", reason });
    expect(h.sent).toEqual([]);
    expect(await h.store.list()).toEqual([]);
  });

  test("a price that has expired is not paid", async () => {
    const h = harness();
    const q = quote();
    h.clock.now = q.validUntil + 1;
    // MUTATION: paid after the 10 minutes - PAID_OUTSIDE_QUOTE, no refund.
    expect(await payQuote(h.deps, q, cost(q), "pw")).toEqual({
      kind: "not_sent",
      reason: "quote_expired",
    });
    expect(h.sent).toEqual([]);
  });
});

describe("a payment, seen through", () => {
  test("kept before signing, its signature kept, credited, then gone", async () => {
    const h = harness();
    const q = quote();
    h.answers.push(CREDITED);
    expect(await payQuote(h.deps, q, cost(q), "pw")).toEqual({ kind: "credited" });
    // MUTATION: the record written after the send - a kill between them loses it.
    const atSign = (h.sent[0] as { heldAtSign: Array<{ state: string }> }).heldAtSign;
    expect(atSign.map(p => p.state)).toEqual(["sending"]);
    expect((h.sent[0] as { o: { quote: SendQuote; password: string } }).o).toMatchObject({
      quote: cost(q),
      password: "pw",
    });
    expect(h.asked).toEqual([
      { op: CRYPTO_OPS.confirm, payload: { quote_id: q.quoteId, signature: SIG } },
    ]);
    expect(await h.store.list()).toEqual([]);
  });

  test("not seen on the chain yet: kept with its signature, and asked again until credited", async () => {
    const h = harness();
    const q = quote();
    h.answers.push(rpcError("TX_NOT_CONFIRMED", true));
    expect(await payQuote(h.deps, q, cost(q), "pw")).toEqual({ kind: "waiting" });
    expect((await h.store.list()).map(p => [p.state, p.signature])).toEqual([["sent", SIG]]);
    // The node down, then the credit.
    h.answers.push(rpcError("RPC_UNAVAILABLE", true));
    expect(await resumePayments(h.deps)).toEqual([{ kind: "waiting" }]);
    h.answers.push(CREDITED);
    expect(await resumePayments(h.deps)).toEqual([{ kind: "credited" }]);
    expect(await h.store.list()).toEqual([]);
    expect(h.sent).toHaveLength(1);
  });

  test("a final refusal is kept, by its name, and never sent again", async () => {
    const h = harness();
    const q = quote();
    h.answers.push(rpcError("AMOUNT_MISMATCH", false));
    expect(await payQuote(h.deps, q, cost(q), "pw")).toEqual({
      kind: "refused",
      code: "AMOUNT_MISMATCH",
    });
    expect((await h.store.list()).map(p => [p.state, p.refusal])).toEqual([
      ["refused", "AMOUNT_MISMATCH"],
    ]);
    // MUTATION: a refused payment asked about again.
    expect(await resumePayments(h.deps)).toEqual([]);
    expect(h.asked).toHaveLength(1);
  });

  test("the wallet failed but the payment left: the journal's signature is confirmed", async () => {
    const h = harness();
    const q = quote();
    h.sendImpl = async () => {
      throw new Error("timeout");
    };
    h.journalSends = [journal(q)];
    h.answers.push(CREDITED);
    expect(await payQuote(h.deps, q, cost(q), "pw")).toEqual({ kind: "credited" });
    expect(h.asked[0].payload).toEqual({ quote_id: q.quoteId, signature: SIG });
  });

  test("the wallet failed and nothing left: nothing kept, the failure named", async () => {
    const h = harness();
    const q = quote();
    const err = new Error("INSUFFICIENT_FUNDS");
    h.sendImpl = async () => {
      throw err;
    };
    expect(await payQuote(h.deps, q, cost(q), "pw")).toEqual({ kind: "wallet_failed", error: err });
    expect(await h.store.list()).toEqual([]);
    expect(h.asked).toEqual([]);
  });
});

describe("a payment the app died in the middle of", () => {
  test("found in the wallet's journal and confirmed", async () => {
    const h = harness();
    const q = quote();
    await h.store.begin(q, NOW);
    h.journalSends = [journal(q)];
    h.answers.push(CREDITED);
    expect(await resumePayments(h.deps)).toEqual([{ kind: "credited" }]);
  });

  test("a journal entry that is not exactly this payment is not taken for it", async () => {
    const q = quote();
    const wallet = (s: SendStatus) => ({
      quoteSend: async () => cost(q),
      getSends: async () => [s],
    });
    const p = { quote: q, createdAt: NOW };
    expect(await journalMatch(wallet(journal(q)), p)).toBe(SIG);
    for (const over of [
      { amount: "20000001" },
      { to: PAYER },
      { token: undefined },
      { from: "Another1111111111111111111111111111111111111" },
      { state: "failed" as const },
      { createdAt: NOW - 120_000 },
    ]) {
      expect([over, await journalMatch(wallet(journal(q, over)), p)]).toEqual([over, null]);
    }
  });

  test("never sent: kept while it could still have been, let go after", async () => {
    const h = harness();
    const q = quote();
    await h.store.begin(q, NOW);
    h.clock.now = q.validUntil + 60_000;
    await resumePayments(h.deps);
    expect(await h.store.list()).toHaveLength(1);
    h.clock.now = q.validUntil + 121_000;
    await resumePayments(h.deps);
    expect(await h.store.list()).toEqual([]);
    expect(h.asked).toEqual([]);
  });
});

describe("the server's answers", () => {
  const rpc = (a: unknown) => ({
    invoke: async <Req, Res>(_op: string, _p: Req): Promise<Res> => {
      if (a instanceof Error) throw a;
      return a as Res;
    },
  });

  test.each([
    ["TX_NOT_CONFIRMED", true, "wait"],
    ["RPC_UNAVAILABLE", true, "wait"],
    ["STORAGE_ERROR", true, "wait"],
    ["AMOUNT_MISMATCH", false, "refused"],
    ["WRONG_PAYER", false, "refused"],
    ["SIGNATURE_USED", false, "refused"],
    ["QUOTE_EXPIRED", false, "refused"],
  ] as const)("%s (retryable: %s) is %s", async (code, retryable, kind) => {
    expect((await confirmPayment(rpc(rpcError(code, retryable)), "q", SIG)).kind).toBe(kind);
  });

  test("no answer at all is waited on; a credit read back from its record is a credit", async () => {
    expect((await confirmPayment(rpc(new TypeError("socket closed")), "q", SIG)).kind).toBe("wait");
    expect(await confirmPayment(rpc({ ...CREDITED, deduped: true }), "q", SIG)).toEqual({
      kind: "credited",
    });
  });

  test("a quote is taken only whole and for what was asked", async () => {
    const wire = {
      quote_id: "3f2b8c1e-4a5d-4e6f-8a7b-9c0d1e2f3a4b",
      tier: "VIP",
      period: "1mo",
      currency: "USDC",
      mint: USDC,
      decimals: 6,
      amount_base_units: "20000000",
      usd_price: 20,
      recipient: TREASURY,
      payer: PAYER,
      valid_until: NOW + 600_000,
      confirmable_until: NOW + 5_400_000,
    };
    const asked = { tier: "VIP", period: "1mo", currency: "USDC" } as const;
    expect(await askQuote(rpc(wire), asked)).toEqual({ kind: "quote", quote: quote() });
    // MUTATION: a quote for another plan or amount paid as if it were the one asked.
    await expect(askQuote(rpc({ ...wire, tier: "PREMIUM" }), asked)).rejects.toThrow(/whole quote/);
    await expect(askQuote(rpc({ ...wire, amount_base_units: "0" }), asked)).rejects.toThrow(
      /whole quote/,
    );
    const conflict = new RpcError({
      code: "CONFLICT",
      message: "would_downgrade",
      retryable: false,
      details: { reason: "would_downgrade" },
    });
    expect(await askQuote(rpc(conflict), asked)).toEqual({
      kind: "cannot_stack",
      reason: "would_downgrade",
    });
    expect(await askQuote(rpc(rpcError("PRICE_UNAVAILABLE", true)), asked)).toEqual({
      kind: "unavailable",
      code: "PRICE_UNAVAILABLE",
    });
  });
});

describe("where it is kept", () => {
  test("under the account's wallet namespace, which the account's erase removes", async () => {
    const store = new PendingPayments(AsyncStorage, "root-erase");
    await store.begin(quote(), NOW);
    expect(pendingPaymentsKey("root-erase")).toBe("wallet_root-erase:anchat_plan_payments_v1");
    expect(await AsyncStorage.getItem(pendingPaymentsKey("root-erase"))).not.toBeNull();
    // MUTATION: a key outside `wallet_<rootId>:` - Forget and Vanish leave it behind.
    await PrefixedWalletStorage.clearForRootId("root-erase");
    expect(await AsyncStorage.getItem(pendingPaymentsKey("root-erase"))).toBeNull();
  });

  test("an unreadable list is an error, never an empty one", async () => {
    await AsyncStorage.setItem(pendingPaymentsKey("root-bad"), JSON.stringify([{ nope: 1 }]));
    await expect(new PendingPayments(AsyncStorage, "root-bad").list()).rejects.toThrow(
      /could not be read/,
    );
  });

  test("one quote is paid once", async () => {
    const store = new PendingPayments(AsyncStorage, "root-once");
    await store.begin(quote(), NOW);
    await expect(store.begin(quote(), NOW)).rejects.toThrow(/being paid already/);
  });
});
