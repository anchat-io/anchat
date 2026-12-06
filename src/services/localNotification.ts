/**
 * The one way JavaScript posts a notification of its own (a missed call, a lapse warning).
 *
 * "Show in notifications" (forensic finding F7) is the phone's one setting
 * for what a notification shows of who and where. The native composers read it before any
 * JavaScript runs (`WakeComposer`, `CallNotifications`, the iOS extension, CallKit's caller); a
 * notification the app posts from JavaScript reads the same stored value here, so no path shows a
 * name the setting hides. Under Nothing the title is the app's name and the text the caller's
 * generic line, which names nobody.
 *
 * A setting that cannot be read is never "show names" (the native stores' rule): the notice is
 * composed hidden and the failure is said by name. An unknown stored value is "nothing"
 * (`parseNotificationShown`, said as `notify.shown_unknown_value`).
 *
 * `tests/specs/local-notification.test.ts` holds that no other file under `src/` posts one.
 */

import * as Notifications from "expo-notifications";
import { logger } from "@/infrastructure/logger";
import { namesShownSetting } from "@/infrastructure/notify/notificationShown";

/** The title under Nothing: the app's name, as the native composers' (`hiddenTitle`, `HIDDEN_CALLER`). */
export const HIDDEN_TITLE = "AnChat";

export interface LocalNotice {
  identifier: string;
  /** What the notice says under Name. */
  title: string;
  body: string;
  /** The line it says under Nothing, under the title "AnChat": it names no person, group or chat. */
  genericBody: string;
  data: Record<string, unknown>;
  trigger: Notifications.NotificationTriggerInput;
}

/** True when the setting lets a notification name who and where. */
function namesShown(): boolean {
  try {
    return namesShownSetting("local_notification");
  } catch (err) {
    logger.error("notify.shown_setting_unreadable", err, { at: "local_notification" });
    return false;
  }
}

/** Posts (or schedules) the notice as the setting says; returns its identifier. */
export async function postLocalNotification(notice: LocalNotice): Promise<string> {
  const names = namesShown();
  return Notifications.scheduleNotificationAsync({
    identifier: notice.identifier,
    content: {
      title: names ? notice.title : HIDDEN_TITLE,
      body: names ? notice.body : notice.genericBody,
      data: notice.data,
    },
    trigger: notice.trigger,
  });
}
