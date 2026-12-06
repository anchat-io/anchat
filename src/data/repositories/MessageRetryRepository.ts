/**
 * The retry's own lifecycle, and what must have run before one is asked for
 * (migration 0119).
 *
 * `message_retries` — one row per version this device asked for. Never the
 * open state: a row that heals by itself still reopens, whatever was asked.
 *
 * `retry_barrier` — when each thing that could open a message by itself last
 * finished. A version is asked for only once everything that could still open
 * it has run AFTER it was first recorded shut: asking sooner would race a key,
 * a session or a roster already on its way.
 */

import type { Tx } from "@/infrastructure/db";
import type { RetryClass, RetryItem } from "@/data/crypto/v2/retryRequest";

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** The write connection: for a read that must see what was just committed. */
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
}

/**
 * - `roster-checked` (a user, this account included): its roster chain was
 *   fetched and judged, whatever the answer.
 * - `reopened` (a sender): the direct reopen pass for that sender ran.
 * - `keys-pulled` (a conversation): its sender-key pull and the reopen after it.
 * - `synced` / `mailbox-drained` (`SELF`): every subscribed topic caught up; the
 *   owed queue drained to its end.
 */
export type BarrierFact =
  "roster-checked" | "reopened" | "keys-pulled" | "synced" | "mailbox-drained";

/** The subject of the facts about this device itself. */
export const SELF = "self";

export class RetryBarrierRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * `tx`: written in the caller's transaction, when the fact is only true if
   * what that transaction commits lands (an archive pull's last share).
   */
  async note(subject: string, fact: BarrierFact, atIso: string, tx?: Tx): Promise<void> {
    await (tx ?? this.db).execute(
      `INSERT INTO retry_barrier (subject, fact, at) VALUES (?, ?, ?)
       ON CONFLICT(subject, fact) DO UPDATE SET at = excluded.at
       WHERE excluded.at > retry_barrier.at`,
      [subject, fact, atIso],
    );
  }

  /** Every fact about these subjects, as `subject|fact` → when. */
  async factsFor(subjects: readonly string[]): Promise<Map<string, string>> {
    if (subjects.length === 0) return new Map();
    const rows = await this.db.getAll<{ subject: string; fact: string; at: string }>(
      `SELECT subject, fact, at FROM retry_barrier
        WHERE subject IN (${subjects.map(() => "?").join(", ")})`,
      [...subjects],
    );
    return new Map(rows.map(r => [`${r.subject}|${r.fact}`, r.at]));
  }
}

/** A version shut on this device that a retry may be asked for. */
export interface RetryCandidate {
  message_id: string;
  version_id: string;
  conversation_id: string;
  sender_id: string;
  reason: string | null;
  detail: string | null;
  first_recorded_at: string;
  /**
   * Asked before, and held until the user acts in this conversation
   * (`presence`): asked again only on that action. Null for a version never
   * asked, or one whose hold has passed.
   */
  held: "presence" | null;
}

/**
 * Why a request refused whole is held, and asked again: `backlog` (the
 * device had as much waiting as it may) and `attempts` (it never reached the
 * server) pass with time; `presence` (presence not shared, or a block) only
 * with the user's action in that conversation.
 */
export type RetryHold = "backlog" | "attempts" | "presence";

/** How long a `backlog` or `attempts` hold lasts. */
export const RETRY_HOLD_MS = 60 * 60 * 1000;

/**
 * Past this, an accepted request can no longer be answered: the server keeps
 * a request the 72 hours a sender's device may act on it (prune-message-
 * retries). The row says so — `unanswered` — rather than "asked" forever. An
 * answer made in time and taken later still lands.
 */
export const RETRY_UNANSWERED_AFTER_MS = 72 * 60 * 60 * 1000;

/** A retry still open to an answer: asked, accepted, or past its time unanswered. */
const ANSWERABLE = `(state IN ('asked', 'accepted') OR (state = 'declined' AND outcome = 'unanswered'))`;

const NOT_ASKED = `NOT EXISTS (SELECT 1 FROM message_retries r
                    WHERE r.message_id = c.message_id AND r.version_id = c.version_id
                      AND NOT (r.state = 'held'
                               AND (r.outcome = 'presence'
                                    OR (r.outcome IN ('backlog', 'attempts') AND r.settled_at < ?))))`;

export class MessageRetryRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Each version still shut here, never asked for (or held, and its hold
   * passed — or lifted only by the user, said in `held`), first recorded shut
   * since `sinceIso`, outside an archive (whose readers ask for keys, not
   * messages).
   *
   * Two sources: the current version of a row that never opened, and a newer
   * version of a row that did, which its sender never sealed to this device
   * (`message_pending_versions`).
   */
  async candidates(sinceIso: string, holdPassedBeforeIso: string): Promise<RetryCandidate[]> {
    return this.db.getAll<RetryCandidate>(
      `WITH c AS (
         SELECT s.message_id, s.version_id, m.conversation_id, m.sender_id, s.reason, s.detail,
                s.first_recorded_at
           FROM message_open_state s
           JOIN messages m ON m.message_id = s.message_id AND m.version_id = s.version_id
          WHERE s.version_id IS NOT NULL AND m.deleted_at IS NULL
         UNION ALL
         SELECT p.message_id, p.version_id, m.conversation_id, m.sender_id, p.reason, NULL,
                p.first_recorded_at
           FROM message_pending_versions p
           JOIN messages m ON m.message_id = p.message_id
          WHERE m.deleted_at IS NULL AND m.version_id != p.version_id
            AND p.seq > COALESCE(m.server_seq, -1)
       )
       SELECT c.*,
              (SELECT r.outcome FROM message_retries r
                WHERE r.message_id = c.message_id AND r.version_id = c.version_id
                  AND r.state = 'held' AND r.outcome = 'presence') AS held
         FROM c
         JOIN conversations cv ON cv.conversation_id = c.conversation_id
        WHERE c.first_recorded_at >= ?
          AND cv.crypto_model != 'archive'
          AND ${NOT_ASKED}
        ORDER BY c.first_recorded_at, c.message_id`,
      [sinceIso, holdPassedBeforeIso],
    );
  }

  /**
   * Of these items, the ones not asked for since the candidates were read —
   * asked inside the transaction that queues them: the candidates come from
   * the read connection, which can lag a commit of the evaluation before.
   */
  async notAskedIn(
    items: readonly RetryItem[],
    holdPassedBeforeIso: string,
    tx: Tx,
  ): Promise<RetryItem[]> {
    const out: RetryItem[] = [];
    for (const it of items) {
      const asked = await tx.get<{ c: number }>(
        `SELECT 1 AS c FROM (SELECT ? AS message_id, ? AS version_id) c WHERE NOT ${NOT_ASKED}`,
        [it.message_id, it.version_id, holdPassedBeforeIso],
      );
      if (!asked) out.push(it);
    }
    return out;
  }

  /**
   * Written in the transaction that queues the request naming them. A held
   * row is asked again under the new request; any other row stands.
   */
  async markAsked(
    v: {
      items: readonly RetryItem[];
      conversationId: string;
      senderUserId: string;
      retryClass: RetryClass;
      requestId: string;
    },
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    for (const it of v.items) {
      await tx.execute(
        `INSERT INTO message_retries
           (message_id, version_id, conversation_id, sender_user_id, class, request_id, asked_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?)
         ON CONFLICT(message_id, version_id) DO UPDATE SET
           request_id = excluded.request_id, class = excluded.class, asked_at = excluded.asked_at,
           state = 'asked', outcome = NULL, settled_at = NULL
         WHERE message_retries.state = 'held'`,
        [
          it.message_id,
          it.version_id,
          v.conversationId,
          v.senderUserId,
          v.retryClass,
          v.requestId,
          nowIso,
          it.message_id,
        ],
      );
    }
    // The rows now say "asked": a full read of the window draws it.
    if (v.items.length > 0) tx.emit(`messages_changed:${v.conversationId}`);
  }

  /** The state of this device's retry for a version, or null when it never asked. */
  async retryState(messageId: string, versionId: string, tx: Tx): Promise<string | null> {
    const row = await tx.get<{ state: string }>(
      `SELECT state FROM message_retries WHERE message_id = ? AND version_id = ?`,
      [messageId, versionId],
    );
    return row?.state ?? null;
  }

  /** Is this version recorded shut on this device (its current version, never opened)? */
  async isShut(messageId: string, versionId: string, tx: Tx): Promise<boolean> {
    return (
      (await tx.get<{ c: number }>(
        `SELECT 1 AS c FROM message_open_state WHERE message_id = ? AND version_id = ?`,
        [messageId, versionId],
      )) !== null
    );
  }

  /** What was asked for arrived and opened. */
  async markAnswered(messageId: string, versionId: string, nowIso: string, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE message_retries SET state = 'answered', outcome = 'answered', settled_at = ?
        WHERE message_id = ? AND version_id = ? AND ${ANSWERABLE}`,
      [nowIso, messageId, versionId],
    );
  }

  /**
   * Accepted requests asked before `askedBeforeIso` that no answer reached:
   * no sender's device can answer them any more (`RETRY_UNANSWERED_AFTER_MS`).
   */
  async expireUnanswered(askedBeforeIso: string, nowIso: string, tx: Tx): Promise<number> {
    const rows = await tx.getAll<{ conversation_id: string }>(
      `SELECT DISTINCT conversation_id FROM message_retries
        WHERE state = 'accepted' AND asked_at < ?`,
      [askedBeforeIso],
    );
    if (rows.length === 0) return 0;
    const res = await tx.execute(
      `UPDATE message_retries SET state = 'declined', outcome = 'unanswered', settled_at = ?
        WHERE state = 'accepted' AND asked_at < ?`,
      [nowIso, askedBeforeIso],
    );
    for (const r of rows) tx.emit(`messages_changed:${r.conversation_id}`);
    return res.rowsAffected;
  }

  /**
   * When something changes by time alone, after `nowIso`: the earliest hold
   * still to pass, and the earliest accepted request still to fall
   * unanswered. Null when neither. A hold already passed is not one: it is a
   * candidate now, or never again (the row opened, presence is not shared,
   * the window closed) — counting it would bring the evaluator back at once,
   * for ever.
   */
  async nextDeadlineMs(nowIso: string): Promise<number | null> {
    const nowMs = Date.parse(nowIso);
    // Fresh: read right after the evaluation's own commit.
    const [row] = await this.db.getAllFresh<{ held: string | null; accepted: string | null }>(
      `SELECT (SELECT MIN(settled_at) FROM message_retries
                WHERE state = 'held' AND outcome IN ('backlog', 'attempts')
                  AND settled_at > ?) AS held,
              (SELECT MIN(asked_at) FROM message_retries
                WHERE state = 'accepted' AND asked_at > ?) AS accepted`,
      [
        new Date(nowMs - RETRY_HOLD_MS).toISOString(),
        new Date(nowMs - RETRY_UNANSWERED_AFTER_MS).toISOString(),
      ],
    );
    const at = [
      row?.held ? Date.parse(row.held) + RETRY_HOLD_MS : null,
      row?.accepted ? Date.parse(row.accepted) + RETRY_UNANSWERED_AFTER_MS : null,
    ].filter((t): t is number => t !== null && Number.isFinite(t));
    return at.length > 0 ? Math.min(...at) : null;
  }

  /** The sender's device said it will not send it again, in one of its two words. */
  async markDeclinedBySender(
    messageId: string,
    versionId: string,
    word: string,
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE message_retries SET state = 'declined', outcome = ?, settled_at = ?
        WHERE message_id = ? AND version_id = ? AND ${ANSWERABLE}`,
      [`sender:${word}`, nowIso, messageId, versionId],
    );
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM message_retries WHERE message_id = ? AND version_id = ?`,
      [messageId, versionId],
    );
    if (row) tx.emit(`messages_changed:${row.conversation_id}`, { messageId });
  }

  /**
   * An answer or a decline closed something this device was waiting for: what
   * a full backlog held may be asked for again now.
   */
  async releaseBacklog(): Promise<number> {
    const res = await this.db.execute(
      `DELETE FROM message_retries WHERE state = 'held' AND outcome = 'backlog'`,
    );
    return res.rowsAffected;
  }

  /** A request refused whole, for a reason that passes: its rows wait it out. */
  async hold(requestId: string, outcome: RetryHold, nowIso: string, tx: Tx): Promise<number> {
    const res = await tx.execute(
      `UPDATE message_retries SET state = 'held', outcome = ?, settled_at = ?
        WHERE request_id = ? AND state = 'asked'`,
      [outcome, nowIso, requestId],
    );
    await emitForRequest(requestId, tx);
    return res.rowsAffected;
  }

  /** A request refused whole, for good: its rows are never asked for again. */
  async refuse(requestId: string, outcome: string, nowIso: string, tx: Tx): Promise<number> {
    const res = await tx.execute(
      `UPDATE message_retries SET state = 'refused', outcome = ?, settled_at = ?
        WHERE request_id = ? AND state = 'asked'`,
      [outcome, nowIso, requestId],
    );
    await emitForRequest(requestId, tx);
    return res.rowsAffected;
  }

  /**
   * Record a newer version of a row this device holds opened, that its sender
   * did not seal to this device. The newest delivery wins.
   */
  async notePendingVersion(
    v: { messageId: string; versionId: string; reason: string; seq: number; editedAt: string },
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO message_pending_versions
         (message_id, version_id, reason, seq, edited_at, first_recorded_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?)
       ON CONFLICT(message_id) DO UPDATE SET
         version_id = excluded.version_id, reason = excluded.reason, seq = excluded.seq,
         edited_at = excluded.edited_at, first_recorded_at = excluded.first_recorded_at
       WHERE excluded.seq > message_pending_versions.seq`,
      [v.messageId, v.versionId, v.reason, v.seq, v.editedAt, nowIso, v.messageId],
    );
  }

  /**
   * The newer version recorded for a row, if it is still ahead of what the row
   * holds (`notePendingVersion`). One the row has moved past is moot: landing
   * it would move the row back to older text.
   */
  async pendingVersion(
    messageId: string,
    tx: Tx,
  ): Promise<{ version_id: string; seq: number; edited_at: string } | null> {
    return tx.get(
      `SELECT p.version_id, p.seq, p.edited_at
         FROM message_pending_versions p
         JOIN messages m ON m.message_id = p.message_id
        WHERE p.message_id = ? AND m.version_id != p.version_id
          AND p.seq > COALESCE(m.server_seq, -1)`,
      [messageId],
    );
  }
}

/** What a retry's rows say changed: each conversation's window reads them again. */
async function emitForRequest(requestId: string, tx: Tx): Promise<void> {
  const rows = await tx.getAll<{ conversation_id: string }>(
    `SELECT DISTINCT conversation_id FROM message_retries WHERE request_id = ?`,
    [requestId],
  );
  for (const r of rows) tx.emit(`messages_changed:${r.conversation_id}`);
}

/** How often a device may start a new session with one device, to repair one. */
const SESSION_RESET_MIN_INTERVAL_MS = 60 * 1000;
const SESSION_RESETS_PER_DAY = 3;

/**
 * What this device answered as a SENDER: one answer per (message,
 * version, requesting device), the sessions it repaired, and when it first
 * held each roster version an answer is judged against.
 */
export class RetryAnswerRepository {
  constructor(private readonly db: DbHandle) {}

  async answered(
    messageId: string,
    versionId: string,
    requesterDeviceId: string,
    tx: Tx,
  ): Promise<boolean> {
    return (
      (await tx.get<{ c: number }>(
        `SELECT 1 AS c FROM retry_answers
          WHERE message_id = ? AND version_id = ? AND requester_device_id = ?`,
        [messageId, versionId, requesterDeviceId],
      )) !== null
    );
  }

  /** Written in the transaction that queues the answer and commits its session. */
  async record(
    v: {
      messageId: string;
      versionId: string;
      requesterDeviceId: string;
      requesterUserId: string;
      requestId: string;
      kind: "resend" | "decline";
    },
    nowIso: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO retry_answers
         (message_id, version_id, requester_device_id, requester_user_id, request_id, kind, answered_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM messages WHERE message_id = ?)
          AND NOT EXISTS (SELECT 1 FROM purged_users WHERE user_id = ?)
       ON CONFLICT(message_id, version_id, requester_device_id) DO NOTHING`,
      [
        v.messageId,
        v.versionId,
        v.requesterDeviceId,
        v.requesterUserId,
        v.requestId,
        v.kind,
        nowIso,
        v.messageId,
        v.requesterUserId,
      ],
    );
  }

  /** An answer whose queued row failed for good was never given: it may be given again. */
  async forget(
    items: ReadonlyArray<{ message_id: string; version_id: string; requester_device_id: string }>,
  ): Promise<number> {
    let n = 0;
    for (const it of items) {
      const res = await this.db.execute(
        `DELETE FROM retry_answers WHERE message_id = ? AND version_id = ? AND requester_device_id = ?`,
        [it.message_id, it.version_id, it.requester_device_id],
      );
      n += res.rowsAffected;
    }
    return n;
  }

  /** May this device start a new session with that device now (once a minute, three a day)? */
  async mayResetSession(
    requesterUserId: string,
    requesterDeviceId: string,
    nowMs: number,
    tx: Tx,
  ): Promise<boolean> {
    const row = await tx.get<{ recent: number; today: number }>(
      `SELECT
         (SELECT COUNT(*) FROM session_reset_log
           WHERE requester_user_id = ? AND requester_device_id = ? AND at > ?) AS recent,
         (SELECT COUNT(*) FROM session_reset_log
           WHERE requester_user_id = ? AND requester_device_id = ? AND at > ?) AS today`,
      [
        requesterUserId,
        requesterDeviceId,
        new Date(nowMs - SESSION_RESET_MIN_INTERVAL_MS).toISOString(),
        requesterUserId,
        requesterDeviceId,
        new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
      ],
    );
    if (!row) throw new Error("session_reset_log: the bounds read returned no row");
    return row.recent === 0 && row.today < SESSION_RESETS_PER_DAY;
  }

  async recordReset(requesterUserId: string, requesterDeviceId: string, nowIso: string, tx: Tx) {
    // Nothing is logged for an account on the vanish tombstone.
    await tx.execute(
      `INSERT INTO session_reset_log (requester_user_id, requester_device_id, at)
       SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM purged_users WHERE user_id = ?)`,
      [requesterUserId, requesterDeviceId, nowIso, requesterUserId],
    );
  }

  /** The roster version of that account this device held at `atIso`, or null if none yet. */
  async heldVersionAt(userId: string, atIso: string): Promise<number | null> {
    const rows = await this.db.getAll<{ v: number | null }>(
      `SELECT MAX(roster_version) AS v FROM roster_held_versions WHERE user_id = ? AND held_from <= ?`,
      [userId, atIso],
    );
    return rows[0]?.v ?? null;
  }
}
