/**
 * Requests from new devices to join this account, as this device has heard of
 * them (migration 0081). Fed by the account topic, reconciled against
 * `device.join-list`.
 */

import type { Tx } from "@/infrastructure/db";

/**
 * `contested`: the owner approved it by code here, and the account lists that
 * id under a key the code did not confirm. Not approved, and
 * not something a later "approved" event may turn into one.
 *
 * `withdrawn`: the phone started a recovery after asking to join, and the
 * server closed its request. Not pending, so no device is asked to
 * review it; not denied or expired, which it is not.
 *
 * `denying` / `approving`: THIS device queued a deny / an approve that has not
 * landed. Queued is not answered: off the list of requests to
 * answer, never "denied" / "approved", and never put back to pending by the
 * server's list (which says pending until the answer lands — read as pending,
 * the card the owner just answered came back until the event arrived). The
 * server may refuse the answer for good, and then the request is put back
 * (`settleRefusedAnswer`). The server's answer (`device.join_answered`) turns
 * either into what it is.
 */
type JoinRequestStatus =
  | "pending"
  | "approved"
  | "approving"
  | "denied"
  | "denying"
  | "expired"
  | "contested"
  | "withdrawn";

/** The statuses of an answer THIS device queued and the server has not taken yet. */
type QueuedAnswerStatus = "denying" | "approving";

export interface AccountJoinRequestRow {
  user_id: string;
  device_id: string;
  display_name: string;
  platform: string;
  expires_at_ms: number;
  status: JoinRequestStatus;
  revealed: number;
  nonce_a: string | null;
  /** The credential hash `nonce_a` answers (base64) — see migration 0081. */
  pinned_cred_hash: string | null;
  /** The commit `nonce_a` answers (base64). */
  pinned_commit: string | null;
  created_at: string;
  updated_at: string;
}

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class AccountJoinRequestRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The requests THIS device may answer: still waiting for an answer, not past
   * the server's deadline, and sent by another device.
   *
   * This device's own request is in the table (its own `device.join_requested`
   * event is applied like any other) and stays `pending` for a few seconds
   * after the device is admitted, until `device.join_answered` reaches it. In
   * that gap the device is a member of its account and its own request is
   * still pending: read unfiltered, the alert asked it to approve itself. The one place that knows the exclusion is this read; every
   * list of requests to answer goes through it.
   */
  async listPendingFromOtherDevices(
    userId: string,
    thisDeviceId: string,
    nowMs: number,
  ): Promise<AccountJoinRequestRow[]> {
    return this.db.getAll<AccountJoinRequestRow>(
      `SELECT * FROM account_join_requests
        WHERE user_id = ? AND device_id != ? AND status = 'pending' AND expires_at_ms > ?
        ORDER BY created_at DESC`,
      [userId, thisDeviceId, nowMs],
    );
  }

  async find(userId: string, deviceId: string): Promise<AccountJoinRequestRow | null> {
    return this.db.getFresh<AccountJoinRequestRow>(
      `SELECT * FROM account_join_requests WHERE user_id = ? AND device_id = ?`,
      [userId, deviceId],
    );
  }

  /** A request heard of (event or reconcile). Keeps what this device already knows about it. */
  /**
   * A request heard of. The row is ONE request instance, keyed by its
   * `created_at`: the same device asking again after an expiry is a new
   * request, and starts over — pending, unrevealed, with no challenge and no
   * pin (a nonce this device sent for the old request is one the server has
   * already seen, and must never answer the new one).
   *
   * For the same instance, `authoritative` says whether the source KNOWS it is
   * pending now (the server's list) or only that it was asked (an event, which
   * may be a replay arriving after its answer): only the former overrides a
   * local answer.
   */
  async upsertRequested(
    row: Pick<
      AccountJoinRequestRow,
      "user_id" | "device_id" | "display_name" | "platform" | "expires_at_ms" | "created_at"
    > & { revealed?: boolean },
    authoritative: boolean,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO account_join_requests
         (user_id, device_id, display_name, platform, expires_at_ms, status, revealed,
          nonce_a, pinned_cred_hash, pinned_commit, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, NULL, NULL, NULL, ?, ?)
       ON CONFLICT(user_id, device_id) DO UPDATE SET
         display_name  = excluded.display_name,
         platform      = excluded.platform,
         expires_at_ms = excluded.expires_at_ms,
         status = CASE
           WHEN account_join_requests.created_at != excluded.created_at THEN 'pending'
           -- A deny or an approve of this device's on its way is this
           -- device's answer: the server's list says pending until it lands.
           WHEN ? = 1 AND account_join_requests.status NOT IN ('denying', 'approving')
             THEN 'pending'
           ELSE account_join_requests.status END,
         revealed = CASE
           WHEN account_join_requests.created_at != excluded.created_at THEN excluded.revealed
           ELSE MAX(account_join_requests.revealed, excluded.revealed) END,
         nonce_a = CASE
           WHEN account_join_requests.created_at != excluded.created_at THEN NULL
           ELSE account_join_requests.nonce_a END,
         pinned_cred_hash = CASE
           WHEN account_join_requests.created_at != excluded.created_at THEN NULL
           ELSE account_join_requests.pinned_cred_hash END,
         pinned_commit = CASE
           WHEN account_join_requests.created_at != excluded.created_at THEN NULL
           ELSE account_join_requests.pinned_commit END,
         created_at = excluded.created_at,
         updated_at = excluded.updated_at`,
      [
        row.user_id,
        row.device_id,
        row.display_name,
        row.platform,
        row.expires_at_ms,
        row.revealed ? 1 : 0,
        row.created_at,
        row.created_at,
        authoritative ? 1 : 0,
      ],
    );
  }

  /**
   * THIS device answers the request with `nonceA`, pinned to the credential
   * hash and commit it verified (all base64). A different request under the
   * same device id is a different pin, and gets a fresh nonce.
   */
  async recordChallenge(
    userId: string,
    deviceId: string,
    pin: { nonceA: string; credHash: string; commit: string },
    at: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE account_join_requests
          SET nonce_a = ?, pinned_cred_hash = ?, pinned_commit = ?, updated_at = ?
        WHERE user_id = ? AND device_id = ?`,
      [pin.nonceA, pin.credHash, pin.commit, at, userId, deviceId],
    );
  }

  async markRevealed(userId: string, deviceId: string, at: string, tx: Tx): Promise<void> {
    await tx.execute(
      `UPDATE account_join_requests SET revealed = 1, updated_at = ? WHERE user_id = ? AND device_id = ?`,
      [at, userId, deviceId],
    );
  }

  async setStatus(
    userId: string,
    deviceId: string,
    status: JoinRequestStatus,
    at: string,
    tx: Tx,
  ): Promise<void> {
    // A contested request is never turned into an approved one: the server's
    // "approved" is about the link that listed the other key.
    await tx.execute(
      `UPDATE account_join_requests
          SET status = CASE WHEN status = 'contested' AND ? = 'approved' THEN status ELSE ? END,
              updated_at = ?
        WHERE user_id = ? AND device_id = ?`,
      [status, status, at, userId, deviceId],
    );
  }

  /**
   * An answer of this device's the server refused for good: the
   * request goes back to what is true of it. `pending` when the refusal was
   * about THIS phone or something the owner can change (it may not answer:
   * removed, lapsed, a signature that did not verify; the account is full) —
   * the request still waits, and is shown again to be answered; `expired` when
   * the server held no pending request (answered first, or gone), which the
   * next event or reconcile corrects. Only a row still in the `from` state of
   * that answer: an answer the server announced meanwhile is kept, and a deny's
   * refusal never touches an approve on its way (or the other way round).
   */
  async settleRefusedAnswer(
    userId: string,
    deviceId: string,
    from: QueuedAnswerStatus,
    status: "pending" | "expired",
    at: string,
    tx: Tx,
  ): Promise<number> {
    const res = await tx.execute(
      `UPDATE account_join_requests SET status = ?, updated_at = ?
        WHERE user_id = ? AND device_id = ? AND status = ?`,
      [status, at, userId, deviceId, from],
    );
    return res.rowsAffected;
  }

  /** The requests whose answer THIS device queued and the server has not been heard to take. */
  async listQueuedAnswers(
    userId: string,
    tx: Tx,
  ): Promise<Array<{ device_id: string; status: QueuedAnswerStatus }>> {
    return tx.getAll<{ device_id: string; status: QueuedAnswerStatus }>(
      `SELECT device_id, status FROM account_join_requests
        WHERE user_id = ? AND status IN ('denying', 'approving')`,
      [userId],
    );
  }

  /**
   * A queued answer with no row left to send it: its outbox row
   * landed and the server's `device.join_answered` was missed, or the row is
   * gone. Nothing else will ever move it, so it takes what the server's list
   * says now (`reconcileJoinRequests`). Only a row still in `from`.
   */
  async settleUnheldAnswer(
    userId: string,
    deviceId: string,
    from: QueuedAnswerStatus,
    status: "pending" | "approved" | "denied" | "expired",
    at: string,
    tx: Tx,
  ): Promise<number> {
    const res = await tx.execute(
      `UPDATE account_join_requests SET status = ?, updated_at = ?
        WHERE user_id = ? AND device_id = ? AND status = ?`,
      [status, at, userId, deviceId, from],
    );
    return res.rowsAffected;
  }

  /**
   * Reconcile against the server's pending list: anything this device still
   * shows as pending that the server no longer has was answered or expired
   * while this device was not listening. An answer of this device's on its
   * way (`denying`, `approving`) is not touched: the server no longer listing
   * it is that answer landing, and its `device.join_answered` says which.
   */
  async expireAllExcept(
    userId: string,
    pendingDeviceIds: ReadonlyArray<string>,
    at: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE account_join_requests SET status = 'expired', updated_at = ?
        WHERE user_id = ? AND status = 'pending'
          AND device_id NOT IN (SELECT value FROM json_each(?))`,
      [at, userId, JSON.stringify(pendingDeviceIds)],
    );
  }
}
