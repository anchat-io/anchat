/**
 * Block and unblock a person's CALLS: messaging is unaffected,
 * and the server never learns whom.
 *
 *   BLOCK X    the `call-block:X` record (sealed to our own devices) · every door we handed X
 *              silenced (`door.ring-flags`, door ids only) · a call X placed that is ringing or
 *              live ends here, after the commit. A door handed to X later is silenced
 *              by its hand-over (`DoorKeeper.queueHandover`).
 *   UNBLOCK X  the record tombstoned · an `active` contact is handed a door with our ring key,
 *              and that hand-over raises every door we handed X that is still open. Anyone else
 *              — a co-member, a request, a closed relation — rings nothing, so nothing is raised.
 *
 * This used to be a server row naming both accounts (`call.block.user`), judged in
 * `call-start`. Open to every tier: nothing here looks at one.
 */
import type { Tx } from "@/infrastructure/db";
import {
  callBlockedByRecord,
  readContact,
  type DoorKeeper,
} from "@/infrastructure/delivery/doorKeeper";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import type { CallBlockBody } from "@/data/crypto/v2/accountRecord";

const MINUTE_MS = 60_000;

export interface BlockCallsDeps {
  db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> };
  records: Pick<AccountRecords, "put">;
  doors: Pick<DoorKeeper, "queueRingFlagsFor" | "queueHandover" | "withFirstDoors">;
  selfUserId: string;
  /** The clock the doors are judged by. */
  now(): number;
  /** A call they placed that is ringing or live ends here, after the commit. */
  endCallsOnBlock(blockerUserId: string, blockedUserId: string, scope: "CALLS"): Promise<void>;
}

/**
 * The doors handed to `peer` that are still open, silenced (`rings` false) or let ring again.
 * Also what a call block another device made silences when it is laid here.
 */
export async function flagHandedDoors(
  tx: Tx,
  peer: string,
  rings: boolean,
  deps: { doors: Pick<DoorKeeper, "queueRingFlagsFor">; now(): number },
): Promise<void> {
  const contact = await readContact(tx, peer);
  if (!contact) return;
  const nowMin = Math.floor(deps.now() / MINUTE_MS);
  const open = contact.doors_to_peer.filter(d => d.expires_min > nowMin);
  if (open.length === 0) return;
  await deps.doors.queueRingFlagsFor(
    tx,
    open.map(d => ({ doorId: d.door_id, rings })),
  );
}

/**
 * Another device's UNBLOCK of `peer`'s calls, laid here (the mirror): this device
 * may have silenced doors it handed `peer` while it still held the block (a hand-over from a view
 * the unblock had not reached), and the unblocking device's own hand-over raises only the doors
 * ITS copy of the contact named. So the open doors this device's copy names are raised here, in
 * the record's transaction, queued behind any silence it sent (one order key for every ring
 * flag). Only for an `active` contact, as the local unblock: a co-member, a
 * request or a closed relation rings nothing.
 */
export async function raiseHandedDoorsOnUnblock(
  tx: Tx,
  peer: string,
  deps: { doors: Pick<DoorKeeper, "queueRingFlagsFor">; now(): number },
): Promise<void> {
  const contact = await readContact(tx, peer);
  if (contact?.state !== "active") return;
  await flagHandedDoors(tx, peer, true, deps);
}

/** Block `blockedUserId`'s calls. A block that already stood writes and ends nothing. */
export async function blockCalls(
  input: { blockedUserId: string },
  deps: BlockCallsDeps,
): Promise<{ written: boolean }> {
  const peer = input.blockedUserId;
  if (peer === deps.selfUserId) return { written: false };
  const written = await deps.db.runInTransaction(async tx => {
    if (await callBlockedByRecord(tx, peer)) return false;
    const body: CallBlockBody = { peer_user_id: peer, blocked_at: deps.now() };
    await deps.records.put("call-block", peer, body, tx);
    await flagHandedDoors(tx, peer, false, deps);
    return true;
  });
  if (written) await deps.endCallsOnBlock(deps.selfUserId, peer, "CALLS");
  return { written };
}

/** Let `blockedUserId` call again. Nothing stood: nothing is written. */
export async function unblockCalls(
  input: { blockedUserId: string },
  deps: Omit<BlockCallsDeps, "endCallsOnBlock">,
): Promise<{ written: boolean }> {
  const peer = input.blockedUserId;
  // An active contact is handed a door from this device's pool: in the account's first seconds
  // an empty pool waits for the first doors on their way (`withFirstDoors`).
  // MUTATION: run bare — an unblock in the first seconds rolls back on the empty pool.
  const written = await deps.doors.withFirstDoors(() =>
    deps.db.runInTransaction(async tx => {
      if (!(await callBlockedByRecord(tx, peer))) return false;
      await deps.records.put("call-block", peer, { deleted: true }, tx);
      // MUTATION: every open door raised whatever the relation — an ex-contact or a
      // co-member rings again for the rest of the doors' week.
      const contact = await readContact(tx, peer);
      if (contact?.state === "active") await deps.doors.queueHandover(tx, peer, contact);
      return true;
    }),
  );
  return { written };
}
