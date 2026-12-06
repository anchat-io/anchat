/**
 * Every device id a verified roster chain has ever revoked (migration
 * 0079) — for peers and for our own account alike.
 *
 * A revoked device must never become active again. The latest roster cannot
 * say so on its own: "clear from Removed" drops the revoked entry, and after it
 * nothing in the current link remembers the id. This set only grows, and only
 * from links the chain rule accepted.
 */
import type { ReadVia, Tx } from "@/infrastructure/db";
import type { DepartureKind } from "@/data/crypto/v2/ownRoster";
import { fromBase64, toBase64 } from "@/data/crypto/utils/encoding";

/** One of our devices a verified link took off: why, and the keys the link before listed it under. */
export interface Departure {
  deviceId: string;
  kind: DepartureKind;
  /** `keys_hash` of the entry the link before listed. */
  keysHash: Uint8Array;
}

/**
 * What the set holds of one id: absent (no accepted link revoked it), or
 * revoked — with the keys it was last listed under, or null when the walk
 * that took it off predates migration 0159 or it is a peer's.
 */
type RevokedIdRecord = { listedKeysHash: Uint8Array | null } | null;

interface DbHandle {
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  getAllFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
}

export class RosterRevokedIdRepository {
  constructor(private readonly db: DbHandle) {}

  async list(userId: string, via?: ReadVia): Promise<Set<string>> {
    const sql = `SELECT device_id FROM roster_revoked_ids WHERE user_id = ?`;
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<{ device_id: string }>(sql, [userId])
        : via
          ? await via.getAll<{ device_id: string }>(sql, [userId])
          : await this.db.getAll<{ device_id: string }>(sql, [userId]);
    return new Set(rows.map(r => r.device_id));
  }

  /**
   * Why each of our own devices left (migration 0107), keyed by device id.
   * Only judged rows: a device absent here was not judged, which is neither
   * fact and must never be shown as one.
   */
  async departures(userId: string, via?: ReadVia): Promise<Map<string, DepartureKind>> {
    const sql = `SELECT device_id, stop_kind FROM roster_revoked_ids
                  WHERE user_id = ? AND stop_kind IS NOT NULL`;
    type Row = { device_id: string; stop_kind: DepartureKind };
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<Row>(sql, [userId])
        : via
          ? await via.getAll<Row>(sql, [userId])
          : await this.db.getAll<Row>(sql, [userId]);
    return new Map(rows.map(r => [r.device_id, r.stop_kind]));
  }

  /**
   * The id in the set, and the keys our chain last listed it under (migration
   * 0159): what a device ending a removed device's gateway session checks the
   * server's pairing against. Never the server's word.
   */
  async revokedRecord(userId: string, deviceId: string, via?: ReadVia): Promise<RevokedIdRecord> {
    const sql = `SELECT listed_keys_hash FROM roster_revoked_ids WHERE user_id = ? AND device_id = ?`;
    type Row = { listed_keys_hash: string | null };
    const rows =
      via === "fresh"
        ? await this.db.getAllFresh<Row>(sql, [userId, deviceId])
        : via
          ? await via.getAll<Row>(sql, [userId, deviceId])
          : await this.db.getAll<Row>(sql, [userId, deviceId]);
    if (rows.length === 0) return null;
    const listed = rows[0].listed_keys_hash;
    return { listedKeysHash: listed === null ? null : fromBase64(listed) };
  }

  /**
   * Record why devices left, and the keys the link before listed each under,
   * as judged from the verified link that took them off.
   * Judged once: a row that already says why, or holds the keys, keeps them.
   */
  async recordDepartures(
    userId: string,
    departures: ReadonlyArray<Departure>,
    tx: Tx,
  ): Promise<void> {
    for (const d of departures) {
      await tx.execute(
        `INSERT INTO roster_revoked_ids (user_id, device_id, stop_kind, listed_keys_hash) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, device_id) DO UPDATE
            SET stop_kind = COALESCE(roster_revoked_ids.stop_kind, excluded.stop_kind),
                listed_keys_hash = COALESCE(roster_revoked_ids.listed_keys_hash, excluded.listed_keys_hash)
          WHERE roster_revoked_ids.stop_kind IS NULL OR roster_revoked_ids.listed_keys_hash IS NULL`,
        [userId, d.deviceId, d.kind, toBase64(d.keysHash)],
      );
    }
  }

  /**
   * Add ids to the set. Idempotent; never removes.
   *
   * `seenAtIso` is when this device accepted the link that revokes them
   * (migration 0162): what the prune of a revoked device's sender chains counts
   * its window from. Set once — an id already in the set keeps the
   * time it was first seen, and one that is there with no time (recorded by
   * `recordDepartures` first) is given it.
   */
  async addAll(
    userId: string,
    deviceIds: Iterable<string>,
    tx: Tx,
    seenAtIso: string,
  ): Promise<void> {
    for (const deviceId of deviceIds) {
      await tx.execute(
        `INSERT INTO roster_revoked_ids (user_id, device_id, revoked_seen_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id, device_id) DO UPDATE
            SET revoked_seen_at = excluded.revoked_seen_at
          WHERE roster_revoked_ids.revoked_seen_at IS NULL`,
        [userId, deviceId, seenAtIso],
      );
    }
  }
}
