/**
 * Vanish "no trace" DURABLE reconcile.
 *
 * Two passes, both replaying the SAME idempotent `purgeUserLocally`:
 *
 * 1. RE-PURGE every LOCALLY-tombstoned user. We already KNOW they vanished
 *    (they're in `purged_users`), so no server round-trip — we just re-run the
 *    purge to sweep any residual orphan row a previous, incomplete purge left
 *    behind (e.g. a call_history entry that referenced the user in a column the
 *    old purge SQL didn't match). Once the users row is gone, pass 2 below can
 *    no longer see the user, so this tombstone-driven sweep is the ONLY thing
 *    that heals such orphans. Cheap: bounded by the tombstone count, and a no-op
 *    once nothing is left to erase.
 *
 * 2. users.reconcile for users we still hold a profile row for that the server
 *    has tombstoned (`deleted_at`) but we haven't purged yet — the offline-past-
 *    7-day-retention case that missed the live `user.updated` vanish signal.
 *    The server answers only for accounts this one is related to (a co-participant, departed or vanished included, a friend or pending
 *    request, an account it blocked). The ids it leaves out come back counted
 *    in `dropped`: that is NOT "not vanished" — nothing is concluded about them,
 *    they are neither purged nor marked live.
 *    ONLY accounts this device holds an account-plane relation with are named
 *    (`readRelationOf` = account: a co-participant of a conversation the server
 *    hosts). The call used to name every `users` row, DM contacts and looked-up
 *    strangers included, at every boot — the list of this account's contacts,
 *    handed to the server the sealed delivery design keeps it from. A contact's
 *    vanish reaches this device through its door (`account.vanishing`, or
 *    `ACCOUNT_VANISHED` on the next door op: `peerVanished.ts`); an
 *    account with no relation is asked nothing.
 *
 * Runs every boot; only touches the DB when something actually needs erasing.
 */

import type { getLocalFirstInfra } from "@/infrastructure/CompositionRoot";
import { authRpcInvoke } from "@/auth/authRpc";
import { readRelationOf } from "@/infrastructure/delivery/planeOf";
import { logger } from "@/infrastructure/logger";
import { PURGE_SWEEP_VERSION, purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { endExceptionsOfDeletedConversation } from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { CONVERSATION_WIPE_ARMED } from "@/data/repositories/conversationWipes";

type Infra = ReturnType<typeof getLocalFirstInfra>;

/** The origin of the replay's transactions: background work, named in the lane's logs. */
export const PURGE_REPLAY_ORIGIN = "purge-replay";

// Stay under the serverless `maxUserIDs` (900) cap with headroom.
const CHUNK = 500;

export async function reconcilePurgedUsers(infra: Infra, selfUserId: string): Promise<number> {
  const now = new Date().toISOString();
  let purged = 0;

  // Pass 1 — finish the purge of every tombstoned user not yet swept under this version
  // (`purged_users.swept_version`): one whose contact was still open, or one swept by an older
  // purge. A swept one is passed over: it costs nothing and tells no list.
  // MUTATION: every tombstone at every sync — 46 statements and a list re-read per vanished user.
  const tombstoned = await infra.db.getAll<{ user_id: string }>(
    `SELECT user_id FROM purged_users
      WHERE user_id != ? AND (swept_version IS NULL OR swept_version < ?)`,
    [selfUserId, PURGE_SWEEP_VERSION],
  );
  for (const { user_id } of tombstoned) {
    if (!user_id) continue;
    await infra.db.runInTransaction(tx => purgeUserLocally(user_id, now, tx, selfUserId), {
      origin: PURGE_REPLAY_ORIGIN,
    });
  }
  // The avatars a replay owes (migration 0094) are drained once, here — not a
  // pass per purged contact, and not left to some later settle.
  if (tombstoned.length > 0) infra.emitter.emit(CONVERSATION_WIPE_ARMED);

  // Pass 2 — ask the server about the users we still know but haven't purged.
  const rows = await infra.db.getAll<{ user_id: string }>(
    `SELECT user_id FROM users
     WHERE user_id != ? AND user_id NOT IN (SELECT user_id FROM purged_users)`,
    [selfUserId],
  );
  const ids: string[] = [];
  for (const { user_id } of rows) {
    // MUTATION: every row named — the server is handed this account's DM
    // contacts and everyone it looked up.
    // A read of the account's state: a public-group co-member we asked to be friends with is
    // asked as the group's member it is (`readRelationOf`).
    // MUTATION: `relationOf` asked — a requested co-member's vanish is never asked about.
    if (user_id && (await readRelationOf(user_id)) === "account") ids.push(user_id);
  }
  if (ids.length > 0) {
    const serverPurged: string[] = [];
    let unrelated = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const res = await authRpcInvoke<
        { user_ids: string[] },
        { purged: string[]; dropped?: number }
      >("users.reconcile", { user_ids: chunk }, { timeoutMs: 20_000 });
      if (res?.purged?.length) serverPurged.push(...res.purged);
      unrelated += res?.dropped ?? 0;
    }
    if (unrelated > 0) {
      logger.info("users.reconcile_unrelated", { dropped: unrelated, asked: ids.length });
    }
    for (const uid of serverPurged) {
      await infra.db.runInTransaction(tx => purgeUserLocally(uid, now, tx, selfUserId), {
        origin: PURGE_REPLAY_ORIGIN,
      });
      purged++;
    }
  }

  // Pass 3 — heal ORPHANED DIRECT conversations. purgeUserLocally finds a DM to
  // tombstone via the vanished user's participant row, then deletes that row. So
  // once the participant is gone (e.g. a DM that got un-tombstoned before the
  // re-learn guards existed), a later purge can no longer FIND the DM and it
  // lingers forever as an "Unknown" chat/friend (peer's users row is deleted, so
  // no name). Independently of any participant of the purged user, tombstone
  // every DIRECT conversation (not already deleted) that has NO LIVE PEER — i.e.
  // no participant that is neither self nor purged. Self-heals every boot; groups
  // are untouched (DIRECT only).
  const orphanedDms = await infra.db.getAll<{ conversation_id: string }>(
    `SELECT conversation_id FROM conversations
     WHERE conversation_type = 'DIRECT'
       AND deleted_at IS NULL
       AND conversation_id NOT IN (
         SELECT p.conversation_id FROM conversation_participants p
         WHERE p.user_id != ?
           AND p.user_id NOT IN (SELECT user_id FROM purged_users)
       )`,
    [selfUserId],
  );
  if (orphanedDms.length > 0) {
    await infra.db.runInTransaction(async tx => {
      for (const { conversation_id } of orphanedDms) {
        await tx.execute(
          `UPDATE conversations SET deleted_at = ?, status = 'DELETED' WHERE conversation_id = ?`,
          [now, conversation_id],
        );
        await endExceptionsOfDeletedConversation(tx, conversation_id);
        tx.emit(`conversation_meta_changed:${conversation_id}`);
      }
      tx.emit("conversations_changed");
    });
  }

  return purged;
}
