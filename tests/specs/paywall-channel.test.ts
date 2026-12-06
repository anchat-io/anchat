/**
 * The Plans screen per channel and the payment copy rules:
 *
 * - each channel says what its build does: the store builds sell through their
 *   store, warn before Vanish, and claim no server trial; the APK claims the
 *   server trial and has nothing to warn of;
 * - the store paywall offers each plan as the held line allows (current, held by
 *   the other store, for sale);
 * - every outcome has its own sentence, and every error its support code;
 * - no payment sentence names an NFT, and a store build's names no other way to
 *   pay and no other store than its own.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Subscription } from "@/features/subscription/types";
import { subscriptionLine } from "../helpers/subscriptionLine";

jest.mock("@/channels/direct/DirectPaywall", () => ({ DirectPaywall: () => null }));
jest.mock("@/channels/direct/DirectPaymentsHost", () => ({ DirectPaymentsHost: () => null }));
jest.mock("@/channels/store/StorePaywall", () => ({ makeStorePaywall: () => () => null }));
jest.mock("@/channels/store/StorePaymentsHost", () => ({
  makeStorePaymentsHost: () => () => null,
}));
jest.mock("@/channels/store/StoreIntroWelcome", () => ({
  makeStoreIntroWelcome: () => () => null,
}));

import { paymentChannel as direct } from "@/channels/direct";
import { paymentChannel as appstore } from "@/channels/appstore";
import { paymentChannel as play } from "@/channels/play";
import { DIRECT_COPY } from "@/channels/direct/copy";
import {
  PAYWALL_COPY,
  pendingText,
  purchasedText,
  restoredText,
  STORE_NAMES,
  storeLineStatus,
  storePaymentPrivacy,
  storeRenewalTerms,
  storeVanishWarning,
  trialLabel,
} from "@/channels/store/copy";
import { holdsLineOf, lineGrants, planOffers } from "@/channels/store/paywallPlan";
import {
  buyMessage,
  claimMessage,
  eventMessage,
  restoreMessage,
} from "@/channels/store/paywallMessages";
import { refreshDue, STORE_REFRESH_MIN_INTERVAL_MS } from "@/channels/store/refreshPolicy";
import type { PricedPlan } from "@/channels/store/driver";
import { STORE_PLANS } from "@/channels/store/products";
import { planCard } from "@/features/plans/planCard";
import { parseWantedTier, plansHref } from "@/features/plans/plansRoute";
import { vanishConfirmMessage } from "@/features/settings/services/vanishMessage";
import { copyFor, type UpgradeReason } from "@/features/subscription/components/upgradeCopy";
import { ERROR_CODES, PAYMENT_ERRORS } from "@/shared/errorMessages";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const BUNDLE = "com.example.anchat.dev";
const NOW = Date.parse("2026-11-07T12:00:00Z");

const line = (over: Partial<Subscription> = {}): Subscription =>
  subscriptionLine({
    subscription_id: "sub_apple_x",
    user_id: "u",
    source: "APPLE",
    created_at: "2026-11-01T00:00:00Z",
    updated_at: "2026-11-01T00:00:00Z",
    access_until: "2026-12-01 00:00:00",
    auto_renew: 1,
    store_product_id: "com.example.anchat.dev.premium.1m",
    store_period: "1mo",
    store_environment: "Sandbox",
    ...over,
  });

const priced: PricedPlan[] = STORE_PLANS.map(plan => ({
  plan,
  displayPrice: "$1",
  price: 1,
  currency: "USD",
  trial: null,
  offerToken: null,
}));
const kinds = (offers: ReturnType<typeof planOffers>) =>
  offers.map(o => `${o.priced.plan.tier}:${o.priced.plan.period}:${o.kind}`);

describe("what each channel's build does", () => {
  it("the APK: the server trial, no store line wording, nothing to warn of at Vanish, its payments seen through", () => {
    expect(direct.id).toBe("direct");
    // MUTATION: serverTrial false in the APK - its trial is never claimed.
    expect(direct.serverTrial).toBe(true);
    expect(direct.vanishWarning).toBeNull();
    // MUTATION: no host - a payment the app was killed after is never credited.
    expect(direct.PaymentsHost).not.toBeNull();
    expect(direct.lineStatus(line())).toBeNull();
    expect(direct.paymentPrivacy).toBe(DIRECT_COPY.paymentPrivacy);
  });

  it.each([
    [appstore, "appstore", "apple"],
    [play, "play", "google"],
  ] as const)(
    "%#: a store build sells through its store and claims no server trial",
    (channel, id, store) => {
      expect(channel.id).toBe(id);
      // MUTATION: a store build claims the server trial - an unlock outside the store's billing.
      expect(channel.serverTrial).toBe(false);
      expect(channel.vanishWarning).toBe(storeVanishWarning(store));
      expect(channel.paymentPrivacy).toBe(storePaymentPrivacy(store));
      expect(channel.PaymentsHost).not.toBeNull();
      expect(channel.lineStatus(null)).toBeNull();
    },
  );

  it("the trial claim runs only where the channel says so", () => {
    // MUTATION: the gate dropped - a store build claims the server trial.
    expect(read("src/providers/AuthProvider.tsx")).toContain(
      "useTrialClaim({ userId, ready: deviceServing && paymentChannel.serverTrial });",
    );
  });

  it("Vanish says the store sentence first, where there is one", () => {
    const warning = storeVanishWarning("apple");
    expect(vanishConfirmMessage(warning).startsWith(`${warning}\n\n`)).toBe(true);
    expect(vanishConfirmMessage(null)).toMatch(/^This will permanently delete ALL your data/);
    expect(read("src/features/settings/hooks/useSettingsFlow.ts")).toContain(
      "vanishConfirmMessage(paymentChannel.vanishWarning)",
    );
  });
});

describe("the store paywall's offers", () => {
  it("the held plan of this store is current; the others are for sale (the store changes plans)", () => {
    // MUTATION: the held plan offered again - a second purchase of what is held.
    expect(kinds(planOffers("apple", BUNDLE, priced, line(), NOW))).toEqual([
      "PREMIUM:1m:current",
      "PREMIUM:6m:buy",
      "PREMIUM:1y:buy",
      "VIP:1m:buy",
      "VIP:6m:buy",
      "VIP:1y:buy",
    ]);
  });

  it("a renewing line of the other store covers its tier and the lower ones, not the higher", () => {
    const google = line({ source: "GOOGLE", store_product_id: "premium:p1y" });
    expect(kinds(planOffers("apple", BUNDLE, priced, google, NOW))).toEqual([
      "PREMIUM:1m:held_elsewhere",
      "PREMIUM:6m:held_elsewhere",
      "PREMIUM:1y:held_elsewhere",
      "VIP:1m:buy",
      "VIP:6m:buy",
      "VIP:1y:buy",
    ]);
    // Cancelled there (no auto-renew): nothing is blocked.
    expect(
      kinds(
        planOffers("apple", BUNDLE, priced, line({ source: "GOOGLE", auto_renew: 0 }), NOW),
      ).every(k => k.endsWith(":buy")),
    ).toBe(true);
  });

  it("a line that grants no more, or that is not a store's, blocks nothing", () => {
    const ended = line({ access_until: "2026-11-01 00:00:00", state: "EXPIRED" });
    expect(lineGrants(ended, NOW)).toBe(false);
    expect(
      kinds(planOffers("apple", BUNDLE, priced, ended, NOW)).every(k => k.endsWith(":buy")),
    ).toBe(true);
    const gift = line({ source: "GIFT", tier: "VIP", auto_renew: null, store_product_id: null });
    expect(
      kinds(planOffers("google", BUNDLE, priced, gift, NOW)).every(k => k.endsWith(":buy")),
    ).toBe(true);
    expect(lineGrants(line({ access_until: null }), NOW)).toBe(true);
  });

  it("Manage subscription is shown for a line of this store only", () => {
    expect(holdsLineOf("apple", line())).toBe(true);
    expect(holdsLineOf("google", line())).toBe(false);
    expect(holdsLineOf("apple", null)).toBe(false);
  });

  it("store lines are refreshed on foreground at most every 10 minutes, and only when held", () => {
    expect(refreshDue(false, null, NOW)).toBe(false);
    expect(refreshDue(true, null, NOW)).toBe(true);
    // MUTATION: refresh on every foreground - a call per app switch.
    expect(refreshDue(true, NOW - STORE_REFRESH_MIN_INTERVAL_MS + 1, NOW)).toBe(false);
    expect(refreshDue(true, NOW - STORE_REFRESH_MIN_INTERVAL_MS, NOW)).toBe(true);
  });
});

describe("what a store line says (the state says why)", () => {
  it.each([
    [{}, /^Renews on /],
    [{ state: "CANCELED" as const, auto_renew: 0 as const }, /^Cancelled\. Your plan ends on /],
    [{ state: "GRACE" as const }, /problem with your payment: update it in the App Store/],
    [{ state: "BILLING_RETRY" as const }, /problem with your payment/],
    [{ state: "ON_HOLD" as const, source: "GOOGLE" as const }, /update it in Google Play/],
    [{ state: "PENDING" as const }, /waiting for approval/],
    [{ state: "REVOKED" as const }, /refunded/],
    [{ store_offer: "TRIAL" as const }, /^Free trial until .*, then it renews\.$/],
    [{ pending_tier: "VIP" as const }, /^Changes to VIP on /],
  ])("%j", (over, want) => {
    expect(storeLineStatus(line(over))).toMatch(want);
  });

  it("a line that is not a store's is the plain plan", () => {
    expect(storeLineStatus(line({ source: "GIFT" }))).toBeNull();
    expect(planCard("PREMIUM", line({ source: "GIFT" }), "ACTIVE", null).status).toMatch(
      /^Active until /,
    );
    // The APK's trial is said as a trial (PAY-21).
    expect(planCard("PREMIUM", line({ source: "TRIAL" }), "ACTIVE", null).status).toMatch(
      /^Free trial until /,
    );
    expect(planCard("VIP", null, "ACTIVE", null)).toEqual({
      title: "VIP",
      status: "Your VIP plan has no end date.",
    });
    expect(planCard("FREE", null, "EXPIRED", null).title).toBe("Free");
  });
});

describe("every outcome its own sentence, every error its code", () => {
  const accepted = { kind: "accepted", outcome: "bound", finish: true } as const;

  it("claims", () => {
    const sentences = [
      claimMessage(accepted, "PREMIUM"),
      claimMessage({ kind: "pending", finish: false }, "PREMIUM"),
      claimMessage({ kind: "not_found", finish: false }, "PREMIUM"),
      claimMessage({ kind: "other_account", finish: true }, "PREMIUM"),
      claimMessage({ kind: "not_ours", reason: "wrong_app", finish: true }, "PREMIUM"),
      claimMessage({ kind: "unavailable", code: "STORE_UNAVAILABLE", finish: false }, "PREMIUM"),
    ].map(m => m.text);
    // MUTATION: two outcomes sharing one sentence - "another account" read as "try again".
    expect(new Set(sentences).size).toBe(sentences.length);
    expect(eventMessage({ kind: "cancelled" })).toBeNull();
    expect(eventMessage({ kind: "failed", code: "x" })).toEqual({
      title: "Plans",
      text: PAYWALL_COPY.failed,
      settled: false,
    });
    expect(buyMessage({ kind: "sheet_opened" })).toBeNull();
    expect(buyMessage({ kind: "already_entitled", store: "google", tier: "VIP" })).toMatchObject({
      title: "VIP",
      text: expect.stringMatching(/through Google Play/),
    });
  });

  it("a purchase names the plan bought, in the title and the text", () => {
    // MUTATION: the old fixed "Premium and VIP" title, or a text that names no plan.
    expect(
      eventMessage({
        kind: "claimed",
        productId: `${BUNDLE}.premium.1m`,
        tier: "PREMIUM",
        outcome: accepted,
      }),
    ).toEqual({
      title: "Premium",
      text: "Thank you. Your Premium plan is being confirmed and will appear in a moment.",
      settled: true,
    });
    expect(eventMessage({ kind: "pending", productId: `${BUNDLE}.vip.6m`, tier: "VIP" })).toEqual({
      title: "VIP",
      text: "Your VIP purchase is waiting for approval. Your plan starts once it is approved.",
      settled: true,
    });
  });

  it("a product with no plan names no plan, and never throws", () => {
    expect(
      eventMessage({ kind: "claimed", productId: "other", tier: null, outcome: accepted }),
    ).toEqual({
      title: "Plans",
      text: "Thank you. Your plan is being confirmed and will appear in a moment.",
      settled: true,
    });
    expect(eventMessage({ kind: "pending", productId: "other", tier: null })).toEqual({
      title: "Plans",
      text: PAYWALL_COPY.pending,
      settled: true,
    });
  });

  it("only a purchase the store took is settled", () => {
    expect(claimMessage(accepted, "PREMIUM").settled).toBe(true);
    for (const o of [
      { kind: "not_found", finish: false },
      { kind: "other_account", finish: true },
      { kind: "unavailable", code: "STORE_UNAVAILABLE", finish: false },
    ] as const) {
      expect(claimMessage(o, "PREMIUM")).toMatchObject({ title: "Plans", settled: false });
    }
  });

  it("restore says what it found, and which plan", () => {
    const base = { kind: "restored" as const, found: 1, pending: [], refreshed: true };
    const ok = (tier: "PREMIUM" | "VIP" | null) => ({ tier, outcome: accepted });
    // MUTATION: restore losing the tier - "Your purchases were restored." again.
    expect(restoreMessage({ ...base, claims: [ok("PREMIUM")] })).toEqual({
      title: "Premium",
      text: "Your Premium plan was restored.",
      settled: false,
    });
    expect(restoreMessage({ ...base, claims: [ok("VIP"), ok("VIP")] })).toEqual({
      title: "VIP",
      text: "Your VIP plan was restored.",
      settled: false,
    });
    expect(restoreMessage({ ...base, found: 2, claims: [ok("VIP"), ok("PREMIUM")] })).toEqual({
      title: "Plans",
      text: "Your Premium and VIP plans were restored.",
      settled: false,
    });
    expect(restoreMessage({ ...base, claims: [ok(null)] })).toEqual({
      title: "Plans",
      text: "Your purchases were restored.",
      settled: false,
    });
    // A refused claim is not "restored" for its plan.
    expect(
      restoreMessage({
        ...base,
        claims: [{ tier: "VIP", outcome: { kind: "not_found", finish: false } }],
      })?.text,
    ).toBe(PAYWALL_COPY.restoredNone);
    expect(restoreMessage({ ...base, found: 0, claims: [] })).toEqual({
      title: "Plans",
      text: PAYWALL_COPY.restoredNone,
      settled: false,
    });
    expect(
      restoreMessage({
        ...base,
        claims: [{ tier: "PREMIUM", outcome: { kind: "other_account", finish: true } }],
      })?.text,
    ).toBe(PAYWALL_COPY.otherAccount);
    expect(restoreMessage({ ...base, refreshed: false, claims: [] })?.text).toBe(
      PAYWALL_COPY.unavailable,
    );
    expect(restoreMessage({ ...base, pending: ["VIP"], claims: [] })).toMatchObject({
      title: "VIP",
      text: expect.stringMatching(/^Your VIP purchase is waiting/),
    });
    // MUTATION: a closed sign-in shown as a failure — the person who chose not to
    // sign in is told the store is unavailable (seen on an iPhone).
    expect(restoreMessage({ kind: "cancelled" })).toBeNull();
  });

  it("each payment error carries a registered support code", () => {
    for (const e of Object.values(PAYMENT_ERRORS)) {
      expect([e.code, ERROR_CODES[e.code]]).toEqual([e.code, expect.any(Object)]);
    }
    expect(PAYWALL_COPY.otherAccount).toMatch(/\(BUY-001\)$/);
  });
});

describe("copy rules", () => {
  const storeSentences = (store: "apple" | "google") => [
    storePaymentPrivacy(store),
    storeVanishWarning(store),
    storeRenewalTerms(store),
    ...Object.values(PAYWALL_COPY),
    purchasedText("PREMIUM"),
    purchasedText("VIP"),
    purchasedText(null),
    pendingText(["PREMIUM", "VIP"]),
    restoredText(["PREMIUM", "VIP"]),
    restoredText([null]),
    ...(["", "CANCELED", "GRACE", "PENDING", "REVOKED", "EXPIRED", "PAUSED"] as const).map(
      state =>
        storeLineStatus(
          line({ source: store === "apple" ? "APPLE" : "GOOGLE", ...(state ? { state } : {}) }),
        ) ?? "",
    ),
    trialLabel({ unit: "week", count: 1 }),
  ];
  const upgrade = (
    [
      "message-tier",
      "member-cap",
      "public-group",
      "vip-only-group",
      "join-tier",
      "storage-quota",
      "group-management",
      "folders",
      "wallet-chains",
      "space-host",
    ] as UpgradeReason[]
  ).flatMap(r => {
    const c = copyFor(r, "FREE", "PREMIUM");
    return [c.title, c.body, c.cta];
  });

  it("no payment, plan or upgrade sentence names an NFT", () => {
    const all = [
      ...storeSentences("apple"),
      ...storeSentences("google"),
      DIRECT_COPY.paymentPrivacy,
      DIRECT_COPY.waiting,
      DIRECT_COPY.final,
      ...upgrade,
      planCard("VIP", null, "ACTIVE", null).status,
      planCard("FREE", null, "EXPIRED", null).status,
    ];
    // MUTATION: the old "unlocked for life by your DeBros NFT" line back in.
    expect(all.filter(s => /\bNFT|DeBros/i.test(s))).toEqual([]);
    for (const p of [
      "src/features/settings/components/PremiumSection/PremiumSection.tsx",
      "src/features/plans/PlansScreen.tsx",
      "src/channels/store/StorePaywall.tsx",
    ]) {
      expect([p, /NFT|nftCollection|DeBros/.test(read(p))]).toEqual([p, false]);
    }
  });

  it.each(["apple", "google"] as const)(
    "%s: names its own store only, and no other way to pay",
    store => {
      const other = store === "apple" ? STORE_NAMES.google.store : STORE_NAMES.apple.store;
      for (const s of storeSentences(store)) {
        // MUTATION: the APK route or the website named in a store build (App Store 3.1.1(a)).
        expect([s, /crypto|USDC|ANCHAT token|Solana|website|premium\.anchat|APK/i.test(s)]).toEqual(
          [s, false],
        );
        expect([s, s.includes(other)]).toEqual([s, false]);
      }
    },
  );

  it("the renewal terms say it renews and where it is cancelled (3.1.2(c))", () => {
    expect(storeRenewalTerms("apple")).toMatch(
      /renews automatically[\s\S]*24 hours[\s\S]*Settings/,
    );
    expect(storeRenewalTerms("google")).toMatch(/renews automatically[\s\S]*Play Store/);
  });

  it("the APK says it is public on the chain and final", () => {
    expect(DIRECT_COPY.paymentPrivacy).toMatch(/public on the blockchain/);
    expect(DIRECT_COPY.paymentPrivacy).toMatch(/final/);
  });

  it("the APK pays in-app from its own wallet, shows no address, and opens nothing", () => {
    expect(DIRECT_COPY.paymentPrivacy).toMatch(/USDC, SOL or ANCHAT/);
    expect(DIRECT_COPY.paymentPrivacy).toMatch(/no refunds/);
    const paywall = read("src/channels/direct/DirectPaywall.tsx");
    // MUTATION: a link out (the closed checkout, an outside wallet) or the receiving
    // address drawn (no QR, no address).
    expect(paywall).not.toMatch(/Linking|openURL|websiteCheckout|QRCode|\.recipient\b/);
    expect(paywall).toContain("<RedeemGiftCode />");
    expect(paywall).toContain("payQuote(");
  });
});

describe("the way in", () => {
  it("every button opens the in-app Plans screen", () => {
    expect(plansHref()).toBe("/plans");
    expect(plansHref("VIP")).toBe("/plans?tier=VIP");
    expect(parseWantedTier("PREMIUM")).toBe("PREMIUM");
    expect(parseWantedTier("FREE")).toBeNull();
    for (const p of [
      "src/features/subscription/components/UpgradeRequiredModal.tsx",
      "src/features/subscription/components/ExpiryBanner.tsx",
      "src/features/notices/components/NoticeBanner.tsx",
      // NoticesScreen routes every notice button through `noticeActionHref` (notices.ts),
      // whose plans arm is `plansHref(` (asserted below); a group button opens /g/<slug>.
      "src/features/notices/notices.ts",
      "src/features/settings/components/PremiumSection/PremiumSection.tsx",
    ]) {
      // MUTATION: a button left on the website checkout - outside the channel, in every build.
      expect([p, read(p).includes("plansHref(")]).toEqual([p, true]);
      expect([
        p,
        /openSubscriptionCheckout|useCanShowSubscribeLink|premium\.anchat/.test(read(p)),
      ]).toEqual([p, false]);
    }
    const screen = read("src/features/notices/screens/NoticesScreen.tsx");
    // MUTATION: the Notices page routing a plans button another way than noticeActionHref.
    expect(screen).toContain("router.push(noticeActionHref(action))");
    expect(/openSubscriptionCheckout|useCanShowSubscribeLink|premium\.anchat/.test(screen)).toBe(
      false,
    );
    expect(read("src/features/notices/notices.ts")).toContain(
      'action.kind === "plans" ? plansHref(action.tier)',
    );
  });
});
