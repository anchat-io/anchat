/**
 * Where a seen cursor of mentions or reactions goes (the purpose: a fresh device or
 * a re-login restores it, so no badge re-flashes).
 *
 *  - A conversation of the server's (a public group): `participant.seen-cursor`, keyed on
 *    the advance, as before.
 *  - A private group or a room of one (device-only): the account's own sealed
 *    `group-seen:<conversation>` record (`advanceGroupSeen`), which the
 *    account's other devices follow. The server holds no participant row for it, so the op
 *    was refused "not a participant" for every conversation.
 *  - A DM (device-only): NOTHING carries the cursor to the account's other devices yet.
 *    There is no record kind for it and none is invented here; it stays on this device.
 *    FOLLOW-UP, named: "seen cursors of a DM across the account's devices".
 *
 * Called inside the caller's transaction, after the local cursor was written.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { logger } from "@/infrastructure/logger";
import { isPrivateGroupIn } from "@/core/use-cases/groups/privateGroup";
import { advanceGroupSeen } from "@/core/use-cases/groups/groupAccountRecords";
import { isDeviceOnlyConversation } from "@/infrastructure/sync/deviceOnlyConversation";

export type SeenCursorRoute = "server-op" | "group-record" | "device-only";

export interface SeenCursorDeps {
  outbox: Pick<OutboxRepository, "enqueue">;
  records: AccountRecords;
}

export async function routeSeenCursor(
  tx: Tx,
  deps: SeenCursorDeps,
  input: {
    conversationId: string;
    userId: string;
    field: "mention" | "reaction";
    at: string;
  },
): Promise<SeenCursorRoute> {
  const { conversationId, userId, field, at } = input;
  if (await isDeviceOnlyConversation(tx, conversationId)) {
    if (await isPrivateGroupIn(tx, conversationId)) {
      await advanceGroupSeen(
        deps,
        field === "mention"
          ? { conversationId, mentionAt: at }
          : { conversationId, reactionAt: at },
        tx,
      );
      return "group-record";
    }
    logger.info("seenCursor.device_only", { conversationId, field });
    return "device-only";
  }
  await deps.outbox.enqueue(tx, {
    op: "participant.seen-cursor",
    // Keyed on the cursor advance on purpose: only distinct advances ship.
    idempotency_key: `${conversationId}:${userId}:seen-${field}:${at}`,
    conversation_id: conversationId,
    payload: {
      conversation_id: conversationId,
      ...(field === "mention" ? { last_seen_mention_at: at } : { last_seen_reaction_at: at }),
    },
  });
  return "server-op";
}
