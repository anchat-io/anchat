/**
 * The newest tier certificate this device holds per account:
 * `tier_certs`, local migration 0213.
 *
 * A certificate is the server's signed word about an account's plan, valid for
 * seven days. The row keeps it exactly as issued (`blob`, base64url of the
 * canonical bytes), plus `tier` and `valid_until` for cheap reads. Nothing here
 * JUDGES a certificate: `TierCertService` verifies before it writes and again
 * when it reads, at the time the caller names. A row is a held fact, not a
 * verdict, and a stale or forged row must never be believable by being stored.
 *
 * Reads go through the write connection (`getFresh`): the one reader that matters
 * runs right after a renewal committed and must see it.
 *
 * Own table, never an outbox write: a certificate is fetched, not authored.
 */

import type { CertTier } from "@/data/crypto/v2/tierCert";
import type { Tx } from "@/infrastructure/db";

export interface TierCertRow {
  user_id: string;
  tier: CertTier;
  /** Strict ISO time (`valid_until` of the certificate). */
  valid_until: string;
  /** base64url (no padding) of `M ‖ sig`. */
  blob: string;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class TierCertRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * Inside a transaction the read goes through `tx` (the write lane would never answer a
   * bare `getFresh` while the transaction waits on it): a link
   * authored or applied in one reads the certificates it carries from here.
   */
  async get(userId: string, tx?: Tx): Promise<TierCertRow | null> {
    const sql = `SELECT user_id, tier, valid_until, blob FROM tier_certs WHERE user_id = ?`;
    return tx ? tx.get<TierCertRow>(sql, [userId]) : this.db.getFresh<TierCertRow>(sql, [userId]);
  }

  /**
   * Keep the certificate that lives longest. Strict ISO text sorts as time, so a
   * late-arriving older certificate (a link carrying last week's) never replaces
   * a renewal, and a renewal always replaces what it renews.
   */
  async put(row: TierCertRow): Promise<void> {
    await this.db.execute(
      `INSERT INTO tier_certs (user_id, tier, valid_until, blob) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         tier = excluded.tier, valid_until = excluded.valid_until, blob = excluded.blob
       WHERE excluded.valid_until > tier_certs.valid_until`,
      [row.user_id, row.tier, row.valid_until, row.blob],
    );
  }
}
