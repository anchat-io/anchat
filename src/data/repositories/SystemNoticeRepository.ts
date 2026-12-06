/**
 * AnChat's notices to this account (local migration 0313, server 0312).
 *
 * The one writer of a `system_notices` row and the one reader of a notice off the
 * wire. Three deliveries carry a notice, each the WHOLE notice in one shape
 * (`oh.SystemNoticeColumns`): the account topic's `system_notice.published` and
 * `system_notice.withdrawn`, and the snapshot's `system_notices`. The writer is
 * ORDER-FREE, so no seq is needed: a notice's text never changes (the server
 * refuses a second publish of an id), and a withdrawal is final — `withdrawn_at`
 * is set by the first delivery that carries one and never cleared. A late copy
 * of the publish therefore cannot bring a withdrawn notice back.
 *
 * A notice missing a field, or of another account, is the server's bug: thrown,
 * never filled in. An `action` this build does not know is kept as it came; the
 * list draws no button for it (`systemNoticesOf`), so a newer server's place in
 * the app never stops an older phone's sync.
 *
 * Expired rows are deleted whenever a notice lands; a read never shows one
 * (`systemNoticesOf` judges the expiry at its own moment).
 */

import type { Tx } from "@/infrastructure/db";

export interface SystemNoticeRow {
  user_id: string;
  notice_id: string;
  title: string;
  body: string;
  action: string | null;
  published_at: number;
  expires_at: number;
  withdrawn_at: number | null;
}

/** A notice as an event or the snapshot carries it, checked field by field. */
export function systemNoticeOf(raw: unknown, where: string): SystemNoticeRow {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: a notice that is not an object`);
  }
  const row = raw as Record<string, unknown>;
  const text = (name: string): string => {
    const v = row[name];
    if (typeof v !== "string" || v === "") throw new Error(`${where}: a notice without ${name}`);
    return v;
  };
  const ms = (name: string): number => {
    const v = row[name];
    if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
      throw new Error(`${where}: ${name} is not a time`);
    }
    return v;
  };
  if (!("action" in row) || !("withdrawn_at" in row)) {
    throw new Error(`${where}: a notice without action or withdrawn_at`);
  }
  const action = row.action;
  if (action !== null && typeof action !== "string") {
    throw new Error(`${where}: action is not a string`);
  }
  return {
    user_id: text("user_id"),
    notice_id: text("notice_id"),
    title: text("title"),
    body: text("body"),
    action,
    published_at: ms("published_at"),
    expires_at: ms("expires_at"),
    withdrawn_at: row.withdrawn_at === null ? null : ms("withdrawn_at"),
  };
}

/**
 * Lay a delivered notice in, in the caller's transaction, and delete the
 * account's expired rows. The text is the first delivery's; `withdrawn_at`, once
 * set, stays.
 */
export async function applySystemNotice(
  tx: Tx,
  notice: SystemNoticeRow,
  nowMs: number,
): Promise<void> {
  await tx.execute(
    `INSERT INTO system_notices
       (user_id, notice_id, title, body, action, published_at, expires_at, withdrawn_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, notice_id) DO UPDATE SET
       withdrawn_at = COALESCE(system_notices.withdrawn_at, excluded.withdrawn_at)`,
    [
      notice.user_id,
      notice.notice_id,
      notice.title,
      notice.body,
      notice.action,
      notice.published_at,
      notice.expires_at,
      notice.withdrawn_at,
    ],
  );
  await tx.execute(`DELETE FROM system_notices WHERE user_id = ? AND expires_at <= ?`, [
    notice.user_id,
    nowMs,
  ]);
}

interface DbHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class SystemNoticeRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The account's rows, withdrawn and expired ones included (the list judges
   * them). On the write connection: the hook reads this on the emit of the apply
   * that wrote it, and the read connection lags.
   */
  async listFresh(userId: string): Promise<SystemNoticeRow[]> {
    return this.db.getAllFresh<SystemNoticeRow>(
      `SELECT user_id, notice_id, title, body, action, published_at, expires_at, withdrawn_at
         FROM system_notices WHERE user_id = ?
        ORDER BY published_at DESC, notice_id`,
      [userId],
    );
  }
}
