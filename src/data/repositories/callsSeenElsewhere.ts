/**
 * The ids of the missed calls another device of this account saw (`calls.seen`,
 * `src/calling/missedCallsSeen.ts`; local migration 0339). Ids only: the call history itself
 * is never synced between the account's devices.
 *
 * Kept so a ring this device records as MISSED after the ids arrived (a ring it learned of
 * late: a headless judge, a ring over before it was seated) is written seen and posts no
 * notice — the person already saw it on the sibling. An id is good for
 * `CALLS_SEEN_ELSEWHERE_KEEP_MS` from its arrival, then purged.
 */

import type { Tx } from "@/infrastructure/db";

/** A ring is never recorded later than this after a sibling saw it. */
export const CALLS_SEEN_ELSEWHERE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The SQL test "this call's id came from a sibling and has not expired", for a write that
 * records a MISSED row. Args: the call id, then the oldest arrival still kept (`keptSinceMs`).
 */
export const SEEN_ELSEWHERE_SQL = `EXISTS (SELECT 1 FROM calls_seen_elsewhere
     WHERE call_id = ? AND received_at_ms >= ?)`;

export const keptSinceMs = (nowMs: number): number => nowMs - CALLS_SEEN_ELSEWHERE_KEEP_MS;

/** Keep the ids a sibling sent (a later arrival renews one), and purge the expired. */
export async function rememberCallsSeenElsewhere(
  tx: Tx,
  callIds: readonly string[],
  nowMs: number,
): Promise<void> {
  // MUTATION: never purged — the table grows with every missed call the account ever saw.
  await tx.execute(`DELETE FROM calls_seen_elsewhere WHERE received_at_ms < ?`, [
    keptSinceMs(nowMs),
  ]);
  for (const id of callIds) {
    await tx.execute(
      `INSERT INTO calls_seen_elsewhere (call_id, received_at_ms) VALUES (?, ?)
       ON CONFLICT(call_id) DO UPDATE SET received_at_ms = excluded.received_at_ms`,
      [id, nowMs],
    );
  }
}

/** What another device of the account did with a ring (`call.ring-word`, `ownRingWord.ts`). */
export type HeldRingWord = "answered" | "declined";

/**
 * Keep `callId` as seen elsewhere, with what the sibling did with it (local 0340): a row this
 * device writes only later is then written as the account's act, not as a seen missed call. An
 * answer wins: a decline that lands after it (a sibling declined a moment too late) does not undo
 * it. Answers the word now kept.
 * MUTATION: the later word kept — "declined" after "answered" leaves a decline for a call taken.
 */
export async function rememberOwnRingWord(
  tx: Tx,
  callId: string,
  word: HeldRingWord,
  nowMs: number,
): Promise<HeldRingWord> {
  await rememberCallsSeenElsewhere(tx, [callId], nowMs);
  await tx.execute(
    `UPDATE calls_seen_elsewhere
     SET ring_word = CASE WHEN ring_word = 'answered' THEN 'answered' ELSE ? END
     WHERE call_id = ?`,
    [word, callId],
  );
  return (await ownRingWordHeld(tx, callId, nowMs)) ?? word;
}

/** The word a sibling said of `callId`, while its id is kept; null for none (or `calls.seen`). */
export async function ownRingWordHeld(
  tx: Tx,
  callId: string,
  nowMs: number,
): Promise<HeldRingWord | null> {
  const row = await tx.get<{ ring_word: string | null }>(
    `SELECT ring_word FROM calls_seen_elsewhere WHERE call_id = ? AND received_at_ms >= ?`,
    [callId, keptSinceMs(nowMs)],
  );
  const w = row?.ring_word;
  return w === "answered" || w === "declined" ? w : null;
}

/** Whether `callId` came from a sibling and is still kept. */
export async function seenElsewhere(tx: Tx, callId: string, nowMs: number): Promise<boolean> {
  const row = await tx.get<{ seen: number }>(`SELECT ${SEEN_ELSEWHERE_SQL} AS seen`, [
    callId,
    keptSinceMs(nowMs),
  ]);
  return row?.seen === 1;
}

/** Drop kept ids: a call's new ring (a new seat), or Delete All Calls. */
export async function forgetCallsSeenElsewhere(tx: Tx, callIds?: readonly string[]): Promise<void> {
  if (!callIds) {
    await tx.execute(`DELETE FROM calls_seen_elsewhere`);
    return;
  }
  if (callIds.length === 0) return;
  await tx.execute(
    `DELETE FROM calls_seen_elsewhere WHERE call_id IN (${callIds.map(() => "?").join(",")})`,
    [...callIds],
  );
}

/** Purge the expired ids (at boot, beside the other local purges). Answers how many went. */
export async function purgeCallsSeenElsewhere(tx: Tx, nowMs: number): Promise<number> {
  const out = await tx.execute(`DELETE FROM calls_seen_elsewhere WHERE received_at_ms < ?`, [
    keptSinceMs(nowMs),
  ]);
  return out.rowsAffected;
}
