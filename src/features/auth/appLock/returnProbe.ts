/**
 * Would the app lock if it came to the front now?
 *
 * The same rule the provider applies on a return — `appStateLockStep` for
 * `active` — asked ahead of the event, so presence can read an honest standing
 * while the lock's own app-state source has not reported the return yet. It
 * decides nothing about the lock: the provider still applies the step itself.
 * Pure, like appStateLock.ts.
 */
import {
  appStateLockStep,
  type LockAppStateContext,
  type LockMemory,
} from "@/features/auth/appLock/appStateLock";

export function lockWouldSpringOnReturn(memory: LockMemory, ctx: LockAppStateContext): boolean {
  return appStateLockStep("active", memory, ctx).lock;
}
