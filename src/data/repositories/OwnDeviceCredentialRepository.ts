/**
 * This device's own account-signed credential (migration 0057).
 *
 * Public material — the bytes `prekeys.fetch` hands to anyone — kept locally
 * so a first message can carry the proof of which device sent it without
 * asking the server for it. Written with the keys it vouches for, in the same
 * transaction (`ensureDeviceKeys`).
 *
 * RENEWED BY THE CHAIN, NEVER BY THIS DEVICE'S SAY-SO. A renewal
 * keeps the three keys and moves the window. The device keeps presenting the
 * credential it holds until its own verified head lists the renewal; the
 * review then adopts the renewal from the verified link that carries it
 * (`adoptRenewal`). Nothing is written when the renewal is queued: the link
 * may lose a race, and what this device presents must be what its head lists.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";

export interface OwnDeviceCredentialRow {
  device_id: string;
  user_id: string;
  /** `credentialWire` encoding, base64. */
  credential: string;
  recorded_at: string;
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class OwnDeviceCredentialRepository {
  constructor(private readonly db: DbHandle) {}

  async find(deviceId: string, via?: ReadVia): Promise<OwnDeviceCredentialRow | null> {
    const sql = `SELECT * FROM own_device_credential WHERE device_id = ?`;
    if (via === "fresh") return this.db.getFresh<OwnDeviceCredentialRow>(sql, [deviceId]);
    if (via) return via.get<OwnDeviceCredentialRow>(sql, [deviceId]);
    return this.db.get<OwnDeviceCredentialRow>(sql, [deviceId]);
  }

  /**
   * Record it. `INSERT OR IGNORE`: a device's credential never changes under
   * the same device id (the server registers one credential per device id),
   * so a second write for the same id is either the same bytes or a bug, and
   * neither is a reason to replace what was verified first.
   */
  async record(row: OwnDeviceCredentialRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT OR IGNORE INTO own_device_credential (device_id, user_id, credential, recorded_at)
       VALUES (?, ?, ?, ?)`,
      [row.device_id, row.user_id, row.credential, row.recorded_at],
    );
  }

  /**
   * Our own verified head lists a renewal of this device: from now
   * on it is the credential this device presents, and the one its next link is
   * co-signed under. Only over the credential the review read (`current`): a
   * concurrent review that adopted first wins, and this one reports false.
   */
  async adoptRenewal(
    deviceId: string,
    current: string,
    renewed: string,
    at: string,
    tx: Tx,
  ): Promise<boolean> {
    const r = await tx.execute(
      `UPDATE own_device_credential SET credential = ?, recorded_at = ?
        WHERE device_id = ? AND credential = ?`,
      [renewed, at, deviceId, current],
    );
    return r.rowsAffected === 1;
  }
}
