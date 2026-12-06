/**
 * How far this device's answer to a waiting admission got: a deny of
 * a new phone's join request and a cancel of a recovery.
 *
 * Both are outbox writes the server can refuse for good — this phone was
 * removed or lapsed, its signature does not verify, the request or the recovery
 * was answered first (`recovery_completed`: the other phone is IN the account).
 * The screens said "Denied" and "Recovery cancelled — the other phone will not
 * be added" the moment the row was queued, and nothing took that back. For a
 * defence whose whole point is stopping someone holding the seed, the owner was
 * told they had stopped it when they had not.
 *
 * So what is said comes from the ROW, never from the tap: queued or on its way
 * is "sending" (Denying… / Cancelling…), SYNCED is "landed" (the only state that
 * says denied / cancelled), and refused is "refused" — the failure handler says
 * the server's reason by name and puts back what the deny took off the list.
 * The row is found by its idempotency key, which each use case builds here, so
 * the key a screen reads is the key the write was queued under. A refused row
 * stays until the next answer to the same thing clears it (`clearRefused`), so a
 * screen can tell "refused" from "never asked".
 */

import type { OutboxRow } from "@/infrastructure/sync/types";

export const DEVICE_DENY_OP = "device.deny";
export const RECOVERY_CANCEL_OP = "recovery.cancel";

/**
 * Emitted when one of these rows lands: the deny's request and the cancel's
 * recovery are announced by events of their own, but a screen that waits for
 * the ack must not depend on a wake that can be lost.
 */
export const ADMISSION_ANSWER_SETTLED = "admission_answer_settled";

export const ADMISSION_ANSWER_OPS: ReadonlySet<string> = new Set([
  DEVICE_DENY_OP,
  RECOVERY_CANCEL_OP,
]);

/** The deny of one device's request. A denied device id never asks again. */
export function denyKey(userId: string, deviceId: string): string {
  return `${userId}:deny:${deviceId}`;
}

/**
 * The cancel of one recovery, named as the alert knows it: the device the
 * recovery adds and the moment it completes. A new recovery is a new moment,
 * so a cancel of an earlier one is never read as this one's.
 */
export function recoveryCancelKey(
  userId: string,
  recoveringDeviceId: string,
  executeAfterMs: number,
): string {
  return `${userId}:recovery-cancel:${recoveringDeviceId}:${executeAfterMs}`;
}

export type AnswerProgress =
  /** Nothing of this device's is queued for it. */
  | { kind: "none" }
  /** Queued, on its way, or parked for the next boot: not yet the server's. */
  | { kind: "sending"; outboxId: string }
  /** The server took it. The only state that says "denied" / "cancelled". */
  | { kind: "landed"; outboxId: string }
  /** The server refused it for good. */
  | { kind: "refused"; outboxId: string };

export function answerProgressOf(
  row: Pick<OutboxRow, "outbox_id" | "status" | "terminal"> | null,
): AnswerProgress {
  if (!row) return { kind: "none" };
  if (row.status === "SYNCED") return { kind: "landed", outboxId: row.outbox_id };
  if (row.status === "FAILED" && row.terminal === 1) {
    return { kind: "refused", outboxId: row.outbox_id };
  }
  return { kind: "sending", outboxId: row.outbox_id };
}

/**
 * What the join request card says of a deny. `queuedHere` is the row
 * a tap on this card queued: queued and not read yet is on its way, and only
 * THAT row's refusal is this card's news (an older refused deny of the same
 * request is cleared by the next one, and says nothing about it).
 */
export function denyViewOf(
  progress: AnswerProgress,
  queuedHere: string | null,
): "denying" | "denied" | "refused" | null {
  if (progress.kind === "landed") return "denied";
  if (progress.kind === "sending") return "denying";
  if (queuedHere === null) return null;
  if (progress.kind === "refused" && progress.outboxId === queuedHere) return "refused";
  return "denying";
}

/**
 * Which card the recovery alert shows, while the recovery is the
 * account's pending one: this device's cancel on its way ("Cancelling…"),
 * landed ("Recovery cancelled", until OK), or none of those — the warning, with
 * its Cancel — unless the owner hid it ("It was me"). A refused cancel is the
 * warning again. Once the server announces the recovery cancelled or
 * completed, there is nothing to show.
 */
export function recoveryAlertViewOf(input: {
  pending: boolean;
  cancel: AnswerProgress;
  /** "OK" pressed on the cancelled card of this recovery. */
  cancelledHidden: boolean;
  /** "It was me" pressed for this recovery as it stands. */
  warningHidden: boolean;
}): "cancelling" | "cancelled" | "warning" | null {
  if (!input.pending) return null;
  if (input.cancel.kind === "sending") return "cancelling";
  if (input.cancel.kind === "landed") return input.cancelledHidden ? null : "cancelled";
  return input.warningHidden ? null : "warning";
}
