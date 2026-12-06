/**
 * The account's suspension as this device holds it (local
 * migration 0325, `account_suspension`).
 *
 * Two paths deliver it, with one writer: the live events on the account's topic
 * (`account.suspended` {user_id, reason, until, server_seq}, `account.reinstated`
 * {user_id, server_seq}) and the snapshot (`sync.backfill` page 0,
 * `account_suspension`: null or {reason, until, lifted, seq}). The row is laid
 * BY ITS SEQ: an event at or above the row's seq is applied, an older one is not,
 * so a snapshot read before a lift never suspends the account again. A null in
 * the snapshot (no suspension was ever made) clears a row only up to the tip the
 * snapshot read the account topic at.
 *
 * It HOLDS while `lifted = 0 AND (until IS NULL OR until > now)`
 * (`SUSPENSION_HOLDS_LOCAL`, the server's predicate on this device's clock).
 * A row missing a field, or a reason that is no kind, is the server's bug: said.
 */

import type { Tx } from "@/infrastructure/db";
import { REPORT_KINDS, type ReportKind } from "@/features/reports/reportKinds";
import { SUSPENSION_HOLDS_LOCAL } from "@/shared/suspensionOps";

export interface AccountSuspensionRow {
  user_id: string;
  /** Null only on a lifted row this device never saw suspended. */
  reason: ReportKind | null;
  /** Epoch ms; null = until lifted. */
  until: number | null;
  lifted: boolean;
  seq: number;
}

/** What the screens draw: the suspension that holds now, or null. */
export interface HeldSuspension {
  reason: ReportKind;
  until: number | null;
}

function kindOf(raw: unknown, where: string): ReportKind {
  if (typeof raw !== "string" || !(REPORT_KINDS as readonly string[]).includes(raw)) {
    throw new Error(`${where}: reason ${String(raw)} is not a report kind`);
  }
  return raw as ReportKind;
}

function untilOf(raw: unknown, where: string): number | null {
  if (raw === null) return null;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new Error(`${where}: until is not epoch ms`);
  }
  return raw;
}

function seqOf(raw: unknown, where: string): number {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
    throw new Error(`${where}: no seq`);
  }
  return raw;
}

/** `account.suspended`'s payload, checked. */
export function suspendedEventOf(data: Record<string, unknown>): AccountSuspensionRow {
  const where = "account.suspended";
  if (typeof data.user_id !== "string" || data.user_id === "")
    throw new Error(`${where}: no user_id`);
  if (!("until" in data)) throw new Error(`${where}: no until`);
  return {
    user_id: data.user_id,
    reason: kindOf(data.reason, where),
    until: untilOf(data.until, where),
    lifted: false,
    seq: seqOf(data.server_seq, where),
  };
}

/** `account.reinstated`'s payload, checked: the row lifted at its seq. */
export function reinstatedEventOf(data: Record<string, unknown>): {
  user_id: string;
  seq: number;
} {
  const where = "account.reinstated";
  if (typeof data.user_id !== "string" || data.user_id === "")
    throw new Error(`${where}: no user_id`);
  return { user_id: data.user_id, seq: seqOf(data.server_seq, where) };
}

/** The snapshot's `account_suspension` object, checked (null is handled by the caller). */
export function snapshotSuspensionOf(raw: unknown, userId: string): AccountSuspensionRow {
  const where = "sync.backfill account_suspension";
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`${where}: not an object`);
  }
  const r = raw as Record<string, unknown>;
  if (r.lifted !== 0 && r.lifted !== 1 && r.lifted !== true && r.lifted !== false) {
    throw new Error(`${where}: lifted is not a flag`);
  }
  if (!("until" in r)) throw new Error(`${where}: no until`);
  return {
    user_id: userId,
    reason: kindOf(r.reason, where),
    until: untilOf(r.until, where),
    lifted: r.lifted === 1 || r.lifted === true,
    seq: seqOf(r.seq, where),
  };
}

/** Lay a suspension (or a snapshot's lifted row) by its seq. */
export async function laySuspension(tx: Tx, row: AccountSuspensionRow): Promise<void> {
  await tx.execute(
    `INSERT INTO account_suspension (user_id, reason, until, lifted, seq)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       reason = excluded.reason, until = excluded.until, lifted = excluded.lifted, seq = excluded.seq
     WHERE excluded.seq >= account_suspension.seq`,
    [row.user_id, row.reason, row.until, row.lifted ? 1 : 0, row.seq],
  );
}

/** Lift the row at `seq` (a lift this device may never have seen the suspension of). */
export async function layReinstated(tx: Tx, userId: string, seq: number): Promise<void> {
  await tx.execute(
    `INSERT INTO account_suspension (user_id, reason, until, lifted, seq)
     VALUES (?, NULL, NULL, 1, ?)
     ON CONFLICT(user_id) DO UPDATE SET lifted = 1, seq = excluded.seq
     WHERE excluded.seq >= account_suspension.seq`,
    [userId, seq],
  );
}

/** The snapshot names no suspension: a row laid at or under `tip` is the past. */
export async function clearSuspensionUpTo(tx: Tx, userId: string, tip: number): Promise<void> {
  await tx.execute(`DELETE FROM account_suspension WHERE user_id = ? AND seq <= ?`, [userId, tip]);
}

interface SuspensionDb {
  getFresh<T>(sql: string, args?: unknown[]): Promise<T | null>;
}

export class AccountSuspensionRepository {
  constructor(private readonly db: SuspensionDb) {}

  /** The suspension that holds now for `userId`, or null. Fresh: drawn right after a lay. */
  async held(userId: string): Promise<HeldSuspension | null> {
    const row = await this.db.getFresh<{ reason: string; until: number | null }>(
      `SELECT s.reason, s.until FROM account_suspension s
        WHERE s.user_id = ? AND ${SUSPENSION_HOLDS_LOCAL("s.user_id")}`,
      [userId],
    );
    if (!row) return null;
    return {
      reason: kindOf(row.reason, "account_suspension"),
      until: untilOf(row.until, "account_suspension"),
    };
  }
}
