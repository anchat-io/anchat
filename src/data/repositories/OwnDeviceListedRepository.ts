/**
 * When this device became a device of its account (migration 0179).
 *
 * Read by the call-history writers to tell a call that rang here from one the
 * device only learned as history. Both methods run under the caller's `tx`:
 * the writers that read it are apply handlers and snapshot writes, which sit
 * inside a transaction and may only reach the database through it.
 */

import type { Tx } from "@/infrastructure/db";

export interface OwnDeviceListedRow {
  user_id: string;
  device_id: string;
  listed_at: string;
}

export class OwnDeviceListedRepository {
  /**
   * The device is listed: record when, once. A second call (every launch finds
   * the device listed again) leaves the first moment standing.
   */
  async markListed(userId: string, deviceId: string, nowIso: string, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO own_device_listed (user_id, device_id, listed_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id, device_id) DO NOTHING`,
      [userId, deviceId, nowIso],
    );
  }

  /**
   * When the account's current device was listed, or null if it is not yet.
   * The latest row: a new key set is a new device id minted later, so the
   * newest row is this install's (a Forget erases the database with the rest).
   */
  async findListedAt(userId: string, tx: Tx): Promise<string | null> {
    const row = await tx.get<{ listed_at: string }>(
      `SELECT listed_at FROM own_device_listed WHERE user_id = ?
       ORDER BY listed_at DESC LIMIT 1`,
      [userId],
    );
    return row?.listed_at ?? null;
  }
}
