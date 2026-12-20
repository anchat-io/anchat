/**
 * rollbackRefusedRoomCreate — take back, on this device, a room whose creation
 * the server refused for good (the group holds the most rooms a group can, or the
 * creator is no longer an admin).
 *
 * The admin's create wrote the room here first: its CHANNEL conversation, its row
 * in `group_rooms`, the members. A refusal means the room exists nowhere else, so
 * it goes, with what was typed into it (`rollbackFailedGroupConversation`, guarded on
 * a conversation the server never acknowledged).
 *
 * The refusal is read from the outbox row itself (`terminal`, written in the
 * transaction that marked it), and the room's conversation from its payload: the
 * row is filed under the parent group. So this runs on the event, and at boot over
 * every refused room create (`rollbackRefusedRoomCreates`), for a refusal met while
 * nothing listened; it is idempotent.
 */

import type { LocalDb } from "@/infrastructure/db";
import {
  rollbackFailedGroupConversation,
  type RollbackFailedGroupConversationDeps,
} from "@/core/use-cases/conversations/rollbackFailedGroupConversation";

type RollbackRefusedRoomCreateDeps = RollbackFailedGroupConversationDeps & {
  db: Pick<LocalDb, "runInTransaction" | "get" | "getAll">;
};

const REFUSED_ROOM_CREATE = `op = 'room.create' AND status = 'FAILED' AND terminal = 1`;

/** Returns whether the room was taken back. */
export async function rollbackRefusedRoomCreate(
  outboxId: string,
  deps: RollbackRefusedRoomCreateDeps,
): Promise<boolean> {
  const outbox = await deps.db.get<{ payload: string }>(
    `SELECT payload FROM outbox WHERE outbox_id = ? AND ${REFUSED_ROOM_CREATE}`,
    [outboxId],
  );
  if (!outbox) return false;
  const roomConversationId = (JSON.parse(outbox.payload) as { conversation_id?: unknown })
    .conversation_id;
  if (typeof roomConversationId !== "string" || !roomConversationId) return false;
  return rollbackFailedGroupConversation(roomConversationId, deps);
}

/** Every refused room create, at boot. Returns how many rooms were taken back. */
export async function rollbackRefusedRoomCreates(
  deps: RollbackRefusedRoomCreateDeps,
): Promise<number> {
  const rows = await deps.db.getAll<{ outbox_id: string }>(
    `SELECT outbox_id FROM outbox WHERE ${REFUSED_ROOM_CREATE}`,
  );
  let taken = 0;
  for (const r of rows) if (await rollbackRefusedRoomCreate(r.outbox_id, deps)) taken++;
  return taken;
}
