/**
 * The APK's push transport (`direct`: GrapheneOS and direct download): ntfy
 * only. This build holds no Google code at all, so nothing here, and nothing
 * this file can reach, names FCM (`tests/specs/push-channel-seam.test.ts`).
 *
 * The device registers a RANDOM topic of its own with the gateway (provider
 * `ntfy`), and the native foreground service (modules/anchat-ntfy) holds one
 * connection to that topic and hands each message to the wake dispatch.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { startNtfySubscription, stopNtfySubscription } from "anchat-ntfy";

import { ENV } from "@/config/env";
import { logger } from "@/infrastructure/logger";
import type { PushChannel } from "../pushTypes";

// Random per-device ntfy topic, persisted per user.
//
// WHY RANDOM (privacy): vanilla ntfy topics are unauthenticated-subscribable.
// The previous deterministic scheme (`ns_{namespace}_u_{userId}`) was
// guessable from a user's internal UUID — which every contact/conversation
// participant learns — so anyone could stream the topic and read every push
// title/body for that user. With incoming-call pushes the leak includes WHO
// is calling and WHEN. A 128-bit random topic makes the stream unguessable;
// the server needs no change at all because the topic IS the registered
// device token (the gateway POSTs to {ntfy_base_url}/{token} verbatim).
//
// Keyed per user so multi-account on one device gets isolated topics, and
// stable across re-logins so the gateway's push_devices row (upserted by
// device_id) keeps pointing at the topic the foreground service subscribes
// to (incl. the BootReceiver's persisted copy).
const NTFY_TOPIC_KEY_PREFIX = "@anchat:ntfy-topic:v1:";

async function getOrCreateNtfyTopic(userId: string): Promise<string> {
  const key = NTFY_TOPIC_KEY_PREFIX + userId;
  const existing = await AsyncStorage.getItem(key);
  // ntfy topic charset/length: ^[-_A-Za-z0-9]{1,64}$ (single segment).
  if (existing && /^[-_A-Za-z0-9]{1,64}$/.test(existing)) return existing;
  const { randomBytes } = await import("@/data/crypto/core");
  const { toHex } = await import("@/data/crypto/utils/encoding");
  const hex = toHex(randomBytes(16));
  const topic = `anchat_${hex}`; // 39 chars, single segment — always valid
  await AsyncStorage.setItem(key, topic);
  return topic;
}

/**
 * Bring the ntfy subscriber in line with the user's notifications setting.
 *
 * The subscriber is a foreground service holding a socket and a wake lock. It
 * used to run whenever the account was signed in, regardless of the setting:
 * turning notifications OFF only stopped the SERVER from sending (the
 * `notifications_enabled` column message-push-handler reads), so the device
 * kept paying the full battery cost to listen for pushes that would never
 * arrive.
 *
 * This is the ONE place that decides whether the subscriber should be running.
 * It is called from the two moments the answer can change — device registration
 * on boot, and the settings toggle — rather than each of them deciding for
 * itself, so the two can never disagree.
 *
 * Missing settings row means enabled: a fresh account has no row yet, and the
 * server treats a missing value as enabled too (`COALESCE(notifications_enabled, 1)`).
 */
async function syncNtfySubscriptionToSettings(userId: string): Promise<void> {
  // Imported when asked, not at load: this file is reached from the permissions
  // module (does this build have the battery permission at all?), which must
  // not pull the account's whole stack in with it.
  const { getLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
  const { authStore } = await import("@/state/stores/authStore");
  const { thisDeviceStop } = await import("@/infrastructure/crypto/deviceRemoved");
  const { thisDeviceLeavesPush } = await import("@/infrastructure/notify/pushStanding");
  // Bound to the account it was started for: the infra read here is
  // the signed-in account's, so a switch before or during the awaits below must
  // not start (or stop) the subscriber on the strength of another account's rows.
  const infra = getLocalFirstInfra();
  const accountChanged = () => authStore.getState().userId !== userId;
  if (accountChanged()) return;
  // A device off push — stopped, or an inactive companion — runs no
  // subscriber whatever the toggle says: nothing is sent to it, and the service
  // would only hold a wake lock.
  const offPush =
    (await thisDeviceStop(infra.ownRosterRepo, userId, "fresh")) !== null ||
    (await thisDeviceLeavesPush(userId));
  if (accountChanged()) return;
  if (offPush) {
    await stopNtfySubscription();
    logger.info("ntfy.subscription", { action: "stopped", reason: "device_off_push" });
    return;
  }
  const settings = await infra.userSettingsRepo.findByUserId(userId);
  if (accountChanged()) return;
  const enabled = settings ? settings.notifications_enabled !== 0 : true;

  if (!enabled) {
    // stopNtfySubscription also clears the persisted topic, so BootReceiver
    // does not resurrect the service on the next reboot.
    await stopNtfySubscription();
    // Logged on both branches: this decides whether a foreground service and a
    // wake lock exist on the device, and without a line here the only way to
    // tell what was decided is `dumpsys power`.
    logger.info("ntfy.subscription", { action: "stopped", reason: "notifications_disabled" });
    return;
  }

  await startNtfySubscription({
    baseUrl: ENV.NTFY_BASE_URL,
    topic: await getOrCreateNtfyTopic(userId),
    appName: "AnChat",
    userId,
  });
  // `settingsRow: false` marks the case where the row had not synced yet and
  // the default carried the decision — the one path that can start the service
  // for an account whose owner had turned it off on another device.
  logger.info("ntfy.subscription", { action: "started", settingsRow: !!settings });
}

export const pushChannel = {
  id: "direct",
  provider: "ntfy",
  sentinel: "ANCHAT_PUSH_SENTINEL_NTFY",
  holdsOwnConnection: true,
  async resolveRegistration(userId) {
    // ntfy topic — MUST be a single path segment. ntfy topics match
    // ^[-_A-Za-z0-9]{1,64}$; a slash starts a new path segment and a
    // multi-segment path 404s on a vanilla ntfy server (verified against
    // an ntfy server). The gateway ntfy provider POSTs to
    // {ntfy_base_url}/{device_token} verbatim, so the token we register IS
    // the topic the in-app foreground service subscribes to. RANDOM per
    // device/user — see getOrCreateNtfyTopic for the privacy rationale.
    return { provider: "ntfy", token: await getOrCreateNtfyTopic(userId) };
  },
  syncReceiver: syncNtfySubscriptionToSettings,
  // Stops the foreground subscriber and clears its persisted topic, so a
  // device that stopped receiving stops listening (and BootReceiver won't
  // resurrect it).
  async stopReceiver() {
    await stopNtfySubscription();
  },
  // The topic is this device's own and never replaced by the transport.
  onRegistrationReplaced: () => () => {},
} satisfies PushChannel;
