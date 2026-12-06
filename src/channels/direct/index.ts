/**
 * The APK channel (`direct`: GrapheneOS and direct download). The only bundle
 * that may name a way to pay outside a store: USDC,
 * SOL or ANCHAT on Solana from AnChat's own wallet.
 */
import type { PaymentChannel } from "../types";
import { DirectPaymentsHost } from "./DirectPaymentsHost";
import { DirectPaywall } from "./DirectPaywall";
import { DIRECT_COPY } from "./copy";

export const paymentChannel: PaymentChannel = {
  id: "direct",
  sentinel: "ANCHAT_CHANNEL_SENTINEL_CRYPTO_PAY",
  Paywall: DirectPaywall,
  // Sees every crypto payment through to the server's answer.
  PaymentsHost: DirectPaymentsHost,
  serverTrial: true,
  // The APK sells no store line: a line bought in a store build reads as its plan.
  lineStatus: () => null,
  paymentPrivacy: DIRECT_COPY.paymentPrivacy,
  vanishWarning: null,
};
