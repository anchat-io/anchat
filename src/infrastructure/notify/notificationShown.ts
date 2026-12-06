/**
 * "Show in notifications" (forensic finding F7) as JavaScript reads it: the
 * one place the app reads and stores the phone's setting. The value is parsed by
 * `parseNotificationShown` (anchat-notify), whose rule the native twins share: an unknown stored
 * value is `nothing`, the private side, and it is said here by name (`notify.shown_unknown_value`)
 * with where it was read. Storage that cannot be read throws: each caller decides what that means
 * (a notification composed hidden, CallKit naming nobody).
 *
 * A change is announced to the readers that hold a decision made from the setting (CallKit's
 * provider configuration: whether calls go to the Phone app's Recents).
 */

import { readNotificationShown, setNotificationShown, type NotificationShown } from "anchat-notify";
import { logger } from "@/infrastructure/logger";

/** The setting, its unknown stored value said by name. Unreadable storage throws. */
export function readShownSetting(at: string): NotificationShown {
  const read = readNotificationShown();
  if (read.unknown !== null) {
    // The value's length only: it is a setting, but nothing the store holds is echoed to a log.
    logger.error("notify.shown_unknown_value", undefined, { at, length: read.unknown.length });
  }
  return read.shown;
}

/** True when the setting lets a notification (or CallKit) name who and where. Unreadable throws. */
export function namesShownSetting(at: string): boolean {
  return readShownSetting(at) === "name";
}

const listeners = new Set<(shown: NotificationShown) => void>();

/** Called with the stored value after every change; returns its removal. */
export function onShownSettingChanged(listener: (shown: NotificationShown) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Stores the setting and tells every listener the value now stored. A failed store throws. */
export function storeShownSetting(next: NotificationShown): NotificationShown {
  setNotificationShown(next);
  const stored = readShownSetting("settings_row");
  for (const listener of listeners) listener(stored);
  return stored;
}
