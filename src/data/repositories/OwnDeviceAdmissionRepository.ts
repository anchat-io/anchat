/**
 * How THIS device is becoming a device of its account (migration 0080).
 *
 * One row per account while the device is not yet listed by a verified roster;
 * deleted the moment it is. What the admission screens render from, and what
 * lets a join request be answered after a restart (the sealed `nonce_d`).
 */

import type { ReadVia, Tx } from "@/infrastructure/db";

/** Emitted on every admission write — the admission screens and the outbox hold listen. */
export function ownAdmissionTopic(userId: string): string {
  return `own_admission_changed:${userId}`;
}

export type AdmissionPath = "genesis" | "join" | "recovery";

export type AdmissionStatus =
  /** genesis: the recovery words have not been created and confirmed yet. */
  | "needs-words"
  /**
   * genesis: a vault is confirmed but this device holds no record of its key
   * (its data was lost mid-signup) — the words must open it to prove it.
   */
  | "needs-proof"
  /**
   * genesis: the server refused version 1, or its confirmed vault is not the
   * one this device created. Final for this attempt; the user signs out.
   */
  | "refused"
  /** genesis: version 1 is enqueued and on its way. */
  | "publishing"
  /**
   * join: this device is not listed and has sent nothing. The
   * seed alone brought it here, and the owner has not said how it joins:
   * approval from another device (a request, which alerts every device and
   * spends one of the account's three a day) or the recovery words. Its own
   * state, apart from "idle" (a request was made and refused) and from
   * "requested" (one is open): nothing is on the server, nothing is polled,
   * and the account picker has no word for it.
   */
  | "choosing"
  /** join: no request is open — refused when sent, or the user may ask again. */
  | "idle"
  /** join: the request is with the account's devices. */
  | "requested"
  /** join: a device of the account refused it. Final for this key set. */
  | "denied"
  /** join: nobody answered within the server's window; it may be asked again. */
  | "expired"
  /**
   * join: this device started a recovery after asking to join, and the server
   * closed its request. Its own state: never "expired" (which tells
   * the user to ask again, reopening the way in the recovery closed) and never
   * "denied" (final for the device id).
   */
  | "withdrawn"
  /**
   * join: the server refused the request because this device's recovery is
   * open (`CONFLICT recovery_pending`) — one phone has one way in.
   * Nothing was stored or spent. Its own state, apart from "withdrawn" (a
   * request that existed and was closed) and never an error to show.
   */
  | "recovery-pending"
  /**
   * join: the account's head lists no device, so nothing can approve this one — the server stored no request. The way in is a recovery; never
   * "expired", which tells the user to ask again.
   */
  | "no-approver"
  /**
   * join or recovery: the account already holds the most devices it may
   * (`DEVICE_LIMIT`). A join: the server stored no request, so
   * nothing is pending and nothing is re-sent (a restart does not ask again);
   * the bootstrap moves it back to `choosing` once the verified head lists
   * fewer. A recovery: `recovery.complete` closed it. Its own state, never
   * "idle" or "stale", which offer the same refused step again.
   */
  | "device-limit"
  /** recovery: started, completes after its 24 h unless a device cancels it. */
  | "waiting"
  /** recovery: a device of the account cancelled it. */
  | "cancelled"
  /** recovery: the chain moved while it waited; it no longer extends the head. */
  | "stale"
  /**
   * recovery: the gateway refused this device's session as revoked while the recovery was open
   * (`recovery.cancel` denies it). Its own state, never "cancelled" (the server's word,
   * which a denied session cannot read): final for this device, whose way on is its removal.
   */
  | "stopped";

export interface OwnDeviceAdmissionRow {
  user_id: string;
  device_id: string;
  path: AdmissionPath;
  status: AdmissionStatus;
  sealed_nonce_d: string | null;
  commit_value: string | null;
  /** join only: the signed `device.join-request` payload, JSON, re-sent verbatim on retry. */
  request_payload: string | null;
  /** genesis only: the R_pub this device generated or proved (base64) — what genesis commits to. */
  recovery_pub: string | null;
  expires_at_ms: number | null;
  execute_after_ms: number | null;
  created_at: string;
  updated_at: string;
}

interface DbHandle {
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class OwnDeviceAdmissionRepository {
  constructor(private readonly db: DbHandle) {}

  async find(userId: string, via?: ReadVia): Promise<OwnDeviceAdmissionRow | null> {
    const sql = `SELECT * FROM own_device_admission WHERE user_id = ?`;
    if (via === "fresh") return this.db.getFresh<OwnDeviceAdmissionRow>(sql, [userId]);
    if (via) return via.get<OwnDeviceAdmissionRow>(sql, [userId]);
    return this.db.get<OwnDeviceAdmissionRow>(sql, [userId]);
  }

  /** Start (or restart) a path. Replaces whatever path the device was on. */
  async put(row: OwnDeviceAdmissionRow, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO own_device_admission
         (user_id, device_id, path, status, sealed_nonce_d, commit_value,
          request_payload, recovery_pub, expires_at_ms, execute_after_ms, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         device_id        = excluded.device_id,
         path             = excluded.path,
         status           = excluded.status,
         sealed_nonce_d   = excluded.sealed_nonce_d,
         commit_value     = excluded.commit_value,
         request_payload  = excluded.request_payload,
         recovery_pub     = excluded.recovery_pub,
         expires_at_ms    = excluded.expires_at_ms,
         execute_after_ms = excluded.execute_after_ms,
         created_at       = excluded.created_at,
         updated_at       = excluded.updated_at`,
      [
        row.user_id,
        row.device_id,
        row.path,
        row.status,
        row.sealed_nonce_d,
        row.commit_value,
        row.request_payload,
        row.recovery_pub,
        row.expires_at_ms,
        row.execute_after_ms,
        row.created_at,
        row.updated_at,
      ],
    );
    tx.emit(ownAdmissionTopic(row.user_id));
  }

  /** Move the current path to another status. No-op when the device is on another path. */
  async setStatus(
    userId: string,
    path: AdmissionPath,
    status: AdmissionStatus,
    updatedAt: string,
    tx: Tx,
    fields: { expiresAtMs?: number | null; executeAfterMs?: number | null } = {},
  ): Promise<void> {
    await tx.execute(
      `UPDATE own_device_admission
          SET status = ?, updated_at = ?,
              expires_at_ms    = COALESCE(?, expires_at_ms),
              execute_after_ms = COALESCE(?, execute_after_ms)
        WHERE user_id = ? AND path = ?`,
      [status, updatedAt, fields.expiresAtMs ?? null, fields.executeAfterMs ?? null, userId, path],
    );
    tx.emit(ownAdmissionTopic(userId));
  }

  /**
   * The R_pub this device generated (before its vault leaves the device) or
   * proved with the words. Genesis commits to this, and to nothing the server
   * reports.
   */
  async setRecoveryPub(
    userId: string,
    recoveryPub: string,
    updatedAt: string,
    tx: Tx,
  ): Promise<void> {
    const res = await tx.execute(
      `UPDATE own_device_admission SET recovery_pub = ?, updated_at = ?
        WHERE user_id = ? AND path = 'genesis'`,
      [recoveryPub, updatedAt, userId],
    );
    if (res.rowsAffected !== 1) {
      // Recording the key is what genesis will commit to; recording it nowhere
      // would let the vault leave the device with nothing here to check the
      // server's answer against.
      throw new Error("setRecoveryPub: this device is not on the genesis path");
    }
    tx.emit(ownAdmissionTopic(userId));
  }

  /** The device is listed: nothing left to wait for. */
  async clear(userId: string, tx: Tx): Promise<void> {
    const res = await tx.execute(`DELETE FROM own_device_admission WHERE user_id = ?`, [userId]);
    if (res.rowsAffected > 0) tx.emit(ownAdmissionTopic(userId));
  }
}
