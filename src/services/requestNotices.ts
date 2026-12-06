/**
 * Takes down the notifications of requests, group invitations and join requests once the
 * Requests inbox is seen. Their tap opens that inbox (`isRequestTapType`), not a chat, so the
 * removers that run when a chat opens or is read never took them down: on Android the launcher
 * badge is the count of the app's notifications in the tray, and it stayed after every request
 * was seen and answered, until the notification was cleared by hand.
 *
 * Android: the native module, by the type kept on each posted notification. One posted by a
 * build that kept no type is not touched: it goes once it is tapped or cleared.
 * iOS: the delivered notifications whose data names a request type, or a `deposit` the
 * notification extension composed about requests or invitations alone (`told`).
 *
 * The badge is not set here: on iOS the badge listener recomputes it, on Android it is the
 * count of posted notifications.
 */

import { logger } from "@/infrastructure/logger";

/** The notification types the Requests inbox answers (the tap types of `isRequestTapType`). */
export const REQUEST_NOTICE_TYPES: readonly string[] = [
  "message_request",
  "group_invitation",
  "join_request",
];

/** What the iPhone's notification extension writes on a deposit about requests alone. */
const TOLD_REQUESTS: ReadonlySet<string> = new Set(["request", "invitation"]);

/** A delivered notification, as expo-notifications presents it. */
export interface DeliveredNotice {
  request: { identifier: string; content: { data?: unknown } };
}

export interface RequestNoticeDeps {
  platform: string;
  /** Android: `dismissNtfyTypeNotifications` (anchat-ntfy). */
  dismissAndroid: (types: readonly string[]) => Promise<void>;
  /** iOS: the delivered notifications (`getPresentedNotificationsAsync`). */
  delivered: () => Promise<DeliveredNotice[]>;
  /** iOS: removes one delivered notification (`dismissNotificationAsync`). */
  dismissIos: (identifier: string) => Promise<void>;
}

/** True when a delivered notification's data is a request's, an invitation's or a join request's. */
export function isRequestNoticeData(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const { type, told } = data as { type?: unknown; told?: unknown };
  if (typeof type === "string" && REQUEST_NOTICE_TYPES.includes(type)) return true;
  // A deposit names no type of its own; the extension says when all it told was requests.
  return type === "deposit" && typeof told === "string" && TOLD_REQUESTS.has(told);
}

/** Takes the request notifications down. A refusal of the OS is thrown to the caller. */
export async function dismissRequestNotices(deps: RequestNoticeDeps): Promise<void> {
  if (deps.platform === "android") {
    await deps.dismissAndroid(REQUEST_NOTICE_TYPES);
    logger.info("notify.request_notices_dismissed", { platform: "android" });
    return;
  }
  if (deps.platform === "ios") {
    let dismissed = 0;
    for (const n of await deps.delivered()) {
      if (!isRequestNoticeData(n.request.content.data)) continue;
      await deps.dismissIos(n.request.identifier);
      dismissed++;
    }
    logger.info("notify.request_notices_dismissed", { platform: "ios", dismissed });
    return;
  }
  throw new Error(`dismissRequestNotices: no notifications on ${deps.platform}`);
}
