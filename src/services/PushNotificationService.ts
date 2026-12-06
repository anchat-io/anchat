/**
 * Push Notification Service
 * Handles sending push notifications when app is in background
 * This is primarily handled by the backend, but this manages local scheduling
 */

import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { AppState, Platform } from "react-native";
import { setNtfyActiveConversation } from "anchat-ntfy";

import { authStore } from "@/state/stores/authStore";
import { isOwnLinkJoinInFront } from "@/features/deviceLink/ownLinkAlert";
import { tryGetLocalFirstInfra } from "@/infrastructure/infraSingleton";
import { logger } from "@/infrastructure/logger";
import { MUTABLE_PUSH_TYPES, pushIsMuted } from "./pushMute";
import { status as permissionStatus } from "@/infrastructure/permissions";

/**
 * The account a wake's tag names on this phone, or null: unknown, or a tag table that cannot be
 * read (said, never taken for "another account"). Loaded when asked: the keeper's runtime pulls
 * the secure store and the connection in.
 */
async function accountOfWakeTag(tag: string): Promise<string | null> {
  try {
    const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
    const account = await pushTopicKeeper().accountForTag(tag);
    if (!account) logger.info("push.tag_unknown", { at: "foreground" });
    return account;
  } catch (err) {
    logger.warn("push.tag_store_unreadable", {
      at: "foreground",
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export class PushNotificationService {
  /**
   * Track current app state to determine if notifications should be shown
   */
  private static appState = AppState.currentState;

  /**
   * Guards the single AppState "change" subscription. setupNotificationHandler
   * is called on every useNotificationSetup mount (each login / account switch),
   * and AppState.addEventListener does NOT dedupe — so without this flag each
   * re-login stacked another listener that was never removed. After N logins the
   * `App state changed to:` handler fired N× per transition (idempotent, but an
   * unbounded listener leak + log spam). The listener only mirrors app state
   * into `this.appState`, so one process-lifetime subscription is all we need.
   */
  private static appStateListenerAdded = false;

  /**
   * Track the currently active conversation to suppress notifications for it
   */
  private static activeConversationId: string | null = null;

  /**
   * Set the active conversation ID (call this from the chat screen)
   */
  static setActiveConversation(conversationId: string | null): void {
    this.activeConversationId = conversationId;
    // Mirror to the Android ntfy foreground service so it can suppress a
    // notification for the chat that is currently open. The iOS
    // suppression in setupNotificationHandler only covers expo/APNs-delivered
    // notifications; on Android messages are posted natively and never reach it.
    // Fire-and-forget + no-op on iOS / pre-rebuild dev clients.
    void setNtfyActiveConversation(conversationId).catch(() => undefined);
    if (conversationId) {
      console.log(`[PushNotificationService] Active conversation updated: ${conversationId}`);
    } else {
      console.log("[PushNotificationService] Active conversation cleared");
    }
  }

  /**
   * Get the NATIVE push token for this device — APNs hex string on iOS,
   * FCM registration token on Android. Used by the spec-compliant
   * full-privacy push path: iOS → APNs direct (no Expo proxy), Android
   * → (intermediate, ntfy follow-up still pending).
   *
   * Returns null on simulator, when permissions are denied, or on web.
   */
  static async getNativeDevicePushToken(): Promise<{
    type: "ios" | "android";
    token: string;
  } | null> {
    try {
      if (!Device.isDevice) {
        console.warn("[PushNotificationService] Not a physical device, cannot get native token");
        return null;
      }
      // Reads, never asks: the prompt belongs to the setup step and to the
      // Settings row. Registration re-runs when this is granted.
      if ((await permissionStatus("notifications")).state !== "granted") {
        console.warn("[PushNotificationService] Cannot get native token without permissions");
        return null;
      }
      const result = await Notifications.getDevicePushTokenAsync();
      // result.type is "ios" | "android" | "web" per expo-notifications.
      if (result.type === "ios" || result.type === "android") {
        const tokenString =
          typeof result.data === "string" ? result.data : JSON.stringify(result.data);
        console.log(`[PushNotificationService] Got native push token (type=${result.type})`);
        return { type: result.type, token: tokenString };
      }
      console.warn(`[PushNotificationService] Unsupported native token type: ${result.type}`);
      return null;
    } catch (error) {
      console.error("[PushNotificationService] Error getting native push token:", error);
      return null;
    }
  }

  /**
   * The APNs device token, whatever the notification permission. iOS hands
   * an app its token without the person's permission (`registerForRemoteNotifications` asks
   * nothing; the permission decides only whether an alert is SHOWN), and the push topics need
   * it for the PushKit rings, which never depend on that permission. Never prompts. Null on a
   * simulator or any other platform; a failure of the platform is thrown as it came.
   */
  static async getApnsTokenWithoutAlertPermission(): Promise<string | null> {
    if (Platform.OS !== "ios" || !Device.isDevice) return null;
    const result = await Notifications.getDevicePushTokenAsync();
    if (result.type !== "ios" || typeof result.data !== "string") return null;
    return result.data;
  }

  /**
   * Cancel a scheduled notification
   */
  static async cancelNotification(notificationId: string): Promise<void> {
    try {
      await Notifications.cancelScheduledNotificationAsync(notificationId);
      console.log(`[PushNotificationService] Cancelled notification: ${notificationId}`);
    } catch (error) {
      console.error("[PushNotificationService] Error cancelling notification:", error);
    }
  }

  /**
   * Cancel all scheduled notifications
   */
  static async cancelAllNotifications(): Promise<void> {
    try {
      await Notifications.cancelAllScheduledNotificationsAsync();
      console.log("[PushNotificationService] Cancelled all notifications");
    } catch (error) {
      console.error("[PushNotificationService] Error cancelling all notifications:", error);
    }
  }

  /**
   * Dismiss a notification from the notification tray by messageId
   * This removes delivered push notifications when a message is deleted
   */
  static async dismissNotificationForMessage(messageId: string): Promise<boolean> {
    try {
      // Get all presented notifications currently in the notification tray
      const presentedNotifications = await Notifications.getPresentedNotificationsAsync();

      if (presentedNotifications.length === 0) {
        return false;
      }

      let dismissed = false;
      for (const notification of presentedNotifications) {
        const data = notification.request.content.data as { messageId?: string } | undefined;
        if (data?.messageId === messageId) {
          await Notifications.dismissNotificationAsync(notification.request.identifier);
          console.log(
            `[PushNotificationService] Dismissed notification for message: ${messageId.slice(0, 8)}...`,
          );
          dismissed = true;
        }
      }

      return dismissed;
    } catch (error) {
      console.error("[PushNotificationService] Error dismissing notification:", error);
      return false;
    }
  }

  /**
   * Dismiss all notifications for a conversation: the chat opened here, or read on
   * another device of the account (`readChatNotifications.ts`). A notification is the
   * conversation's when its data names it as `conversationId` OR as
   * `roomConversationId`: a room's message is told under its GROUP with the room beside
   * it (the push contract), so a read of the room must find it by the room's id, and a
   * read of the group takes its rooms' notifications down too. Answers how many went (0: none was
   * posted); a refusal of the OS is thrown, never answered as 0.
   */
  static async dismissNotificationsForConversation(conversationId: string): Promise<number> {
    // A failure is thrown to the caller, which decides what it means: answered as 0, "none was
    // posted" and "the OS refused" were the same number.
    const presentedNotifications = await Notifications.getPresentedNotificationsAsync();
    let dismissedCount = 0;
    for (const notification of presentedNotifications) {
      const data = notification.request.content.data as
        { conversationId?: string; roomConversationId?: string } | undefined;
      if (data?.conversationId === conversationId || data?.roomConversationId === conversationId) {
        await Notifications.dismissNotificationAsync(notification.request.identifier);
        dismissedCount++;
      }
    }
    return dismissedCount;
  }

  /**
   * Setup notification channels for Android
   */
  static async setupNotificationChannels(): Promise<void> {
    if (!Device.isDevice) {
      return;
    }

    try {
      // Create message channel with high priority
      await Notifications.setNotificationChannelAsync("messages", {
        name: "Messages",
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: "#FF231F7C",
        enableVibrate: true,
        enableLights: true,
      });

      // Create mention/system channel
      await Notifications.setNotificationChannelAsync("system", {
        name: "System",
        importance: Notifications.AndroidImportance.DEFAULT,
        enableVibrate: true,
      });

      // Create calls channel with MAX importance for full-screen incoming call UI
      await Notifications.setNotificationChannelAsync("calls", {
        name: "Incoming Calls",
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 500, 200, 500],
        lightColor: "#00FF00",
        enableVibrate: true,
        enableLights: true,
        // No `sound`: the channel rings with the phone's notification sound. It named a
        // "ringtone" resource the app never shipped, which made a channel with no sound at
        // all (expo-notifications resolves a missing raw resource to null), said since
        // SDK 57 as "Custom sound 'ringtone' not found". An incoming call rings from the
        // native CallRingtonePlayer, never from this channel. Android keeps a channel's
        // sound once created: a phone that made it before keeps it silent.
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        bypassDnd: true,
      });

      console.log("[PushNotificationService] Notification channels configured");
    } catch (error) {
      console.error("[PushNotificationService] Error setting up notification channels:", error);
    }
  }

  /**
   * Configure notification handler behavior
   * Only shows notifications when app is backgrounded (not in foreground)
   */
  static setupNotificationHandler(): void {
    // Disable expo-notifications' OWN device-token auto-registration. The phone's
    // push topics are registered by `PushTopicKeeper` (a topic capability at the
    // orama gateway), so expo's auto-registration is dead weight — and on a VoIP-woken / locked
    // launch its keychain read throws "Keychain access failed: User interaction
    // is not allowed", surfacing as a noisy uncaught rejection. Turning it off
    // removes the error without touching our push path. Best-effort + persisted.
    void Notifications.setAutoServerRegistrationEnabledAsync(false).catch(() => {});

    // Listen to app state changes — ONCE per process. setupNotificationHandler
    // runs on every mount; without this guard each re-login leaked another
    // listener (see appStateListenerAdded).
    if (!this.appStateListenerAdded) {
      this.appStateListenerAdded = true;
      AppState.addEventListener("change", state => {
        this.appState = state;
        console.log("[PushNotificationService] App state changed to:", state);
      });
    }

    Notifications.setNotificationHandler({
      handleNotification: async notification => {
        const isAppInForeground = this.appState === "active";
        const data = notification.request.content.data as
          | {
              conversationId?: string;
              roomConversationId?: string;
              /** The device's tag (every wake carries one): mapped to an account on this phone. */
              t?: string;
              type?: string;
              /**
               * A wake's position on the account's own topic: a security alert's
               * device is read there, never taken from the wake.
               */
              p?: number;
            }
          | undefined;
        const conversationId = data?.conversationId;

        // Cross-account guard (multi-account-on-one-device): a push can
        // reach this phone for an account that is NOT the one signed in — an
        // in-flight push dispatched before a switch, a row whose clear never
        // landed. No wake names an account: its tag `t` is mapped on
        // this phone (`accountForTag`), and a tag that maps to another account is
        // not ours → suppressed entirely, no badge (the unread is the other
        // account's). The leave clears the row and deletes the topic, which stops
        // delivery in the first place; this closes the foreground in-flight race.
        // A tag this phone does not map (`push.tag_unknown`) names no account and
        // is never suppressed on this basis; the extension already showed it with
        // the type's generic wording.
        const activeUserId = authStore.getState().userId;
        const tagAccount = data?.t ? await accountOfWakeTag(data.t) : null;
        const foreignAccount = !!tagAccount && !!activeUserId && tagAccount !== activeUserId;

        // "Already viewing" suppression is a MESSAGE rule: a message you are
        // looking at needs no banner because it lands in the open thread. It is
        // keyed on conversationId, which is exactly why the missed-call push carries none — a missed call belongs to the call log, not
        // the thread, so it must never be suppressed (or later dismissed) by the
        // chat with that person being open.
        const isViewingConversation =
          isAppInForeground && !!conversationId && this.activeConversationId === conversationId;

        // A deposit push (every direct message, request and receipt)
        // names no conversation, so the rule above can never match it. With the
        // app in front the mailbox socket or the pull lays the message into the
        // chat list and the open chat, which is what main's in-app suppression
        // gave a DM; a banner, a sound and a list entry on top is a second
        // announcement of what is already on screen. Behind, the push is shown
        // (iOS extension) as before.
        const isDepositInFront = isAppInForeground && data?.type === "deposit";

        // A muted chat's message (the server no longer knows the mute, the
        // device decides, `pushMute.ts`). No infra yet means no mute is known:
        // said, and shown, as the Android composer does without its directory.
        let muted = false;
        if (!foreignAccount && activeUserId && data && MUTABLE_PUSH_TYPES.has(data.type ?? "")) {
          const infra = tryGetLocalFirstInfra();
          if (infra) {
            muted = await pushIsMuted(infra.muteRepo, activeUserId, data);
          } else {
            logger.info("push.mute_unknown", { reason: "infra_not_built", type: data.type });
          }
        }

        // The security alert ABOUT the device this phone is approving by its own
        // link: the owner is on the link screen doing it. The wake
        // names no device, so it is read at the wake's position on
        // the live stack, bounded well under expo's 3 s (`ownLinkAlert.ts`); an
        // alert about another device, naming none, or not read in time is shown. Other devices still get it.
        const isOwnLinkJoin =
          isAppInForeground &&
          !foreignAccount &&
          !!activeUserId &&
          (await isOwnLinkJoinInFront(activeUserId, data as Record<string, unknown> | undefined));

        const suppress =
          foreignAccount || isViewingConversation || isDepositInFront || muted || isOwnLinkJoin;

        console.log(
          "[PushNotificationService] Handling notification. App state:",
          this.appState,
          "Conversation ID:",
          conversationId,
          "Active conversation:",
          this.activeConversationId,
          "Foreign account:",
          foreignAccount,
          "Suppress:",
          suppress,
        );

        return {
          // Play sound unless suppressed (foreign account or already viewing).
          shouldPlaySound: !suppress,
          // Set the badge for own-account pushes (even when viewing); never for
          // another account's push.
          shouldSetBadge: !foreignAccount,
          // Show banner unless suppressed.
          shouldShowBanner: !suppress,
          // Show in notification list unless suppressed.
          shouldShowList: !suppress,
        };
      },
    });

    console.log(
      "[PushNotificationService] Notification handler configured (foreground suppression enabled)",
    );
  }

  /**
   * @deprecated Use {@link PushNotificationService.setNotificationCallbacks}
   * instead. This API registers a fresh expo-notifications listener on every
   * call and returns an async cleanup that React's useEffect contract cannot
   * reliably consume from an async IIFE, so callers that re-mount end up
   * with N stacked listeners (one callback per remount). The singleton API
   * below registers expo-notifications exactly once per process and just
   * swaps the in-memory callbacks on each call.
   */
  static setupNotificationListeners(
    onNotificationReceived?: (notification: Notifications.Notification) => void,
    onNotificationTapped?: (response: Notifications.NotificationResponse) => void,
  ): () => void {
    const subscriptions: Array<() => void> = [];

    if (onNotificationReceived) {
      const sub = Notifications.addNotificationReceivedListener(onNotificationReceived);
      subscriptions.push(() => sub.remove());
    }

    if (onNotificationTapped) {
      const sub = Notifications.addNotificationResponseReceivedListener(onNotificationTapped);
      subscriptions.push(() => sub.remove());
    }

    return () => {
      subscriptions.forEach(unsubscribe => unsubscribe());
    };
  }

  /**
   * Process-singleton callback installation for expo-notifications. The
   * underlying `addNotification*Listener` subscriptions are created ONCE per
   * process lifetime; subsequent calls overwrite only the in-memory callback
   * references. Multiple `useNotificationSetup` mounts (e.g. multi-account
   * concurrent bootstrap on the same device, or logout→relogin cycles) all
   * share the same OS-level subscription, so a single incoming push fires
   * the latest callback exactly once.
   *
   * This closes the listener-leak observed live: two accounts
   * bootstrapping concurrently produced two `📬 Notification received`
   * log lines per push because the React-effect cleanup in
   * `useNotificationSetup` (returned from an async IIFE) was being
   * discarded by React's sync cleanup contract.
   */
  static setNotificationCallbacks(
    onNotificationReceived: (notification: Notifications.Notification) => void,
    onNotificationTapped: (response: Notifications.NotificationResponse) => void,
  ): void {
    receivedCallback = onNotificationReceived;
    responseCallback = onNotificationTapped;
    if (singletonSubscriptions) return;
    singletonSubscriptions = [
      Notifications.addNotificationReceivedListener(n => receivedCallback?.(n)),
      Notifications.addNotificationResponseReceivedListener(r => responseCallback?.(r)),
    ];
  }
}

// Module-level singleton state for `setNotificationCallbacks`. Kept outside
// the class so they survive across `static` callsites without leaking via
// the class prototype — they're a property of the process, not the class.
let receivedCallback: ((notification: Notifications.Notification) => void) | null = null;
let responseCallback: ((response: Notifications.NotificationResponse) => void) | null = null;
let singletonSubscriptions: { remove: () => void }[] | null = null;
