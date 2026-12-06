/**
 * A recovery of this account, and wrong-words attempts, as this device has
 * heard of them (migration 0082). Fed by the account topic.
 *
 * A wrong-words warning is told from one the owner has already seen by its seq
 * on the account topic, never by a time (migration 0166): the
 * newest failure's seq against the highest seq acknowledged on ANY device. A
 * device that reads the topic from seq 0 applies the failure and then the
 * acknowledgement, and so shows nothing.
 */

import type { Tx } from "@/infrastructure/db";

type AccountRecoveryStatus = "pending" | "cancelled" | "completed";

export interface AccountRecoveryStateRow {
  user_id: string;
  device_id: string | null;
  execute_after_ms: number | null;
  status: AccountRecoveryStatus | null;
  /** The server's running count; null when an alert arrived without one. */
  failed_unlocks: number | null;
  /** When the newest failed attempt happened: the server's time of its event. */
  failed_unlock_at: string | null;
  /** The account-topic seq of the newest failed attempt this device has heard of. */
  failed_unlock_seq: number | null;
  /** The highest seq the owner has acknowledged, on any device of the account. */
  failed_unlock_acked_seq: number | null;
  updated_at: string;
}

/**
 * The warning's fact: the newest failed attempt is above everything
 * acknowledged. `null` when there is nothing to warn about; `count` null for
 * an alert that came without one, `at` the server's time of the attempt.
 */
export function unacknowledgedFailure(
  row: AccountRecoveryStateRow | null,
): { count: number | null; at: string | null } | null {
  if (!row || row.failed_unlock_seq === null) return null;
  if (row.failed_unlock_seq <= (row.failed_unlock_acked_seq ?? 0)) return null;
  return { count: row.failed_unlocks, at: row.failed_unlock_at };
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class AccountRecoveryStateRepository {
  constructor(private readonly db: DbHandle) {}

  async find(userId: string): Promise<AccountRecoveryStateRow | null> {
    return this.db.get<AccountRecoveryStateRow>(
      `SELECT * FROM account_recovery_state WHERE user_id = ?`,
      [userId],
    );
  }

  async recordRecovery(
    userId: string,
    fields: { deviceId?: string; executeAfterMs?: number; status: AccountRecoveryStatus },
    at: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO account_recovery_state (user_id, device_id, execute_after_ms, status, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         device_id        = COALESCE(excluded.device_id, account_recovery_state.device_id),
         execute_after_ms = COALESCE(excluded.execute_after_ms, account_recovery_state.execute_after_ms),
         status           = excluded.status,
         updated_at       = excluded.updated_at`,
      [userId, fields.deviceId ?? null, fields.executeAfterMs ?? null, fields.status, at],
    );
  }

  /**
   * A failed attempt the server announced: its event's seq and server time, and
   * the server's running count (it coalesces the alert hourly). An event older
   * than the newest one heard of changes nothing; the same one again rewrites
   * what it already wrote.
   */
  async recordFailedUnlocks(
    userId: string,
    failure: { failures: number | null; seq: number; atIso: string },
    at: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO account_recovery_state
         (user_id, failed_unlocks, failed_unlock_at, failed_unlock_seq, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         failed_unlocks    = excluded.failed_unlocks,
         failed_unlock_at  = excluded.failed_unlock_at,
         failed_unlock_seq = excluded.failed_unlock_seq,
         updated_at        = excluded.updated_at
       WHERE COALESCE(account_recovery_state.failed_unlock_seq, 0) <= excluded.failed_unlock_seq`,
      [userId, failure.failures, failure.atIso, failure.seq, at],
    );
  }

  /**
   * The owner acknowledged every failed attempt up to `throughSeq`, on this
   * device or another: a high-water mark, so an older acknowledgement arriving
   * after a newer one changes nothing.
   */
  async recordAcknowledgedThrough(
    userId: string,
    throughSeq: number,
    at: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO account_recovery_state (user_id, failed_unlock_acked_seq, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         failed_unlock_acked_seq = MAX(COALESCE(account_recovery_state.failed_unlock_acked_seq, 0),
                                       excluded.failed_unlock_acked_seq),
         updated_at              = excluded.updated_at`,
      [userId, throughSeq, at],
    );
  }

  /**
   * The owner dismissed the warning on THIS device: every failure this device
   * has heard of is acknowledged. Returns the seq acknowledged, or null when
   * this device has heard of none.
   */
  async acknowledgeNewestFailure(userId: string, at: string, tx: Tx): Promise<number | null> {
    const row = await tx.get<{ failed_unlock_seq: number | null }>(
      `SELECT failed_unlock_seq FROM account_recovery_state WHERE user_id = ?`,
      [userId],
    );
    const through = row?.failed_unlock_seq ?? null;
    if (through === null) return null;
    await this.recordAcknowledgedThrough(userId, through, at, tx);
    return through;
  }
}
