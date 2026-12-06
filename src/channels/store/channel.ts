/**
 * A store build's payment channel: the shared
 * store billing adapter, named for one store. `appstore` and `play` are each
 * this, and nothing of the APK's.
 */
import type { PaymentChannel, PaymentChannelId } from "../types";
import { storeLineStatus, storePaymentPrivacy, storeVanishWarning } from "./copy";
import type { StoreKind } from "./products";
import { makeStoreIntroWelcome } from "./StoreIntroWelcome";
import { makeStorePaymentsHost } from "./StorePaymentsHost";
import { makeStorePaywall } from "./StorePaywall";

/** In every store build's bundle; never in the APK's (`scripts/channel-check.mjs`). */
export const STORE_BILLING_SENTINEL = "ANCHAT_CHANNEL_SENTINEL_STORE_BILLING";

export function makeStoreChannel(
  id: Exclude<PaymentChannelId, "direct">,
  store: StoreKind,
  sentinel: string,
): PaymentChannel {
  return {
    id,
    sentinel: `${sentinel} ${STORE_BILLING_SENTINEL}`,
    Paywall: makeStorePaywall(store),
    PaymentsHost: makeStorePaymentsHost(store),
    // Store builds offer the store's introductory offer, never the server trial
    // (plan Q2): a trial unlocked outside the store's billing.
    serverTrial: false,
    // ...and welcome a new person to it, once, where the store says they may have it.
    IntroOfferWelcome: makeStoreIntroWelcome(store),
    lineStatus: sub => (sub ? storeLineStatus(sub) : null),
    paymentPrivacy: storePaymentPrivacy(store),
    vanishWarning: storeVanishWarning(store),
  };
}
