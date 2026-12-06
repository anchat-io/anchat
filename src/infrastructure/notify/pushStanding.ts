/**
 * Where this device stands toward its account's push. Nothing is
 * registered under the account (the device registration is gone): the server pushes a device only
 * through the topic its own mailbox row names. What this decides is the device's own side — whether
 * it listens (the APK's ntfy subscriber, the Play build's FCM token) and whether it leaves:
 *
 *   - `receives`: a device of the account (`member`), or an inactive PRIMARY (its revive keeps it);
 *   - `leaves`:   an inactive COMPANION — listed, lapsed by server time, never coming back under
 *                 this id. A banner naming a sender and a conversation on a phone left in a
 *                 drawer is exactly what lapsing is for;
 *   - `waits`:    holding keys is not being a device: a phone waiting for approval, a
 *                 recovery, no infra or no key-set id yet. It listens to nothing — it has no
 *                 mailbox, so no wake can reach it, and it polls `device.join-status` while its
 *                 screen waits.
 *
 * The one rule both push writers read: the push hook (`useOramaPushRegistration`) and the APK's
 * receiver (`src/channels/direct/push.ts`). It moved here from the device registration deleted by
 *
 * Judged only while `userId` is the signed-in account: the infra and the device id are the
 * CURRENT account's, and a verdict about one account acted on with another's would leave the
 * wrong account's topics. Another account: `waits`.
 */
import { openRestorePath } from "@/data/repositories/AccountRestoreRepository";

export type PushStanding = "receives" | "leaves" | "waits";

export async function thisDevicePushStanding(userId: string): Promise<PushStanding> {
  const { tryGetLocalFirstInfra } = await import("@/infrastructure/CompositionRoot");
  const { thisDeviceStanding } = await import("@/infrastructure/crypto/deviceStanding");
  const { authStore } = await import("@/state/stores/authStore");
  const { readDeviceInstallId } = await import("@/data/crypto/v2/deviceInstallId");
  if (authStore.getState().userId !== userId) return "waits";
  // The infra is read ONCE and the device id comes from that same instance: a second read after
  // an await could be another account's database.
  const infra = tryGetLocalFirstInfra();
  if (!infra) return "waits";
  const deviceId = await readDeviceInstallId(infra.devicePrekeySecretRepo);
  if (!deviceId) return "waits";
  const standing = await thisDeviceStanding(
    {
      ownRoster: infra.ownRosterRepo,
      admission: infra.ownDeviceAdmissionRepo,
      openRestorePath: id => openRestorePath(infra.db, id),
    },
    userId,
    deviceId,
    infra.serverClock.nowMs(),
  );
  if (standing.kind === "member") return "receives";
  if (standing.kind === "inactive") return standing.role === "primary" ? "receives" : "leaves";
  return "waits";
}

/** An inactive companion: the device takes itself off push. */
export async function thisDeviceLeavesPush(userId: string): Promise<boolean> {
  return (await thisDevicePushStanding(userId)) === "leaves";
}
