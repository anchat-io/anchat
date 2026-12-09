/**
 * What a device added to the account has been handed by its sibling (migration
 * 0260).
 *
 * The new device's notice (`OwnHandoverNotice`) is drawn from these facts and nothing else:
 *
 *   - the device joined by approval: `own_handover_in` (written once, at its first listing);
 *   - the account's own profile root is held (`profile_own`);
 *   - the own-device keyring was read under that root: merged at the server's version
 *     (`profile_keyring_state` at the root's epoch), or the account holds none yet
 *     (`keyring_none_epoch` at the root's epoch) — two facts, never one;
 *   - the groups of the hand-over have landed: the hand-over said how many it carried
 *     (`handover.groups`, decision N4: `groups_expected`, the larger of two sources), and this
 *     device holds that many groups — each one it holds a member secret of, or whose log here
 *     has ended (left, deleted, moved: settled, not owed). Zero handed is landed at once;
 *     nothing said yet is not landed;
 *   - the account's own doors are held (the `own-doors` record);
 *   - the hand-over's history keys: how many parts its package has (`handover.groups`
 *     `key_parts`, zero included; `key_parts_said` 0 when a count came without it, an approver
 *     on an earlier build), and the parts applied here (`own_handover_key_parts`, migration
 *     0363): a package is complete with all its parts, either of two packages enough;
 *   - this device's ask for the root is in the sibling's mailbox (`ask_deposited_at_ms`, written
 *     where the ask's row settles `sent`): what tells "the sibling has not answered" from "on its
 *     way".
 *
 * Every read takes `via`: a transaction's `tx`, or "fresh" for the hook that must see a commit
 * that just landed. Every write emits `OWN_HANDOVER_CHANGED` after its commit.
 */

import type { ReadVia, SqlArg, Tx } from "@/infrastructure/db";

/** Emitted (after commit) by every write here: the notice reads its facts again. */
export const OWN_HANDOVER_CHANGED = "own_handover_changed";

export interface OwnHandoverExpected {
  fromDeviceId: string;
  fromDeviceName: string;
  listedAtMs: number;
  askDepositedAtMs: number | null;
  completedAtMs: number | null;
}

/** The own-device keyring, as this device has read it under the root it holds. */
export type OwnKeyringRead = "merged" | "none-yet" | "not-read";

export interface OwnHandoverFacts {
  expected: OwnHandoverExpected | null;
  rootHeld: boolean;
  keyring: OwnKeyringRead;
  /** How many groups the hand-over said it carried; null until it said. */
  groupsExpected: number | null;
  /** Groups this device holds a member secret of, or whose log here ended. */
  groupsHeld: number;
  ownDoorsHeld: boolean;
  /** How many parts the hand-over's key package has; null until a count said it. */
  keyPartsExpected: number | null;
  /**
   * Whether a count said the parts: 1 said, 0 a count came without the field (an approver on
   * an earlier build, whose hand-over carries no package), null no count yet.
   */
  keyPartsSaid: 0 | 1 | null;
  /** Some package has all its parts applied here. */
  keyPackageComplete: boolean;
}

interface DbHandle {
  getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
}

interface ExpectedRow {
  from_device_id: string;
  from_device_name: string;
  listed_at_ms: number;
  ask_deposited_at_ms: number | null;
  keyring_none_epoch: number | null;
  groups_expected: number | null;
  completed_at_ms: number | null;
  key_parts_expected: number | null;
  key_parts_said: number | null;
}

const num = (v: number | null): number | null => (v === null ? null : Number(v));

/**
 * Some package has all its parts applied here: one ordered walk of the parts' key (package, part),
 * grouped as it goes, ending at the first package found complete (held by
 * `own-device-handover.test.ts`'s plan).
 */
export const KEY_PACKAGE_COMPLETE_SQL = `SELECT 1 AS c FROM own_handover_key_parts
  GROUP BY package_id HAVING COUNT(*) >= MAX(part_count) LIMIT 1`;

/** The facts of a device owed no hand-over. */
const NO_HANDOVER: OwnHandoverFacts = {
  expected: null,
  rootHeld: false,
  keyring: "not-read",
  groupsExpected: null,
  groupsHeld: 0,
  ownDoorsHeld: false,
  keyPartsExpected: null,
  keyPartsSaid: null,
  keyPackageComplete: false,
};

export class OwnHandoverRepository {
  constructor(private readonly db: DbHandle) {}

  private one<T>(sql: string, args: readonly SqlArg[], via: ReadVia): Promise<T | null> {
    return via === "fresh" ? this.db.getFresh<T>(sql, args) : via.get<T>(sql, args);
  }

  /** This device joined by approval: it is owed a hand-over from `from.deviceId`. Once. */
  async expect(
    userId: string,
    from: { deviceId: string; deviceName: string },
    listedAtMs: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO own_handover_in (user_id, from_device_id, from_device_name, listed_at_ms)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO NOTHING`,
      [userId, from.deviceId, from.deviceName, listedAtMs],
    );
    tx.emit(OWN_HANDOVER_CHANGED);
  }

  /**
   * This device's ask for the root is in `deviceId`'s mailbox (its row settled `sent`). Kept only
   * for the device the hand-over is expected from, and only the first time.
   */
  async askDeposited(userId: string, deviceId: string, nowMs: number, tx: Tx): Promise<void> {
    const { rowsAffected } = await tx.execute(
      `UPDATE own_handover_in SET ask_deposited_at_ms = ?
        WHERE user_id = ? AND from_device_id = ? AND ask_deposited_at_ms IS NULL`,
      [nowMs, userId, deviceId],
    );
    if (rowsAffected > 0) tx.emit(OWN_HANDOVER_CHANGED);
  }

  /** A keyring read under the root of `epoch` answered that the account holds none yet. */
  async keyringNone(userId: string, epoch: number, tx: Tx): Promise<void> {
    const { rowsAffected } = await tx.execute(
      `UPDATE own_handover_in SET keyring_none_epoch = ?
        WHERE user_id = ? AND completed_at_ms IS NULL`,
      [epoch, userId],
    );
    if (rowsAffected > 0) tx.emit(OWN_HANDOVER_CHANGED);
  }

  /** An own device's hand-over carried `groups` groups: the larger count of two sources stands. */
  async groupsHanded(userId: string, groups: number, tx: Tx): Promise<void> {
    const { rowsAffected } = await tx.execute(
      `UPDATE own_handover_in SET groups_expected = MAX(COALESCE(groups_expected, 0), ?)
        WHERE user_id = ? AND (groups_expected IS NULL OR groups_expected < ?)`,
      [groups, userId, groups],
    );
    if (rowsAffected > 0) tx.emit(OWN_HANDOVER_CHANGED);
  }

  /**
   * A hand-over's count said how many parts its key package has (`parts`), or came without the
   * field (`null`: an approver on an earlier build). Said: the larger of two sources stands. Not
   * said: recorded only while nothing was said.
   */
  async keyPartsSaid(userId: string, parts: number | null, tx: Tx): Promise<void> {
    const { rowsAffected } =
      parts === null
        ? await tx.execute(
            `UPDATE own_handover_in SET key_parts_said = 0
              WHERE user_id = ? AND key_parts_said IS NULL`,
            [userId],
          )
        : await tx.execute(
            `UPDATE own_handover_in
                SET key_parts_said = 1,
                    key_parts_expected = MAX(COALESCE(key_parts_expected, 0), ?)
              WHERE user_id = ?
                AND (key_parts_said IS NOT 1 OR key_parts_expected IS NULL
                     OR key_parts_expected < ?)`,
            [parts, userId, parts],
          );
    if (rowsAffected > 0) tx.emit(OWN_HANDOVER_CHANGED);
  }

  /** A part of an own device's key package was applied here, in its apply transaction. */
  async keyPartApplied(
    part: { packageId: string; partIndex: number; partCount: number },
    tx: Tx,
  ): Promise<void> {
    const { rowsAffected } = await tx.execute(
      `INSERT OR IGNORE INTO own_handover_key_parts (package_id, part_index, part_count)
       VALUES (?, ?, ?)`,
      [part.packageId, part.partIndex, part.partCount],
    );
    if (rowsAffected > 0) tx.emit(OWN_HANDOVER_CHANGED);
  }

  /** Every fact had landed: the notice is done, for good. Only over an open row. */
  async markComplete(userId: string, nowMs: number, tx: Tx): Promise<boolean> {
    const { rowsAffected } = await tx.execute(
      `UPDATE own_handover_in SET completed_at_ms = ?
        WHERE user_id = ? AND completed_at_ms IS NULL`,
      [nowMs, userId],
    );
    if (rowsAffected > 0) tx.emit(OWN_HANDOVER_CHANGED);
    return rowsAffected > 0;
  }

  /**
   * Whether a hand-over to this device is open: it joined by approval and the hand-over has not
   * completed. One lookup by key: what the notice asks before it reads anything else.
   */
  async owed(userId: string, via: ReadVia): Promise<boolean> {
    return (
      (await this.one<{ n: number }>(
        `SELECT 1 AS n FROM own_handover_in WHERE user_id = ? AND completed_at_ms IS NULL`,
        [userId],
        via,
      )) !== null
    );
  }

  async facts(userId: string, via: ReadVia): Promise<OwnHandoverFacts> {
    const row = await this.one<ExpectedRow>(
      `SELECT from_device_id, from_device_name, listed_at_ms, ask_deposited_at_ms,
              keyring_none_epoch, groups_expected, completed_at_ms,
              key_parts_expected, key_parts_said
         FROM own_handover_in WHERE user_id = ?`,
      [userId],
      via,
    );
    const expected: OwnHandoverExpected | null = row
      ? {
          fromDeviceId: row.from_device_id,
          fromDeviceName: row.from_device_name,
          listedAtMs: Number(row.listed_at_ms),
          askDepositedAtMs: num(row.ask_deposited_at_ms),
          completedAtMs: num(row.completed_at_ms),
        }
      : null;
    // No hand-over to this device: nothing else is read for it (every reader of these facts
    // asks the rest only of a hand-over that is expected).
    if (!expected) return NO_HANDOVER;
    const root = await this.one<{ epoch: number }>(
      `SELECT epoch FROM profile_own WHERE user_id = ?`,
      [userId],
      via,
    );
    const rootEpoch = root ? Number(root.epoch) : null;
    let keyring: OwnKeyringRead = "not-read";
    if (rootEpoch !== null) {
      const merged = await this.one<{ c: number }>(
        `SELECT 1 AS c FROM profile_keyring_state WHERE user_id = ? AND epoch = ?`,
        [userId, rootEpoch],
        via,
      );
      if (merged) keyring = "merged";
      else if (num(row?.keyring_none_epoch ?? null) === rootEpoch) keyring = "none-yet";
    }
    const held = await this.one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM (
         SELECT conversation_id FROM group_log_member_secrets WHERE kind = 'member'
         UNION
         SELECT conversation_id FROM group_logs WHERE state <> 'live'
       )`,
      [],
      via,
    );
    const doors = await this.one<{ c: number }>(
      `SELECT 1 AS c FROM account_records_local
        WHERE kind = 'own-doors' AND key = 'self' AND deleted = 0`,
      [],
      via,
    );
    const complete = await this.one<{ c: number }>(KEY_PACKAGE_COMPLETE_SQL, [], via);
    const said = num(row?.key_parts_said ?? null);
    return {
      expected,
      rootHeld: rootEpoch !== null,
      keyring,
      groupsExpected: num(row?.groups_expected ?? null),
      groupsHeld: Number(held?.n ?? 0),
      ownDoorsHeld: doors !== null,
      keyPartsExpected: num(row?.key_parts_expected ?? null),
      keyPartsSaid: said === null ? null : said === 0 ? 0 : 1,
      keyPackageComplete: complete !== null,
    };
  }
}

/** The outbox key of this device's ask for the account's root, to one sibling (`ownerKeyMissing`). */
export function ownRootAskKey(userId: string, deviceId: string): string {
  return `profile.want:${userId}:own:${deviceId}`;
}
