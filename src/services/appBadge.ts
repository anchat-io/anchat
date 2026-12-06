/**
 * The app icon's badge, set from one place.
 *
 * iOS: the number on the icon, and the base the notification extension adds to (a
 * `deposit` push carries no count, so the extension shows the number set here plus what it
 * told since), so every set also tells the notification directory.
 *
 * ANDROID SETS NOTHING. expo-notifications' `setBadgeCountAsync(0)` on Android is
 * `NotificationManager.cancelAll()` (`BadgeHelper.setBadgeCount`): every notification the app
 * has posted is removed, with no log of ours. The badge refresh runs on every
 * `conversations_changed` while the app's JavaScript is alive behind, and a DM request or a
 * group invitation adds no unread message, so the count it read was 0 and the request's
 * notification vanished seconds after it was posted (Pixel). On Android the
 * launcher's badge is the count of posted notifications: what removes them is
 * `MessageNotifications.dismissMessageNotifications` (a `badge.sync` of 0, the app coming to
 * the foreground), which says each removal by name.
 */

export interface AppBadgeDeps {
  platform: string;
  setBadgeCountAsync: (count: number) => Promise<unknown>;
  /** The notification directory's base (iOS); absent before the account's infra exists. */
  directoryBadgeSet?: (count: number) => void;
}

export async function setAppBadge(count: number, deps: AppBadgeDeps): Promise<void> {
  // MUTATION: the Android guard dropped — a badge refresh of 0 cancels every posted notification.
  if (deps.platform === "android") return;
  await deps.setBadgeCountAsync(count);
  deps.directoryBadgeSet?.(count);
}
