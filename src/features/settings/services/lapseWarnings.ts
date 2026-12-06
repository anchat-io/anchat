/**
 * The owner's warning that this device is about to lapse.
 *
 * A device that goes unused long enough loses its place on the account: a
 * companion returns only as a new device, a primary hands its role to a device
 * in use. The warning has to come from the device itself and has to be set in
 * advance — the device that lapses is exactly the one nobody is opening, so
 * nothing would run on it in time to say so. Two local notifications, 14 and 3
 * days before the credential runs out (`lapseWarningTimes`), set again every
 * time a present session maintains the device and whenever a renewal lands
 * (`OWN_CREDENTIAL_RENEWED`), so they always point at the credential its
 * verified roster lists now.
 *
 * The words hold for either role: a lapsed companion and a lapsed primary
 * alike stop receiving — only what comes after differs, and that is said on
 * the screen the device shows then.
 *
 * Local only: no server, no push relay, nothing about the account leaves the
 * phone. The text names no person and no conversation.
 */

import { Platform } from "react-native";
import * as Notifications from "expo-notifications";
import { postLocalNotification } from "@/services/localNotification";

import { lapseWarningTimes, type LifetimePolicy } from "@/data/crypto/v2/rosterPolicy";
import { parseStrictTime } from "@/data/crypto/v2/strictTime";
import { civilHourAtOrBefore } from "@/shared/civilHour";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When a warning is shown. A credential on the day grid lapses at midnight
 * UTC, and so would its warnings — the middle of the night here.
 * They move to the morning before, in the phone's own zone. A test build's
 * short lifetime is not on a day grid and keeps its exact times.
 */
const WARNING_HOUR = 10;
function showAt(ms: number, policy: LifetimePolicy): number {
  return policy.signedTimeQuantumMs >= DAY_MS ? civilHourAtOrBefore(ms, WARNING_HOUR) : ms;
}

/** Fixed identifiers: scheduling again replaces, never stacks. */
const IDS = ["device-lapse-warning-early", "device-lapse-warning-late"] as const;

const BODIES = [
  "Open AnChat on this phone in the next two weeks to keep it active on your account.",
  "This phone stops receiving AnChat messages in 3 days unless you open it.",
] as const;

/** Replace the warnings with ones for a credential that lapses at `expiresAt`. */
export async function scheduleLapseWarnings(
  expiresAt: string,
  policy: LifetimePolicy,
  nowMs: number,
): Promise<number> {
  await cancelLapseWarnings();
  const times = lapseWarningTimes(policy, parseStrictTime(expiresAt, "expires_at")).map(t =>
    showAt(t, policy),
  );
  let scheduled = 0;
  for (let i = 0; i < IDS.length; i++) {
    if (times[i] <= nowMs) continue;
    // The text names nobody, so it is its own generic line.
    await postLocalNotification({
      identifier: IDS[i],
      title: "AnChat",
      body: BODIES[i],
      genericBody: BODIES[i],
      data: { type: "device_lapse_warning" },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: new Date(times[i]),
        ...(Platform.OS === "android" ? { channelId: "system" } : {}),
      },
    });
    scheduled++;
  }
  return scheduled;
}

/** Drop both warnings: the device left the account, or the account left the device. */
export async function cancelLapseWarnings(): Promise<void> {
  await Promise.all(IDS.map(id => Notifications.cancelScheduledNotificationAsync(id)));
}
