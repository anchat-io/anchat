/**
 * The ONE import site of payment code.
 *
 * `@channel/payments` is not a package: Metro resolves it to
 * `src/channels/<ANCHAT_CHANNEL>/index.ts` for the build being bundled
 * (`scripts/metro-channels.cjs`), and blocks the other channels' directories.
 * TypeScript knows it only by its declaration (`channelModule.d.ts`), and a spec
 * that loads this file maps it to the implementation it means. Each
 * implementation is held to `PaymentChannel` by `satisfies` in its own index.
 * Everything else in the app imports `@/channels/payments`, never a channel
 * directory (`tests/specs/channel-seam.test.ts`, eslint `no-restricted-imports`).
 */
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- the declaration of the Metro-resolved name must reach every type check that loads this file, the tests' included (their tsconfig takes no .d.ts from src/)
/// <reference path="./channelModule.d.ts" />
import { paymentChannel as resolved } from "@channel/payments";
import type { PaymentChannel } from "./types";

export const paymentChannel: PaymentChannel = resolved;
export type {
  IntroOfferWelcomeProps,
  PaidTier,
  PaymentChannel,
  PaymentChannelId,
  PaywallProps,
} from "./types";
