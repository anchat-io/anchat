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
 */

interface DbHandle {
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class NoticesSeenRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The account's seen keys. On the write connection: the hook reads this on the
   * emit of the write that changed it, and the read connection lags —
   * a stale answer would leave the badge drawn for a page the user just opened.
   */
  async listFresh(userId: string): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ notice_key: string }>(
      `SELECT notice_key FROM notices_seen WHERE user_id = ?`,
      [userId],
    );
    return rows.map(r => r.notice_key);
  }

  /**
   * Whether this device can judge "seen" from the account's record: a whole listing of the
   * account's records committed on this device (`account_records_listed`, written in the
   * listing's own transaction, migration 0328). Before it, an absent `notices-seen` record is
   * NOT "nothing seen": a device added to the account has not read its siblings' marks yet.
   * Fresh: read on the emit of the listing's commit (`account_records_listed`).
   */
  async recordsListedFresh(): Promise<boolean> {
    const [row] = await this.db.getAllFresh<{ listed: number }>(
      `SELECT EXISTS (SELECT 1 FROM account_records_listed) AS listed`,
    );
    return row?.listed === 1;
  }

  /** The keys the Chats banner was closed over. Fresh for the same reason as `listFresh`. */
  async listDismissedFresh(userId: string): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ notice_key: string }>(
      `SELECT notice_key FROM notices_dismissed WHERE user_id = ?`,
      [userId],
    );
    return rows.map(r => r.notice_key);
  }

  /** The keys the account deleted. Fresh for the same reason as `listFresh`. */
  async listDeletedFresh(userId: string): Promise<string[]> {
    const rows = await this.db.getAllFresh<{ notice_key: string }>(
      `SELECT notice_key FROM notices_deleted WHERE user_id = ?`,
      [userId],
    );
    return rows.map(r => r.notice_key);
  }
}
