/**
 * The real parts of the iPhone's silent-push task (`iosBackgroundWake.ts`). Nothing
 * here is a second copy of something the app does:
 *
 *  - the app's stack and where it stands come from `infraLifecycle`, the account
 *    from `authStore`;
 *  - a read chat's notifications go through `dismissReadChatNotifications`, the
 *    remover the read-elsewhere path (`OWN_READ_LANDED`) uses;
 *  - the badge is counted as the app counts it (`getTotalUnreadCount`) and set
 *    through `setAppBadge`, which also tells the notification directory its base;
 *  - the pull and the look are the Android tasks' runners, given the iPhone's
 *    budget instead of Android's.
 *
 * Fetched by the task when a wake arrives, never at the entry's load.
 */

import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { dismissNtfyConversationNotifications } from "anchat-ntfy";
import { appInfraState, subscribeInfraReadiness } from "@/infrastructure/infraLifecycle";
import { authStore } from "@/state/stores/authStore";
import { dismissReadChatNotifications } from "@/services/readChatNotifications";
import { PushNotificationService } from "@/services/PushNotificationService";
import { setAppBadge } from "@/services/appBadge";
import { runHeadlessMailboxPull } from "@/infrastructure/delivery/runHeadlessMailboxPull";
import { headlessMailboxPullDeps } from "@/infrastructure/delivery/headlessMailboxPullDeps";
import { runHeadlessPrekeyLook } from "@/infrastructure/sync/runHeadlessPrekeyLook";
import { headlessLookDeps } from "@/infrastructure/sync/headlessPrekeyLookDeps";
import { ringFromWire } from "@/data/crypto/v2/ringSeal";
import { readDeviceInstallId } from "@/data/crypto/v2/deviceInstallId";
import { resolveWakePosition, stackWakeReader } from "@/infrastructure/notify/wakePosition";
import {
  getPhoneStoreVerdict,
  phoneStoreUsable,
} from "@/infrastructure/phoneStore/phoneStoreVerdict";
import { logger } from "@/infrastructure/logger";
import {
  IOS_WAKE_BUDGET_MS,
  IOS_WAKE_DEADLINE_MS,
  type AppSettled,
  type IosWakeDeps,
} from "./iosBackgroundWake";

/** Where the app stands now, or null while it is still on its way (restoring, building). */
function appNow(): AppSettled | null {
  const app = appInfraState();
  if (app.state === "live") return { kind: "live", userId: app.userId };
  const auth = authStore.getState();
  // `loading`: the launch has not restored the session yet; `authenticated`: the
  // stack is being built or going live. Anything else will not become live by
  // waiting (signed out, a signup not finished).
  if (auth.status === "loading" || auth.status === "authenticated") return null;
  return { kind: "signed_out", why: auth.status };
}

function settleApp(budgetMs: number): Promise<AppSettled> {
  const now = appNow();
  if (now) return Promise.resolve(now);
  return new Promise(resolve => {
    let settled = false;
    const check = () => {
      if (settled) return;
      const at = appNow();
      if (at) settle(at);
    };
    // The lifecycle tells its listeners when the stack is promoted and when it goes
    // live; the auth store when the session is restored or ended.
    const offInfra = subscribeInfraReadiness(check);
    const offAuth = authStore.subscribe(check);
    const timer = setTimeout(() => settle({ kind: "deadline" }), budgetMs);
    function settle(how: AppSettled): void {
      settled = true;
      offInfra();
      offAuth();
      clearTimeout(timer);
      resolve(how);
    }
    // What changed between the first look and the subscriptions.
    check();
  });
}

/** The live stack of `userId`, or a named failure: the badge is counted on it only. */
function liveInfraOf(userId: string) {
  const app = appInfraState();
  if (app.state !== "live" || app.userId !== userId) {
    throw new Error(`the app's stack is not live for the account (state=${app.state})`);
  }
  return app.infra;
}

export function iosBackgroundWakeDeps(): IosWakeDeps {
  return {
    platform: Platform.OS,
    storeVerdict: async () => {
      const startedAt = Date.now();
      const usable = await phoneStoreUsable();
      const verdict = getPhoneStoreVerdict().kind;
      // How long the wake waited for the open, every run, as the Android tasks say it.
      logger.info("headless.store_waited", {
        task: "AnchatBackgroundNotification",
        ms: Date.now() - startedAt,
        verdict,
      });
      return usable ? "open" : verdict;
    },
    settleApp,
    dismissChat: conversationId =>
      dismissReadChatNotifications(conversationId, {
        platform: Platform.OS,
        dismissAndroid: dismissNtfyConversationNotifications,
        dismissIos: id => PushNotificationService.dismissNotificationsForConversation(id),
      }),
    // The read's chat, at its position on the account's own feed, on the live stack.
    readPosition: async (userId, position) => {
      const infra = liveInfraOf(userId);
      return resolveWakePosition(
        userId,
        position,
        stackWakeReader({
          rpc: infra.rpc,
          db: infra.db,
          deviceId: () => readDeviceInstallId(infra.devicePrekeySecretRepo),
        }),
      );
    },
    recountBadge: async userId => {
      const infra = liveInfraOf(userId);
      const count = await infra.messageRepo.getTotalUnreadCount(userId);
      await setAppBadge(count, {
        platform: Platform.OS,
        setBadgeCountAsync: n => Notifications.setBadgeCountAsync(n),
        directoryBadgeSet: n => infra.directoryBadgeSet(n),
      });
    },
    pullMailbox: async (userId, budgetMs) =>
      (await runHeadlessMailboxPull({ userId }, { ...headlessMailboxPullDeps(), budgetMs }))
        .outcome,
    // The phone's tag table, as the keeper stored it: a deposit names no account.
    accountForTag: async tag => {
      const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
      return pushTopicKeeper().accountForTag(tag);
    },
    lookAtPrekeys: async (userId, deviceId, budgetMs) =>
      (await runHeadlessPrekeyLook({ userId, deviceId }, { ...headlessLookDeps(), budgetMs }))
        .outcome,
    // A want waits: the live stack proves its connection, then the wants-pending
    // pass and its reconciles run to their end, within the budget.
    answerArchiveWants: async (userId, budgetMs) => {
      const infra = liveInfraOf(userId);
      if (!(await infra.rpc.proveAlive("archive_wants_wake", budgetMs))) return "live_unreachable";
      const answered = await infra.answerPendingArchiveWants();
      if (answered === null) return "no_device_identity";
      return answered > 0 ? "answered" : "none_waiting";
    },
    // A ring's end: opened with the account's ring keys, judged by the call service.
    endRing: async (userId, r) => {
      const infra = liveInfraOf(userId);
      const opened = await infra.callDoors.openRingSeal(ringFromWire(r));
      if (!opened) return "unopened";
      if (opened.phase !== "end") return "not_an_end";
      const { peekCallManager } = await import("@/calling/managers/CallManager");
      const { getCallKeepService } = await import("@/calling/native/CallKeepService");
      const ownDevice = opened.keyPeerUserId === userId;
      const ended = getCallKeepService().endRingFromPush({
        callId: opened.callId,
        ringId: opened.ringId,
        callerUserId: opened.callerUserId,
        ownDevice,
      });
      // A ring not seated yet must not ring when it is: only the call the seal names, from the
      // caller it names (or this account's own word).
      if (ended || ownDevice) peekCallManager()?.markCallIdCancelled(opened.callId);
      // The account's own seal is its word that another device answered: kept even when the
      // caller's ring end already ended the ring here (it may come first), so that ring is kept
      // as answered elsewhere, not missed.
      if (ownDevice) peekCallManager()?.noteTakenElsewhere(opened.callId);
      return ended ? "ended" : "nothing_to_end";
    },
    refreshPushTopics: async budgetMs => {
      const { pushTopicKeeper } = await import("@/infrastructure/notify/pushTopicRuntime");
      return pushTopicKeeper().refreshWithin("background", budgetMs);
    },
    now: Date.now,
    budgetMs: IOS_WAKE_BUDGET_MS,
    deadlineMs: IOS_WAKE_DEADLINE_MS,
  };
}
