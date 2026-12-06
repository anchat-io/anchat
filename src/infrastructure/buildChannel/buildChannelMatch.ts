/**
 * The native build and the JavaScript bundle must be of one channel.
 * Pure, so every case is held by a spec.
 *
 * Metro decides the bundle's channel (`ANCHAT_CHANNEL`, `@channel/payments`); the
 * native project carries the one it was prebuilt for (plugins/withChannel.js).
 * A development build loads whatever Metro serves it, so a build fed by the
 * wrong Metro ran another channel's payment code: an iPhone App Store build
 * showed the APK's crypto payment words. That is refused here, at startup, by
 * name, with the command that fixes it. Nothing continues on a mismatch.
 */
import type { PaymentChannelId } from "@/channels/payments";

const CHANNELS: readonly PaymentChannelId[] = ["appstore", "play", "direct"];

const LABEL: Record<PaymentChannelId, string> = {
  appstore: "App Store",
  play: "Google Play",
  direct: "direct (APK)",
};

/** The Metro that serves each channel's bundle (package.json, one port each). */
const START_METRO: Record<PaymentChannelId, string> = {
  appstore: "pnpm start:appstore",
  play: "pnpm start:play",
  direct: "pnpm start",
};

/** The command that builds and installs each channel's development app. */
const BUILD_APP: Record<PaymentChannelId, string> = {
  appstore: "pnpm ios:dev",
  play: "pnpm android:play",
  direct: "pnpm android:direct",
};

/** The build is one channel, the bundle Metro serves another. */
export class BuildChannelMismatchError extends Error {
  constructor(
    readonly nativeChannel: PaymentChannelId,
    readonly bundleChannel: PaymentChannelId,
  ) {
    super(
      `This build is the ${LABEL[nativeChannel]} build, but Metro is serving the ` +
        `${LABEL[bundleChannel]} bundle. Start Metro with ${START_METRO[nativeChannel]}.`,
    );
    this.name = "BuildChannelMismatchError";
  }
}

/** The build cannot say which channel it is: it was built before it could, or says something unknown. */
export class BuildChannelUnknownError extends Error {
  constructor(
    readonly reported: string | null,
    readonly bundleChannel: PaymentChannelId,
  ) {
    super(
      reported === null
        ? `This build does not say which channel it was built for, so it cannot be checked against ` +
            `the ${LABEL[bundleChannel]} bundle Metro is serving. Rebuild it with ${BUILD_APP[bundleChannel]}.`
        : `This build says it is the "${reported}" channel, which this app does not know. ` +
            `Rebuild it with ${BUILD_APP[bundleChannel]}.`,
    );
    this.name = "BuildChannelUnknownError";
  }
}

export type BuildChannelError = BuildChannelMismatchError | BuildChannelUnknownError;

export function isBuildChannelError(err: unknown): err is BuildChannelError {
  return err instanceof BuildChannelMismatchError || err instanceof BuildChannelUnknownError;
}

/**
 * The refusal for a build reporting `nativeChannel` (null: it reports none)
 * running a bundle of `bundleChannel`, or null when they are one channel.
 */
export function buildChannelProblem(
  nativeChannel: string | null,
  bundleChannel: PaymentChannelId,
): BuildChannelError | null {
  if (nativeChannel === null) return new BuildChannelUnknownError(null, bundleChannel);
  const known = CHANNELS.find(c => c === nativeChannel);
  if (!known) return new BuildChannelUnknownError(nativeChannel, bundleChannel);
  return known === bundleChannel ? null : new BuildChannelMismatchError(known, bundleChannel);
}
