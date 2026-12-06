/**
 * Lost roster changes whose rebuild met the lock (migration 0322).
 *
 * A roster op the server refused because another link took its position is rebuilt on the head
 * that won, signed as the account (`rebuildLostRosterChange`); the account identity's secret
 * opens only unlocked. The wait is this row, so it outlives the process: written when the
 * rebuild meets the lock, run at the first unlock after the open, and taken by the run that
 * rebuilds (`take` answers whether it was still there, so two runs at once rebuild once).
 */

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export interface OwedRosterRebuild {
  /** The refused roster row the lost change is read back from. */
  outboxId: string;
  op: string;
}

export class RosterRebuildOwedRepository {
  constructor(private readonly db: DbHandle) {}

  /** Owe the rebuild of this lost change. Owed again, it keeps the first time. */
  async owe(outboxId: string, op: string, nowIso: string): Promise<void> {
    await this.db.execute(
      `INSERT INTO roster_rebuild_owed (outbox_id, op, owed_at) VALUES (?, ?, ?)
       ON CONFLICT(outbox_id) DO NOTHING`,
      [outboxId, op, nowIso],
    );
  }

  /**
   * Every owed rebuild, oldest first. Read through the write connection: the unlock runs it
   * right after a locked rebuild may have written one.
   */
  async list(): Promise<OwedRosterRebuild[]> {
    const rows = await this.db.getAllFresh<{ outbox_id: string; op: string }>(
      `SELECT outbox_id, op FROM roster_rebuild_owed ORDER BY owed_at, outbox_id`,
    );
    return rows.map(r => ({ outboxId: r.outbox_id, op: r.op }));
  }

  /** The rebuild is taken by the run that does it. True: it was still owed. */
  async take(outboxId: string): Promise<boolean> {
    const { rowsAffected } = await this.db.execute(
      `DELETE FROM roster_rebuild_owed WHERE outbox_id = ?`,
      [outboxId],
    );
    return rowsAffected > 0;
  }
}
