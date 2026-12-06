/**
 * A Settings vanish that did not confirm (migration 0294): recorded when the
 * "Vanish didn't confirm" panel goes up, settled at the next start before the outbox sends
 * anything (`settleUnconfirmedVanishAtBoot`), and cleared once the person has closed it or the
 * take-back left nothing to say. Never for the duress vanish.
 */

import type { SqlArg, Tx } from "@/infrastructure/db";

interface Db {
  execute(sql: string, args?: readonly SqlArg[]): Promise<unknown>;
  getFresh<T>(sql: string, args?: readonly SqlArg[]): Promise<T | null>;
}

export interface UnconfirmedVanish {
  vanishKey: string;
  atMs: number;
  /** What the start's take-back found, when something may have left (JSON of `VanishTakeBack`). */
  outcome: string | null;
}

export async function recordUnconfirmedVanish(
  db: Db,
  userId: string,
  vanishKey: string,
  atMs: number,
): Promise<void> {
  await db.execute(
    `INSERT INTO vanish_unconfirmed (user_id, vanish_key, at_ms, outcome) VALUES (?, ?, ?, NULL)
     ON CONFLICT(user_id) DO UPDATE SET vanish_key = excluded.vanish_key, at_ms = excluded.at_ms,
       outcome = NULL`,
    [userId, vanishKey, atMs],
  );
}

export async function readUnconfirmedVanish(
  db: Pick<Db, "getFresh">,
  userId: string,
): Promise<UnconfirmedVanish | null> {
  const r = await db.getFresh<{ vanish_key: string; at_ms: number; outcome: string | null }>(
    `SELECT vanish_key, at_ms, outcome FROM vanish_unconfirmed WHERE user_id = ?`,
    [userId],
  );
  return r ? { vanishKey: r.vanish_key, atMs: Number(r.at_ms), outcome: r.outcome } : null;
}

export async function clearUnconfirmedVanish(
  db: Pick<Db, "execute"> | Tx,
  userId: string,
): Promise<void> {
  await db.execute(`DELETE FROM vanish_unconfirmed WHERE user_id = ?`, [userId]);
}

export async function noteUnconfirmedVanishOutcome(
  db: Pick<Db, "execute">,
  userId: string,
  outcome: string,
): Promise<void> {
  await db.execute(`UPDATE vanish_unconfirmed SET outcome = ?, held = 0 WHERE user_id = ?`, [
    outcome,
    userId,
  ]);
}

/**
 * The start that settles an unconfirmed vanish holds it first: until the
 * settle succeeds the outbox sends neither the vanish nor its notices. The settle's own writes
 * end the hold (the record cleared, or its outcome noted).
 */
export async function holdUnconfirmedVanish(
  db: Pick<Db, "execute">,
  userId: string,
): Promise<void> {
  await db.execute(`UPDATE vanish_unconfirmed SET held = 1 WHERE user_id = ? AND outcome IS NULL`, [
    userId,
  ]);
}
