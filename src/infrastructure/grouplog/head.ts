/**
 * A private group's head as every reader outside the log asks for it: the head link the
 * log's applier last applied (`group_logs.head_link`), read through the caller's
 * transaction. A private group IS its log; there is no other place a head lives.
 *
 * ONE ANSWER FOR A GROUP AND ITS ROOMS. A room has no log of its own (its membership is the
 * group's): every read resolves a room to its parent group first, in the same transaction.
 */

import type { Tx } from "@/infrastructure/db";
import type { GroupState } from "@/data/crypto/v2/groupRules";
import type { GroupLogStore, LogState } from "./GroupLogStore";

/** The group whose log authorises `conversationId`: its parent when it is a room. */
export async function logOwnerOf(tx: Tx, conversationId: string): Promise<string> {
  const room = await tx.get<{ parent_group_id: string }>(
    `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
    [conversationId],
  );
  return room?.parent_group_id ?? conversationId;
}

/** The log this device follows for a group or one of its rooms, or null when it follows none. */
export async function logStateOf(
  store: Pick<GroupLogStore, "load">,
  conversationId: string,
  tx: Tx,
): Promise<LogState | null> {
  return store.load(await logOwnerOf(tx, conversationId), tx);
}

/** The head of a private group (or one of its rooms) this device applied; null when none. */
export async function logHead(
  store: Pick<GroupLogStore, "load">,
  conversationId: string,
  tx: Tx,
): Promise<GroupState | null> {
  return (await logStateOf(store, conversationId, tx))?.head ?? null;
}
