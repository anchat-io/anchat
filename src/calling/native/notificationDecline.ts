/**
 * A Decline of Android's incoming-call notification, taken by the call manager
 * (`CallKeepService.declineFromNotification`), waited for until the caller has it, and its ledger
 * entry settled then (`callDeclineLedger.ts`). Shared by the headless decline task beside the
 * app's stack (`runHeadlessCallDecline.ts`) and the app's replay of every entry still held, at
 * its start and every foreground (`CallKeepService.replayHeldDeclines`).
 *
 * Settled at once when the manager's outcome is final: the reject went (`recorded`), the server
 * settled the call otherwise (`refused`, `forbidden`, `not_found`), or it was a hang-up
 * (`ended`). A 1:1 ring not opened yet (`queued`) is waited for as iOS waits inside its
 * background time: its reject goes when the ring opens, at the pull the decline asked for. A
 * group ring's decline the same way. Held in memory, or not delivered within the budget: the
 * entry stays, and the ring is answered as declined whenever it opens.
 */

import { logger } from "@/infrastructure/logger";
import type { NotificationDeclineTaken } from "./CallKeepService.types";
import { settleCallDecline } from "./callDeclineLedger";
import { ringFields } from "./callKitRing";

export type NotificationDeclineDelivery =
  /** The caller has it, or there is nothing more to send: the entry is settled. */
  | "settled"
  /** Not yet: the entry stays. */
  | "kept";

const FINAL = new Set(["recorded", "refused", "forbidden", "not_found", "ended"]);

/**
 * Wait (within `budgetMs`) for the decline `taken` to reach the caller, and settle the ledger's
 * entry `ledgerCallId` (the id the notification named) once it has.
 */
export async function settleWhenDelivered(
  ledgerCallId: string,
  taken: NotificationDeclineTaken,
  budgetMs: number,
): Promise<NotificationDeclineDelivery> {
  const { callId, ring, outcome } = taken;
  let done = FINAL.has(outcome);
  if (!done && ring.kind === "direct" && outcome === "queued") {
    const { deliverDirectDeclineNow } = await import("../managers/declineDelivery");
    // MUTATION: not waited for — the task ends, Android stops the timers, and the reject waits
    //   for the next time the app runs.
    done = (await deliverDirectDeclineNow(callId, budgetMs)) === "sent";
  }
  if (!done && ring.kind === "mesh" && (outcome === "queued" || outcome === "held")) {
    const { deliverMeshDeclineNow } = await import("../managers/declineDelivery");
    const delivered = await deliverMeshDeclineNow(
      { callId, ringId: ring.ringId, account: taken.account },
      budgetMs,
    );
    done = delivered === "sent" || delivered === "refused";
  }
  const fields = { callId, ...ringFields(ring), outcome };
  if (!done) {
    logger.warn("call.notification_decline_kept", fields);
    return "kept";
  }
  // MUTATION: settled before it went — a decline the process dies on is never sent.
  await settleCallDecline(ledgerCallId);
  logger.info("call.notification_decline_settled", fields);
  return "settled";
}
