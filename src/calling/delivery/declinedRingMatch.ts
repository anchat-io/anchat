/**
 * Which declined ring a stored call deposit is, decided before it is opened.
 *
 * A ring declined on the notification while no app ran is still an unopened deposit in the
 * mailbox (or kept for the app, `call_rings_held`). Its ring seal named the deposit it rode with
 * (`ring_deposit_id`, ringSeal.ts), and `mailbox.pull` states every deposit's id: the declined
 * ring is THAT deposit, found exactly, and no other deposit is ever opened for it (opening a
 * handshake spends the one-time prekey the app would need to ring it). After it is opened, the
 * judge still verifies the call id and the caller (`headlessRing.ts`).
 *
 * The id is compared, never logged.
 */

import type { PendingRingDecline } from "@/calling/native/callDeclineLedger";

/** What a stored frame says of itself before it is opened. */
export interface DepositOfFrame {
  /** The deposit's id (stored frames). */
  depositId?: string;
  handshake: boolean;
}

/**
 * The declined ring `frame` is, or null: the deposit the ring's seal named (128 random bits,
 * unique in the mailbox), and a handshake (a ring is one) — before anything is opened. The judge
 * verifies the ring and its call id once it opens it.
 */
export function declinedRingOf(
  frame: DepositOfFrame,
  pending: readonly PendingRingDecline[],
): PendingRingDecline | null {
  // MUTATION: matched without an id — a frame with none (relayed, kept by an older build) is
  //   taken for a declined ring and opened.
  // MUTATION: any kind — a deposit that is no handshake is opened as a ring.
  if (!frame.depositId || !frame.handshake) return null;
  return pending.find(p => p.ringDepositId === frame.depositId) ?? null;
}
