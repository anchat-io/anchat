/**
 * Which received requests this account's user has seen (migration 0167).
 *
 * One row per request key (`@/shared/requestKeys`). The set is only ever
 * REPLACED as a whole: the keys of the received requests listed at the moment
 * the Requests page was opened or the Chats row closed. A request answered or
 * withdrawn since falls out at the next replace, which is what lets a later
 * invitation to the same group be a new, unseen request.
 */

import type { Tx } from "@/infrastructure/db";
import { inviteRequestKeyPrefix } from "@/shared/requestKeys";

interface DbHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class RequestsSeenRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The account's seen keys. On the write connection: the hook reads this on the
   * emit of the write that changed it, and the read connection lags —
   * a stale answer would leave the badge drawn for a page the user just opened.
   */
  async listFresh(userId: string): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ request_key: string }>(
      `SELECT request_key FROM requests_seen WHERE user_id = ?`,
      [userId],
    );
    return rows.map(r => r.request_key);
  }

  /**
   * The keys the user closed the Chats row over (`requests_dismissed`, 0168): a
   * second fact beside "seen". The projection of the account's
   * `requests-closed` record (`recordProjections.ts` lays it; the only
   * other writer is `forgetEndedInvitationKeys`, which takes an ended invitation's keys out).
   * Fresh for the same reason.
   */
  async listDismissedFresh(userId: string): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ request_key: string }>(
      `SELECT request_key FROM requests_dismissed WHERE user_id = ?`,
      [userId],
    );
    return rows.map(r => r.request_key);
  }

  /**
   * Whether a whole listing of the account's records committed on this device
   * (`account_records_listed`, 0328). Before it the closed set (`requests-closed`)
   * is not known here: an empty one is not "nothing closed". Fresh: read on the listing's emit.
   */
  async recordsListedFresh(): Promise<boolean> {
    const [row] = await this.db.getAllFresh<{ listed: number }>(
      `SELECT EXISTS (SELECT 1 FROM account_records_listed) AS listed`,
    );
    return row?.listed === 1;
  }

  /** The account's set becomes exactly `keys`. In the caller's transaction, so a failure leaves the old set whole. */
  async replaceSet(userId: string, keys: readonly string[], seenAt: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM requests_seen WHERE user_id = ?`, [userId]);
    for (const key of new Set(keys)) {
      await tx.execute(
        `INSERT INTO requests_seen (user_id, request_key, seen_at) VALUES (?, ?, ?)`,
        [userId, key, seenAt],
      );
    }
  }
}

/**
 * An invitation to `conversationId` that is answered or has ended takes its keys out of the
 * account's seen AND dismissed sets, in the transaction that ended it: every key under
 * `inviteRequestKeyPrefix`, whichever invitation it named. Called by every writer of a
 * participant row that can end one — the private group's projection (accept, decline, cancel,
 * removal, leave, delete all arrive as a head) and the public group's repository writers (the
 * tap's accept and decline, the server's word on the row). Ended means: `userId` holds no live
 * pending row in the group (none, left, or no longer PENDING), or the group is deleted; while
 * it does, nothing is taken, so a write that leaves the invitation standing (a cursor, an accept
 * still on its way) keeps what the user saw. The sets belong to the account (`user_id`): a row of another member names
 * keys nobody holds, and the statement deletes nothing.
 *
 * MUTATION: not called on an accept or a decline — the group's keys stay in both sets.
 */
export async function forgetEndedInvitationKeys(
  tx: Tx,
  conversationId: string,
  userId: string,
): Promise<void> {
  const prefix = inviteRequestKeyPrefix(conversationId);
  // Binds: the account, the prefix twice, then the live-pending test's (conversation, user).
  // The test is written out in each statement (not shared through a template): the SQL lint
  // reads every statement from the code as written. A deleted group ends
  // every invitation to it, whatever its row still says.
  const args = [userId, prefix, prefix, conversationId, userId];
  await tx.execute(
    `DELETE FROM requests_seen
      WHERE user_id = ? AND substr(request_key, 1, length(?)) = ?
        AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                           JOIN conversations c ON c.conversation_id = p.conversation_id
                          WHERE p.conversation_id = ? AND p.user_id = ?
                            AND p.acceptance_status = 'PENDING' AND p.left_at IS NULL
                            AND c.deleted_at IS NULL)`,
    args,
  );
  await tx.execute(
    `DELETE FROM requests_dismissed
      WHERE user_id = ? AND substr(request_key, 1, length(?)) = ?
        AND NOT EXISTS (SELECT 1 FROM conversation_participants p
                           JOIN conversations c ON c.conversation_id = p.conversation_id
                          WHERE p.conversation_id = ? AND p.user_id = ?
                            AND p.acceptance_status = 'PENDING' AND p.left_at IS NULL
                            AND c.deleted_at IS NULL)`,
    args,
  );
}
