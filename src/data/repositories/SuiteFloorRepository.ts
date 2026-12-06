/**
 * The pair's session-suite floor, and the marks that must outlive a session
 * (migration 0291).
 *
 * ONE ROW PER PEER DEVICE, OUTSIDE THE SESSION BLOB. A session is pruned,
 * evicted and replaced; the floor a pair reached must not go with it, or a
 * gateway that serves an old prekey after a replacement walks the pair back to
 * suite 1. The same holds for the two marks kept beside it:
 *
 *   floor              the lowest suite a session with that device may run
 *                      under. No row is suite 1 — the lowest, the floor of a
 *                      pair that never confirmed anything higher. `raise` never
 *                      lowers it.
 *   pq_replaced_at     when a session with that device was last replaced for its
 *                      braid (the replacement cap, `PqReplacementCapPort`). The 24-hour rule
 *                      is `pqReplacement.capAllows`; this only stores the time.
 *   suites_checked_at  when the device's served advertisement was last compared
 *                      with the session (at most once a day).
 *
 * EVERY METHOD TAKES ITS `tx` (or, for a read and the check mark, the caller's
 * `ReadVia`: "fresh" only from outside a transaction, the lane
 * rule). Inside a transaction the only way to the database is `tx`.
 */

import type { ReadVia, Tx } from "@/infrastructure/db";
import type { PeerDevice, PqReplacementCapPort } from "@/core/use-cases/session/pqReplacement";

/** The floor of a pair no session ever confirmed above suite 1: the lowest suite. */
export const LOWEST_SUITE_FLOOR = 1;

interface FloorRow {
  floor: number;
  pq_replaced_at: number | null;
  suites_checked_at: number | null;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/** The three facts a send and an open read of one peer device. */
export interface PeerDeviceSuiteMarks {
  floor: number;
  /** ms; null = never replaced for its braid. */
  pqReplacedAt: number | null;
  /** ms; null = the advertisement was never compared. */
  suitesCheckedAt: number | null;
}

/** What a session reader needs of the floors (`decryptDirectMessage`, `encryptDirectMessage`). */
export type SuiteFloorReader = Pick<
  SuiteFloorRepository,
  "floorOf" | "marksOf" | "pqReplacedAt" | "recordPqReplacement" | "markSuitesChecked"
>;

/**
 * What a CALL reads of the floors: the floor alone, read-only. A call's
 * sessions live in memory for one call (`CallSessionStore`), so a call never raises a
 * floor and records no cap; it is judged against the floor the pair's message sessions
 * reached, so a call cannot run a pair below it.
 */
export type ReadOnlySuiteFloors = Pick<SuiteFloorReader, "floorOf">;

export class SuiteFloorRepository implements PqReplacementCapPort {
  constructor(private readonly db: DbHandle) {}

  private async row(peer: PeerDevice, via: ReadVia): Promise<FloorRow | null> {
    const sql = `SELECT floor, pq_replaced_at, suites_checked_at FROM peer_device_suite_floor
                  WHERE peer_user_id = ? AND peer_device_id = ?`;
    const args = [peer.userId, peer.deviceId];
    return via === "fresh" ? this.db.getFresh<FloorRow>(sql, args) : via.get<FloorRow>(sql, args);
  }

  /** The floor held for the peer device: suite 1 when no session ever raised it. */
  async floorOf(peer: PeerDevice, via: ReadVia): Promise<number> {
    const row = await this.row(peer, via);
    return row ? requireFloor(row.floor) : LOWEST_SUITE_FLOOR;
  }

  /** The floor and both marks, in one read. */
  async marksOf(peer: PeerDevice, via: ReadVia): Promise<PeerDeviceSuiteMarks> {
    const row = await this.row(peer, via);
    if (!row) return { floor: LOWEST_SUITE_FLOOR, pqReplacedAt: null, suitesCheckedAt: null };
    return {
      floor: requireFloor(row.floor),
      pqReplacedAt: row.pq_replaced_at,
      suitesCheckedAt: row.suites_checked_at,
    };
  }

  /**
   * Raise the floor to `suite` — never lowers it: a floor at or above `suite`
   * is left as it is, `raised_at` included. In the transaction that commits the
   * confirmation of a session under `suite`.
   */
  async raise(peer: PeerDevice, suite: number, atIso: string, tx: Tx): Promise<void> {
    const floor = requireFloor(suite);
    // MUTATION: `WHERE floor < excluded.floor` dropped — a confirmed suite-1
    // session lowers a pair that reached suite 2 back to 1.
    await tx.execute(
      `INSERT INTO peer_device_suite_floor (peer_user_id, peer_device_id, floor, raised_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (peer_user_id, peer_device_id) DO UPDATE
          SET floor = excluded.floor, raised_at = excluded.raised_at
        WHERE peer_device_suite_floor.floor < excluded.floor`,
      [peer.userId, peer.deviceId, floor, atIso],
    );
  }

  /** `PqReplacementCapPort`: ms of the last braid replacement, null = never. */
  async pqReplacedAt(peer: PeerDevice, via: ReadVia): Promise<number | null> {
    return (await this.row(peer, via))?.pq_replaced_at ?? null;
  }

  /**
   * `PqReplacementCapPort`: record a braid replacement at `atMs`, in the
   * replacement's own transaction. Creates the row when there is none; never
   * touches the floor.
   */
  async recordPqReplacement(peer: PeerDevice, atMs: number, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO peer_device_suite_floor (peer_user_id, peer_device_id, pq_replaced_at)
       VALUES (?, ?, ?)
       ON CONFLICT (peer_user_id, peer_device_id) DO UPDATE SET pq_replaced_at = excluded.pq_replaced_at`,
      [peer.userId, peer.deviceId, atMs],
    );
  }

  /**
   * The advertisement was compared at `atMs`. "fresh" from a
   * send outside any transaction (a bare write, in its turn on the lane); the
   * send's `tx` from inside one. Never touches the floor.
   */
  async markSuitesChecked(peer: PeerDevice, atMs: number, via: ReadVia): Promise<void> {
    const sql = `INSERT INTO peer_device_suite_floor (peer_user_id, peer_device_id, suites_checked_at)
                 VALUES (?, ?, ?)
                 ON CONFLICT (peer_user_id, peer_device_id) DO UPDATE SET suites_checked_at = excluded.suites_checked_at`;
    const args = [peer.userId, peer.deviceId, atMs];
    if (via === "fresh") await this.db.execute(sql, args);
    else await via.execute(sql, args);
  }

  /** The peer device left its roster: its floor and marks go with its sessions. */
  async eraseForDevice(peer: PeerDevice, tx: Tx): Promise<void> {
    await tx.execute(
      `DELETE FROM peer_device_suite_floor WHERE peer_user_id = ? AND peer_device_id = ?`,
      [peer.userId, peer.deviceId],
    );
  }

  /**
   * Every device of the account but `keepDeviceIds` — with the sessions a
   * roster that dropped devices drops (`RatchetSessionRepository.deleteForPeerExcept`).
   */
  async eraseForUserExcept(
    peerUserId: string,
    keepDeviceIds: readonly string[],
    tx: Tx,
  ): Promise<number> {
    return eraseSuiteFloorsExcept(peerUserId, keepDeviceIds, tx);
  }

  /** A vanished account: every floor and mark held for its devices. */
  async eraseForUser(peerUserId: string, tx: Tx): Promise<void> {
    await eraseSuiteFloorsForUser(peerUserId, tx);
  }
}

function requireFloor(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 1 || (value as number) > 16) {
    throw new Error(`peer_device_suite_floor: ${String(value)} is not a session suite`);
  }
  return value as number;
}

/**
 * The floors of every device of the account but `keepDeviceIds`: the statement
 * the sessions' own erase runs beside (`deleteForPeerExcept`), so a device that
 * left its roster takes its floor and marks with its sessions, in that
 * transaction, from every caller that drops sessions (`refreshPeerTrust`,
 * `reviewOwnRoster`, `maintainOwnDevice`). An empty list keeps none.
 */
export async function eraseSuiteFloorsExcept(
  peerUserId: string,
  keepDeviceIds: readonly string[],
  tx: Tx,
): Promise<number> {
  const result = await tx.execute(
    `DELETE FROM peer_device_suite_floor
      WHERE peer_user_id = ? AND peer_device_id NOT IN (${keepDeviceIds.map(() => "?").join(", ")})`,
    [peerUserId, ...keepDeviceIds],
  );
  return result.rowsAffected;
}

/** Every floor and mark held for the account's devices: a vanish's purge (`purgeUserLocally`). */
export async function eraseSuiteFloorsForUser(peerUserId: string, tx: Tx): Promise<void> {
  await tx.execute(`DELETE FROM peer_device_suite_floor WHERE peer_user_id = ?`, [peerUserId]);
}
