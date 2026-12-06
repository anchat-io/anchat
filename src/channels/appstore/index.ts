/** The App Store build's payment channel: Apple in-app purchase. */
import { makeStoreChannel } from "../store/channel";
import type { PaymentChannel } from "../types";

export const paymentChannel = makeStoreChannel(
  "appstore",
  "apple",
  "ANCHAT_CHANNEL_SENTINEL_APPSTORE",
) satisfies PaymentChannel;
