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
 * And nothing once the installed build is the announced one or newer, nor on the
 * development app: such a build lists no card at all (`noticesForThisBuildOf`), so
 * the Notices list, its unread count and the Chats banner all leave it out.
 */

import type { Channel } from "@/config/env";
import type { Notice } from "./notices";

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
 * Whether an update to `build` has nothing to offer here: the installed build is
 * that one or newer, or this is the development app, which no release updates. A
 * build that cannot read its own number is not one: an update to a build it may
 * already have is harmless, a missed one is not.
 */
export function hasAnnouncedBuild(build: number, facts: BuildFacts): boolean {
  if (facts.IS_DEVELOPMENT_VARIANT) return true;
  const installed = installedBuildNumberOf(facts.installedBuild);
  return installed !== null && installed >= build;
}

/**
 * The notices this build lists: every one but a notice announcing a build this
 * build already has (`hasAnnouncedBuild`). Judged on the device; the server never
 * learns the installed build.
 */
export function noticesForThisBuildOf(notices: readonly Notice[], facts: BuildFacts): Notice[] {
  return notices.filter(
    notice => notice.action?.kind !== "update" || !hasAnnouncedBuild(notice.action.build, facts),
  );
}

/** The update a notice announcing `build` offers here, or null for none. */
export function updateOfferOf(build: number, facts: BuildFacts): UpdateOffer | null {
  if (hasAnnouncedBuild(build, facts)) return null;
  if (facts.CHANNEL === "direct") return { kind: "release", url: LATEST_RELEASE_URL };
  return facts.STORE_PAGE ? { kind: "store", url: facts.STORE_PAGE } : null;
}
