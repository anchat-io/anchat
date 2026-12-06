/**
 * The store billing adapter against a mocked store and a mocked server:
 *
 * - `buy` mints the binding reference with `store.begin` and opens the store's
 *   sheet with it; a refusal opens nothing and says which refusal it was;
 * - a reported purchase is claimed with the id the contract names (Apple's
 *   transaction id, Google's purchase token), and FINISHED only after an accepted
 *   claim or a refusal the contract marks "finish"; everything else is left for
 *   the store to hand back;
 * - a pending purchase (Ask to Buy, a Play payment not made) is not claimed;
 * - restore claims every purchase the store's restore returns, then refreshes;
 * - the store's product answers become plans at the store's own price, with a
 *   trial only where the store offers it.
 */
import { RpcError } from "@/infrastructure/sync/types";
import type {
  PricedPlan,
  PurchaseFailure,
  StoreDriver,
  StorePurchase,
} from "@/channels/store/driver";
import { StoreBilling, type PurchaseEvent } from "@/channels/store/StoreBilling";
import { buyMessage, eventMessage, restoreMessage } from "@/channels/store/paywallMessages";
import { PAYWALL_COPY } from "@/channels/store/copy";
import {
  STORE_PLANS,
  appleProductId,
  googleBasePlanIds,
  planOfServerProductId,
  serverProductId,
  storeQueryIds,
  tierOfStoreProductId,
} from "@/channels/store/products";
import { googlePricedPlans, iosPricedPlan, parseIsoPeriod } from "@/channels/store/storeOffers";

const BUNDLE = "com.example.anchat.dev";
const REF = "3f2b8c1e-9a4d-4b6e-8f10-2c3d4e5f6a7b";

function fakeDriver(store: "apple" | "google") {
  const calls: string[] = [];
  let onPurchase: ((p: StorePurchase) => void) | null = null;
  let onError: ((f: PurchaseFailure) => void) | null = null;
  const state = {
    unfinished: [] as StorePurchase[],
    held: [] as StorePurchase[],
    connectFails: 0,
    requestAnswer: "opened" as "opened" | "cancelled" | Error,
    restoreCancelled: false,
  };
  const driver: StoreDriver = {
    store,
    async connect() {
      calls.push("connect");
      if (state.connectFails > 0) {
        state.connectFails--;
        throw new Error("billing unavailable");
      }
    },
    async disconnect() {
      calls.push("disconnect");
    },
    async pricedPlans() {
      return [];
    },
    async request(bundleId, req) {
      calls.push(
        `request:${bundleId}:${req.plan.tier}:${req.plan.period}:${req.ref}:${req.offerToken}:${req.replacesPurchaseToken}`,
      );
      if (state.requestAnswer instanceof Error) throw state.requestAnswer;
      return state.requestAnswer;
    },
    onPurchase(l) {
      onPurchase = l;
      return () => (onPurchase = null);
    },
    onPurchaseError(l) {
      onError = l;
      return () => (onError = null);
    },
    async finish(p) {
      calls.push(`finish:${p.claimId}`);
    },
    async unfinished() {
      return state.unfinished;
    },
    async held() {
      return state.held;
    },
    async restore() {
      calls.push("restore");
      if (state.restoreCancelled) return { kind: "cancelled" as const };
      return { kind: "restored" as const, purchases: state.held };
    },
    async openManage(pkg, id) {
      calls.push(`manage:${pkg}:${id}`);
    },
  };
  return {
    driver,
    calls,
    state,
    report: (p: StorePurchase) => onPurchase?.(p),
    fail: (f: PurchaseFailure) => onError?.(f),
  };
}

type Answer = unknown | RpcError;
function fakeRpc(answers: Record<string, Answer[]>) {
  const sent: { op: string; payload: unknown }[] = [];
  return {
    sent,
    rpc: {
      async invoke<Req, Res>(op: string, payload: Req): Promise<Res> {
        sent.push({ op, payload });
        const queue = answers[op];
        if (!queue || queue.length === 0) throw new Error(`no answer queued for ${op}`);
        const a = queue.shift();
        if (a instanceof RpcError) throw a;
        return a as Res;
      },
    },
  };
}

const refused = (code: string, details?: Record<string, unknown>, retryable = false) =>
  new RpcError({ code: code as never, message: code, retryable, details });

const purchase = (over: Partial<StorePurchase> = {}): StorePurchase => ({
  store: "apple",
  productId: `${BUNDLE}.premium.1m`,
  pending: false,
  claimId: "2000000123456789",
  autoRenewing: true,
  handle: {},
  ...over,
});

const log = { info: jest.fn(), error: jest.fn() };

function billing(store: "apple" | "google", answers: Record<string, Answer[]>) {
  const d = fakeDriver(store);
  const r = fakeRpc(answers);
  const b = new StoreBilling({ driver: d.driver, rpc: () => r.rpc, bundleId: BUNDLE, log });
  const events: PurchaseEvent[] = [];
  b.subscribe(e => events.push(e));
  return { b, d, r, events };
}

const priced = (over: Partial<PricedPlan> = {}): PricedPlan => ({
  plan: { tier: "PREMIUM", period: "1m" },
  displayPrice: "$4.99",
  price: 4.99,
  currency: "USD",
  trial: null,
  offerToken: null,
  ...over,
});

describe("buy", () => {
  it("mints the reference, then opens the sheet with it (Apple appAccountToken)", async () => {
    const { b, d, r } = billing("apple", { "store.begin": [{ ref: REF, expires_at: "x" }] });
    expect(await b.buy(priced(), null)).toEqual({ kind: "sheet_opened" });
    expect(r.sent[0]).toEqual({
      op: "store.begin",
      payload: { store: "apple", product_id: "com.example.anchat.dev.premium.1m" },
    });
    // MUTATION: the sheet opened without the server's ref - the purchase is bound to nobody.
    expect(d.calls).toContain(`request:${BUNDLE}:PREMIUM:1m:${REF}:null:null`);
  });

  it("names a Google plan as product:base plan and buys with its offer and the replaced token", async () => {
    const { b, d, r } = billing("google", { "store.begin": [{ ref: REF }] });
    await b.buy(
      priced({ plan: { tier: "VIP", period: "1y" }, offerToken: "tok-vip-1y" }),
      "old-token",
    );
    expect(r.sent[0].payload).toEqual({ store: "google", product_id: "vip:p1y" });
    expect(d.calls).toContain(`request:${BUNDLE}:VIP:1y:${REF}:tok-vip-1y:old-token`);
  });

  // Premium 6 months is `p6m-v2` on the production app, `p6m` on the development app.
  // MUTATION: the base plan Play listed dropped — store.begin names a plan
  // the purchase is not of.
  it.each(["p6m-v2", "p6m"])(
    "names Premium 6 months under the base plan Play listed (%s)",
    async id => {
      const { b, r } = billing("google", { "store.begin": [{ ref: REF }] });
      await b.buy(
        priced({ plan: { tier: "PREMIUM", period: "6m" }, offerToken: "t", googleBasePlanId: id }),
        null,
      );
      expect(r.sent[0].payload).toEqual({ store: "google", product_id: `premium:${id}` });
    },
  );

  it.each([
    [
      refused("ALREADY_ENTITLED", { store: "google", tier: "VIP" }),
      { kind: "already_entitled", store: "google", tier: "VIP" },
    ],
    [refused("RATE_LIMITED", { retry_after: 60 }, true), { kind: "rate_limited" }],
    [
      refused("STORE_UNAVAILABLE", undefined, true),
      { kind: "unavailable", code: "STORE_UNAVAILABLE" },
    ],
    [
      refused("NAMESPACE_MISCONFIGURED", { reason: "store_apple_unconfigured" }, true),
      { kind: "unavailable", code: "NAMESPACE_MISCONFIGURED" },
    ],
  ])("a refused begin opens no sheet and says which: %s", async (answer, outcome) => {
    const { b, d } = billing("apple", { "store.begin": [answer] });
    expect(await b.buy(priced(), null)).toEqual(outcome);
    expect(d.calls.some(c => c.startsWith("request:"))).toBe(false);
  });

  // MUTATION (treat the driver's "cancelled" as opened, or throw it): the person who
  // closed the sheet is told the purchase failed, and it is logged as an error.
  it("a sheet the person closed is its own outcome, logged at info, not a failure", async () => {
    log.info.mockClear();
    log.error.mockClear();
    const { b, d } = billing("apple", { "store.begin": [{ ref: REF }] });
    d.state.requestAnswer = "cancelled";
    expect(await b.buy(priced(), null)).toEqual({ kind: "cancelled" });
    expect(log.info).toHaveBeenCalledWith("payments.store_buy_cancelled", {
      store: "apple",
      productId: "com.example.anchat.dev.premium.1m",
    });
    expect(log.error).not.toHaveBeenCalled();
    expect(buyMessage({ kind: "cancelled" })).toBeNull();
  });

  it("any other failure to open the sheet is thrown as it came", async () => {
    const { b, d } = billing("google", { "store.begin": [{ ref: REF }] });
    d.state.requestAnswer = new Error("billing unavailable");
    await expect(b.buy(priced({ offerToken: "tok" }), null)).rejects.toThrow("billing unavailable");
  });

  it("a begin answered without a v4 reference, or refused as invalid, is a bug and throws", async () => {
    await expect(
      billing("apple", { "store.begin": [{ ref: "nope" }] }).b.buy(priced(), null),
    ).rejects.toThrow(/binding reference/);
    await expect(
      billing("apple", {
        "store.begin": [refused("VALIDATION_FAILED", { reason: "unknown_product" })],
      }).b.buy(priced(), null),
    ).rejects.toThrow(/VALIDATION_FAILED/);
  });
});

describe("a reported purchase", () => {
  it("is claimed by Apple's transaction id and finished after an accepted claim", async () => {
    const { b, d, r } = billing("apple", {
      "store.claim": [{ outcome: "bound", subscription_id: "s", tier: "PREMIUM" }],
    });
    const event = await b.settle(purchase());
    expect(r.sent[0]).toEqual({
      op: "store.claim",
      payload: { store: "apple", transaction_id: "2000000123456789" },
    });
    expect(event).toEqual({
      kind: "claimed",
      productId: `${BUNDLE}.premium.1m`,
      tier: "PREMIUM",
      outcome: { kind: "accepted", outcome: "bound", finish: true },
    });
    expect(d.calls).toEqual(["finish:2000000123456789"]);
  });

  it("the event's tier is the purchased product's, never the claim answer's best line", async () => {
    // A VIP holder buys Premium: the server answers its best line, VIP.
    const { b, events } = billing("apple", {
      "store.claim": [{ outcome: "bound", subscription_id: "s", tier: "VIP" }],
    });
    const event = await b.settle(purchase({ productId: `${BUNDLE}.premium.6m` }));
    // MUTATION: the answer's tier taken - "Your VIP plan is being confirmed".
    expect(event).toMatchObject({ kind: "claimed", tier: "PREMIUM" });
    if (!event) throw new Error("expected an event");
    expect(eventMessage(event)?.title).toBe("Premium");
    expect(events).toEqual([]);
    // A claim answered without a tier is still accepted: nothing reads it.
    const bare = billing("google", { "store.claim": [{ outcome: "bound" }] });
    expect(await bare.b.settle(purchase({ store: "google", productId: "vip" }))).toMatchObject({
      tier: "VIP",
      outcome: { kind: "accepted" },
    });
  });

  it("a product with no plan is decided in settle, by name, and reaches a listener as an event", async () => {
    log.error.mockClear();
    const { b, d, events } = billing("apple", {
      "store.claim": [refused("STORE_UNKNOWN_PRODUCT")],
    });
    await b.start();
    d.report(purchase({ productId: "io.other.app.premium.1m" }));
    await new Promise(r => setImmediate(r));
    // MUTATION: the tier resolved in the listener and thrown - a "failed" event instead.
    expect(events).toEqual([
      {
        kind: "claimed",
        productId: "io.other.app.premium.1m",
        tier: null,
        outcome: { kind: "not_ours", reason: "unknown_product", finish: true },
      },
    ]);
    expect(log.error).toHaveBeenCalledWith("payments.store_product_unknown", expect.any(Error), {
      store: "apple",
      productId: "io.other.app.premium.1m",
    });
    expect(d.calls).toContain("finish:2000000123456789");
    // The person reads that the purchase is not this app's.
    expect(eventMessage(events[0])).toEqual({
      title: "Plans",
      text: PAYWALL_COPY.notOurs,
      settled: false,
    });
  });

  it("a listener that throws is logged and does not fail the purchase for the others", async () => {
    log.error.mockClear();
    const { b, d, events } = billing("apple", { "store.claim": [{ outcome: "bound" }] });
    await b.start();
    b.subscribe(() => {
      throw new Error("listener");
    });
    d.report(purchase());
    await new Promise(r => setImmediate(r));
    expect(events.map(e => e.kind)).toEqual(["claimed"]);
    expect(log.error).toHaveBeenCalledWith("payments.store_listener_failed", expect.any(Error), {
      store: "apple",
      event: "claimed",
    });
  });

  it("is claimed by Google's purchase token", async () => {
    const { b, r } = billing("google", {
      "store.claim": [{ outcome: "refreshed", tier: "PREMIUM" }],
    });
    await b.settle(purchase({ store: "google", productId: "premium", claimId: "gp-token" }));
    expect(r.sent[0].payload).toEqual({ store: "google", purchase_token: "gp-token" });
  });

  it.each([
    ["STORE_PURCHASE_OTHER_ACCOUNT", "other_account", true],
    ["STORE_WRONG_APP", "not_ours", true],
    ["STORE_UNKNOWN_PRODUCT", "not_ours", true],
    ["STORE_PURCHASE_PENDING", "pending", false],
    ["STORE_PURCHASE_NOT_FOUND", "not_found", false],
    ["STORE_UNAVAILABLE", "unavailable", false],
    ["NAMESPACE_MISCONFIGURED", "unavailable", false],
  ])("refused %s: %s, finished %s", async (code, kind, finished) => {
    const { b, d } = billing("apple", {
      "store.claim": [refused(code, undefined, code === "STORE_UNAVAILABLE")],
    });
    const event = await b.settle(purchase());
    expect(event).toMatchObject({ kind: "claimed", outcome: { kind, finish: finished } });
    // MUTATION: finish on every refusal - a purchase the server never saw is gone from the store's queue.
    expect(d.calls.includes("finish:2000000123456789")).toBe(finished);
  });

  it("a claim lost with its socket is not finished, to be handed back", async () => {
    const lost = new RpcError({ code: "NOT_CONNECTED", message: "socket", retryable: true });
    const { b, d } = billing("apple", { "store.claim": [lost] });
    expect(await b.settle(purchase())).toMatchObject({
      outcome: { kind: "unavailable", finish: false },
    });
    expect(d.calls).toEqual([]);
  });

  it("a pending purchase is not claimed and not finished", async () => {
    const { b, d, r } = billing("apple", {});
    expect(await b.settle(purchase({ pending: true }))).toEqual({
      kind: "pending",
      productId: `${BUNDLE}.premium.1m`,
      tier: "PREMIUM",
    });
    expect(r.sent).toEqual([]);
    expect(d.calls).toEqual([]);
  });

  it("the same purchase reported twice at once is claimed once", async () => {
    let release: (v: unknown) => void = () => {};
    const slow = new Promise(res => (release = res));
    const { b, r } = billing("apple", {});
    r.rpc.invoke = (async (op: string, payload: unknown) => {
      r.sent.push({ op, payload });
      await slow;
      return { outcome: "bound", tier: "PREMIUM" };
    }) as typeof r.rpc.invoke;
    const first = b.settle(purchase());
    // MUTATION: no in-flight guard - two claims, two finishes.
    expect(await b.settle(purchase())).toBeNull();
    release(null);
    await first;
    expect(r.sent).toHaveLength(1);
  });
});

describe("start", () => {
  it("connects once, claims what the store holds undelivered, and listens", async () => {
    const { b, d, events } = billing("apple", {
      "store.claim": [
        { outcome: "refreshed", tier: "PREMIUM" },
        { outcome: "bound", tier: "VIP" },
      ],
    });
    d.state.unfinished = [purchase({ claimId: "t1" })];
    await Promise.all([b.start(), b.start()]);
    expect(d.calls.filter(c => c === "connect")).toHaveLength(1);
    expect(d.calls).toContain("finish:t1");
    d.report(purchase({ claimId: "t2" }));
    await new Promise(r => setImmediate(r));
    expect(d.calls).toContain("finish:t2");
    d.fail({ kind: "cancelled" });
    expect(events.map(e => e.kind)).toEqual(["claimed", "claimed", "cancelled"]);
  });

  it("a failed connection is tried again by the next caller", async () => {
    const { b, d } = billing("apple", {});
    d.state.connectFails = 1;
    await expect(b.start()).rejects.toThrow(/billing unavailable/);
    // MUTATION: the rejected start kept - billing dead until the app restarts.
    await expect(b.start()).resolves.toBeUndefined();
  });
});

describe("restore (App Store 3.1.1)", () => {
  it("claims every restored purchase, then re-reads the account's lines", async () => {
    const { b, d, r } = billing("apple", {
      "store.claim": [
        { outcome: "bound", tier: "PREMIUM" },
        refused("STORE_PURCHASE_OTHER_ACCOUNT"),
      ],
      "store.refresh": [{ lines: 1, changed: 1 }],
    });
    d.state.held = [
      purchase({ claimId: "a" }),
      purchase({ claimId: "b" }),
      purchase({ claimId: "c", productId: `${BUNDLE}.vip.1m`, pending: true }),
    ];
    const summary = await b.restore();
    expect(r.sent.map(s => s.op)).toEqual(["store.claim", "store.claim", "store.refresh"]);
    expect(summary).toMatchObject({
      kind: "restored",
      found: 3,
      pending: ["VIP"],
      refreshed: true,
    });
    if (summary.kind !== "restored") throw new Error("expected a restore");
    expect(summary.claims.map(c => [c.tier, c.outcome.kind])).toEqual([
      ["PREMIUM", "accepted"],
      ["PREMIUM", "other_account"],
    ]);
  });

  it('a sign-in the person closed is "cancelled", logged at info, claims nothing and shows nothing', async () => {
    const { b, d, r } = billing("apple", {});
    log.info.mockClear();
    log.error.mockClear();
    d.state.restoreCancelled = true;
    d.state.held = [purchase({ claimId: "a" })];
    // MUTATION (the driver's "cancelled" thrown, or treated as an empty restore):
    // a person's choice logged as payments.store_restore_failed, or answered
    // "No purchases to restore were found." and a refresh sent.
    expect(await b.restore()).toEqual({ kind: "cancelled" });
    expect(r.sent).toEqual([]);
    expect(log.info).toHaveBeenCalledWith("payments.store_restore_cancelled", { store: "apple" });
    expect(log.error).not.toHaveBeenCalled();
    expect(restoreMessage({ kind: "cancelled" })).toBeNull();
  });
});

describe("the products and their names", () => {
  it("Apple: <bundle id>.<tier>.<period>, the server's id the same", () => {
    expect(storeQueryIds("apple", BUNDLE)).toEqual([
      "com.example.anchat.dev.premium.1m",
      "com.example.anchat.dev.premium.6m",
      "com.example.anchat.dev.premium.1y",
      "com.example.anchat.dev.vip.1m",
      "com.example.anchat.dev.vip.6m",
      "com.example.anchat.dev.vip.1y",
    ]);
    expect(appleProductId("com.example.anchat", { tier: "VIP", period: "6m" })).toBe(
      "com.example.anchat.vip.6m",
    );
  });

  it("Google: two subscriptions, the server's id <product>:<base plan>", () => {
    expect(storeQueryIds("google", BUNDLE)).toEqual(["premium", "vip"]);
    expect(STORE_PLANS.map(p => serverProductId("google", BUNDLE, p))).toEqual([
      "premium:p1m",
      "premium:p6m-v2",
      "premium:p1y",
      "vip:p1m",
      "vip:p6m",
      "vip:p1y",
    ]);
    expect(planOfServerProductId("google", BUNDLE, "vip:p6m")).toEqual({
      tier: "VIP",
      period: "6m",
    });
    expect(planOfServerProductId("google", BUNDLE, "vip:p2m")).toBeNull();
  });

  // The production app's `premium/p6m` was activated monthly and is deactivated
  // for ever; Premium 6 months is `p6m-v2` there and `p6m` on the development app.
  it("Google: Premium 6 months is p6m-v2 or p6m, named as Play listed it; VIP has no p6m-v2", () => {
    const premium6m = { tier: "PREMIUM", period: "6m" } as const;
    expect(googleBasePlanIds(premium6m)).toEqual(["p6m-v2", "p6m"]);
    expect(googleBasePlanIds({ tier: "VIP", period: "6m" })).toEqual(["p6m"]);
    // MUTATION: the listed base plan ignored — the development app begins premium:p6m-v2
    // for a p6m purchase, or the production app premium:p6m for a p6m-v2 one.
    expect(serverProductId("google", BUNDLE, premium6m, "p6m")).toBe("premium:p6m");
    expect(serverProductId("google", BUNDLE, premium6m, "p6m-v2")).toBe("premium:p6m-v2");
    // MUTATION: a line under either id read as no plan of ours (the Plans screen
    // would not mark it current, the store's purchase would not be claimed).
    for (const id of ["premium:p6m", "premium:p6m-v2"]) {
      expect(planOfServerProductId("google", BUNDLE, id)).toEqual(premium6m);
      expect(tierOfStoreProductId("google", BUNDLE, id)).toBe("PREMIUM");
    }
    // MUTATION: p6m-v2 accepted under VIP, as the server refuses it.
    expect(planOfServerProductId("google", BUNDLE, "vip:p6m-v2")).toBeNull();
  });
});

describe("the store's product answers become priced plans", () => {
  it("Apple: the store's displayPrice, and the trial only when StoreKit says eligible", () => {
    const product = {
      id: "com.example.anchat.dev.premium.1m",
      displayPrice: "4,99 €",
      price: 4.99,
      currency: "EUR",
      subscriptionOffers: [
        {
          id: "intro",
          type: "introductory",
          paymentMode: "free-trial",
          period: { unit: "week", value: 1 },
          periodCount: 1,
        },
      ],
    };
    expect(iosPricedPlan(BUNDLE, product, true)).toEqual({
      plan: { tier: "PREMIUM", period: "1m" },
      displayPrice: "4,99 €",
      price: 4.99,
      currency: "EUR",
      trial: { unit: "week", count: 1 },
      offerToken: null,
    });
    // MUTATION: eligibility ignored - "1 week free" shown to who already had it.
    expect(iosPricedPlan(BUNDLE, product, false)?.trial).toBeNull();
    expect(iosPricedPlan(BUNDLE, { ...product, id: "io.other.premium.1m" }, true)).toBeNull();
    // MUTATION: a plan priced without the store's number - a per-month figure of ours.
    expect(iosPricedPlan(BUNDLE, { ...product, price: null }, true)).toBeNull();
    expect(iosPricedPlan(BUNDLE, { ...product, currency: "" }, true)).toBeNull();
  });

  const phase = (
    period: string,
    micros: string,
    formatted: string,
    recurrence: number,
    cycles = 0,
  ) => ({
    billingPeriod: period,
    priceAmountMicros: micros,
    priceCurrencyCode: "USD",
    formattedPrice: formatted,
    recurrenceMode: recurrence,
    billingCycleCount: cycles,
  });

  it("Google: the renewing phase's price; the trial offer bought when Play lists it", () => {
    const premium = {
      id: "premium",
      platform: "android",
      subscriptionOffers: [
        {
          id: "p1m",
          basePlanIdAndroid: "p1m",
          offerTokenAndroid: "base-1m",
          pricingPhasesAndroid: { pricingPhaseList: [phase("P1M", "5000000", "$5.00", 1)] },
        },
        {
          id: "trial-1w",
          basePlanIdAndroid: "p1m",
          offerTokenAndroid: "trial-1m",
          pricingPhasesAndroid: {
            pricingPhaseList: [
              phase("P1W", "0", "Free", 2, 1),
              phase("P1M", "5000000", "$5.00", 1),
            ],
          },
        },
        {
          id: "p1y",
          basePlanIdAndroid: "p1y",
          offerTokenAndroid: "base-1y",
          pricingPhasesAndroid: { pricingPhaseList: [phase("P1Y", "45000000", "$45.00", 1)] },
        },
        // A base plan without a token cannot be bought: left out.
        {
          id: "p6m",
          basePlanIdAndroid: "p6m",
          offerTokenAndroid: null,
          pricingPhasesAndroid: { pricingPhaseList: [phase("P6M", "25000000", "$25.00", 1)] },
        },
      ],
    };
    const plans = googlePricedPlans([premium]);
    expect(plans).toEqual([
      {
        plan: { tier: "PREMIUM", period: "1m" },
        displayPrice: "$5.00",
        price: 5,
        currency: "USD",
        trial: { unit: "week", count: 1 },
        offerToken: "trial-1m",
        googleBasePlanId: "p1m",
      },
      {
        plan: { tier: "PREMIUM", period: "1y" },
        displayPrice: "$45.00",
        price: 45,
        currency: "USD",
        trial: null,
        offerToken: "base-1y",
        googleBasePlanId: "p1y",
      },
    ]);
    // Without the trial offer (not eligible, so Play does not list it): the base plan.
    const noTrial = {
      ...premium,
      subscriptionOffers: premium.subscriptionOffers.filter(o => o.id !== "trial-1w"),
    };
    expect(googlePricedPlans([noTrial])[0]).toEqual({
      plan: { tier: "PREMIUM", period: "1m" },
      displayPrice: "$5.00",
      price: 5,
      currency: "USD",
      trial: null,
      offerToken: "base-1m",
      googleBasePlanId: "p1m",
    });
  });

  // Play lists active base plans only — the production app `premium/p6m-v2`,
  // the development app `premium/p6m` — and the same code serves both apps.
  it("Google: Premium 6 months priced from whichever of p6m-v2 / p6m Play lists", () => {
    const sixMonths = (id: string, token: string, micros: string) => ({
      id,
      basePlanIdAndroid: id,
      offerTokenAndroid: token,
      pricingPhasesAndroid: { pricingPhaseList: [phase("P6M", micros, "$" + micros, 1)] },
    });
    const sold = (...offers: ReturnType<typeof sixMonths>[]) =>
      googlePricedPlans([{ id: "premium", platform: "android", subscriptionOffers: offers }]);
    // MUTATION: only `p6m` asked for — the production app's Plans screen has no Premium 6 months.
    expect(sold(sixMonths("p6m-v2", "v2", "25000000"))).toMatchObject([
      { plan: { tier: "PREMIUM", period: "6m" }, offerToken: "v2", googleBasePlanId: "p6m-v2" },
    ]);
    // MUTATION: only `p6m-v2` asked for — the development app's has none.
    expect(sold(sixMonths("p6m", "v1", "25000000"))).toMatchObject([
      { plan: { tier: "PREMIUM", period: "6m" }, offerToken: "v1", googleBasePlanId: "p6m" },
    ]);
    // Both listed: p6m-v2, once; MUTATION: priced twice, or from the old plan.
    expect(sold(sixMonths("p6m", "v1", "1"), sixMonths("p6m-v2", "v2", "25000000"))).toMatchObject([
      { offerToken: "v2", googleBasePlanId: "p6m-v2", price: 25 },
    ]);
    expect(sold(sixMonths("p6m", "v1", "1"), sixMonths("p6m-v2", "v2", "2"))).toHaveLength(1);
    // MUTATION: p6m-v2 read under VIP, which has no such plan.
    expect(
      googlePricedPlans([
        { id: "vip", platform: "android", subscriptionOffers: [sixMonths("p6m-v2", "x", "1")] },
      ]),
    ).toEqual([]);
  });

  it("reads Play's ISO 8601 periods", () => {
    expect(parseIsoPeriod("P1W")).toEqual({ unit: "week", count: 1 });
    expect(parseIsoPeriod("P7D")).toEqual({ unit: "day", count: 7 });
    expect(parseIsoPeriod("P1Y")).toEqual({ unit: "year", count: 1 });
    expect(parseIsoPeriod("P1M2D")).toBeNull();
  });
});

describe("the expo-iap driver names a closed sheet", () => {
  const requestPurchase = jest.fn();
  const restorePurchases = jest.fn();
  const getAvailablePurchases = jest.fn();
  jest.doMock("expo-iap", () => ({
    requestPurchase,
    restorePurchases,
    getAvailablePurchases,
    // The library's own predicate (ErrorCode.UserCancelled, "user-cancelled");
    // its ESM build is not loadable here, so the stub reads the code it reads.
    isUserCancelledError: (e: unknown) =>
      typeof e === "object" && e !== null && (e as { code?: unknown }).code === "user-cancelled",
  }));
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { expoIapDriver } = require("@/channels/store/expoIapDriver");
  const req = { plan: { tier: "PREMIUM", period: "1m" }, ref: REF, offerToken: "tok" };

  // What expo-iap 5.8 throws when the person closes the App Store / Play sheet.
  const userCancelled = Object.assign(new Error("User cancelled the purchase flow"), {
    name: "PurchaseError",
    code: "user-cancelled",
  });

  it.each(["apple", "google"] as const)('%s: a user cancel is "cancelled", not thrown', async s => {
    requestPurchase.mockRejectedValueOnce(userCancelled);
    await expect(
      expoIapDriver(s).request(BUNDLE, { ...req, replacesPurchaseToken: null }),
    ).resolves.toBe("cancelled");
  });

  it('an opened sheet is "opened"; any other rejection is thrown', async () => {
    requestPurchase.mockResolvedValueOnce(null);
    await expect(
      expoIapDriver("apple").request(BUNDLE, { ...req, replacesPurchaseToken: null }),
    ).resolves.toBe("opened");
    const failed = Object.assign(new Error("network"), { code: "network-error" });
    requestPurchase.mockRejectedValueOnce(failed);
    await expect(
      expoIapDriver("apple").request(BUNDLE, { ...req, replacesPurchaseToken: null }),
    ).rejects.toBe(failed);
  });

  // What OpenIAP names a closed App Store sign-in during `AppStore.sync()`
  // (StoreKitError.userCancelled → ErrorCode.UserCancelled).
  const restoreCancelled = Object.assign(new Error("Request Canceled"), { code: "user-cancelled" });

  it('restore: a closed sign-in is "cancelled", not thrown; nothing is queried', async () => {
    restorePurchases.mockRejectedValueOnce(restoreCancelled);
    getAvailablePurchases.mockClear();
    await expect(expoIapDriver("apple").restore()).resolves.toEqual({ kind: "cancelled" });
    expect(getAvailablePurchases).not.toHaveBeenCalled();
  });

  it("restore: what the store holds is restored; any other rejection is thrown", async () => {
    restorePurchases.mockResolvedValueOnce(undefined);
    getAvailablePurchases.mockResolvedValueOnce([]);
    await expect(expoIapDriver("google").restore()).resolves.toEqual({
      kind: "restored",
      purchases: [],
    });
    const failed = Object.assign(new Error("sync failed"), { code: "sync-error" });
    restorePurchases.mockRejectedValueOnce(failed);
    await expect(expoIapDriver("apple").restore()).rejects.toBe(failed);
  });
});
