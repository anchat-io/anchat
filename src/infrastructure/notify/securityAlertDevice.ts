/**
 * The device a security alert is about, read at its position.
 *
 * The server's alert names no device: `PushSecurityAlert(user, device)` sends
 * `{type: "security_alert", p}`, `p` the seq of the newest event naming that device on the
 * account's own topic (`user/<uid>/account`, `FeedPosition` on `FieldDeviceID`). The event there
 * carries `device_id`, which `wakeItemOf("account", …)` answers as `keys.deviceId`. That id, and
 * only it, is what the own-link exception (`isOwnLinkJoinAlert`) is matched on: an id the wake
 * itself carries is never read.
 *
 * FAIL-SAFE: every answer that is not a device id read at the position — no position, a read that
 * threw, that did not settle in the budget, nothing there, an event naming no device — is
 * `deviceId: null`, and a null never matches: the alert is shown. Never throws.
 */

import {
  resolveWakePosition,
  wakePositionOf,
  type WakeItem,
  type WakePositionReader,
} from "./wakePosition";

export type SecurityAlertDeviceRead =
  | { deviceId: string; why: "read" }
  | {
      deviceId: null;
      why: "not_security_alert" | "no_position" | "absent" | "no_device" | "unread" | "timeout";
    };

/** The device a security alert's item names, from its item as read; null for anything else. */
export function securityAlertDeviceOf(
  wake: Record<string, unknown> | null | undefined,
  item: WakeItem | null,
): string | null {
  if (wake?.type !== "security_alert" || item?.kind !== "item") return null;
  const id = item.keys.deviceId;
  return typeof id === "string" && id !== "" ? id : null;
}

/** Reads the device a security alert is about at its position, within `budgetMs`. */
export async function readSecurityAlertDevice(
  userId: string,
  wake: Record<string, unknown> | null | undefined,
  reader: WakePositionReader,
  budgetMs: number,
): Promise<SecurityAlertDeviceRead> {
  if (wake?.type !== "security_alert") return { deviceId: null, why: "not_security_alert" };
  const position = wakePositionOf(wake);
  // MUTATION: a wake with no position read as the newest event — an alert raised for a recovery
  // (no device) would take the linked device's join as its subject.
  if (!position) return { deviceId: null, why: "no_position" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const item = await Promise.race([
      resolveWakePosition(userId, position, reader),
      new Promise<"timeout">(resolve => {
        timer = setTimeout(() => resolve("timeout"), budgetMs);
      }),
    ]);
    if (item === "timeout") return { deviceId: null, why: "timeout" };
    if (item.kind === "absent") return { deviceId: null, why: "absent" };
    const deviceId = securityAlertDeviceOf(wake, item);
    return deviceId ? { deviceId, why: "read" } : { deviceId: null, why: "no_device" };
  } catch {
    return { deviceId: null, why: "unread" };
  } finally {
    clearTimeout(timer);
  }
}
