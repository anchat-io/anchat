/**
 * Legacy local expiry-reminder cleanup.
 *
 * Expiry reminders (D-7 / D-3 / D-1 / expired) are now sent SERVER-SIDE by the
 * `subscription-expiry-reminders` cron. The server dedupes each
 * reminder on an idempotency ledger keyed on (subscription_id, threshold), so a
 * reminder fires EXACTLY ONCE per threshold — on every device of the user, and
 * NEVER re-fires on a client re-import / backfill replay. The activation /
 * renewal push is likewise server-sent, by the function that records the
 * payment (`subscription-crypto-confirm` in the APK).
 *
 * A previous app version armed these reminders LOCALLY in the OS notification
 * queue. This module's only job now is to CANCEL those stale local reminders
 * once, so they don't double up with the server push. It schedules nothing.
 */

import * as Notifications from "expo-notifications";

const TAG_PREFIX = "subscription-expiry";

let cleanedThisSession = false;

/**
 * Cancel any locally-scheduled subscription expiry reminders left armed by an
 * older app version. Runs at most once per session (after the first pass there
 * is nothing left to cancel). Safe to call repeatedly; best-effort.
 */
export async function cancelLocalExpiryReminders(): Promise<void> {
  if (cleanedThisSession) return;
  cleanedThisSession = true;
  try {
    const scheduled = await Notifications.getAllScheduledNotificationsAsync();
    const targets = scheduled.filter(n => n.identifier.startsWith(TAG_PREFIX));
    if (targets.length === 0) return;
    await Promise.all(
      targets.map(n => Notifications.cancelScheduledNotificationAsync(n.identifier)),
    );
  } catch (err) {
    console.warn("[expiryReminders] Failed to cancel stale local reminders:", err);
  }
}
