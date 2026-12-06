/**
 * A group ring declined on the phone's own call surface is delivered now, not when the app next runs.
 *
 * A group ring's decline is `group-call.decline` on a call cap,
 * proven by the seat's secret: it leaves the moment the ring's sealed deposit is
 * opened (`meshDeclines.ts`, `MeshCalls.onRing`), and it is no outbox row (a seat
 * op never rides the account's own socket). What this adds is the WAIT: on the
 * lock screen iOS suspends the app moments after CallKit's End, and the caller
 * holds background time around this until the decline has reached the server or
 * the time is up. A decline that never left is the server's MISSED at its 30 s
 * ring window.
 */

import { tryGetLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { waitMeshDecline } from "@/calling/mesh/meshDeclines";
import { logger } from "@/infrastructure/logger";

/**
 * What became of the wait.
 *  - `sent`: the server took the decline.
 *  - `refused`: the server answered no, for good (an unknown seat, a wrong secret).
 *  - `unsent`: the time ran out first; the ring's seat goes MISSED at the server's
 *    ring window unless the decline leaves meanwhile.
 *  - `other_account`: the infra up is another account's. Nothing here can send it.
 */
export type MeshDeclineDelivery = "sent" | "refused" | "unsent" | "other_account";

export interface DeliveryDeps {
  /** The account the infra up now belongs to, or null (none yet). */
  selfUserId(): string | null;
}

const defaultDeps: DeliveryDeps = {
  selfUserId: () => tryGetLocalFirstInfra()?.selfUserId() ?? null,
};

/**
 * Wait for the decline of the ring `ringId` (its seat) of the group call `callId`,
 * made under `account` (null: the push named none), to reach the server within
 * `budgetMs`.
 */
export async function deliverMeshDeclineNow(
  decline: { callId: string; ringId: string; account: string | null },
  budgetMs: number,
  deps: DeliveryDeps = defaultDeps,
): Promise<MeshDeclineDelivery> {
  const self = deps.selfUserId();
  if (self !== null && decline.account !== null && self !== decline.account) {
    return "other_account";
  }
  const outcome = await waitMeshDecline(decline.callId, decline.ringId, budgetMs);
  if (outcome === "unsent") {
    logger.warn("call.mesh.decline_not_delivered_in_time", { budgetMs });
  }
  return outcome;
}

// ── A 1:1 ring's decline ─────────────────────────────────────────────

/**
 * A 1:1 ring declined on the phone's own call surface before its ring deposit was opened is a
 * `call.reject` deposit through the caller's door, sent the moment the ring opens (the pull the
 * decline asks for, `CallManager.recordDecline`). The caller holds iOS background time around
 * this wait, so the reject leaves before the app is suspended: resolved when it went
 * (`noteDirectDeclineSent`), or when the budget ran out (`unsent`: it goes when the app next runs
 * and opens the ring).
 */
const directDeclineWaiters = new Map<string, Set<() => void>>();

/** The reject of `callId` went (SignalingHandler's answer to a declined ring). */
export function noteDirectDeclineSent(callId: string): void {
  const waiting = directDeclineWaiters.get(callId);
  if (!waiting) return;
  directDeclineWaiters.delete(callId);
  for (const done of waiting) done();
}

export async function deliverDirectDeclineNow(
  callId: string,
  budgetMs: number,
): Promise<"sent" | "unsent"> {
  return new Promise(resolve => {
    const waiting = directDeclineWaiters.get(callId) ?? new Set<() => void>();
    directDeclineWaiters.set(callId, waiting);
    const done = () => {
      clearTimeout(timer);
      resolve("sent");
    };
    const timer = setTimeout(() => {
      waiting.delete(done);
      if (waiting.size === 0) directDeclineWaiters.delete(callId);
      logger.warn("call.decline_not_delivered_in_time", { budgetMs });
      resolve("unsent");
    }, budgetMs);
    waiting.add(done);
  });
}
