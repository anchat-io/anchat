/**
 * The iPhone's silent-push task (badge.sync, the quiet deposit, prekeys_low):
 * defined with expo-task-manager and handed to expo-notifications, which runs it
 * for every remote notification iOS delivers to the app (content-available, in the
 * background or launched for it; any push while the app is in front).
 *
 * Imported by the app's entry (`index.js`) before the root component, because
 * iOS may launch the app for the push alone: the task must be defined when the
 * bundle has loaded, or expo-task-manager finds nothing to run.
 *
 * Registered on iOS ONLY. Android's wakes are native: the APK's ntfy service and
 * the Play build's own push service hand them to `WakeDispatch`, which starts
 * the headless tasks (`registerHeadlessTasks.ts`). On Play, expo-notifications'
 * messaging service is declared at priority -1 and ours at 0, so every message
 * goes to ours and never to expo's (the Play push module's manifest, held by
 * tests/specs/ios-background-wake.test.ts); registering the task there would at
 * best do nothing and, were that ever to change, pull a second time beside the
 * native task. (Named this way: the direct build's bundle names no Play push
 * code, push-channel-seam.test.ts.)
 *
 * What the task does is `iosBackgroundWake.ts`, fetched when a wake arrives so
 * the entry pays nothing for it until then.
 */

import * as TaskManager from "expo-task-manager";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { logger } from "@/infrastructure/logger";

export const BACKGROUND_NOTIFICATION_TASK = "AnchatBackgroundNotification";

TaskManager.defineTask(BACKGROUND_NOTIFICATION_TASK, async ({ data, error }) => {
  const { handleIosBackgroundWake } = await import("./iosBackgroundWake");
  const { iosBackgroundWakeDeps } = await import("./iosBackgroundWakeDeps");
  const report = await handleIosBackgroundWake({ data, error }, iosBackgroundWakeDeps());
  return report.result;
});

if (Platform.OS === "ios") {
  // Once per launch, at the entry: iOS keeps the registration in expo-task-manager's
  // own store, and registering again replaces it with the same consumer. A refusal
  // (no `remote-notification` in UIBackgroundModes, the module not linked) is named:
  // without it no silent push is acted on.
  Notifications.registerTaskAsync(BACKGROUND_NOTIFICATION_TASK).catch(err =>
    logger.error(
      "wake.ios_task_register_failed",
      err instanceof Error ? err : new Error(String(err)),
    ),
  );
}
