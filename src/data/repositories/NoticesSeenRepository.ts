/**
 * Which notices this account's user has seen (migration 0178), and the two
 * facts kept beside it on this phone.
 *
 * `notices_seen` is the PROJECTION of the account's `notices-seen` record: a notice seen on one device is seen on every device of the account, a linked one
 * included. Its only writer is `recordProjections.ts`; the act that marks notices seen is
 * `markNoticesSeen` (a record put).
 *
 * The keys the Chats banner was closed over (`notices_dismissed`, 0182) and the keys the user
 * deleted (`notices_deleted`, 0326) are the PROJECTION of the account's `notices-closed` record
 * (local migration 0332): a close or a delete on one device is one on every device
 * of the account. Their only writer is `recordProjections.ts`; the acts are `dismissNoticeBanners`
 * and `deleteAllNotices` (a record put). This repository only reads.
 *
 * It reads them together with AnChat's notices to the account (`system_notices`, written by
 * `applySystemNotice`) and whether the account's records were listed here: everything the
 * notices are judged from, in one statement.
 */

import type { SystemNoticeRow } from "./SystemNoticeRepository";

interface DbHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/** Everything the notices are judged from, read together (`NoticesSeenRepository.readFresh`). */
export interface NoticesFacts {
  /** The account's seen keys (`notices_seen`). */
  seen: string[];
  /** The keys the Chats banner was closed over (`notices_dismissed`). */
  dismissed: string[];
  /** The keys the account deleted (`notices_deleted`). */
  deleted: string[];
  /**
   * AnChat's notices to the account (`system_notices`), withdrawn and expired ones included (the
   * list judges them), newest first.
   */
  system: SystemNoticeRow[];
  /**
   * A whole listing of the account's records committed on this device (`account_records_listed`,
   * written in the listing's own transaction, migration 0328). Before it, an absent `notices-seen`
   * record is NOT "nothing seen": a device added to the account has not read its siblings' marks.
   */
  listed: boolean;
}

/**
 * The five parts in ONE statement, each row tagged with the part it answers. One statement is one
 * turn on the write connection: read part by part, the five turns each queued behind whatever
 * was writing (a launch's catch-up), and the list waited for the slowest of them. One statement
 * also reads all five at one moment, so no commit can land between two parts. The `listed` part
 * is a row only when a listing committed. The order is the separate reads' own: keys by key, the
 * system notices newest first.
 */
const NOTICES_FACTS_SQL = `
  SELECT 'seen' AS part, notice_key, NULL AS user_id, NULL AS notice_id, NULL AS title,
         NULL AS body, NULL AS action, NULL AS published_at, NULL AS expires_at,
         NULL AS withdrawn_at
    FROM notices_seen WHERE user_id = ?
  UNION ALL
  SELECT 'dismissed', notice_key, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM notices_dismissed WHERE user_id = ?
  UNION ALL
  SELECT 'deleted', notice_key, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM notices_deleted WHERE user_id = ?
  UNION ALL
  SELECT 'system', NULL, user_id, notice_id, title, body, action, published_at, expires_at,
         withdrawn_at
    FROM system_notices WHERE user_id = ?
  UNION ALL
  SELECT 'listed', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
   WHERE EXISTS (SELECT 1 FROM account_records_listed)
  ORDER BY part, published_at DESC, notice_id, notice_key`;

interface NoticesFactsRow {
  part: "seen" | "dismissed" | "deleted" | "system" | "listed";
  notice_key: string | null;
  user_id: string | null;
  notice_id: string | null;
  title: string | null;
  body: string | null;
  action: string | null;
  published_at: number | null;
  expires_at: number | null;
  withdrawn_at: number | null;
}

export class NoticesSeenRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The account's notice facts, in one read. On the write connection: the hook reads this on the
   * emit of the write that changed one of them (`notices_changed`, and `account_records_listed`
   * on the listing's commit), and the read connection lags — a stale answer would leave the badge
   * drawn for a page the user just opened.
   */
  async readFresh(userId: string): Promise<NoticesFacts> {
    const rows = await this.db.getAllFresh<NoticesFactsRow>(NOTICES_FACTS_SQL, [
      userId,
      userId,
      userId,
      userId,
    ]);
    const facts: NoticesFacts = { seen: [], dismissed: [], deleted: [], system: [], listed: false };
    for (const r of rows) {
      switch (r.part) {
        case "seen":
        case "dismissed":
        case "deleted":
          facts[r.part].push(r.notice_key as string);
          break;
        case "system":
          facts.system.push({
            user_id: r.user_id as string,
            notice_id: r.notice_id as string,
            title: r.title as string,
            body: r.body as string,
            action: r.action,
            published_at: r.published_at as number,
            expires_at: r.expires_at as number,
            withdrawn_at: r.withdrawn_at,
          });
          break;
        case "listed":
          facts.listed = true;
          break;
      }
    }
    return facts;
  }
}
