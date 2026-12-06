/**
 * What a build's payment channel offers the rest of the app.
 *
 * Three implementations exist: `appstore` (Apple in-app purchase), `play` (Google
 * Play Billing) and `direct` (the APK). Exactly one is in a bundle: the app reaches
 * it only through `@/channels/payments`, which Metro resolves per channel
 * (`scripts/metro-channels.cjs`), and the other two are unresolvable. Nothing at run time
 * chooses between them, so nothing here is a flag: each field is what THIS build
 * does.
 */
import type { ComponentType } from "react";
import type { Subscription, Tier } from "@/features/subscription/types";

export type PaymentChannelId = "appstore" | "play" | "direct";

export type PaidTier = "PREMIUM" | "VIP";

export interface PaywallProps {
  /** The signed-in account. */
  userId: string;
  /** Its tier as the entitlement says it, and whether that is known yet. */
  tier: Tier;
  tierKnown: boolean;
  /**
   * The tier the Plans screen shows (its Premium | VIP control): the purchase
   * area offers that tier's plans.
   */
  selectedTier: PaidTier;
}

export interface IntroOfferWelcomeProps {
  /** The signed-in account, and its root id (what per-account marks are kept by). */
  userId: string;
  rootId: string;
  /**
   * The screen is the user's now: the chat list is in front, the device serves
   * the account, nothing covers it, no call, the permissions step is over and no
   * other welcome is up (the trial welcome's own rule, `useTrialWelcome`).
   */
  screenReady: boolean;
}

export interface PaymentChannel {
  readonly id: PaymentChannelId;
  /**
   * A string no other channel's code contains. `scripts/channel-check.mjs` finds
   * it in this channel's bundle (so the check cannot pass on an empty bundle) and
   * refuses it in every other channel's.
   */
  readonly sentinel: string;
  /** The purchase area of the Plans screen. */
  readonly Paywall: ComponentType<PaywallProps>;
  /**
   * Mounted once while the account is serving: a store hands an unfinished
   * purchase back at every launch until it is finished, and this is what takes
   * it. Null where nothing is handed back.
   */
  readonly PaymentsHost: ComponentType<{ userId: string }> | null;
  /**
   * Whether this build claims the namespace's own trial. The store
   * builds offer the store's introductory offer instead: a trial
   * unlocked outside the store's billing is what the store rules forbid.
   */
  readonly serverTrial: boolean;
  /**
   * The store builds' welcome to the store's free trial (Premium 1 month's
   * introductory offer), shown once per account to a person the store says may
   * have it and who never held a plan. Absent where the build claims the server
   * trial instead and welcomes that (`serverTrial`, the APK).
   */
  readonly IntroOfferWelcome?: ComponentType<IntroOfferWelcomeProps>;
  /**
   * The channel's sentence for the line the account holds (a store line's
   * renewal, cancel or payment problem), or null to show the plain plan.
   */
  lineStatus(sub: Subscription | null): string | null;
  /** What paying tells whom: the Plans screen and Settings, Privacy. */
  readonly paymentPrivacy: string;
  /**
   * What deleting the account does NOT do to a store subscription, said before
   * Vanish (App Store 5.1.1(v)). Null where nothing renews.
   */
  readonly vanishWarning: string | null;
}
