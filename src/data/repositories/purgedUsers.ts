/**
 * Local vanish tombstone — the "no trace" denylist.
 *
 * A hard DELETE of a vanished user cannot stick on its own: an OLD event still
 * in the events log (participants.added, a message bundling the sender profile,
 * conversation.created, a backfill page…) is replayed after the purge and
 * RE-CREATES the user. This is the classic CRDT delete-then-resurrect problem;
 * the standard fix is a tombstone (2P-Set / OR-Set) that every re-introduction
 * path consults and rejects.
 *
 * `tombstoneUser` is written by `purgeUserLocally`; `isUserPurged` is checked by
 * EVERY path that could re-create a user or their membership:
 *   - applyUserCreated (user.created)
 *   - UserRepository.upsertProfileFromSync (profile bundles)
 *   - ConversationParticipantRepository.upsertFromSync (participants.added, joins)
 *   - backfillSnapshot user insert
 * A user_id is 1:1 with a seed and a vanish is terminal, so the tombstone is
 * permanent and safe (a purged id can never legitimately reappear).
 */

import type { Tx } from "@/infrastructure/db";

/** Record a vanished user in the local tombstone. Idempotent. */
export async function tombstoneUser(tx: Tx, userId: string, purgedAt: string): Promise<void> {
  await tx.execute(
    `INSERT INTO purged_users (user_id, purged_at) VALUES (?, ?)
     ON CONFLICT(user_id) DO NOTHING`,
    [userId, purgedAt],
  );
}

/**
 * True if this user_id has been purged (vanished). Re-introduction paths call
 * this and SKIP the write so a replayed/old event can never resurrect the user.
 */
export async function isUserPurged(tx: Tx, userId: string): Promise<boolean> {
  const row = await tx.get<{ user_id: string }>(
    `SELECT user_id FROM purged_users WHERE user_id = ? LIMIT 1`,
    [userId],
  );
  return !!row;
}

/**
 * This device judged the account's signed vanish statement itself and erased it
 * (`erasePeerVanished`, migration 0296), in the erase's transaction, after the
 * tombstone. Never written on the server's word (`account.purged`): a server
 * that could set it could have every later claim of a vanish believed.
 */
export async function recordVanishVerified(tx: Tx, userId: string, at: string): Promise<void> {
  const res = await tx.execute(
    `UPDATE purged_users SET vanish_verified_at = COALESCE(vanish_verified_at, ?)
      WHERE user_id = ?`,
    [at, userId],
  );
  if (res.rowsAffected !== 1) {
    throw new Error(`purged_users: no tombstone for ${userId} to record a verified vanish on`);
  }
}

/**
 * True if this device erased the account under a vanish statement it verified:
 * a later claim of the same vanish (a door's `ACCOUNT_VANISHED`, a second copy
 * of the notice) is answered by that record — the roster it was judged under
 * went with the erase. The server's word alone answers false.
 */
export async function isVanishVerified(tx: Tx, userId: string): Promise<boolean> {
  const row = await tx.get<{ verified: number }>(
    `SELECT 1 AS verified FROM purged_users
      WHERE user_id = ? AND vanish_verified_at IS NOT NULL LIMIT 1`,
    [userId],
  );
  return !!row;
}
