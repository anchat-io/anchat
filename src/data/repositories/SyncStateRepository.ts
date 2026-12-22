/**
 * SyncStateRepository — per-topic last_seq tracking for sync.deltas.
 *
 */

import type { Tx } from "@/infrastructure/db";

export interface ISyncStateRepository {
  getLastSeq(topic: string): Promise<number>;
  /**
   * `getLastSeq` on the WRITE connection: what has committed by now, for a
   * caller that must see a cursor a write just moved.
   */
  getLastSeqFresh(topic: string): Promise<number>;
  setLastSeq(topic: string, seq: number, tx?: Tx): Promise<void>;
  listAllTopics(): Promise<
    Array<{ topic: string; last_seq: number; last_synced_at: string | null }>
  >;
  resetTopic(topic: string, tx?: Tx): Promise<void>;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class SyncStateRepository implements ISyncStateRepository {
  constructor(private readonly db: DbHandle) {}

  async getLastSeq(topic: string): Promise<number> {
    const row = await this.db.get<{ last_seq: number }>(
      `SELECT last_seq FROM local_sync_state WHERE topic = ?`,
      [topic],
    );
    return row?.last_seq ?? 0;
  }

  async getLastSeqFresh(topic: string): Promise<number> {
    const row = await this.db.getFresh<{ last_seq: number }>(
      `SELECT last_seq FROM local_sync_state WHERE topic = ?`,
      [topic],
    );
    return row?.last_seq ?? 0;
  }

  async setLastSeq(topic: string, seq: number, tx?: Tx): Promise<void> {
    const exec = tx ? tx.execute.bind(tx) : this.db.execute.bind(this.db);
    await exec(
      `INSERT INTO local_sync_state (topic, last_seq, last_synced_at)
       VALUES (?, ?, ?)
       ON CONFLICT(topic) DO UPDATE SET
         last_seq = MAX(local_sync_state.last_seq, excluded.last_seq),
         last_synced_at = excluded.last_synced_at`,
      [topic, seq, new Date().toISOString()],
    );
  }

  async listAllTopics(): Promise<
    Array<{ topic: string; last_seq: number; last_synced_at: string | null }>
  > {
    return this.db.getAll(
      `SELECT topic, last_seq, last_synced_at FROM local_sync_state ORDER BY topic`,
    );
  }

  async resetTopic(topic: string, tx?: Tx): Promise<void> {
    const exec = tx ? tx.execute.bind(tx) : this.db.execute.bind(this.db);
    await exec(`DELETE FROM local_sync_state WHERE topic = ?`, [topic]);
  }
}
