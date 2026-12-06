/**
 * useDeviceServing — this device serves its account: the account is live
 * (signup finished on this device, `useLocalFirstBootstrap().live`) AND this
 * device is a member of the account's roster.
 *
 * Two gates, because two facts. `live` starts what makes a device a member —
 * the sync engine (the account topic carries the approval), the identity
 * bootstrap (genesis, join, recovery) and the activation self-heal. `serving`
 * starts what only a member does: take calls, show presence, register for
 * push, reconcile its tier, browse people to add. Between the two — the 6
 * recovery words of a new account, a join waiting for approval, a recovery —
 * the server refuses a non-member device almost everything, and the app is
 * covered (`DeviceAdmissionGate`), so nothing of the account runs behind the
 * cover.
 *
 * And this session bound to this device: the roster lists a
 * new device a round trip before its binding lands, and the router takes
 * nothing that acts for the account from it in between — push, presence,
 * TURN and the trial were each refused on a new phone.
 */

import { useLocalFirstBootstrap } from "./useLocalFirstBootstrap";
import { useThisDeviceStanding } from "@/presentation/hooks/useThisDeviceStanding";
import { useSessionBound } from "@/presentation/hooks/useSessionBound";

export function useDeviceServing(userId: string | undefined): boolean {
  const { live } = useLocalFirstBootstrap(userId);
  const standing = useThisDeviceStanding();
  const sessionBound = useSessionBound();
  return live && standing?.kind === "member" && sessionBound;
}
