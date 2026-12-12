/**
 * useNotificationSetup - Unified notification initialization
 *
 * This hook ensures all notification setup happens correctly at app bootstrap:
 * 1. Setup notification handler (what shows when notification arrives)
 * 2. Setup notification channels (Android specific). First, because Android 13+
 *    shows the notification prompt only for an app that already has a channel.
 * 3. Setup event listeners (both receipt and response)
 * 4. Manage badge count (update to actual unread count on foreground)
 *
 * It asks for NO permission: the prompt is shown from the setup
 * step's Allow button or the Settings row, through the permissions module, and
 * the token is registered once the permission is granted
 * (useOramaPushRegistration).
 *
 * Called at BootstrapProvider level to ensure it runs before any message activity
 */

import { holdWhileCatchingUp } from "@/presentation/hooks/holdWhileCatchingUp";
import { useEffect, useRef } from "react";
import { Platform } from "react-native";
import { onAppStanding, type AppStandingEdge } from "@/infrastructure/lifecycle/appExcursion";
import { setAppBadge } from "@/services/appBadge";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { PushNotificationService } from "@/services/PushNotificationService";
import { OWN_READ_LANDED } from "@/infrastructure/delivery/ownReadLanded";
import { authStore } from "@/state/stores/authStore";
import { isClientReady } from "@/infrastructure/sdk/client";
import {
  getLocalFirstInfra,
  subscribeInfraChange,
  tryGetLocalFirstInfra,
} from "@/infrastructure/CompositionRoot";

/**
 * Sets the app icon's badge and tells the notification directory: a `deposit` push carries no
 * count, so the iPhone extension shows the number set here plus what it told since. EVERY badge set
 * goes through here, so the base the extension adds to is the number the icon shows. Only the
 * ACTIVE account's infra is told (the badge is the active account's, as the app's is).
 * Nothing on Android, where expo's badge of 0 removes every posted notification (`appBadge.ts`).
 */
async function setBadge(count: number): Promise<void> {
  const infra = tryGetLocalFirstInfra();
  await setAppBadge(count, {
    platform: Platform.OS,
    setBadgeCountAsync: n => Notifications.setBadgeCountAsync(n),
    directoryBadgeSet: infra ? n => infra.directoryBadgeSet(n) : undefined,
  });
}

export function useNotificationSetup() {
  const setupCompleted = useRef(false);
  const hasCompletedInitialSetup = useRef(false);

  // Effect 1: Initialize notification permissions/handlers/channels (once
  // per process) AND install the singleton notification callbacks (every
  // mount). The heavy bits sit behind `setupCompleted.current`; the
  // callback registration is cheap and always reruns so fresh closures
  // capture the current `authStore` / `getLocalFirstInfra` references.
  //
  // The previous `return unsubscribe` inside an async IIFE was discarded
  // by React (useEffect cleanup must be synchronous), so on every remount
  // a new pair of expo-notifications listeners stacked on top of the
  // previous ones. Multi-account concurrent bootstrap produced two
  // `📬 Notification received` log lines per push. The singleton
  // PushNotificationService.setNotificationCallbacks API ensures exactly
  // one expo-notifications subscription per process lifetime.
  useEffect(() => {
    const onNotificationReceived = async (notification: Notifications.Notification) => {
      console.log(
        "[NotificationSetup] 📬 Notification received while app open:",
        notification.request.content.title,
        "- Alert suppressed (app in foreground)",
      );
      try {
        const authState = authStore.getState();
        if (authState.status === "authenticated" && authState.userId && isClientReady()) {
          const unreadCount = await getLocalFirstInfra().messageRepo.getTotalUnreadCount(
            authState.userId,
          );
          await setBadge(unreadCount);
          console.log(
            `[NotificationSetup] ✅ Badge corrected to ${unreadCount} on foreground notification`,
          );
        }
      } catch {
        // Badge update is non-critical
      }
    };

    const onNotificationTapped = async (response: Notifications.NotificationResponse) => {
      console.log(
        "[NotificationSetup]  Notification tapped:",
        response.notification.request.content.title,
      );
      setTimeout(async () => {
        try {
          const authState = authStore.getState();
          if (authState.status === "authenticated" && authState.userId && isClientReady()) {
            const unreadCount = await getLocalFirstInfra().messageRepo.getTotalUnreadCount(
              authState.userId,
            );
            await setBadge(unreadCount);
            console.log(`[NotificationSetup] ✅ Badge updated to ${unreadCount} on tap`);
          }
        } catch {
          // Badge update is non-critical
        }
      }, 2000);
    };

    // Cheap (idempotent variable assignment after the first invocation):
    // overwrites the singleton's in-memory callback refs every mount so
    // closures capture fresh `authStore` / infra references.
    PushNotificationService.setNotificationCallbacks(onNotificationReceived, onNotificationTapped);

    // Heavy one-time setup: channels, handler, initial badge.
    if (setupCompleted.current) return;

    void (async () => {
      try {
        if (!Device.isDevice) {
          console.log(
            "[NotificationSetup] Simulator/emulator detected, skipping push notifications",
          );
          setupCompleted.current = true;
          return;
        }

        console.log("[NotificationSetup] Starting notification initialization...");

        await PushNotificationService.setupNotificationChannels();
        console.log("[NotificationSetup] ✅ Notification channels configured");

        PushNotificationService.setupNotificationHandler();
        console.log("[NotificationSetup] ✅ Notification handler configured");

        setTimeout(async () => {
          try {
            const authState = authStore.getState();
            if (authState.status === "authenticated" && authState.userId && isClientReady()) {
              const unreadCount = await getLocalFirstInfra().messageRepo.getTotalUnreadCount(
                authState.userId,
              );
              await setBadge(unreadCount);
              console.log(`[NotificationSetup] ✅ Badge count set to ${unreadCount} on launch`);
            } else if (authState.status !== "authenticated") {
              await setBadge(0);
            }
          } catch {
            // Badge update is non-critical
          } finally {
            hasCompletedInitialSetup.current = true;
          }
        }, 3000);

        setupCompleted.current = true;
      } catch (error) {
        console.error("[NotificationSetup] Error during notification initialization:", error);
        setupCompleted.current = true;
      }
    })();
  }, []);

  // Effect 2: Update badge to actual unread count when the user leaves and comes back
  // (the app's standing, `onAppStanding`: a held excursion such as a photo picker is
  // neither, and reads nothing).
  useEffect(() => {
    const handleStanding = async (edge: AppStandingEdge) => {
      // 1. When the user comes back
      if (edge === "return") {
        // Android keeps its message notifications when the app comes to the front, as
        // iOS does: a chat's notifications, and with them the launcher
        // badge (the count of posted notifications), go when that chat is OPENED
        // (`dismissOpenedChatNotifications`) or read on another device of the
        // account (`OWN_READ_LANDED`), never because the app was opened.

        // Skip on cold start - the initial 3s delayed badge update handles it
        if (!hasCompletedInitialSetup.current || !isClientReady()) return;
        try {
          const authState = authStore.getState();
          if (authState.status === "authenticated" && authState.userId) {
            const unreadCount = await getLocalFirstInfra().messageRepo.getTotalUnreadCount(
              authState.userId,
            );
            await setBadge(unreadCount);
            console.log(`[NotificationSetup] ✅ Badge updated to ${unreadCount} on foreground`);
          } else {
            await setBadge(0);
          }
        } catch (error) {
          console.debug("[NotificationSetup] Badge update skipped on foreground");
        }
      }

      // 2. When the user leaves
      // Update badge one last time before backgrounding to ensure it's accurate
      if (edge === "leave") {
        // Only update badge if SDK is ready
        if (isClientReady()) {
          try {
            const authState = authStore.getState();
            if (authState.status === "authenticated" && authState.userId) {
              const unreadCount = await getLocalFirstInfra().messageRepo.getTotalUnreadCount(
                authState.userId,
              );
              await setBadge(unreadCount);
              console.log(
                `[NotificationSetup] ✅ Badge updated to ${unreadCount} before background`,
              );
            }
          } catch (error) {
            console.debug("[NotificationSetup] Badge update skipped before background");
          }
        }
      }
    };

    return onAppStanding(edge => void handleStanding(edge));
  }, []);

  // Effect 3: Reactive badge refresh — fires on every inbound message and
  // every read-state mutation (local mark-as-read OR cross-device READ
  // receipt arriving via sync). Debounced 300ms so a burst of writes
  // (e.g. apply handler processing a sync batch) collapses to one badge
  // recompute. Independent of the standing path in Effect 2 (which only
  // fires on foreground/background transitions); both are additive.
  //
  // Keeps the badge fresh on read — without this hook, badge
  // only updated when the app changed state, so reading messages in-app
  // left the badge stale until you backgrounded the app.
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let offMessages: (() => void) | null = null;
    let offReceipts: (() => void) | null = null;
    let offConversations: (() => void) | null = null;
    let offOwnRead: (() => void) | null = null;
    let offHeld: (() => void) | null = null;

    const refreshBadge = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(async () => {
        debounceTimer = null;
        if (!hasCompletedInitialSetup.current || !isClientReady()) return;
        try {
          const authState = authStore.getState();
          if (authState.status === "authenticated" && authState.userId) {
            const unreadCount = await getLocalFirstInfra().messageRepo.getTotalUnreadCount(
              authState.userId,
            );
            await setBadge(unreadCount);
          } else {
            await setBadge(0);
          }
        } catch {
          // Badge update is non-critical
        }
      }, 300);
    };

    // The hook mounts at BootstrapProvider level, which renders BEFORE any
    // user is authenticated on a fresh install — `_infra` is null at that
    // point and the legacy `getLocalFirstInfra()` would throw. Subscribe
    // via `subscribeInfraChange` so the emitter wiring deferred until
    // infra exists (and rewires after a logout+re-login that swaps it).
    const wireEmitters = () => {
      // Tear down any previous wiring before re-subscribing — handles the
      // logout→login case where the infra reference is swapped for a new
      // instance.
      offMessages?.();
      offReceipts?.();
      offConversations?.();
      offOwnRead?.();
      offHeld?.();
      offHeld = null;
      offMessages = null;
      offReceipts = null;
      offConversations = null;
      offOwnRead = null;

      const infra = tryGetLocalFirstInfra();
      if (!infra) return;
      // Held while the mailbox catches up, then read once at its end (`holdWhileCatchingUp`).
      const held = holdWhileCatchingUp(infra.emitter, refreshBadge);
      offHeld = held.off;
      offMessages = infra.emitter.on("messages_changed_global", held.handler);
      offReceipts = infra.emitter.on("receipts_changed_global", held.handler);
      // Also recompute on conversation-level changes (leave / delete / soft-
      // delete). markLeftLocal + markDeletedLocal emit `conversations_changed`
      // (NOT messages/receipts_changed_global), so without this the badge stayed
      // stale after leaving or after an owner deleted a group — it only cleared
      // on the next inbound message or the next app foreground transition. The
      // 300ms debounce already collapses the burst these ops can emit.
      offConversations = infra.emitter.on("conversations_changed", held.handler);
      // A chat read on another device of the account, applied here (`ownReadLanded.ts`): its
      // notifications are taken down, and the icon's number follows. A DM's or a private
      // group's receipt moves the cursor without `receipts_changed_global`.
      offOwnRead = infra.emitter.on(OWN_READ_LANDED, refreshBadge);
    };

    wireEmitters();
    const offInfra = subscribeInfraChange(wireEmitters);

    return () => {
      offInfra();
      offMessages?.();
      offReceipts?.();
      offConversations?.();
      offOwnRead?.();
      offHeld?.();
      if (debounceTimer) clearTimeout(debounceTimer);
    };
  }, []);
}
