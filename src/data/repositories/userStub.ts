/**
 * A local `users` row for an account this device knows by id and by nothing
 * else.
 *
 * A participant row, a message's sender or a lookup hit names an account whose
 * profile this device does not hold yet: the profile arrives by `ProfileSync`'s
 * pull, never with the row that names the account. The joins that read `users`
 * (members, the chat list, the message bubble) must keep working meanwhile, so
 * the id gets a STUB — the id, nothing else — and the UI draws the placeholder
 * for it. The stub carries its NAMED state, `profile_state`, so "no key yet" is
 * never mistaken for "no name": `profile_state` is NULL only on a row that holds
 * a profile.
 *
 * INSERT OR IGNORE, always: a stub never overwrites a row that holds a profile,
 * and it is not a profile write. A vanished account (the local tombstone) gets none — a replayed participant row must not resurrect it.
 *
 * Every writer that names an account owes this (live apply, backfill, a lookup
 * hit): the rule "every path that writes message rows owes
 * what the live apply owes", applies to the stub as to everything else.
 */
import type { Tx } from "@/infrastructure/db";
import { isUserPurged } from "./purgedUsers";

/**
 * "A row of `users` has no profile and one should be asked for." Payload-less on
 * purpose: a sync batch coalesces its emits and keeps the topic, not the payload,
 * so `ProfileSync` answers by asking the database which rows are bare
 * (`profile_version IS NULL`), never by trusting what an event carried.
 */
export const PROFILE_WANTED = "profile_wanted";

/** A related account whose key this device does not hold. */
export const STUB_PROFILE_STATE = "profile-grant-missing";

/**
 * The ids that got a new stub (an existing row, with or without a profile, is untouched).
 * `purgeChecked`: the caller has just asked `isUserPurged` of every id and returned for a
 * purged one (a message write does, first thing), so the per-id read is not done twice.
 */
export async function ensureUserStubs(
  tx: Tx,
  userIds: Iterable<string>,
  nowIso: string,
  opts: { purgeChecked?: boolean } = {},
): Promise<string[]> {
  const created: string[] = [];
  for (const userId of new Set(userIds)) {
    if (!userId) continue;
    if (!opts.purgeChecked && (await isUserPurged(tx, userId))) continue;
    const { rowsAffected } = await tx.execute(
      `INSERT OR IGNORE INTO users
         (user_id, is_active, status, profile_state, created_at, updated_at)
       VALUES (?, 1, 'OFFLINE', ?, ?, ?)`,
      [userId, STUB_PROFILE_STATE, nowIso, nowIso],
    );
    if (rowsAffected === 1) created.push(userId);
  }
  return created;
}

/**
 * What every writer of a participant row owes the account it names: its stub, and a profile
 * asked for while the row holds none. A row that already exists bare is asked for too: a message
 * can land before its sender's participant row (its stub then says nothing, since a sender with no
 * relation is not asked about), and the participant row is what makes the sender someone to ask.
 * The ask is payload-less and a sync batch coalesces it, so a page of members costs one sweep.
 */
export async function ensureParticipantUser(tx: Tx, userId: string, nowIso: string): Promise<void> {
  if ((await ensureUserStubs(tx, [userId], nowIso)).length > 0) {
    tx.emit("users_changed", { userId });
    tx.emit(PROFILE_WANTED);
    return;
  }
  const bare = await tx.get<{ c: number }>(
    `SELECT 1 AS c FROM users WHERE user_id = ? AND profile_version IS NULL`,
    [userId],
  );
  // MUTATION: not emitted — a member whose message came first stays unasked until a sweep.
  if (bare) tx.emit(PROFILE_WANTED);
}

/**
 * The stub a participant row was owed and did not get: a private group's projection laid its
 * member rows without one (fixed there), so on a device that projected a head before the fix a
 * member has a participant row and no `users` row. Every screen reads members and senders through
 * a join on `users`, so such a member was drawn as nothing at all — a bubble with no name, a member
 * list without the row — while `ProfileSync` asked for the profile, heard "no key yet" and had no
 * row to say it on. Only an account a participant row names gets one: an id a screen asked about
 * (a stranger) still gets no row (`setProfileState`). Returns whether a stub was made.
 */
export async function ensureStubOfParticipant(
  tx: Tx,
  userId: string,
  nowIso: string,
): Promise<boolean> {
  const named = await tx.get<{ c: number }>(
    `SELECT 1 AS c FROM conversation_participants WHERE user_id = ? LIMIT 1`,
    [userId],
  );
  if (!named) return false;
  const created = await ensureUserStubs(tx, [userId], nowIso);
  if (created.length === 0) return false;
  tx.emit("users_changed", { userId });
  return true;
}
