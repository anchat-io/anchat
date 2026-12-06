/**
 * Takes down the posted notifications of what this device erased (Seeker):
 * a private group's message notification outlived the group's erase (`glog.group_erased`,
 * `conversation.wipes_drained`), and its tap opened the erased chat, empty, "message unavailable".
 *
 *  - ONE CONVERSATION, after its erase committed (`drainConversationWipes`, step 5): leave,
 *    removal, delete, block, a peer's vanish — every erase of a conversation goes through that
 *    drain. Android: the native module, by the chat kept on each posted notification (a group's
 *    rooms included; a room is erased on its own and named here too). iOS: the delivered
 *    notifications whose data names the chat or the room
 *    (`PushNotificationService.dismissNotificationsForConversation`).
 *  - THE WHOLE ACCOUNT, when the account itself is erased from the phone (a Forget, a removal, a
 *    vanish): nothing of it is left to open, and this phone is pushed only for the account it
 *    serves, so every posted message notification is that account's.
 *
 * A conversation's is logged without its id: the id of a conversation erased from this device
 * is not the log's to keep (`wipeConversation.ts`). The account's is not logged here at all: the
 * teardown says it through `teardownLog`, silent in a shipped build like every erase (a line
 * that says notifications were cleared is a line that says a Forget happened).
 */

import { logger } from "@/infrastructure/logger";

export interface ErasedChatNotificationDeps {
  platform: string;
  /** Android: `dismissNtfyConversationNotifications` (anchat-ntfy). */
  dismissAndroid: (conversationId: string) => Promise<void>;
  /** iOS: the delivered notifications naming the chat; answers how many went. */
  dismissIos: (conversationId: string) => Promise<number>;
}

export async function dismissErasedChatNotifications(
  conversationId: string,
  deps: ErasedChatNotificationDeps,
): Promise<void> {
  if (deps.platform === "android") {
    await deps.dismissAndroid(conversationId);
    logger.info("notify.erased_chat_dismissed", { platform: "android" });
    return;
  }
  if (deps.platform === "ios") {
    const dismissed = await deps.dismissIos(conversationId);
    logger.info("notify.erased_chat_dismissed", { platform: "ios", dismissed });
    return;
  }
  throw new Error(`dismissErasedChatNotifications: no notifications on ${deps.platform}`);
}

export interface ErasedAccountNotificationDeps {
  platform: string;
  /** Android: `clearNtfyMessageNotifications` (anchat-ntfy; keeps the service's own). */
  clearAndroid: () => Promise<void>;
  /** iOS: `Notifications.dismissAllNotificationsAsync` (expo-notifications). */
  clearIos: () => Promise<void>;
}

export async function dismissErasedAccountNotifications(
  deps: ErasedAccountNotificationDeps,
): Promise<void> {
  if (deps.platform === "android") {
    await deps.clearAndroid();
  } else if (deps.platform === "ios") {
    await deps.clearIos();
  } else {
    throw new Error(`dismissErasedAccountNotifications: no notifications on ${deps.platform}`);
  }
}
