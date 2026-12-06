/**
 * The baseline this device compares its own account roster against
 * (migration 0034).
 *
 * Separate from `PeerTrustRepository` on purpose. That one holds what this
 * device believes about OTHER accounts, and every rule in it — trust on first
 * use, pinning, rollback rejection — is about a party we cannot vouch for.
 * This is about our own account, where none of those apply: we derive our own
 * identity key and never need to pin it. Two different questions, kept apart so
 * neither borrows the other's reasoning.
 */

import { parseDeviceIds, serializeDeviceIds } from "@/data/crypto/v2/ownRosterDiff";
import type { ReadVia, Tx } from "@/infrastructure/db";

export interface OwnRosterSeenRow {
  user_id: string;
  roster_version: number;
  /** Sorted, comma-joined. Compared wholesale, never queried into. */
  device_ids: string;
  seen_at: string;
  /** Additions the user has not acknowledged. Empty when nothing is pending. */
  pending_device_ids: string;
  /**
   * When the account's roster was found to have revoked THIS device. Null
   * while the device is current. Recorded locally so the message survives
   * being offline — a device shut out of the account cannot be made to reach
   * the server to find out why.
   */
  self_revoked_at: string | null;
  /**
   * The account's signed roster exactly as served (migration 0056), and the
   * account signature over it. Null until a review has recorded one — "not
   * recorded yet", never "no other devices"; see `ownMemberTrust`.
   */
  roster_blob: string | null;
  account_sig: string | null;
  /** The recorded link's co-signature; the next link's hash covers it. */
  cosig: string | null;
  /** H(genesis) of our own chain, base64 — pinned on first acceptance. */
  root_hash: string | null;
  /**
   * When this device found its own id listed under a credential that is not
   * its own (migration 0083). Final, like a removal; a different fact.
   */
  self_displaced_at: string | null;
  /**
   * Devices the owner approved by code here, found listed under another key
   * (migration 0083). Comma-joined. "That was me" never accepts one.
   */
  contested_device_ids: string;
  /**
   * When this device verified a vanish of its account signed by one of the
   * account's devices (migration 0085). Final.
   */
  account_vanished_at: string | null;
  /**
   * When this device found itself lapsed — unused past its credential's window,
   * with no way to revive (migration 0103). Final. Optional in the
   * type: the review's record never sets it, only `markSelfLapsed` does.
   */
  self_lapsed_at?: string | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** The write-handle read — see `ReadVia` and LocalDb.getFresh. */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

export class OwnRosterRepository {
  constructor(private readonly db: DbHandle) {}

  async find(userId: string, via?: ReadVia): Promise<OwnRosterSeenRow | null> {
    const sql = `SELECT * FROM own_roster_seen WHERE user_id = ?`;
    // The ordinary read connection unless the caller named another (`ReadVia`).
    if (via === "fresh") return this.db.getFresh<OwnRosterSeenRow>(sql, [userId]);
    if (via) return via.get<OwnRosterSeenRow>(sql, [userId]);
    return this.db.get<OwnRosterSeenRow>(sql, [userId]);
  }

  /**
   * Record what the roster looks like now, carrying any unacknowledged
   * additions forward.
   *
   * `pending_device_ids` is written by the caller rather than computed here,
   * because whether an addition is outstanding depends on what the user has
   * already dismissed — a decision, not a fact about the rows.
   */
  async record(row: OwnRosterSeenRow, tx: Tx): Promise<boolean> {
    // Never backwards: two reviews racing must not let the older fetch land
    // last. Equal is allowed — the same version recorded again with its signed
    // blob (a row written before migration 0056). True when it landed.
    const result = await tx.execute(
      `INSERT INTO own_roster_seen
         (user_id, roster_version, device_ids, seen_at, pending_device_ids, self_revoked_at,
          roster_blob, account_sig, cosig, root_hash, self_displaced_at, contested_device_ids,
          account_vanished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         roster_version     = excluded.roster_version,
         device_ids         = excluded.device_ids,
         seen_at            = excluded.seen_at,
         pending_device_ids = excluded.pending_device_ids,
         self_revoked_at    = excluded.self_revoked_at,
         roster_blob        = excluded.roster_blob,
         account_sig        = excluded.account_sig,
         cosig              = excluded.cosig,
         -- The root is pinned once and never replaced.
         root_hash          = COALESCE(own_roster_seen.root_hash, excluded.root_hash),
         -- Displacement is final: once recorded it is never cleared.
         self_displaced_at  = COALESCE(own_roster_seen.self_displaced_at, excluded.self_displaced_at),
         contested_device_ids = excluded.contested_device_ids,
         -- A verified vanish is final.
         account_vanished_at = COALESCE(own_roster_seen.account_vanished_at, excluded.account_vanished_at)
       WHERE own_roster_seen.roster_version <= excluded.roster_version`,
      [
        row.user_id,
        row.roster_version,
        row.device_ids,
        row.seen_at,
        row.pending_device_ids,
        row.self_revoked_at,
        row.roster_blob,
        row.account_sig,
        row.cosig,
        row.root_hash,
        row.self_displaced_at,
        row.contested_device_ids,
        row.account_vanished_at,
      ],
    );
    if (result.rowsAffected === 0) return false;
    // When this device first held this version of its own roster: a
    // sibling's retry is judged against it, as a peer's is against theirs.
    await tx.execute(
      `INSERT OR IGNORE INTO roster_held_versions (user_id, roster_version, held_from)
       VALUES (?, ?, ?)`,
      [row.user_id, row.roster_version, row.seen_at],
    );
    return true;
  }

  /**
   * Record that this device has been revoked by its own account.
   *
   * Written on its own rather than through `record`, because the revoked path
   * returns before any roster comparison happens — there is nothing to record
   * about a roster this device is no longer part of.
   */
  async markSelfRevoked(userId: string, revokedAt: string, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO own_roster_seen
         (user_id, roster_version, device_ids, seen_at, pending_device_ids, self_revoked_at)
       VALUES (?, 0, '', ?, '', ?)
       ON CONFLICT(user_id) DO UPDATE SET self_revoked_at = excluded.self_revoked_at`,
      [userId, revokedAt, revokedAt],
    );
  }

  /**
   * Record that this device found its own id listed under a credential that
   * is not its own. Like `markSelfRevoked`, written on
   * its own: a displaced device records nothing else about the roster. Never
   * overwritten once set.
   */
  async markSelfDisplaced(userId: string, displacedAt: string, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO own_roster_seen
         (user_id, roster_version, device_ids, seen_at, pending_device_ids, self_displaced_at)
       VALUES (?, 0, '', ?, '', ?)
       ON CONFLICT(user_id) DO UPDATE SET
         self_displaced_at = COALESCE(own_roster_seen.self_displaced_at, excluded.self_displaced_at)`,
      [userId, displacedAt, displacedAt],
    );
  }

  /**
   * Record that this device has lapsed: unused past its
   * credential's window, and not the primary that may revive alone. Written on
   * its own, never overwritten once set — the id can never be listed again.
   */
  async markSelfLapsed(userId: string, lapsedAt: string, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO own_roster_seen
         (user_id, roster_version, device_ids, seen_at, pending_device_ids, self_lapsed_at)
       VALUES (?, 0, '', ?, '', ?)
       ON CONFLICT(user_id) DO UPDATE SET
         self_lapsed_at = COALESCE(own_roster_seen.self_lapsed_at, excluded.self_lapsed_at)`,
      [userId, lapsedAt, lapsedAt],
    );
  }

  /**
   * Record that this device VERIFIED a vanish of its account —
   * a statement one of the account's devices signed, checked against the
   * roster this device verified. Never on the server's word. Final.
   */
  async markAccountVanished(userId: string, vanishedAt: string, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO own_roster_seen
         (user_id, roster_version, device_ids, seen_at, pending_device_ids, account_vanished_at)
       VALUES (?, 0, '', ?, '', ?)
       ON CONFLICT(user_id) DO UPDATE SET
         account_vanished_at = COALESCE(own_roster_seen.account_vanished_at, excluded.account_vanished_at)`,
      [userId, vanishedAt, vanishedAt],
    );
  }

  /**
   * One device is no longer asked about: the owner answered for it, or THIS
   * device removed it. Nothing clears the list
   * wholesale — a device removed behind the owner's back, or one that joined
   * after the screen was drawn, must not take its warning with another's
   * answer. The recorded device set is untouched: this is a statement about
   * the warning, not about the roster.
   */
  async acknowledgeDevice(userId: string, deviceId: string, tx: Tx): Promise<void> {
    const row = await tx.get<{ pending_device_ids: string; contested_device_ids: string }>(
      `SELECT pending_device_ids, contested_device_ids FROM own_roster_seen WHERE user_id = ?`,
      [userId],
    );
    if (!row) return;
    // A contested device is listed under a key the owner did not confirm: no
    // answer by id can accept it. Refused out loud — "refused" and "done" must
    // not look alike to the caller. Only its removal settles it — the review
    // drops it once the roster no longer lists it.
    if (parseDeviceIds(row.contested_device_ids).includes(deviceId)) {
      throw new Error(
        `OwnRosterRepository.acknowledgeDevice: ${deviceId} is contested; only its removal settles it`,
      );
    }
    const remaining = parseDeviceIds(row.pending_device_ids).filter(id => id !== deviceId);
    await tx.execute(`UPDATE own_roster_seen SET pending_device_ids = ? WHERE user_id = ?`, [
      serializeDeviceIds(remaining),
      userId,
    ]);
  }

  /**
   * Record that the owner approved `deviceId` by code here and the account
   * lists it under a different key. It stays outstanding — and "That was me"
   * cannot clear it — until the device is no longer listed.
   */
  async contestDevice(userId: string, deviceId: string, tx: Tx): Promise<void> {
    const row = await tx.get<{ pending_device_ids: string; contested_device_ids: string }>(
      `SELECT pending_device_ids, contested_device_ids FROM own_roster_seen WHERE user_id = ?`,
      [userId],
    );
    if (!row) {
      throw new Error("OwnRosterRepository.contestDevice: no own roster recorded for this account");
    }
    const contested = new Set(parseDeviceIds(row.contested_device_ids));
    const pending = new Set(parseDeviceIds(row.pending_device_ids));
    contested.add(deviceId);
    pending.add(deviceId);
    await tx.execute(
      `UPDATE own_roster_seen SET contested_device_ids = ?, pending_device_ids = ? WHERE user_id = ?`,
      [serializeDeviceIds([...contested]), serializeDeviceIds([...pending]), userId],
    );
  }
}
