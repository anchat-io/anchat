/**
 * The session this device last bound, kept (local migration 0334): the device
 * and the gateway session (`did`) the server answered a `device.bind` for. `DeviceSessionBinder`
 * reads it on a new stack (the same pair is bound, no proof and no round trip) and is its one
 * writer: saved when the server answered the bind, deleted when the server said this session is
 * not this device's. Bare statements on the write connection: the binder runs in no transaction.
 */

export interface StoredSessionBinding {
  deviceId: string;
  did: string;
}

interface DbHandle {
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  execute: (sql: string, args?: readonly unknown[]) => Promise<unknown>;
}

export class DeviceSessionBindingRepository {
  constructor(private readonly db: DbHandle) {}

  /** The pair last bound, or null when none is kept. Fresh: a refusal may just have deleted it. */
  async find(): Promise<StoredSessionBinding | null> {
    const row = await this.db.getFresh<{ device_id: string; session_did: string }>(
      `SELECT device_id, session_did FROM device_session_binding WHERE id = 1`,
    );
    return row ? { deviceId: row.device_id, did: row.session_did } : null;
  }

  async save(binding: StoredSessionBinding, boundMs: number): Promise<void> {
    await this.db.execute(
      `INSERT INTO device_session_binding (id, device_id, session_did, bound_ms) VALUES (1, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET device_id = excluded.device_id,
         session_did = excluded.session_did, bound_ms = excluded.bound_ms`,
      [binding.deviceId, binding.did, boundMs],
    );
  }

  async clear(): Promise<void> {
    await this.db.execute(`DELETE FROM device_session_binding WHERE id = 1`);
  }
}
