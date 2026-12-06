/**
 * CallHistoryRepository: this device's own call history.
 *
 * The history is LOCAL to the device the call was on: no server table, no sync,
 * no outbox op and no record carries it, and a new or recovered device starts
 * empty (migration 0248). Its writers are this device's own
 * call flows (CallHistoryService, the Space join and leave, a Space's end);
 * hiding one call and deleting all are plain deletes here.
 */

import type { Tx } from "@/infrastructure/db";
import { isConversationClosed } from "./conversationWipes";
import {
  forgetCallsSeenElsewhere,
  keptSinceMs,
  ownRingWordHeld,
  SEEN_ELSEWHERE_SQL,
  seenElsewhere,
} from "./callsSeenElsewhere";

export type CallType = "AUDIO" | "VIDEO" | "SPACE";
export type CallStatus = "ACTIVE" | "COMPLETED" | "MISSED" | "DECLINED" | "FAILED";

export interface CallHistoryRow {
  call_id: string;
  conversation_id: string | null;
  call_type: CallType;
  initiator_user_id: string;
  participants: string | null;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number | null;
  status: CallStatus;
}

/**
 * `userId` is a party of the call: its initiator or one of its participants.
 * The one test for "this row is in this account's history" — the list reads
 * through it, and so does the delete, so a row the user sees
 * is a row the user may delete.
 */
export function isPartyOfCall(
  row: Pick<CallHistoryRow, "initiator_user_id" | "participants">,
  userId: string,
): boolean {
  if (row.initiator_user_id === userId) return true;
  if (!row.participants) return false;
  try {
    const ids = JSON.parse(row.participants) as unknown;
    return Array.isArray(ids) && ids.includes(userId);
  } catch {
    return false;
  }
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** Read that is guaranteed to see this process's own commits — see LocalDb.getFresh. */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class CallHistoryRepository {
  constructor(private readonly db: DbHandle) {}

  /** Through `tx` when given: a write deciding on the row must read it there. */
  async findById(callId: string, tx?: Tx): Promise<CallHistoryRow | null> {
    const sql = `SELECT * FROM call_history WHERE call_id = ?`;
    return tx ? tx.get<CallHistoryRow>(sql, [callId]) : this.db.get<CallHistoryRow>(sql, [callId]);
  }

  async listRecent(limit = 50): Promise<CallHistoryRow[]> {
    return this.db.getAll<CallHistoryRow>(
      `SELECT * FROM call_history ORDER BY started_at DESC LIMIT ?`,
      [limit],
    );
  }

  /**
   * This device's row of a call it was on. INSERT OR IGNORE: a call's end runs
   * twice on this device (the hang-up and its echo), and a Space joined again
   * keeps its first row; a writer that must tell them apart reads `findById`
   * in the same transaction first.
   *
   * `seenAt` is whether the Calls badge still counts the row: null for a call
   * that rang here (a MISSED one is counted until the tab is opened), a time
   * otherwise. Required, never defaulted: every writer states it.
   */
  async insertLocal(row: CallHistoryRow, seenAt: string | null, tx: Tx): Promise<void> {
    // Tombstone: nothing is stored for a conversation erased here.
    if (row.conversation_id && (await isConversationClosed(tx, row.conversation_id))) return;
    const nowMs = Date.now();
    let status = row.status;
    let seen = seenAt;
    if (status === "MISSED" && seenAt === null) {
      // A ring recorded missed AFTER another device of the account answered or declined it
      // (`call.ring-word`): the row is what the account did. Answered: no row, as for
      // any call answered elsewhere. Declined: the decline it was, seen.
      // MUTATION: the word ignored — a call answered on the other phone is listed here as missed.
      const word = await ownRingWordHeld(tx, row.call_id, nowMs);
      if (word === "answered") return;
      if (word === "declined") {
        status = "DECLINED";
        seen = new Date(nowMs).toISOString();
      } else if (await seenElsewhere(tx, row.call_id, nowMs)) {
        // A ring recorded missed AFTER a sibling said it saw that call (`calls.seen`): seen
        // already, so no badge here (and the writer posts no notice, `recordCallLocal`).
        // MUTATION: written unseen — a late ring re-raises the dot the sibling cleared.
        seen = new Date(nowMs).toISOString();
      }
    }
    await tx.execute(
      `INSERT OR IGNORE INTO call_history
        (call_id, conversation_id, call_type, initiator_user_id, participants,
         started_at, ended_at, duration_seconds, status, seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        row.call_id,
        row.conversation_id,
        row.call_type,
        row.initiator_user_id,
        row.participants,
        row.started_at,
        row.ended_at,
        row.duration_seconds,
        status,
        seen,
      ],
    );
    tx.emit("call_history_changed");
  }

  async updateEndedLocal(
    callId: string,
    endedAt: string,
    durationSeconds: number,
    status: CallStatus,
    tx: Tx,
  ): Promise<void> {
    const nowMs = Date.now();
    await tx.execute(
      // An ACTIVE row ending MISSED whose call a sibling already saw (`calls.seen`) ends seen.
      `UPDATE call_history
       SET ended_at = ?, duration_seconds = ?, status = ?,
           seen_at = CASE WHEN ? = 'MISSED' AND seen_at IS NULL AND ${SEEN_ELSEWHERE_SQL}
                          THEN ? ELSE seen_at END
       WHERE call_id = ?`,
      [
        endedAt,
        durationSeconds,
        status,
        status,
        callId,
        keptSinceMs(nowMs),
        new Date(nowMs).toISOString(),
        callId,
      ],
    );
    tx.emit("call_history_changed");
  }

  /** Whether this device's row of `callId` is a missed call not seen yet (a notice is owed). */
  async isUnseenMissed(callId: string, tx: Tx): Promise<boolean> {
    const row = await tx.get<{ status: string; seen_at: string | null }>(
      `SELECT status, seen_at FROM call_history WHERE call_id = ?`,
      [callId],
    );
    return row?.status === "MISSED" && row.seen_at === null;
  }

  /**
   * Take back this device's row of `callId` if it is a missed call not seen yet: another device
   * of the account answered it, and that word came after the row was written here. A row the
   * person already saw stays (it was shown). Answers whether a row went.
   */
  async deleteUnseenMissed(callId: string, tx: Tx): Promise<boolean> {
    const out = await tx.execute(
      `DELETE FROM call_history WHERE call_id = ? AND status = 'MISSED' AND seen_at IS NULL`,
      [callId],
    );
    if (out.rowsAffected > 0) tx.emit("call_history_changed");
    return out.rowsAffected > 0;
  }

  /**
   * Another device of the account answered `callId` (its `call.ring-word`), and the word came
   * after this device wrote the ring's row: an unseen MISSED row goes, and so does a DECLINED row
   * an earlier word of a third device made (`declinedBySibling`: its kept word, read before this
   * one is kept) — an answer of the account wins over a sibling's decline that came too late to
   * end the call. A row the person already saw as missed stays. Answers whether a row went.
   * MUTATION: MISSED alone — declined on one phone, answered on another, the call stays declined.
   */
  async retractAnsweredElsewhere(
    callId: string,
    declinedBySibling: boolean,
    tx: Tx,
  ): Promise<boolean> {
    const out = await tx.execute(
      `DELETE FROM call_history
       WHERE call_id = ? AND ((status = 'MISSED' AND seen_at IS NULL) OR (status = 'DECLINED' AND ?))`,
      [callId, declinedBySibling ? 1 : 0],
    );
    if (out.rowsAffected > 0) tx.emit("call_history_changed");
    return out.rowsAffected > 0;
  }

  /**
   * Keep this device's row of `callId` as the decline it was, if it is a missed call not seen
   * yet: another device of the account declined it, and that word came after the row was
   * written here. Seen, as the declining device's own act: no notice, no red dot.
   * A row the person already saw stays. Answers whether a row changed.
   */
  async declineUnseenMissed(callId: string, seenAtIso: string, tx: Tx): Promise<boolean> {
    const out = await tx.execute(
      `UPDATE call_history SET status = 'DECLINED', seen_at = ?
       WHERE call_id = ? AND status = 'MISSED' AND seen_at IS NULL`,
      [seenAtIso, callId],
    );
    if (out.rowsAffected > 0) tx.emit("call_history_changed");
    return out.rowsAffected > 0;
  }

  /**
   * Close a row this device holds open (a Space it sat in): ended at `endedAt`,
   * its length from the row's own start. Only an ACTIVE row: the first close
   * (this device's leave, or the Space's end) stands, and a Space this device
   * never sat in has no row to close.
   */
  async closeActiveLocal(
    callId: string,
    endedAt: string,
    status: Exclude<CallStatus, "ACTIVE">,
    tx: Tx,
  ): Promise<void> {
    const out = await tx.execute(
      `UPDATE call_history
       SET ended_at = ?,
           duration_seconds = MAX(0, CAST(ROUND((julianday(?) - julianday(started_at)) * 86400) AS INTEGER)),
           status = ?
       WHERE call_id = ? AND status = 'ACTIVE'`,
      [endedAt, endedAt, status, callId],
    );
    if (out.rowsAffected > 0) tx.emit("call_history_changed");
  }

  /** Remove one call from this device's history. There is no other copy. */
  async deleteLocal(callId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM call_history WHERE call_id = ?`, [callId]);
    tx.emit("call_history_changed");
  }

  /** Remove every call of `userId` from this device's history. There is no other copy. */
  async deleteAllLocal(userId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM call_history
       WHERE initiator_user_id = ?
          OR (participants IS NOT NULL AND participants LIKE ?)`,
      [userId, `%"${userId}"%`],
    );
    // Delete All Calls leaves nothing of the calls behind, the ids a sibling sent included
    // (local 0339). MUTATION: kept — a cleared history still holds which calls were missed.
    await forgetCallsSeenElsewhere(tx);
    tx.emit("call_history_changed");
  }

  // --- Missed-call badge (0017_call_history_seen) ---------------------------
  // A MISSED *incoming* call for `userId` = status MISSED, someone ELSE was the
  // initiator, and the user is in the participants set. DECLINED is excluded:
  // the user actively declined it, so it's already "seen". `seen_at` is a
  // per-device UI marker, cleared when the Calls tab is opened here.

  async countUnseenMissed(userId: string): Promise<number> {
    // getFresh, not get: this is read immediately after markMissedSeen commits,
    // and the read connection is not guaranteed to see that commit yet. Reading
    // stale here is not a slow badge, it is a badge that never clears — the mark
    // emits only when it changed a row, so nothing asks again once the reader
    // catches up. Measured on device; see LocalDb.getFresh.
    const row = await this.db.getFresh<{ n: number }>(
      `SELECT COUNT(*) AS n FROM call_history
       WHERE status = 'MISSED'
         AND initiator_user_id != ?
         AND seen_at IS NULL
         AND participants IS NOT NULL AND participants LIKE ?`,
      [userId, `%"${userId}"%`],
    );
    return row?.n ?? 0;
  }

  /** Mark every currently-unseen missed incoming call for the user as seen.
   *  Answers the ids of the rows it flipped: the caller skips the change emit when
   *  none changed, and tells the account's other devices exactly these (`calls.seen`). */
  async markMissedSeen(userId: string, seenAtIso: string, tx: Tx): Promise<string[]> {
    // Write on the passed tx (WRITE connection) so the caller can pair it with a
    // POST-COMMIT tx.emit — only then is this seen_at write guaranteed visible to
    // countUnseenMissed on the dedicated read connection (Phase-1 contract).
    const where = `status = 'MISSED'
         AND initiator_user_id != ?
         AND seen_at IS NULL
         AND participants IS NOT NULL AND participants LIKE ?`;
    const args = [userId, `%"${userId}"%`];
    const rows = await tx.getAll<{ call_id: string }>(
      `SELECT call_id FROM call_history WHERE ${where}`,
      args,
    );
    if (rows.length === 0) return [];
    await tx.execute(`UPDATE call_history SET seen_at = ? WHERE ${where}`, [seenAtIso, ...args]);
    return rows.map(r => r.call_id);
  }

  /**
   * The missed calls another device of this account saw (`calls.seen`): exactly the ids it
   * sent, where this device holds an unseen MISSED incoming row of one. Answers the ids it
   * marked (their notices are then taken down); a row already seen is left as it was, so the
   * same ids twice mark nothing.
   */
  async markMissedSeenIds(
    userId: string,
    callIds: readonly string[],
    seenAtIso: string,
    tx: Tx,
  ): Promise<string[]> {
    if (callIds.length === 0) return [];
    const where = `status = 'MISSED'
         AND initiator_user_id != ?
         AND seen_at IS NULL
         AND participants IS NOT NULL AND participants LIKE ?
         AND call_id IN (${callIds.map(() => "?").join(",")})`;
    const args = [userId, `%"${userId}"%`, ...callIds];
    const rows = await tx.getAll<{ call_id: string }>(
      `SELECT call_id FROM call_history WHERE ${where}`,
      args,
    );
    if (rows.length === 0) return [];
    await tx.execute(`UPDATE call_history SET seen_at = ? WHERE ${where}`, [seenAtIso, ...args]);
    return rows.map(r => r.call_id);
  }
}
