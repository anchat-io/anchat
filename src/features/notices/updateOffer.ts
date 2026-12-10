/**
 * The update a notice that announces a new build (`update:<build>`) offers on
 * THIS build. Pure.
 *
 * The way to update is the build's own, decided by its configuration and never
 * by the notice, which names only a number:
 *
 * - App Store and Google Play builds: the build's store page (`ENV.STORE_PAGE`,
 *   from app.config.js), the page the "Update AnChat" screen opens
 *   (AppRefusalBanner, `updatePageOf`).
 * - The APK (`direct`): it has no store page and is updated from where it was
 *   installed, so the card says so and offers the latest release on the public
 *   source repository, a fixed address held here.
 * - The development app: nothing. It has no store page and is not updated by a
 *   release.
 *
 * And nothing once the installed build is the announced one or newer: the card
 * stays, its button goes.
 */

import type { Channel } from "@/config/env";

/** The latest public release. Fixed in code, never taken from a notice. */
export const LATEST_RELEASE_URL = "https://github.com/anchat-io/anchat/releases/latest";

export type UpdateOffer =
  /** A button to the build's store page. */
  | { kind: "store"; url: string }
  /** The APK: a line saying where it updates from, and a button to the latest release. */
  | { kind: "release"; url: typeof LATEST_RELEASE_URL };

/** What a build knows of itself (src/config/env.ts ENV, expo-application). */
export interface BuildFacts {
  CHANNEL: Channel;
  IS_DEVELOPMENT_VARIANT: boolean;
  STORE_PAGE: string | null;
  /** `Application.nativeBuildVersion`: the iOS build number or the Android versionCode. */
  installedBuild: string | null;
}

/**
 * The installed build as a number, or null when the platform does not say or
 * says something else than a whole number.
 */
export function installedBuildNumberOf(raw: string | null): number | null {
  if (raw === null || !/^[0-9]{1,15}$/.test(raw)) return null;
  return Number(raw);
}

/**
 * The update a notice announcing `build` offers here, or null for none. A
 * build that cannot read its own number is offered the update: an update to a
 * build it may already have is harmless, a missed one is not.
 */
export function updateOfferOf(build: number, facts: BuildFacts): UpdateOffer | null {
  if (facts.IS_DEVELOPMENT_VARIANT) return null;
  const installed = installedBuildNumberOf(facts.installedBuild);
  if (installed !== null && installed >= build) return null;
  if (facts.CHANNEL === "direct") return { kind: "release", url: LATEST_RELEASE_URL };
  return facts.STORE_PAGE ? { kind: "store", url: facts.STORE_PAGE } : null;
}
