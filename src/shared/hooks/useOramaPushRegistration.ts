/**
 * useOramaPushRegistration
 *
 * This device's own side of push while an account is signed in. Nothing registers
 * the device under its account any more: there is no push device row, and every wake —
 * deposits, rings and the nine account wakes alike — reaches the phone only through the topic its
 * mailbox row names, registered with a capability by `PushTopicKeeper` (started by the account's
 * serving run). What is left here:
 *
 *   - LISTENING: the build's push channel (`@/channels/push`, resolved by Metro) starts what this
 *     device receives with — the APK's ntfy subscriber on its single-segment random topic, gated
 *     on the notifications setting; the store builds hold no connection of their own —
 *     once the device is a device of its account (`thisDevicePushStanding`: a phone waiting for
 *     approval listens to nothing, it has no mailbox), and stops it at sign-out;
 *   - THE TOKEN: a new provider token (a permission granted, FCM's rotation, PushKit's token) is a
 *     keeper pass, which registers the account's topics with it;
 *   - LEAVING: a device that stopped (removed, displaced, lapsed, vanished) or an inactive
 *     companion leaves the account's topics (`leavePushTopics`) and stops listening;
 *   - THE ACTIVE ACCOUNT the Android wake dispatch holds (`setNtfyActiveUser`): a wake whose tag
 *     maps to another account is not shown.
 */

import { useEffect } from "react";
import { Platform } from "react-native";

import { authStore } from "@/state/stores/authStore";
import CallKeepService from "@/calling/native/CallKeepService";
import { subscribeInfraChange, tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { subscribePermissionChanges } from "@/infrastructure/permissions";
import { thisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { thisDeviceStandingTopic } from "@/infrastructure/crypto/deviceStanding";
import { pushChannel } from "@/channels/push";
import { leavePushTopics, pushTopicKeeper } from "@/infrastructure/notify/pushTopicRuntime";
import { thisDevicePushStanding } from "@/infrastructure/notify/pushStanding";
import { logger } from "@/infrastructure/logger";
import { setNtfyActiveUser } from "anchat-ntfy";
import { signInChanged, type RegisterReason } from "./pushRegistrationTriggers";

/**
 * Bring this device's own receiving in line with the account's notifications
 * setting. What that is belongs to the build's push channel: the APK
 * starts or stops its ntfy subscriber (`src/channels/direct/push.ts`, the one
 * place that decides whether it runs); the store builds hold no connection of
 * their own and have nothing to do. Called from the two moments the answer can
 * change: the device taking up push, and the settings toggle.
 */
export async function syncNtfySubscriptionToSettings(userId: string): Promise<void> {
  await pushChannel.syncReceiver(userId);
}

export function useOramaPushRegistration() {
  useEffect(() => {
    let cancelled = false;
    const stale = (userId: string): boolean => cancelled || authStore.getState().userId !== userId;

    // Removed or displaced: this device no longer receives for
    // the account. Before infra exists there is no roster to have recorded it.
    const thisDeviceStopped = async (userId: string): Promise<boolean> => {
      const infra = tryGetLocalFirstInfra();
      return infra ? (await thisDeviceStop(infra.ownRosterRepo, userId, "fresh")) !== null : false;
    };

    // THIS DEVICE LEAVES PUSH — removed, displaced, vanished, lapsed, or an inactive
    // companion. Per ACCOUNT: one phone may hold several, and "left for A" is not "left for B".
    let leftPushFor: string | null = null;
    // The account whose receiving this device started: nothing starts it again for that account.
    let listeningFor: string | null = null;
    const leavePush = async (userId: string): Promise<void> => {
      // The leave clears under the signed-in account's session: an account switched in since the
      // verdict is not the one leaving.
      if (authStore.getState().userId !== userId) return;
      // The wake dispatch names no account from here: `sync` set this one moments ago, at every
      // attempt, and a wake that reaches a device that has left must not open the account's
      // directory and show its names. Before the early return below: it is each attempt's own
      // set that this undoes, not only the first leave's.
      // MUTATION: not cleared — a device that stopped keeps composing its account's senders and
      // conversations from a wake.
      await setNtfyActiveUser(null);
      if (leftPushFor === userId) return;
      leftPushFor = userId;
      listeningFor = null;
      // Its mailbox row names no topic of this phone, and the topics themselves are deleted.
      const outcome = await leavePushTopics(userId, { clear: true });
      logger.info("push.device_left_push", { outcome });
      // The device's half of leaving: the APK's subscriber draws notifications
      // on its own, and an FCM token is delivered to until it is deleted.
      await pushChannel.stopReceiver();
    };

    // ONE AT A TIME. Several triggers fire together at a cold start (mount, provisioning, the
    // standing moving); a start that read "member" before the standing flipped must not land
    // after the leave. Serialized, every attempt reads the standing after the one before it.
    let queue: Promise<void> = Promise.resolve();
    const serial =
      <A extends unknown[]>(run: (...args: A) => Promise<void>) =>
      (...args: A): Promise<void> => {
        queue = queue
          .then(() => run(...args))
          .catch(err =>
            logger.warn("push.device_sync_failed", {
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        return queue;
      };

    const sync = serial(async (reason: RegisterReason) => {
      const auth = authStore.getState();
      if (auth.status !== "authenticated" || !auth.userId) return;
      const userId = auth.userId;

      // Tell the Android wake dispatch (whichever transport feeds it: ntfy in the APK, FCM in
      // the Play build) which account is active, so it drops a wake whose tag maps to another
      // account on this device. No-op on iOS / when unavailable.
      void setNtfyActiveUser(userId);

      if (await thisDeviceStopped(userId)) {
        await leavePush(userId);
        return;
      }
      if (stale(userId)) return;
      const standing = await thisDevicePushStanding(userId);
      if (stale(userId)) return;
      if (standing === "leaves") {
        await leavePush(userId);
        return;
      }
      // Waiting for approval, a recovery, no infra or no key-set id yet: nothing to listen for.
      // The device taking up its place (provisioned, the standing moving) runs this again.
      if (standing === "waits") return;
      // Started once per signed-in account: a start re-points the subscriber and reconnects it,
      // and none of the later triggers changes what it listens on. The settings toggle has its
      // own call (`syncNtfySubscriptionToSettings`).
      // MUTATION: started on every trigger — the APK's stream reconnects a few times per boot.
      if (listeningFor === userId) return;
      // The APK's push RECEIVE path: the subscriber on its single-segment topic,
      // the same token the keeper registers the account's topics with. Gated on the notifications
      // setting. The store builds have nothing to start.
      await pushChannel.syncReceiver(userId);
      if (stale(userId)) return;
      listeningFor = userId;
      logger.info("push.device_listening", { reason });
    });

    // iOS PushKit: the VoIP token feeds the account's VoIP TOPIC.
    let voipUnsub: (() => void) | null = null;
    if (Platform.OS === "ios") {
      const callKeep = CallKeepService.getInstance();
      const onVoipToken = () => {
        void pushTopicKeeper().refreshSaid("token");
      };
      callKeep.on("voipToken", onVoipToken);
      voipUnsub = () => {
        callKeep.off("voipToken", onVoipToken);
      };
    }

    void sync("mount");
    let lastAuth = { status: authStore.getState().status, userId: authStore.getState().userId };

    // A sign-in or a change of account starts this device's receiving for it; a sign-out stops
    // it. The account's topics are left by the sign-out itself (`accountTeardown`,
    // `useAuthFlow`'s switch), under its session, before that session ends.
    const unsubscribe = authStore.subscribe(auth => {
      const prevAuth = lastAuth;
      lastAuth = { status: auth.status, userId: auth.userId };
      if (auth.status === "unauthenticated") {
        listeningFor = null;
        // The APK stops its ntfy foreground subscriber and clears its persisted
        // topic (BootReceiver won't resurrect it); the Play build has FCM forget
        // its token; APNs has nothing to stop. A failure is said: the device may
        // still be listening.
        void pushChannel.stopReceiver().catch(e =>
          logger.warn("push.receiver_stop_failed", {
            error: e instanceof Error ? e.message : String(e),
          }),
        );
        if (Platform.OS === "android") {
          // Clear the active-user marker so a stray wake can't be shown for the just-logged-out
          // account (and, in the Play build, so one that still arrives is dropped).
          void setNtfyActiveUser(null);
        }
        return;
      }
      // Only a sign-in or a change of account: the store publishes on every field it holds.
      if (signInChanged(prevAuth, auth)) void sync("signed-in");
    });

    // The device provisioned, the infra was rebuilt, or its standing moved: each may turn a
    // waiting device into one that listens, or one that leaves.
    let provisionedUnsub: (() => void) | null = null;
    let standingUnsub: (() => void) | null = null;
    const listenForStanding = (tryNow: boolean) => {
      provisionedUnsub?.();
      standingUnsub?.();
      const infra = tryGetLocalFirstInfra();
      const userId = authStore.getState().userId;
      provisionedUnsub = infra
        ? infra.emitter.on("own_device_registered", () => void sync("provisioned"))
        : null;
      // The standing moved without a roster write (a lapse is a matter of time): an inactive
      // companion leaves push from here.
      standingUnsub =
        infra && userId
          ? infra.emitter.on(thisDeviceStandingTopic(userId), () => void sync("standing"))
          : null;
      if (infra && tryNow) void sync("provisioned");
    };
    // The notification permission is no longer asked at mount: a token exists only
    // once it is granted, so the grant — from the setup step or from Settings, found when the
    // app returns — is a new chance.
    const permissionsUnsub = subscribePermissionChanges(change => {
      if (change.kind === "notifications" && change.status.state === "granted") {
        void sync("permission-granted");
        // The first token there is: the account's topics can be registered now.
        void pushTopicKeeper().refreshSaid("token");
      }
    });
    // The transport replaced this device's address while the app runs (FCM hands out a new
    // token): the account's topics are re-registered with it, under the same secrets.
    const registrationReplacedUnsub = pushChannel.onRegistrationReplaced(() => {
      void sync("registration-replaced");
      void pushTopicKeeper().refreshSaid("token");
    });
    listenForStanding(false);
    const infraUnsub = subscribeInfraChange(() => listenForStanding(true));

    return () => {
      cancelled = true;
      unsubscribe();
      if (voipUnsub) voipUnsub();
      infraUnsub();
      permissionsUnsub();
      registrationReplacedUnsub();
      provisionedUnsub?.();
      standingUnsub?.();
    };
  }, []);
}
