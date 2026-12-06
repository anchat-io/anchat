/**
 * Whether a conversation exists on devices only: its `seq_domain` is 'author', so
 * the server holds no participant row, no topic and no keys for it. A DM, a private
 * group and a room of one are all of this kind.
 *
 * The one question every path inherited from `main` asks before it calls the server for
 * a conversation: the server answers "not a participant" (an op), refuses the
 * subscription (`sync.subscription_refused`) or reads nothing (a chain, a sender-key
 * reconcile), and tests on phones logged each of them. A row not held yet is a
 * server conversation, as for the chat's topic: it is the creation of a group still
 * syncing, and the server's.
 */
import type { SqlArg } from "@/infrastructure/db/types";
import { logger } from "@/infrastructure/logger";
import { seqDomainOf } from "@/presentation/hooks/messageWindow";

export interface DeviceOnlyReader {
  get<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
}

export async function isDeviceOnlyConversation(
  q: DeviceOnlyReader,
  conversationId: string,
): Promise<boolean> {
  const row = await q.get<{ conversation_id: string; seq_domain: string | null }>(
    `SELECT conversation_id, seq_domain FROM conversations WHERE conversation_id = ?`,
    [conversationId],
  );
  return row !== null && seqDomainOf(row) === "author";
}

/**
 * A reader over the WRITE connection (`getFresh`) for the decisions that must see a row a
 * commit just made. A top-level `db.get` runs on the read connection, which lags:
 * right after a group lands it can answer "no such conversation" or a stale kind, and the
 * screen then sends the server op of a public group for a conversation the server has never
 * held. Every "is this device-only / a private group" decision made outside a transaction
 * goes through this; inside one it takes the `tx`.
 */
export function freshReader(db: {
  getFresh<T = Record<string, unknown>>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
}): DeviceOnlyReader {
  return { get: (sql, args) => db.getFresh(sql, args) };
}

/**
 * The compensation layer's guard (an owner lost their own group). A
 * conversation that exists on devices only has no server row to refuse a member out of, so an
 * outcome the SERVER reported for an op of it can only be a bug in the sender (a server op
 * that should have been a deposit), never a fact about the member. The handlers that undo a
 * write or converge membership call this first and touch NO row when it answers true.
 * The check reads the write connection, and is logged by name with the op.
 */
export async function refusesServerOpForDeviceOnly(
  /** A getter: nothing is read from the infra for an event with no conversation. */
  getDb: () => Parameters<typeof freshReader>[0],
  op: string,
  conversationId: string | null | undefined,
): Promise<boolean> {
  if (!conversationId) return false;
  if (!(await isDeviceOnlyConversation(freshReader(getDb()), conversationId))) return false;
  logger.error(
    "outbox.server_op_for_device_only_conversation",
    new Error(`a server outcome for ${op} reached the compensation of a device-only conversation`),
    { op, conversationId },
  );
  return true;
}
