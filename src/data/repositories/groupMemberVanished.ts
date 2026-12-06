/**
 * A co-member's vanish this device verified FOR A GROUP (local migration 0300).
 *
 * A vanish proof is judged under a pin this device holds for the account. A contact's verified
 * roster is one (`erasePeerVanished`: the global erase, the tombstone and `vanish_verified_at`).
 * A group head that lists the account ACCEPTED is another: its recorded account key and roster
 * head, from which the proof's links must walk forward (`judgeVanishViaGroups`). A verdict
 * reached through a group alone holds in that group alone: the account is not tombstoned on it.
 * It is recorded here, one row per group, in the transaction that judged it.
 *
 * Two facts, never one representation: "this device verified the vanish" (`purged_users`
 * `vanish_verified_at`, or a row here for the group) and "the server says it vanished"
 * (`purged_users` alone, `isUserPurged`). Only the first stops the key hand-over to a member
 * (`keyNotOwedTo`); the second is a reason to ask the account's door for the proof.
 */

import type { Tx } from "@/infrastructure/db";

/** Record the verdict for each group it holds in. Idempotent. */
export async function recordGroupMemberVanished(
  tx: Tx,
  conversationIds: readonly string[],
  userId: string,
  at: string,
): Promise<void> {
  for (const conversationId of conversationIds) {
    await tx.execute(
      `INSERT INTO group_member_vanished (conversation_id, user_id, verified_at) VALUES (?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO NOTHING`,
      [conversationId, userId, at],
    );
  }
}

/** The groups in which this device verified the account's vanish through the group's own pin. */
export async function groupsWhereVanished(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx.getAll<{ conversation_id: string }>(
    `SELECT conversation_id FROM group_member_vanished WHERE user_id = ? ORDER BY conversation_id`,
    [userId],
  );
  return rows.map(r => r.conversation_id);
}

/**
 * Of `userIds`, the members of `conversationId` (a group, or one of its rooms: the room's
 * parent group is asked) whose vanish this device verified: globally (`vanish_verified_at`) or
 * for that group (a row here). Never the server's word alone (`isUserPurged`): a member the
 * server says vanished, unproved, is still owed its key until its proof is verified.
 */
export async function keyNotOwedTo(
  tx: Tx,
  conversationId: string,
  userIds: readonly string[],
): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const ids = JSON.stringify(userIds);
  // MUTATION: `vanish_verified_at IS NOT NULL` dropped — the server's word stops the hand-over.
  const rows = await tx.getAll<{ user_id: string }>(
    `SELECT user_id FROM purged_users
      WHERE vanish_verified_at IS NOT NULL AND user_id IN (SELECT value FROM json_each(?))
     UNION
     SELECT user_id FROM group_member_vanished
      WHERE conversation_id = COALESCE(
              (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?), ?)
        AND user_id IN (SELECT value FROM json_each(?))`,
    [ids, conversationId, conversationId, ids],
  );
  return new Set(rows.map(r => r.user_id));
}
