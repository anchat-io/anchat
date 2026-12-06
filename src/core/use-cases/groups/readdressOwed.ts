/**
 * The bounded re-address of a private group.
 *
 * A message is sealed at a log head and addressed to the members ACCEPTED at that head. A
 * member J who was INVITED then and has accepted since never got it. It is owed to J when:
 *   - J is ACCEPTED at the current head;
 *   - J was not ACCEPTED at the head the message was sealed at;
 *   - the message's position (the log rev it was sealed at) is at or above J's floor (the rev of
 *     the entry that invited J);
 *   - it is not already queued for J (`group_message_readdressed`, the durable mark).
 * So only messages sealed between J's invite and J's accept are owed. They are re-sent as one
 * `grp.send` per message to the owed members alone, under the sender's CURRENT epoch, with the
 * position and the log head of the first send kept (the receiver judges the floor on them).
 * Nothing else is re-sent: a message sealed below J's floor is said before J was asked in.
 *
 * Run after this device applies an accept (`GroupLogRuntime`'s report names who joined), one
 * transaction per group, the group's rooms with it (a room's membership is the group's).
 */
import type { Tx } from "@/infrastructure/db";
import { logger } from "@/infrastructure/logger";
import type { GroupLogStore } from "@/infrastructure/grouplog/GroupLogStore";
import { owedToJoiner } from "@/infrastructure/grouplog/glogBindings";
import { privateJoinFloor } from "@/data/repositories/groupJoinFloor";
import { grpSendPayload, readdressIdempotencyKey } from "./grpPlanners";

export const GRP_SEND_OP = "grp.send";

export interface ReaddressDeps {
  selfUserId: string;
  store: Pick<GroupLogStore, "load" | "membershipSince">;
  outbox: {
    enqueue(
      tx: Tx,
      op: {
        op: string;
        idempotency_key: string;
        payload: Record<string, unknown>;
        conversation_id?: string;
      },
    ): Promise<{ outbox_id: string }>;
  };
  now?: () => number;
}

interface OwnMessage {
  message_id: string;
  cur_version: string | null;
  created_seq: number | null;
  sent_at: string;
  encrypted_content: string;
  log_rev: number;
  log_hash: string;
}

/** Queue every own message owed to the members `joined` names, in the caller's transaction. */
export async function readdressOwed(
  deps: ReaddressDeps,
  groupId: string,
  joined: readonly string[],
  tx: Tx,
): Promise<number> {
  const s = await deps.store.load(groupId, tx);
  if (!s?.head || s.state !== "live") return 0;
  const acceptedNow = new Set(
    s.head.link.members.filter(m => m.status === "ACCEPTED").map(m => m.userId),
  );
  const history = await deps.store.membershipSince(groupId, 0, tx);
  /** The ACCEPTED members in force at `rev`: the newest membership change at or below it. */
  const acceptedAt = (rev: number): Set<string> | null => {
    let found: string[] | null = null;
    for (const h of history) if (h.rev <= rev) found = h.members;
    return found ? new Set(found) : null;
  };
  const rooms = await tx.getAll<{ conversation_id: string }>(
    `SELECT conversation_id FROM group_rooms WHERE parent_group_id = ?`,
    [groupId],
  );
  let queued = 0;
  for (const conversationId of [groupId, ...rooms.map(r => r.conversation_id)]) {
    // The first seal of each own message: the log head its position names. Taken from the
    // row's own position (`messages.log_rev`, written once by the send or the arrival) and a key
    // of THIS device sealed at it, never from the oldest key of any version: a device that holds
    // only an edit's key (the message sent from another device of the account) holds a later
    // head, and re-addressing at it would send the edited text to a member invited after the
    // original. Such a device re-addresses nothing; the device that sent the message does.
    // MUTATION: the oldest key of any version — a member invited between the message and an
    //   edit made on another device is sent the edited text.
    const own = await tx.getAll<OwnMessage>(
      `SELECT m.message_id, m.version_id AS cur_version, m.created_seq, m.sent_at,
              m.encrypted_content, k.log_rev, k.log_hash
         FROM messages m
         JOIN group_message_keys k ON k.message_id = m.message_id
        WHERE m.conversation_id = ? AND m.sender_id = ? AND m.deleted_at IS NULL
          AND m.created_seq IS NOT NULL AND m.client_status <> 'FAILED'
          AND m.log_rev IS NOT NULL
          AND k.log_rev = m.log_rev AND k.log_hash IS NOT NULL
          AND k.rowid = (SELECT k2.rowid FROM group_message_keys k2
                          WHERE k2.message_id = m.message_id AND k2.log_rev = m.log_rev
                            AND k2.log_hash IS NOT NULL
                          ORDER BY k2.created_at, k2.epoch LIMIT 1)
        ORDER BY m.created_seq`,
      [conversationId, deps.selfUserId],
    );
    if (own.length === 0) continue;
    for (const m of own) {
      if (m.cur_version === null) continue;
      const sealedAt = acceptedAt(m.log_rev);
      // A head this device holds no membership of cannot be judged: nobody is owed on it.
      if (!sealedAt) continue;
      const owed: string[] = [];
      for (const user of joined) {
        if (user === deps.selfUserId) continue;
        const marked = await tx.get<{ c: number }>(
          `SELECT 1 AS c FROM group_message_readdressed
            WHERE message_id = ? AND version_id = ? AND user_id = ?`,
          [m.message_id, m.cur_version, user],
        );
        const floor = await privateJoinFloor(tx, groupId, user);
        // MUTATION: owedToJoiner bypassed — a member is sent what was said before its invite.
        if (
          owedToJoiner({
            acceptedNow: acceptedNow.has(user),
            acceptedAtSeal: sealedAt.has(user),
            messageRev: m.log_rev,
            floor,
            alreadyQueued: marked !== null,
          })
        ) {
          owed.push(user);
        }
      }
      if (owed.length === 0) continue;
      owed.sort();
      const nowIso = new Date(deps.now?.() ?? Date.now()).toISOString();
      for (const user of owed) {
        await tx.execute(
          `INSERT INTO group_message_readdressed (message_id, version_id, user_id, lost_hash, queued_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(message_id, version_id, user_id) DO NOTHING`,
          // `lost_hash` names the log head the message was sealed at (the column's older name).
          [m.message_id, m.cur_version, user, `glog:${m.log_rev}:${m.log_hash}`, nowIso],
        );
      }
      await deps.outbox.enqueue(tx, {
        op: GRP_SEND_OP,
        idempotency_key: readdressIdempotencyKey(m.message_id, m.cur_version, owed),
        conversation_id: conversationId,
        payload: grpSendPayload({
          message_id: m.message_id,
          conversation_id: conversationId,
          sender_id: deps.selfUserId,
          version_id: m.cur_version,
          sent_at: m.sent_at,
          self_sealed: m.encrypted_content,
          position: m.created_seq!,
          log_at: { rev: m.log_rev, entry_hash: m.log_hash },
          only_users: owed,
          readdressed: true,
        }),
      });
      logger.info("group.readdressed", {
        conversationId,
        messageId: m.message_id,
        owed: owed.length,
        sealedRev: m.log_rev,
      });
      queued++;
    }
  }
  return queued;
}

/** Run the pass for one group after an apply named who joined; a failure is logged by name. */
export async function runOwedReaddress(
  deps: ReaddressDeps & { db: { runInTransaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> } },
  groupId: string,
  joined: readonly string[],
): Promise<number> {
  if (joined.length === 0) return 0;
  try {
    return await deps.db.runInTransaction(tx => readdressOwed(deps, groupId, joined, tx));
  } catch (err) {
    logger.warn("group.readdress_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    return 0;
  }
}
