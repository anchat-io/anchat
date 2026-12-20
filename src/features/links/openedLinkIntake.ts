/**
 * The one place an address the OS opened the app with is received, on both
 * platforms: recognised against the closed list (`recogniseOpenedLink`), and a
 * public group link or a friend code PARKED (`state/stores/openedLink`) for
 * `OpenedLinkHost` to open. Nothing here navigates or draws.
 *
 * Each delivery is received once, by whoever delivers it:
 *   - Android: `LinkReceiveActivity` holds the link in native memory and brings the
 *     one MainActivity forward; `useAndroidOpenedLinks` takes it ("android_slot").
 *     MainActivity's own intent never carries a link.
 *   - iOS: Expo Router's `+native-intent` hook, for the launch ("launch") and every
 *     link while running ("warm").
 *
 * Logs carry the kind and the door, never the address, a slug or a code.
 */

import { ENV } from "@/config/env";
import { recogniseOpenedLink } from "@/features/links/openedLink";
import { logger } from "@/infrastructure/logger";
import { authStore } from "@/state/stores/authStore";
import { openedLink } from "@/state/stores/openedLink";

export type OpenedLinkDoor = "launch" | "warm" | "android_slot";

/** Whether `address` is a link the app opens: a group link or a friend code. */
export function isOpenableLink(address: string): boolean {
  const kind = recogniseOpenedLink(address, ENV.LINK_HOST).kind;
  return kind === "group" || kind === "friend";
}

/** Receive one delivered address: parked when it is a group link or a friend code. */
export function receiveOpenedLink(address: string, door: OpenedLinkDoor): void {
  const recognised = recogniseOpenedLink(address, ENV.LINK_HOST);
  if (recognised.kind !== "group" && recognised.kind !== "friend") return;
  // A link arriving while a teardown runs (a duress wipe's seconds) is not kept:
  // the login screen after it says nothing.
  // MUTATION: parked during a teardown — the notice appears after a duress wipe.
  if (authStore.getIsLoggingOut()) {
    logger.info("link.ignored", { why: "teardown" });
    return;
  }
  openedLink.park(recognised);
  logger.info("link.parked", { kind: recognised.kind, door });
}
