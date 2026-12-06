/**
 * Takes down the notifications of ONE chat the account read on another of its
 * devices (`OWN_READ_LANDED`, `ownReadLanded.ts`), and no other chat's.
 *
 * Android: the native module, by the chat kept on each posted notification (a
 * group's rooms included, as a room's notification is posted under its group).
 * iOS: the delivered notifications whose data names the chat or the room, the
 * same remover the chat screen uses when a chat is opened
 * (`PushNotificationService.dismissNotificationsForConversation`).
 *
 * The badge is not set here: on iOS the badge listener recomputes it on the
 * same command (`useNotificationSetup`), on Android it is the count of posted
 * notifications.
 */

import { logger } from "@/infrastructure/logger";

export interface ReadChatNotificationDeps {
  platform: string;
  /** Android: `dismissNtfyConversationNotifications` (anchat-ntfy). */
  dismissAndroid: (conversationId: string) => Promise<void>;
  /** iOS: the delivered notifications naming the chat; answers how many went. */
  dismissIos: (conversationId: string) => Promise<number>;
}

export async function dismissReadChatNotifications(
  conversationId: string,
  deps: ReadChatNotificationDeps,
): Promise<void> {
  if (deps.platform === "android") {
    await deps.dismissAndroid(conversationId);
    return;
  }
  if (deps.platform === "ios") {
    const dismissed = await deps.dismissIos(conversationId);
    logger.info("notify.read_chat_dismissed", { conversationId, dismissed });
    return;
  }
  throw new Error(`dismissReadChatNotifications: no notifications on ${deps.platform}`);
}

/**
 * The notifications of the chat the person opened, on THIS device. One remover with
 * the read elsewhere above: on Android the native module's (by the chat each posted notification
 * keeps), because the composer posts them natively and expo-notifications' presented list does
 * not carry `conversationId` there — the chat screen's expo-only remover took none down, and the
 * launcher badge (the count of posted notifications) stayed until the app's foreground clear.
 * iOS: the delivered notifications whose data names the chat or a room of it.
 */
export async function dismissOpenedChatNotifications(
  conversationId: string,
  deps: ReadChatNotificationDeps,
): Promise<void> {
  if (deps.platform === "android") {
    await deps.dismissAndroid(conversationId);
    logger.info("notify.opened_chat_dismissed", { platform: "android" });
    return;
  }
  if (deps.platform === "ios") {
    const dismissed = await deps.dismissIos(conversationId);
    logger.info("notify.opened_chat_dismissed", { platform: "ios", dismissed });
    return;
  }
  throw new Error(`dismissOpenedChatNotifications: no notifications on ${deps.platform}`);
}
