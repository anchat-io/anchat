/**
 * The Settings "Notifications" switch holds TWO facts, and shows both.
 *
 *  - The account's setting (`user_settings.notifications_enabled`, synced to every device of
 *    the account): whether the account wants to be told at all.
 *  - This phone's permission from the OS: whether anything can be shown here.
 *
 * The switch used to show the setting alone, so it read ON on a phone whose permission was
 * denied (nothing could ever show), and turning it on changed nothing visible. It shows ON
 * only when both are on. Turning it on records the account's wish and then gets the
 * permission: the OS prompt while the OS may still ask, else the phone's settings page (the
 * OS will never ask again). A grant is published by the permissions module, and the push
 * registration listens for it (`useOramaPushRegistration`, reason `permission-granted`), so the
 * token is registered at once. Turning it off records the account's wish only: an app cannot
 * take its own permission back.
 */
import type { PermissionStatus } from "@/infrastructure/permissions";

/**
 * What the switch shows. `permission` null is the first read still in flight: shown OFF until
 * the OS answers, never the setting alone as if the permission were known.
 */
export function notificationsSwitchShows(
  settingOn: boolean,
  permission: PermissionStatus | null,
): boolean {
  if (!settingOn || permission === null) return false;
  // A platform with no such permission shows the setting alone.
  // MUTATION: the permission not read — the switch shows ON on a phone that denied it.
  return permission.state === "granted" || permission.state === "unavailable";
}

/** What turning the switch on does about the permission, from the status read at the tap. */
export type PermissionStep = "none" | "prompt" | "open-settings";

export function permissionStepForTurningOn(permission: PermissionStatus): PermissionStep {
  switch (permission.state) {
    case "granted":
    case "unavailable":
      return "none";
    case "undetermined":
      return "prompt";
    case "denied":
      // MUTATION: a permanent denial prompted — the OS shows nothing and the tap does nothing.
      return permission.canAskAgain ? "prompt" : "open-settings";
  }
}

export interface TurnNotificationsDeps {
  /** The setting as the device holds it now. */
  settingOn: () => Promise<boolean>;
  /** Writes the account's setting (one local transaction + its outbox row) and syncs the receiver. */
  writeSetting: (on: boolean) => Promise<void>;
  readPermission: () => Promise<PermissionStatus>;
  /** The OS prompt; its answer is published to every permission listener. */
  promptPermission: () => Promise<PermissionStatus>;
  openPermissionSettings: () => Promise<void>;
}

/**
 * The switch was tapped to `on`. On: the account's wish first (written only when it was off),
 * then the permission step. Off: the wish alone. Resolves the step taken, for the log.
 */
export async function turnNotifications(
  on: boolean,
  deps: TurnNotificationsDeps,
): Promise<PermissionStep> {
  if (!on) {
    await deps.writeSetting(false);
    return "none";
  }
  // MUTATION: the setting written again when already on — an outbox row per tap.
  if (!(await deps.settingOn())) await deps.writeSetting(true);
  const step = permissionStepForTurningOn(await deps.readPermission());
  if (step === "prompt") await deps.promptPermission();
  else if (step === "open-settings") await deps.openPermissionSettings();
  return step;
}
