/**
 * UserDeviceRepository.
 *
 * Background-tier persistence: the device's platform, fingerprint and info.
 * No push token: a wake goes to the topic a device named on its mailbox row,
 * and the push columns are gone (migration 0314).
 *
 */

import type { Tx } from "@/infrastructure/db";

interface UserDeviceRow {
  device_id: string;
  user_id: string;
  platform: string;
  fingerprint: string | null;
  device_info: string | null;
  registered_at: string;
  last_seen_at: string | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class UserDeviceRepository {
  constructor(private readonly db: DbHandle) {}

  async upsertLocal(row: UserDeviceRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO user_devices
        (device_id, user_id, platform,
         fingerprint, device_info, registered_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, platform) DO UPDATE SET
         device_id = excluded.device_id,
         fingerprint = excluded.fingerprint,
         device_info = excluded.device_info,
         last_seen_at = excluded.last_seen_at`,
      [
        row.device_id,
        row.user_id,
        row.platform,
        row.fingerprint,
        row.device_info,
        row.registered_at,
        row.last_seen_at,
      ],
    );
    tx.emit("user_devices_changed", { userId: row.user_id });
  }

  async upsertFromSync(row: UserDeviceRow, tx: Tx): Promise<void> {
    // user_devices has no sync metadata columns (each device owns its
    // own row, last-write-wins by `last_seen_at`). Plain UPSERT — the
    // serverless function is the source of truth.
    await tx.execute(
      `INSERT INTO user_devices
        (device_id, user_id, platform,
         fingerprint, device_info, registered_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(device_id) DO UPDATE SET
         fingerprint = excluded.fingerprint,
         device_info = excluded.device_info,
         last_seen_at = excluded.last_seen_at`,
      [
        row.device_id,
        row.user_id,
        row.platform,
        row.fingerprint,
        row.device_info,
        row.registered_at,
        row.last_seen_at,
      ],
    );
    tx.emit("user_devices_changed", { userId: row.user_id });
  }

  async removeLocal(deviceId: string, tx: Tx): Promise<void> {
    const existing = await tx.get<{ user_id: string }>(
      `SELECT user_id FROM user_devices WHERE device_id = ?`,
      [deviceId],
    );
    await tx.execute(`DELETE FROM user_devices WHERE device_id = ?`, [deviceId]);
    if (existing) tx.emit("user_devices_changed", { userId: existing.user_id });
  }
}
