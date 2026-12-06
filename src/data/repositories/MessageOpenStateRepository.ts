/**
 * Why a stored message is not open — or will never be (migration 0060).
 *
 * Written where the judgement is made, read where the row is drawn, and gone
 * in the transaction that finally opens it. See the migration for the states
 * and for why the screen must not infer them from the bytes.
 */

import type { Tx } from "@/infrastructure/db";

export type MessageOpenState =
  | "awaiting-key"
  | "awaiting-sender"
  /**
   * A direct message no session this device holds recognises (reason
   * `no-session`): written by a device whose handshake has not been taken in
   * yet. It opens once a session with that sender lands. The state
   * column is free text, so it needed no migration.
   */
  | "awaiting-session"
  /**
   * A direct message the sender did not seal to this device: its roster was
   * older than this device. Not "before this device could read it" —
   * the device was there — and not refused: stored as a placeholder its sender
   * can be asked to fill. Free text, so no migration.
   */
  | "not-addressed"
  | "unopenable"
  | "refused"
  /**
   * The message opened and its body is written with a cipher suite or a sealed
   * extension THIS BUILD does not know (reasons `unsupported-suite`,
   * `unsupported-extension`). Nothing is wrong with it
   * and nothing is waiting: the only instruction that helps is to update the
   * app. Its own state, never `refused` (which says the sender's bytes failed a
   * check). Kept in the reopen list, so a reopen pass of an updated build opens
   * it. Free text, so no migration.
   */
  | "update-required"
  /**
   * The server blanked the body before this device took it: the 30-day cap passed while the device was away. Not a failure
   * of anything this device holds and never openable, so neither "unable to
   * decrypt" nor "waiting". Free text, so no migration.
   */
  | "expired"
  /**
   * A group message THIS device sent, with no readable copy of it here (the
   * conversation was erased here and joined again, say). Its sender chain
   * stepped past the message the moment it was sent, so no key will ever open
   * it on this device — and "waiting for a key" would be a promise nothing
   * keeps. Its own fact, never retried. Free text, so
   * no migration.
   */
  | "sent-here-not-kept"
  /**
   * A direct message from a device its account has REVOKED, as the roster this
   * device holds says when the message is opened. The sender
   * device's standing is judged at open time, not send time, so a message sent
   * before the removal is refused on every device that had not opened it yet.
   * Its own fact: nothing is wrong with a key, and nothing is waiting. Never
   * retried. Free text, so no migration.
   */
  | "sender-device-revoked";

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class MessageOpenStateRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Record why a version is shut. `reason` is the reader's own refusal — what
   * the class of a retry is decided from, never the words on screen
   * — and `versionId` the version it is about (null: a delivery that named
   * none). The first time a version was recorded is kept across every verdict
   * rewritten for it, and starts again only for a newer version (migration
   * 0119): it is what "nothing that could open it has run since" is measured
   * against.
   */
  async record(
    v: {
      messageId: string;
      versionId: string | null;
      state: MessageOpenState;
      reason: string | null;
      detail: string | null;
    },
    tx: Tx,
    nowIso: string = new Date().toISOString(),
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO message_open_state
         (message_id, state, detail, recorded_at, version_id, reason, first_recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(message_id) DO UPDATE SET
         state = excluded.state, detail = excluded.detail, recorded_at = excluded.recorded_at,
         reason = excluded.reason,
         first_recorded_at = CASE
           WHEN message_open_state.version_id IS excluded.version_id
             THEN COALESCE(message_open_state.first_recorded_at, excluded.first_recorded_at)
           ELSE excluded.first_recorded_at END,
         version_id = excluded.version_id`,
      [v.messageId, v.state, v.detail, nowIso, v.versionId, v.reason, nowIso],
    );
  }

  /**
   * The state and version already recorded for a message, read in the caller's
   * transaction — what "once per message" is decided from.
   */
  async recorded(
    messageId: string,
    tx: Tx,
  ): Promise<{ state: MessageOpenState; versionId: string | null } | null> {
    const row = await tx.get<{ state: MessageOpenState; version_id: string | null }>(
      `SELECT state, version_id FROM message_open_state WHERE message_id = ?`,
      [messageId],
    );
    return row ? { state: row.state, versionId: row.version_id } : null;
  }

  /** The row opened: its verdict is history. Same transaction as the resealed content. */
  async clear(messageId: string, tx: Tx): Promise<void> {
    await tx.execute(`DELETE FROM message_open_state WHERE message_id = ?`, [messageId]);
  }

  /** For the render: `message_id` → state, for the rows asked about. */
  async statesFor(messageIds: readonly string[]): Promise<Map<string, MessageOpenState>> {
    if (messageIds.length === 0) return new Map();
    const rows = await this.db.getAll<{ message_id: string; state: MessageOpenState }>(
      `SELECT message_id, state FROM message_open_state
        WHERE message_id IN (${messageIds.map(() => "?").join(", ")})`,
      [...messageIds],
    );
    return new Map(rows.map(r => [r.message_id, r.state]));
  }
}
