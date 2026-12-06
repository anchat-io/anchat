/**
 * This device's record of its own signed prekeys' rotation numbers
 * (migration 0149).
 *
 * ONE ROW PER SIGNED PREKEY THE DEVICE STILL HOLDS: its `spk_seq` (the number
 * inside the bytes it signed) and `accepted_at` — NULL until the server said it
 * took the pair (the publish's ack, or the bundle the server serves for this
 * device), then the SERVER's clock at that moment. Three states follow, and
 * they are read here and nowhere else:
 *
 *   pending   drawn and queued, not yet accepted. Holds a private half a peer
 *             may already be using the moment the server accepts it, so it
 *             opens bootstraps like any other.
 *   current   the newest accepted. What the server serves.
 *   retired   replaced by an accepted successor; `device_prekey_secrets.
 *             retired_at` is that successor's `accepted_at`, and the 24-hour
 *             grace runs from it.
 *
 * The device's high-water number is the largest here. A pair's row goes only
 * with its private half (`discard` for one the server never took, `purge` for a
 * retired one), and a newer pair always stands, so the number never falls.
 */

import type { Tx } from "@/infrastructure/db";

interface SignedPrekeyMark {
  user_id: string;
  device_id: string;
  spk_id: string;
  spk_seq: number;
  accepted_at: string | null;
}

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

/** What `accept` found. `unknown`: no such pair here any more — nothing to settle. */
export type AcceptOutcome =
  | { kind: "accepted"; seq: number; retired: number }
  | { kind: "already"; seq: number; retired: number }
  | { kind: "unknown" };

export class SignedPrekeyMarkRepository {
  constructor(private readonly db: DbHandle) {}

  /** Every mark of this device, newest number first. */
  async list(userId: string, deviceId: string): Promise<SignedPrekeyMark[]> {
    return this.db.getAll<SignedPrekeyMark>(
      `SELECT user_id, device_id, spk_id, spk_seq, accepted_at FROM signed_prekey_marks
        WHERE user_id = ? AND device_id = ? ORDER BY spk_seq DESC`,
      [userId, deviceId],
    );
  }

  /** The same, on the write connection: for a read that must see a commit just made. */
  async listFresh(userId: string, deviceId: string): Promise<SignedPrekeyMark[]> {
    return this.db.getAllFresh<SignedPrekeyMark>(
      `SELECT user_id, device_id, spk_id, spk_seq, accepted_at FROM signed_prekey_marks
        WHERE user_id = ? AND device_id = ? ORDER BY spk_seq DESC`,
      [userId, deviceId],
    );
  }

  /** A pair was drawn: numbered, and not accepted yet. In the transaction that stores its secret. */
  async insertPending(
    mark: { userId: string; deviceId: string; spkId: string; spkSeq: number },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO signed_prekey_marks (user_id, device_id, spk_id, spk_seq, accepted_at)
       VALUES (?, ?, ?, ?, NULL)`,
      [mark.userId, mark.deviceId, mark.spkId, mark.spkSeq],
    );
  }

  /**
   * The server accepted this pair at `acceptedAt` (its clock). Records it, and
   * retires every older pair at that same moment: the grace of a pair runs from
   * the server's acceptance of its successor, never from when this device
   * happened to draw or hear.
   *
   * Idempotent in both halves, because it is reached from the publish's ack and
   * from the boot reconcile, in either order and more than once: a mark already
   * accepted keeps its first moment, and a pair already retired keeps its.
   */
  async accept(
    userId: string,
    deviceId: string,
    spkId: string,
    acceptedAt: string,
    tx: Tx,
  ): Promise<AcceptOutcome> {
    const mark = await tx.get<SignedPrekeyMark>(
      `SELECT user_id, device_id, spk_id, spk_seq, accepted_at FROM signed_prekey_marks
        WHERE user_id = ? AND device_id = ? AND spk_id = ?`,
      [userId, deviceId, spkId],
    );
    if (!mark) return { kind: "unknown" };
    const first = mark.accepted_at === null;
    if (first) {
      await tx.execute(
        `UPDATE signed_prekey_marks SET accepted_at = ?
          WHERE user_id = ? AND device_id = ? AND spk_id = ? AND accepted_at IS NULL`,
        [acceptedAt, userId, deviceId, spkId],
      );
    }
    // Every pair that is not this one and not NUMBERED ABOVE it: older marks,
    // and a pair published before numbering existed (no mark at all). A newer
    // pair of this device — drawn after this one — is untouched.
    const { rowsAffected } = await tx.execute(
      `UPDATE device_prekey_secrets SET retired_at = ?
        WHERE device_id = ? AND kind = 'spk' AND retired_at IS NULL AND key_id != ?
          AND key_id NOT IN (SELECT spk_id FROM signed_prekey_marks
                              WHERE user_id = ? AND device_id = ? AND spk_seq > ?)`,
      [acceptedAt, deviceId, spkId, userId, deviceId, mark.spk_seq],
    );
    return { kind: first ? "accepted" : "already", seq: mark.spk_seq, retired: rowsAffected };
  }

  /**
   * Drop a pair the server never took (its publish was refused for good, or
   * never left): its mark and its private half. It was never served, so no peer
   * can hold a handshake against it.
   */
  async discard(userId: string, deviceId: string, spkId: string, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM device_prekey_secrets WHERE device_id = ? AND kind = 'spk' AND key_id = ?`,
      [deviceId, spkId],
    );
    await tx.execute(
      `DELETE FROM signed_prekey_marks WHERE user_id = ? AND device_id = ? AND spk_id = ?`,
      [userId, deviceId, spkId],
    );
  }

  /**
   * Delete a RETIRED pair for good: its private half, its mark, and the record
   * of which handshakes were answered over it (migration 0064) — past it a
   * replay is refused as `prekey-gone`, and the record guards nothing. The
   * irreversible step of rotation; the caller has the proof.
   *
   * Refuses (returns false) a pair that is not retired: a current or pending
   * pair is never purged, whatever the caller believed.
   */
  async purge(userId: string, deviceId: string, spkId: string, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `DELETE FROM device_prekey_secrets
        WHERE device_id = ? AND kind = 'spk' AND key_id = ? AND retired_at IS NOT NULL`,
      [deviceId, spkId],
    );
    if (rowsAffected === 0) return false;
    await tx.execute(
      `DELETE FROM signed_prekey_marks WHERE user_id = ? AND device_id = ? AND spk_id = ?`,
      [userId, deviceId, spkId],
    );
    await tx.execute(`DELETE FROM answered_handshakes WHERE spk_id = ?`, [spkId]);
    return true;
  }
}
