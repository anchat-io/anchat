/**
 * restoreRefusedRoomDelete — put back, on this device, a room whose delete the
 * server refused for good.
 *
 * An admin's delete removes the room here first and leaves a tombstone, so a
 * copy of the room no newer cannot put it back before the delete lands. A refusal — the admin demoted in between, a read that failed —
 * means the room still exists on the server, and the tombstone would refuse
 * every copy of it, the snapshot's included: the room was gone from this
 * device until someone edited it. The tombstone kept the room as it stood
 * (0136); the refusal restores it.
 *
 * Only when the refusal says the room still exists there — AUTH_FORBIDDEN,
 * this account may not delete it (room-delete answers NOT_FOUND before it
 * checks the caller). Any other refusal is no such statement:
 * NOT_FOUND is a room already deleted on the server (another admin first),
 * and putting it back would make this device the only place it exists — for
 * good, if that delete's event never reaches it. Local-first, the device
 * converges to the server's state: back only what the server still holds.
 *
 * Only on a TERMINAL refusal: a write that ran out of retries is revived on the
 * next boot and may still land, so it is left alone. A delete the server has
 * announced since is left alone too (`restoreRefusedDelete`).
 */

import type { LocalDb } from "@/infrastructure/db";
import type { GroupRoomRepository } from "@/data/repositories/ParticipantRoomRepositories";

interface RestoreRefusedRoomDeleteDeps {
  db: LocalDb;
  roomRepo: Pick<GroupRoomRepository, "restoreRefusedDelete">;
}

/**
 * The refusal is read from the outbox row itself (`failed_reason`, written in
 * the transaction that marked it), never only from the in-memory event: an app
 * killed between the mark and the handler, or a refusal met by the boot flush
 * before anything listened, would leave the room gone for good. So this runs
 * on the event, and at boot over every refused room delete
 * (`restoreRefusedRoomDeletes`); it is idempotent.
 */
const REFUSED_ROOM_DELETE = `op = 'room.delete' AND status = 'FAILED' AND terminal = 1
  AND failed_reason LIKE 'AUTH_FORBIDDEN:%'`;

/** Returns whether the room was put back. */
export async function restoreRefusedRoomDelete(
  outboxId: string,
  deps: RestoreRefusedRoomDeleteDeps,
): Promise<boolean> {
  return deps.db.runInTransaction(async tx => {
    const outbox = await tx.get<{ payload: string }>(
      `SELECT payload FROM outbox WHERE outbox_id = ? AND ${REFUSED_ROOM_DELETE}`,
      [outboxId],
    );
    if (!outbox) return false;
    const roomId = (JSON.parse(outbox.payload) as { room_id?: unknown }).room_id;
    if (typeof roomId !== "string" || !roomId) return false;
    return deps.roomRepo.restoreRefusedDelete(roomId, tx);
  });
}

/** Every refused room delete, at boot. Returns how many rooms came back. */
export async function restoreRefusedRoomDeletes(
  deps: RestoreRefusedRoomDeleteDeps,
): Promise<number> {
  const rows = await deps.db.getAll<{ outbox_id: string }>(
    `SELECT outbox_id FROM outbox WHERE ${REFUSED_ROOM_DELETE}`,
  );
  let restored = 0;
  for (const r of rows) if (await restoreRefusedRoomDelete(r.outbox_id, deps)) restored++;
  return restored;
}
