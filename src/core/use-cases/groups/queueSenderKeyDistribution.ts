import type { Tx } from "@/infrastructure/db";
import type { OutboxOpInput } from "@/infrastructure/sync/types";
import { newEventId } from "@/infrastructure/delivery/doorKeeper";

/** The outbox op a private group's control deposits travel as. */
export const GROUP_CONTROL_OP = "grp.control";
/** The control event a sender key travels as. */
export const SENDER_KEY_EVENT = "group.sender-key";

/** The one outbox method a deposit needs. */
interface DepositOutbox {
  enqueue(tx: Tx, op: OutboxOpInput): Promise<{ outbox_id: string }>;
}

/**
 * What a `group.sender-key` row holds: whom it is for and the key bytes under
 * this device's own seal — never in the clear, a row waits in the outbox for as
 * long as its door does. The scheduler's planner opens it and the deposit
 * pipeline seals it for the device when its slot comes (`senderKeyCarrier.ts`).
 */
export interface SenderKeyRow {
  type: typeof SENDER_KEY_EVENT;
  peer_user_id: string;
  to_device_id: string;
  event_id: string;
  own_copy: false;
  body: { self_sealed: string; conversation_id: string };
}

/**
 * Queue a distribution's deposits (the backgroundable tail of a send).
 *
 * ONE ROW PER RECIPIENT DEVICE, ALL IN THE SEND'S TRANSACTION. The rows go in
 * the caller's own `tx`, so the rotation's commit — the message, the record of
 * who now holds the epoch and every row of its deposit — is one atomic act: all
 * of it lands or none (a record without its rows left
 * every member recorded as holding a key that never left this device). A device
 * is the unit because a sender key is sealed on a device's own session, and a
 * profile grant names its recipient device. A group of 256 members
 * with five devices each is at most 1279 rows, a local figure with no
 * per-call body bound any more: the server no longer takes the key at all.
 *
 * Each row is keyed `<distribution id>:<user>:<device>`, so a retry of the
 * enqueue — never of a deposit, which the scheduler owns — stores nothing
 * twice. The key rows are enqueued BEFORE the message's own row (the caller
 * enqueues the message after `encrypt`'s commit), so on one door the key is
 * deposited ahead of the ciphertext it opens. A reader that gets them the
 * other way round stores the message `awaiting-key` and reopens it when the key
 * lands (`receiveSenderKey`), which is what makes the order an optimisation and
 * not a correctness condition.
 */
export async function queueSenderKeyDistribution(
  conversationId: string,
  distribution: { distributionId: string; copies: Map<string, Uint8Array> },
  tx: Tx,
  outbox: DepositOutbox,
  /** Seals the copy under this device's own key (`sealSenderKeyCopy`). */
  sealForSelf: (bytes: Uint8Array) => string,
): Promise<void> {
  for (const [target, bytes] of distribution.copies) {
    const at = target.indexOf(":");
    if (at <= 0 || at === target.length - 1) {
      throw new Error(`sender-key copy addressed to "${target}": not a user:device target`);
    }
    const userId = target.slice(0, at);
    const deviceId = target.slice(at + 1);
    const row: SenderKeyRow = {
      type: SENDER_KEY_EVENT,
      peer_user_id: userId,
      to_device_id: deviceId,
      event_id: newEventId(),
      own_copy: false,
      body: { self_sealed: sealForSelf(bytes), conversation_id: conversationId },
    };
    await outbox.enqueue(tx, {
      op: GROUP_CONTROL_OP,
      idempotency_key: `${distribution.distributionId}:${userId}:${deviceId}`,
      conversation_id: conversationId,
      payload: { ...row },
    });
  }
}
