/**
 * The cards of the "Set up your phone" step, in order. The OS
 * permissions first, then App Lock (optional, the existing setup), then on
 * Android the two accesses incoming calls need.
 */
import type { PermissionKind, PermissionStatus } from "@/infrastructure/permissions";

export type SetupCardId = PermissionKind | "appLock";

const COMMON_CARDS: readonly SetupCardId[] = [
  "notifications",
  "microphone",
  "camera",
  "photosSave",
  "appLock",
];

const ANDROID_CALL_CARDS: readonly SetupCardId[] = ["fullScreenIntent", "batteryOptimization"];

export function setupCardsFor(os: string): SetupCardId[] {
  return os === "android" ? [...COMMON_CARDS, ...ANDROID_CALL_CARDS] : [...COMMON_CARDS];
}

/** What a permission card offers for a status. */
export type CardAction = "none" | "allow" | "open_settings";

/**
 * `allow` shows the OS prompt (or, for the two special accesses, opens their
 * system page), so it is offered whenever the OS can still be asked. Once the OS
 * will not ask again, only Settings can change it.
 */
export function cardActionFor(status: PermissionStatus): CardAction {
  switch (status.state) {
    case "granted":
    case "unavailable":
      return "none";
    case "undetermined":
      return "allow";
    case "denied":
      return status.canAskAgain ? "allow" : "open_settings";
  }
}
