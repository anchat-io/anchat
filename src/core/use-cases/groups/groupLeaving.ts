/**
 * Whether this account is on its way out of a private group: its
 * `leave` or `decline` is queued on the group's log and has not settled yet.
 *
 * THE ERASE FOLLOWS THE RECEIPT. The group is erased from this device when the entry that says
 * so is applied (`projection.ts eraseForLog`), never at the tap: a leave that meets `GLOG_STALE`
 * is rebuilt against the new head with keys the phone still holds. Between the tap and the
 * receipt the group shows as LEAVING: read-only, its composer closed, the state named. A leave
 * refused for good loses its overlay in the refusal's transaction, so the group shows again
 * (and the refusal is told by name, `useOutboxFailureHandler`).
 *
 * Read from the change's own rows: the overlay the write loop keeps while the change is
 * unsettled (`group_log_overlay`), and its outbox row not settled. A room answers for its
 * parent group (leaving the group leaves its rooms).
 */
import type { SqlArg } from "@/infrastructure/db/types";

export type GroupLeaving = { kind: "leave" | "decline" } | null;

export interface GroupLeavingReader {
  get<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
}

/** The topic a leaving state may have moved on (`GroupLogStore` emits it with every overlay write). */
export const groupLeavingTopic = (groupConversationId: string): string =>
  `group_log_changed:${groupConversationId}`;

/** The group whose log a conversation follows: itself, or a room's parent. */
export async function groupOfConversation(
  q: GroupLeavingReader,
  conversationId: string,
): Promise<string> {
  const room = await q.get<{ parent_group_id: string }>(
    `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
    [conversationId],
  );
  return room?.parent_group_id ?? conversationId;
}

export async function readGroupLeaving(
  q: GroupLeavingReader,
  conversationId: string,
): Promise<GroupLeaving> {
  const group = await groupOfConversation(q, conversationId);
  const row = await q.get<{ kind: string }>(
    `SELECT json_extract(o.intent, '$.kind') AS kind
       FROM group_log_overlay o
       JOIN outbox ob ON ob.outbox_id = o.outbox_id
      WHERE o.conversation_id = ?
        AND json_extract(o.intent, '$.kind') IN ('leave', 'decline')
        AND (ob.status IN ('PENDING', 'INFLIGHT') OR (ob.status = 'FAILED' AND ob.terminal = 0))
      ORDER BY o.rowid
      LIMIT 1`,
    [group],
  );
  if (!row) return null;
  return { kind: row.kind === "decline" ? "decline" : "leave" };
}
