/**
 * The phone's one `PushTopicKeeper` with its real parts: the
 * secure store, the gateway's topic-capability routes (`topicCaps.ts`), the native tag table, the
 * build's push channel, PushKit's token on an iPhone, and the accounts this phone holds (the
 * device account registry).
 *
 * Only the MINT carries a session: the connection's, which is the serving account's, renewed first
 * when it has expired (`gatewayCredential`). A registration and a deletion carry the cap and
 * nothing else. A secret or a cap travels to the gateway only; an error never carries either.
 */
import * as SecureStore from "expo-secure-store";
import { secureStoreSetItem } from "@/infrastructure/keychain/secureStoreWrite";
import { Platform } from "react-native";

import { randomBytes } from "@/data/crypto/core";
import { toHex } from "@/data/crypto/utils/encoding";
import { PUSH_TOPIC_SECRET_BYTES } from "@/data/crypto/v2/pushTag";
import { pushChannel } from "@/channels/push";
import { getConnectionLayer } from "@/infrastructure/sync/connection/ConnectionLayer";
import { SeedStorage } from "@/data/crypto/mnemonic/SeedStorage";
import { onHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { PushTopicKeeper, type LeaveOutcome, type PushTokens } from "./PushTopicKeeper";
import { pushTagWriter } from "./PushTagWriter";
import {
  mintTopicCaps,
  registerRelayedTopic,
  removeRelayedTopic,
  type TopicCapsWire,
} from "./topicCaps";

/** One key for the phone; version 2 of its text is read from the same key (`pushTopicState.ts`). */
const STATE_KEY = "anchat-push-topics-v1";
const REQUEST_TIMEOUT_MS = 15_000;

/** The namespace gateway and the serving account's session, as the connection holds them. */
export const topicCapsWire: TopicCapsWire = {
  gateway: () => getConnectionLayer().getCurrentGateway(),
  // Renewed when it has expired: a pass runs from a background wake too, where the in-memory
  // token is often past its 15 minutes.
  session: () => getConnectionLayer().gatewayCredential(),
  timeoutMs: REQUEST_TIMEOUT_MS,
};

/** A draw in [0, 1) from the platform's random source. */
function unitDraw(): number {
  const b = randomBytes(4);
  const word = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  return word / 0x1_0000_0000;
}

/**
 * What this phone registers. On an iPhone the rings come through PushKit, which needs no
 * notification permission: without it the channel has no alert registration, and the phone still
 * registers its topics with the APNs token iOS hands out regardless (alert pushes are then not
 * shown, as the person chose; rings are).
 */
export async function pushTokensOfPhone(accountId: string): Promise<PushTokens | null> {
  const alert = await pushChannel.resolveRegistration(accountId);
  if (Platform.OS === "ios" && pushChannel.provider === "apns") {
    const { default: CallKeepService } = await import("@/calling/native/CallKeepService");
    const voipToken = CallKeepService.getInstance().getVoIPToken?.() ?? null;
    if (alert) return { provider: alert.provider, token: alert.token, voipToken };
    if (!voipToken) return null;
    const { PushNotificationService } = await import("@/services/PushNotificationService");
    const apnsToken = await PushNotificationService.getApnsTokenWithoutAlertPermission();
    return apnsToken ? { provider: "apns", token: apnsToken, voipToken } : null;
  }
  if (!alert) return null;
  return { provider: alert.provider, token: alert.token, voipToken: null };
}

/**
 * The accounts on this phone: the device account registry's user ids (Forget, Vanish and a
 * removal take an account out of it; a log out keeps it). Null when that cannot be told: the
 * registry never written, or a record without its user id. Throws when it cannot be read.
 */
async function accountsOnPhone(): Promise<string[] | null> {
  const accounts = await SeedStorage.readDeviceAccountsIfWritten();
  if (accounts === null || accounts.some(a => !a.userId)) return null;
  return accounts.map(a => a.userId as string);
}

const secureOptions = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

let keeper: PushTopicKeeper | null = null;

/** The phone's keeper, built on first use. */
export function pushTopicKeeper(): PushTopicKeeper {
  keeper ??= new PushTopicKeeper({
    state: {
      read: () => SecureStore.getItemAsync(STATE_KEY, secureOptions),
      write: text => secureStoreSetItem(STATE_KEY, text, secureOptions),
    },
    drawSecret: () => toHex(randomBytes(PUSH_TOPIC_SECRET_BYTES)),
    random: unitDraw,
    tokens: pushTokensOfPhone,
    gateway: {
      mintCaps: (count, ttlSeconds) => mintTopicCaps(topicCapsWire, count, ttlSeconds),
      register: (cap, secret, provider, token, shared) =>
        registerRelayedTopic(topicCapsWire, cap, secret, provider, token, shared),
      remove: (cap, secret) => removeRelayedTopic(topicCapsWire, cap, secret),
    },
    tags: pushTagWriter,
    accountsOnPhone,
    now: () => Date.now(),
    schedule: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    onUnlock: run => onHistoryVaultUnlocked(() => run()),
  });
  return keeper;
}

/**
 * `accountId` leaves this phone's session: its mailbox row's topic is cleared
 * under its session while that still works (`clear`), its tags are forgotten here, and its topic
 * pair is deleted with a cap (now, or by the next pass of any account).
 * Called by every sign-out (log out, Forget, a switch) before the session ends; never rejects.
 */
export function leavePushTopics(
  accountId: string,
  opts: { clear: boolean },
): Promise<LeaveOutcome> {
  return pushTopicKeeper().leave(accountId, opts);
}
