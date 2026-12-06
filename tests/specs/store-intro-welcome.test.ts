/**
 * The store builds' free-trial welcome: whether it shows (pure), its
 * words, its once-per-account mark, and that it exists in the store builds only.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import AsyncStorage from "@react-native-async-storage/async-storage";

jest.mock("@/channels/direct/DirectPaywall", () => ({ DirectPaywall: () => null }));
jest.mock("@/channels/store/StorePaywall", () => ({ makeStorePaywall: () => () => null }));
jest.mock("@/channels/store/StorePaymentsHost", () => ({
  makeStorePaymentsHost: () => () => null,
}));
jest.mock("@/channels/store/StoreIntroWelcome", () => ({
  makeStoreIntroWelcome: () =>
    function StoreIntroWelcome() {
      return null;
    },
}));

import { paymentChannel as direct } from "@/channels/direct";
import { paymentChannel as appstore } from "@/channels/appstore";
import { paymentChannel as play } from "@/channels/play";
import type { PricedPlan } from "@/channels/store/driver";
import { introWelcomeStep, type IntroWelcomeFacts } from "@/channels/store/introWelcome";
import { introWelcomeTitle, startTrialLabel, trialThenLine } from "@/channels/store/copy";
import {
  INTRO_OFFER_SEEN_PREFIX,
  eraseWelcomeKeys,
  markIntroOfferSeen,
  readIntroOfferSeen,
} from "@/features/subscription/trialWelcome/pendingWelcome";
import { keptBySignOut } from "@/features/settings/services/logoutKeptStorage";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const WEEK = { unit: "week" as const, count: 1 };

const monthly = (over: Partial<PricedPlan> = {}): PricedPlan => ({
  plan: { tier: "PREMIUM", period: "1m" },
  displayPrice: "$4.99",
  price: 4.99,
  currency: "USD",
  trial: WEEK,
  offerToken: null,
  ...over,
});

const ELIGIBLE: IntroWelcomeFacts = {
  screenReady: true,
  seen: false,
  snapshotIn: true,
  holdsAnyLine: false,
  store: { kind: "plans", plans: [monthly()] },
};

describe("whether it shows", () => {
  it("eligible: shown, with the plan the trial is bought with", () => {
    expect(introWelcomeStep(ELIGIBLE)).toEqual({ step: "show", plan: monthly(), trial: WEEK });
  });

  it("the store asked only once everything else says yes", () => {
    expect(introWelcomeStep({ ...ELIGIBLE, store: null })).toEqual({ step: "ask_store" });
    // MUTATION: the store asked for an account that holds a line - a store call for nothing.
    expect(introWelcomeStep({ ...ELIGIBLE, store: null, holdsAnyLine: true }).step).toBe("stop");
  });

  it("ineligible: the store priced Premium 1 month without its trial", () => {
    // MUTATION: shown on the plan alone - a free week offered to who already had it.
    expect(
      introWelcomeStep({
        ...ELIGIBLE,
        store: { kind: "plans", plans: [monthly({ trial: null })] },
      }),
    ).toEqual({ step: "stop", reason: "ineligible" });
    expect(
      introWelcomeStep({
        ...ELIGIBLE,
        store: { kind: "plans", plans: [monthly({ plan: { tier: "VIP", period: "1m" } })] },
      }),
    ).toEqual({ step: "stop", reason: "no_monthly_plan" });
  });

  it("an account holding any line, of any source, is not welcomed", () => {
    expect(introWelcomeStep({ ...ELIGIBLE, holdsAnyLine: true })).toEqual({
      step: "stop",
      reason: "holds_line",
    });
  });

  it("seen once, never again", () => {
    // MUTATION: the seen mark ignored - the invitation at every launch.
    expect(introWelcomeStep({ ...ELIGIBLE, seen: true })).toEqual({ step: "stop", reason: "seen" });
  });

  it("a store that cannot answer shows nothing", () => {
    expect(introWelcomeStep({ ...ELIGIBLE, store: { kind: "failed" } })).toEqual({
      step: "stop",
      reason: "store_failed",
    });
  });

  it("waits for the screen and for the snapshot, which are asked again", () => {
    expect(introWelcomeStep({ ...ELIGIBLE, screenReady: false })).toEqual({
      step: "wait",
      reason: "screen_not_ready",
    });
    // MUTATION: lines read before the snapshot - a subscriber welcomed to a trial.
    expect(introWelcomeStep({ ...ELIGIBLE, snapshotIn: false })).toEqual({
      step: "wait",
      reason: "snapshot_pending",
    });
  });
});

describe("its words", () => {
  it("names the trial the store offers", () => {
    expect(introWelcomeTitle(WEEK)).toBe("Try Premium free for 7 days");
    expect(startTrialLabel(WEEK)).toBe("Start free week");
    expect(startTrialLabel({ unit: "month", count: 1 })).toBe("Start free trial");
    expect(trialThenLine(WEEK, "$4.99")).toBe("7 days free, then $4.99 / month");
  });
});

describe("its mark", () => {
  it("is kept per account, kept by a sign-out, and erased with the account", async () => {
    expect(await readIntroOfferSeen("r1", AsyncStorage)).toBe(false);
    await markIntroOfferSeen("r1", AsyncStorage);
    await markIntroOfferSeen("r2", AsyncStorage);
    expect(await readIntroOfferSeen("r1", AsyncStorage)).toBe(true);
    // MUTATION: the key left out of eraseWelcomeKeys - a Forget keeps it for a new account.
    await eraseWelcomeKeys("r1", AsyncStorage);
    expect(await readIntroOfferSeen("r1", AsyncStorage)).toBe(false);
    expect(await readIntroOfferSeen("r2", AsyncStorage)).toBe(true);
    await eraseWelcomeKeys("r2", AsyncStorage);
    expect(keptBySignOut(`${INTRO_OFFER_SEEN_PREFIX}any`)).toBe(true);
    expect(read("src/features/settings/services/vanishUserService.ts")).toContain(
      "INTRO_OFFER_SEEN_PREFIX,",
    );
  });
});

describe("the store builds only", () => {
  it("the store channels have it; the APK keeps its server-trial welcome and has none", () => {
    // MUTATION: the store welcome on the APK - a store purchase offered where none exists.
    expect(direct.IntroOfferWelcome).toBeUndefined();
    expect(direct.serverTrial).toBe(true);
    expect(appstore.IntroOfferWelcome).toBeDefined();
    expect(play.IntroOfferWelcome).toBeDefined();
  });

  it("its code lies in src/channels/store, which the APK bundle cannot resolve", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- the Metro helper is CommonJS
    const metro = require("../../scripts/metro-channels.cjs") as {
      channelBlockList(root: string, channel: string): RegExp[];
    };
    const blocked = metro.channelBlockList(ROOT, "direct");
    for (const f of ["StoreIntroWelcome.tsx", "introWelcome.ts"]) {
      const path = join(ROOT, "src", "channels", "store", f);
      expect([f, blocked.some(re => re.test(path))]).toEqual([f, true]);
    }
    const walk = (dir: string): string[] =>
      readdirSync(dir).flatMap(name => {
        const p = join(dir, name);
        return statSync(p).isDirectory() ? walk(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
      });
    const importers = walk(join(ROOT, "src")).filter(f =>
      /from\s+["'][^"']*(StoreIntroWelcome|introWelcome)["']/.test(readFileSync(f, "utf8")),
    );
    expect(importers.map(f => relative(ROOT, f)).sort()).toEqual([
      "src/channels/store/StoreIntroWelcome.tsx",
      "src/channels/store/channel.ts",
    ]);
    // The host reaches it only through the channel.
    expect(read("src/features/subscription/components/TrialWelcomeHost.tsx")).toContain(
      "const { IntroOfferWelcome } = paymentChannel;",
    );
  });

  it("buys through the Plans screen's flow, asks the store once, names its failure, marks seen when shown", () => {
    const src = read("src/channels/store/StoreIntroWelcome.tsx");
    expect(src).toContain("useStorePurchase(store)");
    expect(src).toContain("onAction: () => void buy(offer.plan)");
    expect(src).toContain("payments.store_intro_eligibility_failed");
    expect(src).toMatch(/asked\.get\(userId\)/);
    expect(src).toMatch(/setOpen\(true\);[\s\S]{0,200}markIntroOfferSeen\(rootId/);
  });
});

describe("the invitation after the purchase", () => {
  it("says the outcome in an alert and closes once the store took the purchase", () => {
    const src = require("node:fs").readFileSync(
      require("node:path").join(
        __dirname,
        "..",
        "..",
        "src",
        "channels",
        "store",
        "StoreIntroWelcome.tsx",
      ),
      "utf8",
    ) as string;
    // MUTATION: the message drawn inside the sheet again — the sheet stays over the chat list.
    // MUTATION: a fixed title again ("Premium and VIP" over a Premium purchase).
    expect(src).toContain("showAlert(message.title, message.text);");
    expect(src).not.toMatch(/alertTitle/);
    expect(src).toMatch(/if \(message\.settled\) \{[\s\S]*?setOpen\(false\);/);
    expect(src).not.toMatch(/message !== null \? \[message\]/);
  });
});
