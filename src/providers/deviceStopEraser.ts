/**
 * What a stopped device erases itself for, and the one eraser per fact
 * (DeviceRemovedGate).
 *
 * Two of the four stops are erasure with no button and no text: the account
 * was vanished from another device (`vanished`), and the account removed this
 * device (`removed`, option A). `displaced` and
 * `lapsed` are NOT: they show a screen and wait for the person holding the
 * phone. Kept as a pure mapping outside the component so the line between them
 * is one that a spec can hold.
 */

import { makeSilentEraser } from "@/features/settings/services/silentErase";
// Static, not imported where used: the erase of a stopped device
// must not wait for the bundler to hand over the module that runs it.
import {
  eraseAfterRemoval,
  eraseAfterVerifiedVanish,
} from "@/features/auth/appLock/appLockDestruct";
import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { thisDeviceStop, type ThisDeviceStop } from "@/infrastructure/crypto/deviceRemoved";
import { logger } from "@/infrastructure/logger";
import { teardownLog } from "@/infrastructure/logger/teardownLog";
import { isVanishInProgress } from "@/shared/vanishInProgress";
import { accountEndedReason, onAccountEnded } from "@/infrastructure/account/accountEnded";
import { AppState } from "react-native";
import { authStore } from "@/state/stores/authStore";

export type SilentEraseFact = "vanish" | "removal";

/** The fact a stop is erased for, or null when the device waits to be signed out by hand. */
export function silentEraseFact(kind: "vanished" | "removed"): SilentEraseFact;
export function silentEraseFact(kind: "displaced" | "lapsed"): null;
export function silentEraseFact(kind: ThisDeviceStop["kind"]): SilentEraseFact | null;
export function silentEraseFact(kind: ThisDeviceStop["kind"]): SilentEraseFact | null {
  if (kind === "vanished") return "vanish";
  if (kind === "removed") return "removal";
  return null;
}

/**
 * The one eraser per fact for this process: a remount of the cover (the
 * logging-out gate unmounts it, a failed erase lowers that gate again) joins
 * the attempt already running instead of starting a second one.
 */
const signedInAccount = () => {
  const { rootId, userId } = authStore.getState();
  return rootId && userId ? { rootId, userId } : null;
};
const tearingDown = () => authStore.getIsLoggingOut() || isVanishInProgress();
const recordedStop =
  (kind: "vanished" | "removed") =>
  async (userId: string): Promise<boolean> => {
    const infra = tryGetLocalFirstInfra();
    // Absent is not "this account has no such record": the eraser reports a
    // read that could not be made as `failed`, and the cover tries again.
    if (!infra) throw new Error("the infra is gone: the roster cannot be read");
    return (await thisDeviceStop(infra.ownRosterRepo, userId, "fresh"))?.kind === kind;
  };

const vanishEraser = makeSilentEraser({
  fact: "vanish",
  account: signedInAccount,
  tearingDown,
  recorded: recordedStop("vanished"),
  erase: async (rootId, userId) => {
    await eraseAfterVerifiedVanish(rootId, userId);
  },
  // Development builds only: what a silent vanish erase did.
  logger: teardownLog,
});

const removalEraser = makeSilentEraser({
  fact: "removal",
  account: signedInAccount,
  tearingDown,
  recorded: recordedStop("removed"),
  erase: async (rootId, userId) => {
    await eraseAfterRemoval(rootId, userId);
  },
  // NOT stealth, unlike the vanish eraser above: nobody is under duress, and a
  // removed device that failed to erase is a device still holding the seed of
  // an account that refused it. The failure is visible in a release build.
  logger: {
    warn: teardownLog.warn,
    error: (msg, fields) => logger.error(msg, undefined, fields),
  },
});

export function silentEraserFor(fact: SilentEraseFact): ReturnType<typeof makeSilentEraser> {
  return fact === "vanish" ? vanishEraser : removalEraser;
}

/**
 * THE LATCH OWNS THE ERASE HAND-OFF. An account that has ENDED on this device
 * (`markAccountEnded`) is erased silently — the verified vanish's own erase
 * (`eraseAfterVerifiedVanish`, a blank cover, as for a duress vanish) — from here, outside the
 * account's stack, whose writers the latch stopped:
 *   - a sibling that verified the vanish (its standing's silent erase joins the same run);
 *   - a vanish whose ack landed after its confirm window (the flow had given up and thrown;
 *     the gate refuses every request, so no ACCOUNT_NOT_FOUND would ever ask again).
 * A vanish flow still waiting on it erases itself (`isVanishInProgress`): the eraser answers
 * "busy" and asks again, finding the account gone. Another teardown owning the screen: asked
 * again after `BUSY_RETRY_MS`; a failure: asked again at the next foreground, until erased.
 */
const endedEraser = makeSilentEraser({
  fact: "vanish",
  account: signedInAccount,
  tearingDown,
  recorded: async userId => accountEndedReason(userId) !== null,
  erase: async (rootId, userId) => {
    await eraseAfterVerifiedVanish(rootId, userId);
  },
  logger: teardownLog,
});

export const ENDED_ERASE_BUSY_RETRY_MS = 5_000;

/** Drive the signed-in ended account's erase until it lands or nothing of it is left to erase. */
export function eraseEndedAccount(
  io: {
    run?: () => Promise<"erased" | "busy" | "not-this-account" | "failed">;
    later?: (fn: () => void, ms: number) => void;
    onForeground?: (fn: () => void) => () => void;
  } = {},
): void {
  const run = io.run ?? endedEraser.run;
  const later = io.later ?? ((fn: () => void, ms: number) => void setTimeout(fn, ms));
  const onForeground =
    io.onForeground ??
    ((fn: () => void) => {
      const sub = AppState.addEventListener("change", state => {
        if (state === "active") fn();
      });
      return () => sub.remove();
    });
  let off: (() => void) | null = null;
  const attempt = (): void => {
    void run().then(outcome => {
      teardownLog.info("account_ended.erase", { outcome });
      if (outcome === "erased" || outcome === "not-this-account") {
        off?.();
        off = null;
        return;
      }
      if (outcome === "busy") later(attempt, ENDED_ERASE_BUSY_RETRY_MS);
      else if (!off) off = onForeground(attempt);
    });
  };
  attempt();
}

let endedEraseInstalled = false;

/** Once per process: every account that ends is handed to its erase (`eraseEndedAccount`). */
export function installAccountEndedErase(): void {
  if (endedEraseInstalled) return;
  endedEraseInstalled = true;
  // MUTATION: not installed — a sibling, or a vanish acked late, is never erased in this process.
  // The eraser reads the signed-in account and its latch: an account that ended while another
  // is signed in is not this one's to erase ("not-this-account").
  onAccountEnded(() => eraseEndedAccount());
}
