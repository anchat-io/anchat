/**
 * Where a recovery (or a join that restores from siblings) stands on this device (migration
 * 0294). The "Restoring your account…" cover is drawn from
 * these facts and nothing else — never a timer:
 *
 *   - the roster lists this device (`own_device_listed`, written in the commit that begins the
 *     restore: `beginAccountRestore`, `ensureDeviceIdentity`);
 *   - the account's own profile was applied, or its fields laid under a queued publish
 *     (`profile_ms`, `ProfileSync`), or the server holds none (`profile-not-published`); a
 *     refusal of the own blob is a failure by its state's name;
 *   - the profile's wait for another device of the account, named: a join's ask for
 *     the root in its sibling's mailbox (`own_handover_in.ask_deposited_at_ms`), a recovery's ask
 *     to a kept device settled (`profile.want:<user>:own:%`, SYNCED); when this device could
 *     first be answered (`serving_ms`, its own door pool on the server: `noteRestoreServing`);
 *     and when another device took the ask up (`ask_taken_ms`, `handover.taken`:
 *     `noteRestoreAskTaken`);
 *   - the snapshot finished (`snapshot_ms`, `finishSnapshotRun`) or failed (`snapshot_error`);
 *   - a join only, the hand-over's history: the hand-over landed (`OwnHandoverRepository.facts`:
 *     root, keyring, groups, doors), its key package's parts all arrived or it said none
 *     (`key_parts_*`, `own_handover_key_parts`), every conversation the package named
 *     reconciled since (`archive_open_owed` empty), and whether the account lists another device
 *     at all (`own_roster_seen`);
 *   - a recovery only: the group index read answered (`group_log_way_back_read`: entries, empty,
 *     unknown, none, or failed by name) and every log it named read or failed by name
 *     (`group_log_way_back_logs`).
 *
 * Not waited on: contact doors, a co-member's announce (a group arriving later shows as a
 * restoring row in the chat list). Every writer emits `GROUP_RESTORE_CHANGED` after its commit.
 */

import type { ReadVia, SqlArg, Tx } from "@/infrastructure/db";
import {
  OwnHandoverRepository,
  ownRootAskKey,
  type OwnHandoverFacts,
} from "./OwnHandoverRepository";

/** Emitted (after commit) by every writer of a restore fact: the cover reads them again. */
export const GROUP_RESTORE_CHANGED = "account_restore_changed";

/** The snapshot run finished on this device (after its commit): what it stored can be read. */
export const RESTORE_SNAPSHOT_FINISHED = "restore_snapshot_finished";

/** What the way back's index read answered (`group_log_way_back_read.answer`). */
export type WayBackAnswer = "entries" | "empty" | "unknown" | "none" | "failed";

export type RestorePath = "recovery" | "join";

export interface WayBackLogFact {
  logIdHex: string;
  conversationId: string;
  source: "index" | "announce";
  state: "reading" | "read" | "failed";
  error: string | null;
}

export interface AccountRestoreFacts {
  path: RestorePath;
  startedMs: number;
  listed: boolean;
  profileMs: number | null;
  /** The own row's `profile_state` (a refusal or a wait), when no profile is applied. */
  profileState: string | null;
  /** This device holds the account's own profile root (`profile_own`). */
  ownRootHeld: boolean;
  /** A `profile.publish` of the account is pending, in flight or parked. */
  ownPublishUnsettled: boolean;
  /**
   * A join: the sibling the hand-over is expected from (`own_handover_in`), and when this
   * device's ask for the root reached its mailbox (`ask_deposited_at_ms`), or null when not yet.
   * Null when this device is owed no hand-over. What tells "your other device has to open
   * AnChat" from "on its way" on the profile row.
   */
  rootAsk: { deviceName: string; depositedMs: number | null } | null;
  /**
   * When this device's first ask for the root reached one of the account's own devices
   * (`profile.want:<user>:own:<device>` settled SYNCED), or null: a recovery with devices kept
   * waits for one of them once the escrow gave no root.
   */
  ownRootAskSentMs: number | null;
  /**
   * When this device could first be answered: its own door pool reached the server, which is
   * what another device of the account waits for before it delivers anything here. Null until
   * then. The wait for another device is counted from it, never from before.
   */
  servingMs: number | null;
  /**
   * When another device of the account said it took this device's ask up (`handover.taken`), or
   * null: from then on the profile row waits for it, and never names a device to open.
   */
  askTakenMs: number | null;
  snapshotMs: number | null;
  snapshotError: string | null;
  /** A recovery's index read; null until it answered (always null for a join). */
  index: { answer: WayBackAnswer; entries: number; error: string | null } | null;
  logs: WayBackLogFact[];
  /** A join's hand-over of history ("Your groups"); null for a recovery. */
  history: RestoreHistoryFacts | null;
}

/** What a join's last row waits on, each a fact this device holds. */
export interface RestoreHistoryFacts {
  /** The hand-over to this device: what landed, and what its count said. */
  handover: OwnHandoverFacts;
  /** Conversations a key package named that have not been reconciled since. */
  openOwed: number;
  /**
   * Whether the account's roster, as recorded here, lists a device besides this one: false,
   * nobody can hand over; null, no roster recorded yet.
   */
  otherDevicesListed: boolean | null;
}

/** The device was listed by a recovery or a join: the restore begins. Once. */
export async function beginAccountRestore(
  tx: Tx,
  userId: string,
  path: RestorePath,
  nowMs: number,
): Promise<void> {
  // One restore per listing: a second recovery on a database that was kept
  // starts a new cover — its own start, nothing ended. What the database already holds stays
  // (the snapshot it applied, the profile it holds); the way back's index read is the new
  // recovery's to answer.
  // MUTATION: written only once (`WHERE started_ms IS NULL`) — the second recovery has no cover.
  await tx.execute(
    `INSERT INTO account_restore (user_id, path, started_ms) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET path = excluded.path, started_ms = excluded.started_ms,
       ended_ms = NULL, ended_how = NULL, snapshot_error = NULL`,
    [userId, path, nowMs],
  );
  if (path === "recovery") {
    await tx.execute(`DELETE FROM group_log_way_back_read`);
    await tx.execute(`DELETE FROM group_log_way_back_logs`);
  }
  tx.emit(GROUP_RESTORE_CHANGED);
}

/** The account's own profile was applied here (or its free fields laid). */
export async function noteRestoreProfile(tx: Tx, userId: string, nowMs: number): Promise<void> {
  await tx.execute(
    `INSERT INTO account_restore (user_id, profile_ms) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET profile_ms = COALESCE(account_restore.profile_ms, excluded.profile_ms)`,
    [userId, nowMs],
  );
  tx.emit(GROUP_RESTORE_CHANGED);
}

/**
 * This device's own door pool reached the server (the put's ack): from now on another device of
 * the account can deliver here. Recorded once, on an open restore.
 */
export async function noteRestoreServing(tx: Tx, userId: string, nowMs: number): Promise<void> {
  const { rowsAffected } = await tx.execute(
    `UPDATE account_restore SET serving_ms = ?
      WHERE user_id = ? AND started_ms IS NOT NULL AND ended_ms IS NULL AND serving_ms IS NULL`,
    [nowMs, userId],
  );
  if (rowsAffected > 0) tx.emit(GROUP_RESTORE_CHANGED);
}

/**
 * Another device of the account took this device's ask up (`handover.taken`). Recorded once, on
 * an open restore: the first word stands.
 */
export async function noteRestoreAskTaken(tx: Tx, userId: string, nowMs: number): Promise<boolean> {
  const { rowsAffected } = await tx.execute(
    `UPDATE account_restore SET ask_taken_ms = ?
      WHERE user_id = ? AND started_ms IS NOT NULL AND ended_ms IS NULL AND ask_taken_ms IS NULL`,
    [nowMs, userId],
  );
  if (rowsAffected > 0) tx.emit(GROUP_RESTORE_CHANGED);
  return rowsAffected > 0;
}

/** The snapshot run ended: finished (`error` null) or failed by name. */
export async function noteRestoreSnapshot(
  tx: Tx,
  userId: string,
  outcome: { atMs: number; error: string | null },
): Promise<void> {
  await tx.execute(
    outcome.error === null
      ? `INSERT INTO account_restore (user_id, snapshot_ms, snapshot_error) VALUES (?, ?, NULL)
         ON CONFLICT(user_id) DO UPDATE SET snapshot_ms = excluded.snapshot_ms, snapshot_error = NULL`
      : `INSERT INTO account_restore (user_id, snapshot_error) VALUES (?, ?)
         ON CONFLICT(user_id) DO UPDATE SET snapshot_error = excluded.snapshot_error
          WHERE account_restore.snapshot_ms IS NULL`,
    outcome.error === null ? [userId, outcome.atMs] : [userId, outcome.error],
  );
  tx.emit(GROUP_RESTORE_CHANGED);
  if (outcome.error === null) tx.emit(RESTORE_SNAPSHOT_FINISHED);
}

/**
 * The path of the restore in progress on this device (begun, not ended), or null when none is:
 * what keeps "Restoring your account…" over the app (`thisDeviceStanding`, the member's
 * `restore`). Read through the write connection, like the facts: it is asked right after the
 * commit that began or ended it.
 */
export async function openRestorePath(
  db: Pick<DbHandle, "getFresh">,
  userId: string,
): Promise<RestorePath | null> {
  const r = await db.getFresh<{ path: RestorePath }>(
    `SELECT path FROM account_restore
      WHERE user_id = ? AND path IS NOT NULL AND started_ms IS NOT NULL AND ended_ms IS NULL`,
    [userId],
  );
  return r?.path ?? null;
}

interface DbHandle {
  getFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T | null>;
  getAllFresh: <T>(sql: string, args?: readonly SqlArg[]) => Promise<T[]>;
  runInTransaction: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
}

interface RestoreRow {
  path: RestorePath | null;
  started_ms: number | null;
  profile_ms: number | null;
  snapshot_ms: number | null;
  snapshot_error: string | null;
  ended_ms: number | null;
  serving_ms: number | null;
  ask_taken_ms: number | null;
}

export class AccountRestoreRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * The facts of a restore in progress, read through the write connection (each change event
   * fires after its commit); null when none is in progress (never begun, or ended).
   */
  async facts(userId: string, via: ReadVia): Promise<AccountRestoreFacts | null> {
    const one = <T>(sql: string, args: readonly SqlArg[]) =>
      via === "fresh" ? this.db.getFresh<T>(sql, args) : via.get<T>(sql, args);
    const all = <T>(sql: string, args: readonly SqlArg[]) =>
      via === "fresh" ? this.db.getAllFresh<T>(sql, args) : via.getAll<T>(sql, args);
    const r = await one<RestoreRow>(
      `SELECT path, started_ms, profile_ms, snapshot_ms, snapshot_error, ended_ms,
              serving_ms, ask_taken_ms
         FROM account_restore WHERE user_id = ?`,
      [userId],
    );
    if (!r || r.path === null || r.started_ms === null || r.ended_ms !== null) return null;
    // The account's database is this install's (a Forget erases it with the rest), so a listed
    // row of the account is this device's (`OwnDeviceListedRepository.findListedAt`).
    const listed =
      (await one<{ n: number }>(`SELECT 1 AS n FROM own_device_listed WHERE user_id = ?`, [
        userId,
      ])) !== null;
    const own = await one<{ profile_version: number | null; profile_state: string | null }>(
      `SELECT profile_version, profile_state FROM users WHERE user_id = ?`,
      [userId],
    );
    const ownRootHeld =
      (await one<{ n: number }>(`SELECT 1 AS n FROM profile_own WHERE user_id = ?`, [userId])) !==
      null;
    const ownPublishUnsettled =
      (await one<{ n: number }>(
        `SELECT 1 AS n FROM outbox WHERE op = 'profile.publish' AND user_id = ?
           AND status IN ('PENDING', 'INFLIGHT', 'FAILED') AND (status <> 'FAILED' OR terminal = 0)
         LIMIT 1`,
        [userId],
      )) !== null;
    const handover = await one<{ from_device_name: string; ask_deposited_at_ms: number | null }>(
      `SELECT from_device_name, ask_deposited_at_ms FROM own_handover_in WHERE user_id = ?`,
      [userId],
    );
    const askPrefix = ownRootAskKey(userId, "");
    const askSent = await one<{ at: string | null }>(
      `SELECT MIN(synced_at) AS at FROM outbox
        WHERE user_id = ? AND status = 'SYNCED' AND synced_at IS NOT NULL
          AND substr(idempotency_key, 1, ?) = ?`,
      [userId, askPrefix.length, askPrefix],
    );
    // A pool on the server with no time recorded (a build without the writer put it): it served
    // from the restore's start at the latest. Only this device's own pool: the device the install
    // holds its identity for (`findIdentity`), listed on the account.
    // MUTATION: any listed id — another device's pool reads as this one serving.
    const servingMs =
      r.serving_ms !== null
        ? Number(r.serving_ms)
        : (await one<{ n: number }>(
              `SELECT 1 AS n FROM device_prekey_secrets i
                 JOIN own_device_listed l ON l.user_id = ? AND l.device_id = i.device_id
                 JOIN account_records_local p
                   ON p.kind = 'door-pool' AND p.key = i.device_id AND p.version > 0
                WHERE i.kind = 'identity' LIMIT 1`,
              [userId],
            )) !== null
          ? Number(r.started_ms)
          : null;
    const read =
      r.path === "recovery"
        ? await one<{ answer: WayBackAnswer; entries: number; error: string | null }>(
            `SELECT answer, entries, error FROM group_log_way_back_read WHERE id = 1`,
            [],
          )
        : null;
    const logs =
      r.path === "recovery"
        ? await all<{
            log_id: string;
            conversation_id: string;
            source: "index" | "announce";
            state: "reading" | "read" | "failed";
            error: string | null;
          }>(
            `SELECT log_id, conversation_id, source, state, error FROM group_log_way_back_logs
              WHERE source = 'index' ORDER BY log_id`,
            [],
          )
        : [];
    let history: RestoreHistoryFacts | null = null;
    if (r.path === "join") {
      const handover = await new OwnHandoverRepository(this.db).facts(userId, via);
      const owed = await one<{ n: number }>(`SELECT COUNT(*) AS n FROM archive_open_owed`, []);
      const roster = await one<{ device_ids: string }>(
        `SELECT device_ids FROM own_roster_seen WHERE user_id = ?`,
        [userId],
      );
      history = {
        handover,
        openOwed: Number(owed?.n ?? 0),
        otherDevicesListed: roster
          ? roster.device_ids.split(",").filter(id => id !== "").length > 1
          : null,
      };
    }
    return {
      path: r.path,
      startedMs: Number(r.started_ms),
      listed,
      profileMs:
        r.profile_ms !== null
          ? Number(r.profile_ms)
          : own?.profile_version !== null && own?.profile_version !== undefined
            ? Number(r.started_ms)
            : null,
      profileState: own?.profile_state ?? null,
      ownRootHeld,
      ownPublishUnsettled,
      rootAsk: handover
        ? {
            deviceName: handover.from_device_name,
            depositedMs:
              handover.ask_deposited_at_ms === null ? null : Number(handover.ask_deposited_at_ms),
          }
        : null,
      ownRootAskSentMs: askSent?.at ? Date.parse(askSent.at) : null,
      servingMs,
      askTakenMs: r.ask_taken_ms === null ? null : Number(r.ask_taken_ms),
      snapshotMs: r.snapshot_ms === null ? null : Number(r.snapshot_ms),
      snapshotError: r.snapshot_error,
      index: read
        ? { answer: read.answer, entries: Number(read.entries), error: read.error }
        : null,
      logs: logs.map(l => ({
        logIdHex: l.log_id,
        conversationId: l.conversation_id,
        source: l.source,
        state: l.state,
        error: l.error,
      })),
      history,
    };
  }

  /** Every fact held (`restored`), or the person continued past a failure. Once. */
  async end(userId: string, how: "restored" | "continued", nowMs: number): Promise<boolean> {
    return this.db.runInTransaction(async tx => {
      const res = await tx.execute(
        `UPDATE account_restore SET ended_ms = ?, ended_how = ?
          WHERE user_id = ? AND started_ms IS NOT NULL AND ended_ms IS NULL`,
        [nowMs, how, userId],
      );
      if (res.rowsAffected > 0) tx.emit(GROUP_RESTORE_CHANGED);
      return res.rowsAffected > 0;
    });
  }
}
