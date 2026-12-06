/**
 * The rings the headless mailbox pull kept for the app (local migration 0252).
 *
 * The headless stack has no call manager: a call handshake that may still be a live ring is
 * settled out of the mailbox and kept here, unopened, so the deposits after it are not held up.
 * The app's `CallInbox` hands each one to the call manager when it attaches, and removes it.
 */

export interface HeldCallRingRow {
  envelope_digest: string;
  sender_user_id: string;
  sender_device_id: string;
  /** base64 of the call-domain envelope, still sealed to this device. */
  envelope: string;
  deposited_min: number;
  first_seen_ms: number;
}

interface DbHandle {
  execute: (sql: string, args?: readonly (string | number)[]) => Promise<unknown>;
  getAllFresh: <T>(sql: string, args?: readonly (string | number)[]) => Promise<T[]>;
}

export class HeldCallRingRepository {
  constructor(private readonly db: DbHandle) {}

  /** Keeps a ring; the same envelope kept twice is one row, its first sighting kept. */
  async hold(row: HeldCallRingRow): Promise<void> {
    await this.db.execute(
      `INSERT INTO call_rings_held
         (envelope_digest, sender_user_id, sender_device_id, envelope, deposited_min, first_seen_ms)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(envelope_digest) DO NOTHING`,
      [
        row.envelope_digest,
        row.sender_user_id,
        row.sender_device_id,
        row.envelope,
        row.deposited_min,
        row.first_seen_ms,
      ],
    );
  }

  /** Every kept ring, oldest first: read right after another stack wrote them. */
  async list(): Promise<HeldCallRingRow[]> {
    return this.db.getAllFresh<HeldCallRingRow>(
      `SELECT * FROM call_rings_held ORDER BY deposited_min, first_seen_ms, envelope_digest`,
    );
  }

  async remove(envelopeDigest: string): Promise<void> {
    await this.db.execute(`DELETE FROM call_rings_held WHERE envelope_digest = ?`, [
      envelopeDigest,
    ]);
  }
}
