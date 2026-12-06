/**
 * Whether a store build welcomes a new person to the store's free trial
 * (Premium 1 month's introductory offer). The decision, pure, so
 * every case is held by a spec without a renderer or a store.
 *
 * The APK claims the namespace's own trial at sign-in and welcomes THAT
 * (`TrialWelcomeHost`). A store build may not (`serverTrial: false`),
 * so a new store user never learned of the free week. This is its welcome, once
 * per account on this install, and only:
 *
 *   - when the screen is the user's (the trial welcome's own rule);
 *   - when it was never shown to this account here;
 *   - once the account's snapshot is in, so a line this device has not received
 *     yet is not read as "never held one";
 *   - when the account holds no subscription line at all, of any source;
 *   - when the store says this person may have the trial: Premium 1 month priced
 *     WITH its trial (`storeOffers.ts`: StoreKit's eligibility, Play's listing).
 *
 * A store that cannot answer shows nothing: the caller logs it by name and asks
 * again at the next launch, never in a loop. Facts are read in the order below,
 * and the first that says no is the reason.
 */
import type { PricedPlan, TrialOffer } from "./driver";

export type StoreAnswer = { kind: "plans"; plans: readonly PricedPlan[] } | { kind: "failed" };

export interface IntroWelcomeFacts {
  screenReady: boolean;
  /** Whether it was shown to this account on this install. */
  seen: boolean;
  /** Whether this account's initial snapshot is applied on this device. */
  snapshotIn: boolean;
  /** Whether the account holds any row in `subscriptions`, of any source. */
  holdsAnyLine: boolean;
  /** The store's priced plans, or its failure; null until it was asked. */
  store: StoreAnswer | null;
}

export type IntroWelcomeStep =
  /** Not now; asked again the next time the screen is the user's. */
  | { step: "wait"; reason: "screen_not_ready" | "snapshot_pending" }
  /** Everything else says yes: the store decides. */
  | { step: "ask_store" }
  /** Settled for this launch: shown nothing. */
  | {
      step: "stop";
      reason: "seen" | "holds_line" | "store_failed" | "no_monthly_plan" | "ineligible";
    }
  /** Shown: the plan the trial is bought with. */
  | { step: "show"; plan: PricedPlan; trial: TrialOffer };

export function introWelcomeStep(facts: IntroWelcomeFacts): IntroWelcomeStep {
  if (!facts.screenReady) return { step: "wait", reason: "screen_not_ready" };
  if (facts.seen) return { step: "stop", reason: "seen" };
  if (!facts.snapshotIn) return { step: "wait", reason: "snapshot_pending" };
  if (facts.holdsAnyLine) return { step: "stop", reason: "holds_line" };
  if (!facts.store) return { step: "ask_store" };
  if (facts.store.kind === "failed") return { step: "stop", reason: "store_failed" };
  const plan = facts.store.plans.find(p => p.plan.tier === "PREMIUM" && p.plan.period === "1m");
  if (!plan) return { step: "stop", reason: "no_monthly_plan" };
  if (!plan.trial) return { step: "stop", reason: "ineligible" };
  return { step: "show", plan, trial: plan.trial };
}
