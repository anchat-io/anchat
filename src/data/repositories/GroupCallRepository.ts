/**
 * This device's own record of the group calls it was in or was rung for
 * (call history is LOCAL to the device the call was
 * on, migration 0250, `group_calls` / `group_call_parties`).
 *
 * Nothing syncs a group call any more: the server's call names nobody and is
 * deleted ten minutes after it ends. So the device writes what it saw — from the
 * roster it holds (whose each seat is) and the states the seat ops answer (where
 * each seat stands) — in version order: a view older than the row changes
 * nothing. The times are this device's clock at the moment it first saw a
 * change (a party first seen joined, first seen gone).
 *
 * Writers: `MeshCalls` alone (its rings, its joins, its heartbeats, its end).
 */

import type { LocalDb, Tx } from "@/infrastructure/db";
import type { EndReason, LeftReason, SeatPhase } from "@/calling/mesh/groupCallWire";
import { forgetCallsSeenElsewhere, keptSinceMs, SEEN_ELSEWHERE_SQL } from "./callsSeenElsewhere";

type DbHandle = Pick<LocalDb, "getAll" | "getFresh">;

/**
 * A group call this account missed, not surfaced on this device yet: its own
 * row ended MISSED and it never joined. Args: the account.
 */
const UNSEEN_MISSED_SQL = `user_id = ? AND left_reason = 'MISSED' AND ever_joined = 0
         AND missed_seen_at IS NULL`;

/** One party of a call as this device sees it now. */
export interface LocalPartyView {
  userId: string;
  seatId: string;
  /** Who rang this party into the call, when this device knows (its own ring's adder). */
  addedBy: string | null;
  state: SeatPhase;
  leftReason: LeftReason | null;
}

/** A group call as this device sees it now: what one write records. */
export interface LocalCallView {
  callId: string;
  media: "AUDIO" | "VIDEO";
  /** The DM the history entry hangs on: the 1:1 call's (an origin party), the adder's (an invitee). */
  conversationId: string | null;
  /** When this device's part began (ISO): the 1:1 call's start for an origin party, the ring's for an invitee. */
  startedAt: string;
  /** The server's version this view was read at (0: a ring, before any state). */
  version: number;
  ended: boolean;
  endReason: EndReason | null;
  parties: LocalPartyView[];
}

/** One group call in this account's history: the call and this account's own row. */
export interface GroupCallHistoryEntry {
  call_id: string;
  media: "AUDIO" | "VIDEO";
  conversation_id: string | null;
  started_at: string;
  ended_at: string | null;
  added_by: string | null;
  joined_at: string | null;
  ever_joined: number;
  left_at: string | null;
  left_reason: string | null;
}

/** Another party of a call in the history: who, and whether they were ever in it. */
export interface GroupCallPartyRow {
  call_id: string;
  user_id: string;
  ever_joined: number;
}

export class GroupCallRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Record `view` as seen at `nowIso`; nothing when the row already holds a newer
   * version. A party first seen joined gets its `joined_at`, first seen gone its
   * `left_at`; one seen in the call once stays someone who was in it.
   */
  async applyView(
    view: LocalCallView,
    nowIso: string,
    tx: Tx,
    /** This account: its own row alone is judged against `calls_seen_elsewhere`. */
    selfUserId?: string,
  ): Promise<void> {
    const held = await tx.get<{ version: number }>(
      `SELECT version FROM group_calls WHERE call_id = ?`,
      [view.callId],
    );
    if (held && held.version > view.version) return;
    await tx.execute(
      `INSERT INTO group_calls (call_id, media, conversation_id, started_at, ended_at, end_reason, version)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(call_id) DO UPDATE SET
         conversation_id = COALESCE(group_calls.conversation_id, excluded.conversation_id),
         ended_at = COALESCE(group_calls.ended_at, excluded.ended_at),
         end_reason = COALESCE(excluded.end_reason, group_calls.end_reason),
         version = MAX(group_calls.version, excluded.version)`,
      [
        view.callId,
        view.media,
        view.conversationId,
        view.startedAt,
        view.ended ? nowIso : null,
        view.endReason,
        view.version,
      ],
    );
    for (const p of view.parties) {
      // This account rung again on a NEW seat: a new ring, which no sibling has seen. The
      // ids a sibling sent named the call's earlier ring, so they go (local 0339).
      // MUTATION: kept — the new seat's miss is born seen, and its dot never shows.
      if (p.userId === selfUserId) await this.forgetSeenElsewhereOnNewSeat(view.callId, p, tx);
      await this.applyParty(view.callId, p, nowIso, tx);
    }
    if (selfUserId) await this.seenElsewhereIfMissed(view.callId, selfUserId, nowIso, tx);
    // The history and the Calls tab's missed badge read these rows.
    tx.emit("call_history_changed");
  }

  private async applyParty(
    callId: string,
    p: LocalPartyView,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    const joinedAt = p.state === "joined" ? nowIso : null;
    const leftAt = p.state === "gone" ? nowIso : null;
    await tx.execute(
      `INSERT INTO group_call_parties
         (call_id, user_id, seat_id, added_by, joined_at, ever_joined, left_at, left_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(call_id, user_id) DO UPDATE SET
         -- A person added again sits on a new seat: a new part, not yet left.
         left_at = CASE WHEN group_call_parties.seat_id <> excluded.seat_id THEN excluded.left_at
                        ELSE COALESCE(group_call_parties.left_at, excluded.left_at) END,
         left_reason = CASE WHEN group_call_parties.seat_id <> excluded.seat_id THEN excluded.left_reason
                            ELSE COALESCE(group_call_parties.left_reason, excluded.left_reason) END,
         missed_seen_at = CASE WHEN group_call_parties.seat_id <> excluded.seat_id THEN NULL
                               ELSE group_call_parties.missed_seen_at END,
         seat_id = excluded.seat_id,
         added_by = COALESCE(group_call_parties.added_by, excluded.added_by),
         joined_at = COALESCE(group_call_parties.joined_at, excluded.joined_at),
         ever_joined = MAX(group_call_parties.ever_joined, excluded.ever_joined)`,
      [
        callId,
        p.userId,
        p.seatId,
        p.addedBy,
        joinedAt,
        joinedAt === null ? 0 : 1,
        leftAt,
        p.leftReason,
      ],
    );
  }

  /**
   * This account's own part ended here, as this device saw it: a ring declined
   * or missed, a part left. Only a part not ended already.
   */
  async endOwnPart(
    callId: string,
    userId: string,
    reason: LeftReason,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE group_call_parties SET left_at = ?, left_reason = ?
        WHERE call_id = ? AND user_id = ? AND left_at IS NULL`,
      [nowIso, reason, callId, userId],
    );
    await this.seenElsewhereIfMissed(callId, userId, nowIso, tx);
    tx.emit("call_history_changed");
  }

  /**
   * A party row of `callId` that just became MISSED, when a sibling already said it saw that
   * call (`calls.seen`, local 0339): written seen, so a late ring raises no badge here.
   * MUTATION: left unseen — the dot the sibling cleared comes back with a late ring.
   */
  private async seenElsewhereIfMissed(
    callId: string,
    userId: string,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      // This account's own row only (MUTATION: no user_id — every party's row is stamped).
      `UPDATE group_call_parties SET missed_seen_at = ?
        WHERE call_id = ? AND user_id = ? AND left_reason = 'MISSED' AND missed_seen_at IS NULL
          AND ${SEEN_ELSEWHERE_SQL}`,
      [nowIso, callId, userId, callId, keptSinceMs(Date.parse(nowIso))],
    );
  }

  /** This account's row of `callId` moves to a new seat: the kept sibling ids of it go. */
  private async forgetSeenElsewhereOnNewSeat(
    callId: string,
    p: LocalPartyView,
    tx: Tx,
  ): Promise<void> {
    const held = await tx.get<{ seat_id: string }>(
      `SELECT seat_id FROM group_call_parties WHERE call_id = ? AND user_id = ?`,
      [callId, p.userId],
    );
    if (!held || held.seat_id === p.seatId) return;
    await forgetCallsSeenElsewhere(tx, [callId]);
  }

  /** The group calls this account missed that this device has not surfaced yet (the Calls tab badge). */
  async countUnseenMissed(userId: string): Promise<number> {
    // getFresh, as call_history's count: read right after markMissedSeen
    // commits, which the read connection may not see yet.
    const row = await this.db.getFresh<{ n: number }>(
      `SELECT COUNT(*) AS n FROM group_call_parties WHERE ${UNSEEN_MISSED_SQL}`,
      [userId],
    );
    return row?.n ?? 0;
  }

  /**
   * Mark them surfaced on this device (the Calls list was opened). Answers the ids of the
   * calls it flipped (the account's other devices are told exactly these, `calls.seen`).
   */
  async markMissedSeen(userId: string, seenAtIso: string, tx: Tx): Promise<string[]> {
    const rows = await tx.getAll<{ call_id: string }>(
      `SELECT call_id FROM group_call_parties WHERE ${UNSEEN_MISSED_SQL}`,
      [userId],
    );
    if (rows.length === 0) return [];
    await tx.execute(
      `UPDATE group_call_parties SET missed_seen_at = ? WHERE ${UNSEEN_MISSED_SQL}`,
      [seenAtIso, userId],
    );
    return rows.map(r => r.call_id);
  }

  /**
   * The group calls another device of this account saw (`calls.seen`): exactly the ids it
   * sent, where this account's own party row is an unseen miss. Answers the ids it marked.
   */
  async markMissedSeenIds(
    userId: string,
    callIds: readonly string[],
    seenAtIso: string,
    tx: Tx,
  ): Promise<string[]> {
    if (callIds.length === 0) return [];
    const where = `${UNSEEN_MISSED_SQL} AND call_id IN (${callIds.map(() => "?").join(",")})`;
    const rows = await tx.getAll<{ call_id: string }>(
      `SELECT call_id FROM group_call_parties WHERE ${where}`,
      [userId, ...callIds],
    );
    if (rows.length === 0) return [];
    await tx.execute(`UPDATE group_call_parties SET missed_seen_at = ? WHERE ${where}`, [
      seenAtIso,
      userId,
      ...callIds,
    ]);
    return rows.map(r => r.call_id);
  }

  /** This account's group calls, newest first. */
  async listForUser(userId: string, limit: number): Promise<GroupCallHistoryEntry[]> {
    return this.db.getAll<GroupCallHistoryEntry>(
      `SELECT g.call_id, g.media, g.conversation_id, g.started_at, g.ended_at,
              p.added_by, p.joined_at, p.ever_joined, p.left_at, p.left_reason
         FROM group_calls g
         JOIN group_call_parties p ON p.call_id = g.call_id AND p.user_id = ?
        ORDER BY g.started_at DESC
        LIMIT ?`,
      [userId, limit],
    );
  }

  /** Remove one group call from this device's history. There is no other copy. */
  async deleteLocal(callId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM group_call_parties WHERE call_id = ?`, [callId]);
    await tx.execute(`DELETE FROM group_calls WHERE call_id = ?`, [callId]);
    tx.emit("call_history_changed");
  }

  /** Remove every group call `userId` was a party of from this device's history. */
  async deleteAllLocal(userId: string, tx: Tx): Promise<void> {
    const ids = `SELECT call_id FROM group_call_parties WHERE user_id = ?`;
    await tx.execute(`DELETE FROM group_calls WHERE call_id IN (${ids})`, [userId]);
    await tx.execute(
      `DELETE FROM group_call_parties WHERE call_id NOT IN (SELECT call_id FROM group_calls)`,
    );
    tx.emit("call_history_changed");
  }

  /** Whether `userId` has a row in the group call `callId`: its history holds the call. */
  async holdsParty(callId: string, userId: string, tx: Tx): Promise<boolean> {
    const row = await tx.get<{ one: number }>(
      `SELECT 1 AS one FROM group_call_parties WHERE call_id = ? AND user_id = ? LIMIT 1`,
      [callId, userId],
    );
    return row !== null;
  }

  /** Every party of `callIds`, for the names an entry shows. */
  async partiesOf(callIds: readonly string[]): Promise<GroupCallPartyRow[]> {
    if (callIds.length === 0) return [];
    return this.db.getAll<GroupCallPartyRow>(
      `SELECT call_id, user_id, ever_joined FROM group_call_parties
        WHERE call_id IN (${callIds.map(() => "?").join(",")})`,
      [...callIds],
    );
  }
}
