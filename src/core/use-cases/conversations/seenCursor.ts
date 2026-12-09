/**
 * Where a seen cursor of mentions or reactions goes (the purpose: a fresh device or
 * a re-login restores it, so no badge re-flashes).
 *
 *  - A conversation of the server's (a public group): `participant.seen-cursor`, keyed on
 *    the advance, as before.
 *  - A conversation that exists on devices only (a private group, its rooms, a DM): the
 *    account's own sealed `group-seen:<conversation>` record (`advanceConversationSeen`),
 *    which the account's other devices follow. The server holds no participant row for it,
 *    so the op would be refused "not a participant".
 *
 * Called inside the caller's transaction, after the local cursor was written.
 */
import type { Tx } from "@/infrastructure/db";
import type { OutboxRepository } from "@/data/repositories/OutboxRepository";
import type { AccountRecords } from "@/infrastructure/records/AccountRecordSync";
import { advanceConversationSeen } from "@/core/use-cases/groups/groupAccountRecords";
import { isDeviceOnlyConversation } from "@/infrastructure/sync/deviceOnlyConversation";

export type SeenCursorRoute = "server-op" | "account-record";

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
    // MUTATION: a private-group check here — a DM's cursor reaches no other device.
    await advanceConversationSeen(
      deps,
      field === "mention" ? { conversationId, mentionAt: at } : { conversationId, reactionAt: at },
      tx,
    );
    return "account-record";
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
