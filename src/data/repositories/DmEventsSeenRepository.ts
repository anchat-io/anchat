/**
 * The DM events this device has applied, by their own id (local
 * migration 0207).
 *
 * A deposit can arrive twice: sealed again past its window under a new deposit
 * id, or delivered again after an acknowledgement that never landed. Content is
 * idempotent on its message and version, receipts, reactions, pins and
 * hand-overs are monotonic or set-valued; a request, an accept, a close or a
 * retry is not, and applying one twice is a second act. So every event's id is
 * recorded in the transaction that applied it, and an id already here is a
 * replay. Kept past the deposit retention (31 days), then pruned: nothing older
 * can come again.
 */

import type { Tx } from "@/infrastructure/db";

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
}

export class DmEventsSeenRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Record `eventId` as applied, in the applying transaction. False: it was
   * already — the event is a replay and nothing of it is applied.
   */
  async markSeen(tx: Tx, eventId: string, nowMs: number): Promise<boolean> {
    const res = await tx.execute(
      `INSERT INTO dm_events_seen (event_id, seen_ms) VALUES (?, ?) ON CONFLICT(event_id) DO NOTHING`,
      [eventId, nowMs],
    );
    return res.rowsAffected === 1;
  }

  /**
   * Take an event's mark back, in the transaction that parked it. An event that waits
   * for the state it names was marked before its applier ran and has applied nothing:
   * left marked, its next run would be read as a replay and dropped.
   */
  async forget(tx: Tx, eventId: string): Promise<void> {
    await tx.execute(`DELETE FROM dm_events_seen WHERE event_id = ?`, [eventId]);
  }

  async prune(olderThanMs: number): Promise<number> {
    const res = await this.db.execute(`DELETE FROM dm_events_seen WHERE seen_ms < ?`, [
      olderThanMs,
    ]);
    return res.rowsAffected;
  }
}
