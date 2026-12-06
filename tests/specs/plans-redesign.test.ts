/**
 * The Plans screen redesign: the Premium | VIP control and its default,
 * the headline perks, the period cards (per-month figure, yearly saving), the one
 * button that says what it buys, the legal links in one module, and the in-app
 * chevron on Settings' "View plans".
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { LEGAL_LINKS, PRIVACY_POLICY, TERMS_OF_USE } from "@/config/legalLinks";
import {
  HEADLINE_PERK_IDS,
  defaultPlanTier,
  perkIcon,
  planPerks,
} from "@/features/plans/plansView";
import { tierPerks } from "@/features/subscription/tierPerks";
import type { PricedPlan } from "@/channels/store/driver";
import type { PlanOffer } from "@/channels/store/paywallPlan";
import {
  bestValueBadge,
  buyButton,
  offersOfTier,
  perMonthLabel,
  selectedOffer,
  yearlySavePercent,
} from "@/channels/store/plansView";
import type { PlanPeriod } from "@/channels/store/products";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const plan = (
  tier: "PREMIUM" | "VIP",
  period: PlanPeriod,
  price: number,
  displayPrice: string,
  over: Partial<PricedPlan> = {},
): PricedPlan => ({
  plan: { tier, period },
  displayPrice,
  price,
  currency: "USD",
  trial: null,
  offerToken: null,
  ...over,
});
const buy = (p: PricedPlan): PlanOffer => ({ kind: "buy", priced: p });

const VIP = [
  plan("VIP", "1m", 19.99, "$19.99"),
  plan("VIP", "6m", 99.99, "$99.99"),
  plan("VIP", "1y", 179.99, "$179.99"),
];

describe("the tier shown", () => {
  it("opens on VIP for a Premium account, on Premium otherwise, and on the tier asked for", () => {
    // MUTATION: a Premium account opened on Premium - the step up hidden.
    expect(defaultPlanTier("PREMIUM", null)).toBe("VIP");
    expect(defaultPlanTier("FREE", null)).toBe("PREMIUM");
    expect(defaultPlanTier("VIP", null)).toBe("PREMIUM");
    expect(defaultPlanTier("FREE", "VIP")).toBe("VIP");
  });

  it("leads with the decided perks, every one a real perk of the tier, and keeps the rest", () => {
    const vip = planPerks("VIP");
    expect(vip.headline.map(p => p.line)).toEqual([
      "Host Spaces: up to 100 people, no time limit",
      "25 GB of network storage",
      "Send files up to 500 MB",
      "Start chats with anyone",
      "Ghost Trail",
    ]);
    expect(planPerks("PREMIUM").headline.map(p => p.id)).toEqual(HEADLINE_PERK_IDS.PREMIUM);
    for (const tier of ["PREMIUM", "VIP"] as const) {
      const { headline, rest } = planPerks(tier);
      // MUTATION: a headline id the tier lacks - fewer than the decided perks.
      expect(headline).toHaveLength(HEADLINE_PERK_IDS[tier].length);
      // "See all features" opens everything else, nothing twice, nothing lost.
      expect([...headline, ...rest].map(p => p.id).sort()).toEqual(
        tierPerks(tier)
          .map(p => p.id)
          .sort(),
      );
      for (const p of headline) expect([p.id, perkIcon(p)]).not.toEqual([p.id, "checkmark"]);
    }
  });
});

describe("the period cards", () => {
  it("draws only what the store returned, in period order, and selects a year by default", () => {
    const offers = [VIP[2], VIP[0], plan("PREMIUM", "1m", 4.99, "$4.99")].map(buy);
    const vip = offersOfTier(offers, "VIP");
    // MUTATION: a 6-month card drawn without a product - a price of ours.
    expect(vip.map(o => o.priced.plan.period)).toEqual(["1m", "1y"]);
    expect(selectedOffer(vip, "1y")?.priced.plan.period).toBe("1y");
    expect(selectedOffer(vip, "6m")?.priced.plan.period).toBe("1y");
    expect(selectedOffer(vip, "1m")?.priced.plan.period).toBe("1m");
    expect(selectedOffer(offersOfTier(offers, "PREMIUM"), "1y")?.priced.plan.period).toBe("1m");
    expect(selectedOffer([], "1y")).toBeNull();
  });

  it("the per-month figure is the store's number over the months, in its currency", () => {
    expect(perMonthLabel(VIP[2], "en-US")).toBe("$15.00 / month");
    expect(perMonthLabel(VIP[0], "en-US")).toBe("$19.99 / month");
    expect(perMonthLabel({ ...VIP[1], price: 60, currency: "EUR" }, "en-US")).toBe(
      "€10.00 / month",
    );
  });

  it("the yearly saving: against 12 months, rounded down, absent when it cannot be said", () => {
    // 1 - 179.99 / 239.88 = 24.96 %
    // MUTATION: rounded instead of floored - "Save 25%" the store's prices do not give.
    expect(yearlySavePercent(VIP, "VIP")).toBe(24);
    expect(bestValueBadge(24)).toBe("Best value · Save 24%");
    expect(
      yearlySavePercent([plan("VIP", "1m", 10, "$10"), plan("VIP", "1y", 96, "$96")], "VIP"),
    ).toBe(20);
    expect(yearlySavePercent([VIP[2]], "VIP")).toBeNull();
    expect(yearlySavePercent([VIP[0], plan("VIP", "1y", 239.88, "$239.88")], "VIP")).toBeNull();
    expect(yearlySavePercent([VIP[0], { ...VIP[2], currency: "EUR" }], "VIP")).toBeNull();
    expect(bestValueBadge(null)).toBeNull();
  });
});

describe("the buy button", () => {
  it("says exactly what it buys, at the store's price", () => {
    expect(buyButton(buy(VIP[2]))).toEqual({
      label: "Buy VIP · 1 year — $179.99",
      note: null,
      enabled: true,
    });
  });

  it("starts the free week on Premium 1 month when the store offers it to this person", () => {
    const trial = { unit: "week" as const, count: 1 };
    // MUTATION: the trial button on a plan without the store's trial.
    expect(buyButton(buy(plan("PREMIUM", "1m", 4.99, "$4.99", { trial })))).toEqual({
      label: "Start free week",
      note: "7 days free, then $4.99 / month",
      enabled: true,
    });
    expect(buyButton(buy(plan("PREMIUM", "1m", 4.99, "$4.99"))).label).toBe(
      "Buy Premium · 1 month — $4.99",
    );
    expect(buyButton(buy(plan("PREMIUM", "1y", 49.99, "$49.99", { trial }))).label).toBe(
      "Buy Premium · 1 year — $49.99",
    );
  });

  it("does not sell the plan held, nor one the other store's line covers", () => {
    expect(buyButton({ kind: "current", priced: VIP[0] }).enabled).toBe(false);
    const elsewhere = buyButton({ kind: "held_elsewhere", priced: VIP[0], store: "google" });
    expect(elsewhere.enabled).toBe(false);
    expect(elsewhere.note).toMatch(/through Google Play/);
  });
});

describe("the legal links", () => {
  function walk(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
    });
  }

  it("live in one module, and only it names them", () => {
    expect(TERMS_OF_USE.url).toBe("https://anchat.io/terms");
    expect(PRIVACY_POLICY.url).toBe("https://anchat.io/privacy-policy");
    expect(LEGAL_LINKS).toEqual([TERMS_OF_USE, PRIVACY_POLICY]);
    const naming = walk(join(ROOT, "src")).filter(f =>
      /anchat\.io\/(terms|privacy-policy)/.test(readFileSync(f, "utf8")),
    );
    // MUTATION: a URL copied into a screen - two places to fall out of step.
    expect(naming.map(f => relative(ROOT, f))).toEqual(["src/config/legalLinks.ts"]);
  });

  it("are on every build's Plans screen, under the purchase area", () => {
    const screen = read("src/features/plans/PlansScreen.tsx");
    const paywall = screen.indexOf("<Paywall");
    expect(paywall).toBeGreaterThan(0);
    expect(screen.indexOf("<LegalLinks />")).toBeGreaterThan(paywall);
    expect(screen).toContain("selectedTier={shown}");
    expect(read("src/features/plans/LegalLinks.tsx")).toContain("Linking.openURL(link.url)");
    expect(read("src/channels/store/StorePaywall.tsx")).not.toMatch(/Linking/);
  });
});

it("Settings' View plans opens an in-app screen, so it has a chevron, not an external arrow", () => {
  const section = read("src/features/settings/components/PremiumSection/PremiumSection.tsx");
  // MUTATION: the arrow.up.right back - an in-app screen drawn as an external link.
  expect(section).not.toContain('"arrow.up.right"');
  expect(section).toContain(
    '<IconSymbol name="chevron.right" size={14} color={theme.colors.background} />',
  );
});

describe("what the Plans screen has to say is an alert", () => {
  it("a purchase, restore or failure message is shown with the app's Alert, not as a line in the page", () => {
    const paywall = readFileSync(
      join(__dirname, "..", "..", "src", "channels", "store", "StorePaywall.tsx"),
      "utf8",
    );
    // MUTATION: the message drawn as text under the button again.
    // MUTATION: a fixed title again ("Premium and VIP" over a Premium purchase).
    expect(paywall).toContain("showAlert(message.title, message.text);");
    expect(paywall).not.toMatch(/alertTitle/);
    expect(paywall).toContain('import { showAlert } from "@/shared/alert";');
    expect(paywall).not.toMatch(/\{message && <Text/);
  });
});

describe("the Plans screen and the keyboard", () => {
  it("scrolls a focused field (the gift code) above the keyboard", () => {
    const screen = readFileSync(
      join(__dirname, "..", "..", "src", "features", "plans", "PlansScreen.tsx"),
      "utf8",
    );
    // MUTATION: a plain ScrollView — the gift code field sits under the keyboard.
    expect(screen).toContain("<KeyboardAwareScrollView");
    expect(screen).not.toContain("<ScrollView");
  });
});

describe("a screen speaks only of the purchase it started", () => {
  it("ignores the store's other transactions (a renewal, another screen's purchase)", () => {
    const hook = readFileSync(
      join(__dirname, "..", "..", "src", "channels", "store", "useStorePaywall.ts"),
      "utf8",
    );
    // MUTATION: every reported transaction sets the message — the sandbox's
    // renewal every 5 minutes puts up "Thank you" over any screen.
    expect(hook).toContain("if (!alive || !awaiting.current) return;");
    expect(hook).toMatch(/awaiting\.current = true;\s*const outcome = await billing\.buy/);
  });
});
