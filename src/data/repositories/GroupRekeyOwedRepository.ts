/**
 * Groups a device revocation still has to re-key (migrations 0062, 0063).
 * Durable intent: written with the revocation, cleared per group once the
 * chain holds a re-key link of ours that landed after the revocation did.
 */

import type { Tx } from "@/infrastructure/db";

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export interface OwedRekey {
  conversationId: string;
  /** Do not propose before the server serves our roster at this version. */
  afterRosterVersion: number;
  /** The chain position our re-key link was proposed at, or null if none yet. */
  pendingSeq: number | null;
}

export class GroupRekeyOwedRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Owe a re-key of each group. A group already owed one keeps the later
   * revocation's version and forgets any proposal: a link proposed for the
   * earlier revocation may land before this one does, and would not retire
   * the device revoked now.
   */
  async owe(
    conversationIds: readonly string[],
    reason: string,
    afterRosterVersion: number,
    nowIso: string,
    tx: Tx,
  ) {
    for (const id of conversationIds) {
      // A private group is its log: a revoked device's keys are retired by the
      // member's own `keys` entry and the admins' rekey, never by a debt drained here.
      const model = await tx.get<{ crypto_model: string | null }>(
        `SELECT crypto_model FROM conversations WHERE conversation_id = ?`,
        [id],
      );
      if (model?.crypto_model === "sender-keys") continue;
      await tx.execute(
        `INSERT INTO group_rekey_owed
           (conversation_id, reason, recorded_at, after_roster_version, pending_seq)
         VALUES (?, ?, ?, ?, NULL)
         ON CONFLICT(conversation_id) DO UPDATE SET reason = excluded.reason,
           recorded_at = excluded.recorded_at,
           after_roster_version = MAX(after_roster_version, excluded.after_roster_version),
           pending_seq = NULL`,
        [id, reason, nowIso, afterRosterVersion],
      );
    }
  }

  /**
   * The debts of the groups the SERVER holds (the v3 drain's). A private group's debt
   * (`crypto_model = 'sender-keys'`, the same fact `isPrivateGroupIn` reads) is never in
   * this list: the v3 drain asks the server for the chain, and the server holds none
   * ("not a participant"); a private group's log retires keys itself (`owe` records none).
   */
  async list(): Promise<OwedRekey[]> {
    return this.read(
      `SELECT r.conversation_id, r.after_roster_version, r.pending_seq
         FROM group_rekey_owed r
         LEFT JOIN conversations c ON c.conversation_id = r.conversation_id
        WHERE c.crypto_model IS NULL OR c.crypto_model != 'sender-keys'
        ORDER BY r.recorded_at ASC`,
    );
  }

  private async read(sql: string): Promise<OwedRekey[]> {
    const rows = await this.db.getAll<{
      conversation_id: string;
      after_roster_version: number;
      pending_seq: number | null;
    }>(sql);
    return rows.map(r => ({
      conversationId: r.conversation_id,
      afterRosterVersion: r.after_roster_version,
      pendingSeq: r.pending_seq,
    }));
  }

  /** Our re-key link for this group is in the outbox at `seq`. */
  async markProposed(conversationId: string, seq: number, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE group_rekey_owed SET pending_seq = ? WHERE conversation_id = ?`, [
      seq,
      conversationId,
    ]);
  }

  async clear(conversationId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_rekey_owed WHERE conversation_id = ?`, [conversationId]);
  }
}
