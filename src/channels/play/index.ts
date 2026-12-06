/** The Google Play build's payment channel: Play Billing. */
import { makeStoreChannel } from "../store/channel";
import type { PaymentChannel } from "../types";

export const paymentChannel = makeStoreChannel(
  "play",
  "google",
  "ANCHAT_CHANNEL_SENTINEL_PLAY",
) satisfies PaymentChannel;
