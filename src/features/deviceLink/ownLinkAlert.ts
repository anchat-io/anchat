/**
 * The foreground half of the own-link exception: whether a
 * security alert reaching the app in front is about the device this phone's link approves.
 *
 * The wake names no device, so the device is read at the wake's position on the
 * account's own topic, on the app's live stack (`readSecurityAlertDevice`), and matched by
 * `isOwnLinkJoinAlert`. Asked only while a device is excepted (`ownLinkAlertArmed`): with no link
 * running nothing is read.
 *
 * Bounded by FOREGROUND_ALERT_READ_MS, not the position task's 45 s: expo-notifications gives the
 * handler 3 s on iOS and, past them, presents NOTHING (`SingleNotificationHandlerTask.timeout`
 * never calls the completion handler) — a slow read must end in "show", never in that timeout.
 * Any doubt (no stack, no position, a failed or slow read, no device there) is "not own": shown.
 *
 * The iPhone's extension (native/ios-nse) is out of scope: the approving phone is in front for the
 * whole link (the session ends when it goes behind, `linkSessions.ts`), so its alert comes here.
 * Android's comes through the position task (`wakePositionTask.ts`), never here.
 */

import { logger } from "@/infrastructure/logger";
import type { WakePositionReader } from "@/infrastructure/notify/wakePosition";
import { readSecurityAlertDevice } from "@/infrastructure/notify/securityAlertDevice";
import { isOwnLinkJoinAlert, ownLinkAlertArmed, SECURITY_ALERT_PUSH_TYPE } from "./linkApproving";

/** Well under expo's 3 s, leaving the handler's other awaits (the tag, the mute) their time. */
export const FOREGROUND_ALERT_READ_MS = 1_500;

export interface OwnLinkAlertDeps {
  /** A reader of `userId`'s own topics on the app's live stack, or null when there is none. */
  reader: (userId: string) => Promise<WakePositionReader | null>;
  budgetMs: number;
}

async function liveReader(userId: string): Promise<WakePositionReader | null> {
  const { appInfraState } = await import("@/infrastructure/infraLifecycle");
  const app = appInfraState();
  // Only the app's own live stack, and only for the account the alert is for.
  if (app.state !== "live" || app.userId !== userId) return null;
  const { stackWakeReader } = await import("@/infrastructure/notify/wakePosition");
  const { readDeviceInstallId } = await import("@/data/crypto/v2/deviceInstallId");
  return stackWakeReader({
    rpc: app.infra.rpc,
    db: app.infra.db,
    deviceId: () => readDeviceInstallId(app.infra.devicePrekeySecretRepo),
  });
}

const realDeps: OwnLinkAlertDeps = { reader: liveReader, budgetMs: FOREGROUND_ALERT_READ_MS };

/** True only when the device read at the alert's position is the one this phone's link excepts. */
export async function isOwnLinkJoinInFront(
  userId: string,
  wake: Record<string, unknown> | null | undefined,
  deps: OwnLinkAlertDeps = realDeps,
): Promise<boolean> {
  if (wake?.type !== SECURITY_ALERT_PUSH_TYPE || !ownLinkAlertArmed()) return false;
  try {
    const reader = await deps.reader(userId);
    if (!reader) {
      logger.warn("link.own_alert", { at: "foreground", outcome: "shown", why: "no_stack" });
      return false;
    }
    const read = await readSecurityAlertDevice(userId, wake, reader, deps.budgetMs);
    // MUTATION: matched on `wake.deviceId` — no wake carries one, so the owner's own link
    // banners over the link screen; or an id a wake carried is believed.
    const own =
      read.deviceId !== null &&
      isOwnLinkJoinAlert({ type: SECURITY_ALERT_PUSH_TYPE, deviceId: read.deviceId });
    logger.info("link.own_alert", {
      at: "foreground",
      outcome: own ? "not_shown" : "shown",
      why: own ? "own_link" : read.deviceId === null ? read.why : "other_device",
    });
    return own;
  } catch (err) {
    logger.warn("link.own_alert", {
      at: "foreground",
      outcome: "shown",
      why: "unread",
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}
