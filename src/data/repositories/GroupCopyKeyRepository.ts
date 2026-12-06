/**
 * The author's record of what it owes the devices its group copies went to (local 0330): the held-copy entitlements, and when it last answered each asking device's
 * `group.key-want` for a chain.
 *
 * `group_copy_key_entitlements`: a copy of message (epoch, n) was delivered to a device that held
 * no hand-over of the epoch from at or below n. The row entitles that device to the key of n (a
 * want for it is given it) and is the debt a `group.message-keys` row queued in the same
 * transaction pays. Only a copy this device addressed to that device writes one: a device never
 * addressed a copy of n is never entitled by it.
 *
 * `group_key_want_answers`: the want's bound, one answered want per (chain, asking device) per
 * ten minutes, measured from the last ANSWERED want.
 *
 * A rotation retires both with the epoch's hand-over records (`SenderKeyRecipientRepository.
 * retireBefore`); a conversation's erase and an account's vanish delete them beside those records.
 *
 * Every method runs in the caller's transaction.
 */

import type { Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";
import { isUserPurged } from "./purgedUsers";

/** One member device's view of one of this device's chains (conversation or room, epoch). */
export interface CopyKeyDeviceRef {
  conversationId: string;
  epoch: number;
  userId: string;
  deviceId: string;
}

const DEVICE = `conversation_id = ? AND epoch = ? AND user_id = ? AND device_id = ?`;
const deviceArgs = (r: CopyKeyDeviceRef) => [r.conversationId, r.epoch, r.userId, r.deviceId];

export class GroupCopyKeyRepository {
  /**
   * The device is entitled to the key of `messageNumber` (a copy of it was addressed to it).
   * Answers whether the row stands: nothing is stored for a conversation erased here or an
   * account that vanished (the same tombstones `SenderKeyRecipientRepository.record` reads).
   */
  async entitle(
    tx: Tx,
    ref: CopyKeyDeviceRef,
    messageNumber: number,
    nowMs: number,
  ): Promise<boolean> {
    if (await isConversationClosed(tx, ref.conversationId)) return false;
    if (await isUserPurged(tx, ref.userId)) return false;
    await tx.execute(
      `INSERT INTO group_copy_key_entitlements
         (conversation_id, epoch, user_id, device_id, message_number, created_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, epoch, user_id, device_id, message_number) DO NOTHING`,
      [...deviceArgs(ref), messageNumber, nowMs],
    );
    return true;
  }

  /** The numbers of `numbers` a copy entitled this device to. */
  async entitledNumbers(tx: Tx, ref: CopyKeyDeviceRef, numbers: number[]): Promise<Set<number>> {
    if (numbers.length === 0) return new Set();
    const rows = await tx.getAll<{ message_number: number }>(
      `SELECT message_number FROM group_copy_key_entitlements
        WHERE ${DEVICE} AND message_number IN (SELECT value FROM json_each(?))`,
      [...deviceArgs(ref), JSON.stringify(numbers)],
    );
    return new Set(rows.map(r => r.message_number));
  }

  /** When this device last answered a want of that device for that chain, or null: never. */
  async lastAnswered(tx: Tx, ref: CopyKeyDeviceRef): Promise<number | null> {
    const row = await tx.get<{ want_answered_ms: number }>(
      `SELECT want_answered_ms FROM group_key_want_answers WHERE ${DEVICE}`,
      deviceArgs(ref),
    );
    return row?.want_answered_ms ?? null;
  }

  /** A want of that device for that chain was answered now (in the answer's transaction). */
  async recordAnswered(tx: Tx, ref: CopyKeyDeviceRef, nowMs: number): Promise<void> {
    await tx.execute(
      `INSERT INTO group_key_want_answers
         (conversation_id, epoch, user_id, device_id, want_answered_ms)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, epoch, user_id, device_id)
       DO UPDATE SET want_answered_ms = excluded.want_answered_ms`,
      [...deviceArgs(ref), nowMs],
    );
  }
}
