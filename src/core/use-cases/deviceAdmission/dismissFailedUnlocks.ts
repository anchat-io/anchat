/**
 * The owner dismisses the wrong-recovery-words warning.
 *
 * The dismissal is the ACCOUNT's, not this phone's. It used to clear a column
 * on this device alone, so a phone approved afterwards read the account topic
 * from seq 0, met the old `recovery.unlock_failed` and warned again of an
 * attempt the owner had seen on another phone — "a new attempt" and "an old
 * attempt the owner has seen" had the same shape.
 *
 * Now one local transaction acknowledges every failure this device has heard
 * of (`failed_unlock_acked_seq` = the newest failure's seq) and queues
 * `recovery.unlock-ack { through_seq }`. The server writes the account event
 * `recovery.unlock_acknowledged`, which every device applies as a high-water
 * mark; a failure numbered after it warns again. No network in the tap.
 *
 * The outbox key names the seq, so a double tap queues one row, and two devices
 * dismissing the same failure send one request between them (the second is
 * answered as the first was). The op needs no place in the outbox's order
 * (outboxOrder.ts): an acknowledgement is a max-merge, and one that lands after
 * a newer one changes nothing.
 */

import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { AccountRecoveryStateRepository } from "@/data/repositories/AccountRecoveryStateRepository";
import { accountRecoveryTopic } from "@/infrastructure/sync/applyHandlers/deviceAdmission";

export interface DismissFailedUnlocksDeps {
  db: { runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T> };
  accountRecoveryState: Pick<AccountRecoveryStateRepository, "acknowledgeNewestFailure">;
  outbox: Pick<OutboxRepository, "enqueue">;
}

/** The seq acknowledged. Throws when this device has heard of no failed attempt: there was nothing to dismiss. */
export async function dismissFailedUnlocks(
  input: { userId: string },
  deps: DismissFailedUnlocksDeps,
): Promise<number> {
  return deps.db.runInTransaction(async tx => {
    const through = await deps.accountRecoveryState.acknowledgeNewestFailure(
      input.userId,
      new Date().toISOString(),
      tx,
    );
    if (through === null) {
      throw new Error("dismissFailedUnlocks: this device has heard of no failed unlock attempt");
    }
    await deps.outbox.enqueue(tx, {
      op: "recovery.unlock-ack",
      idempotency_key: `${input.userId}:recovery-unlock-ack:${through}`,
      payload: { through_seq: through },
    });
    tx.emit(accountRecoveryTopic(input.userId));
    return through;
  });
}
