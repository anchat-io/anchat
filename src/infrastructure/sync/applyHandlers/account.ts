/**
 * SyncEngine apply* handlers for the user-account slice.
 *
 * Event coverage (topic: user/<uid>/account):
 *   - user.created
 *   - subscription.created
 *   - subscription.updated (a store line created or changed)
 *   - subscription.switched (the development tier switch's old lines)
 *   - subscription.test_tier (the development tier switch, devnet only)
 *   - user.tier_changed (topic: user/<uid>/feed)
 *   - group-key.rotated (topic: conversation/<id>)
 *
 * Wake-payload contract per event:
 *
 *   user.created:
 *     user_id, username, created_at, updated_at,
 *     display_name (nullable), bio (nullable), profile_picture_url (nullable),
 *     is_active, ghost_trail_enabled, status, server_seq,
 *     wallet_id, wallet_address, chain_type, is_primary, verified_at (the
 *     Solana identity), receive_addresses: [{ wallet_id, chain_type,
 *     wallet_address, created_at }] (the EVM/BTC receive addresses);
 *     the addresses are NOT applied: the own rows of `wallets` are the
 *     wallet's derivation's (`recordOwnAddresses`)
 *
 *   subscription.created, subscription.updated:
 *     the whole entitlement line (`oh.SubscriptionLineJSON`: access_until decides access), server_seq
 *
 *   subscription.switched:
 *     user_id, rows: [ every field of a line, each of that account ], server_seq
 *
 *   subscription.test_tier:
 *     user_id, tier (FREE | PREMIUM | VIP | null), until, updated_at, server_seq
 *
 *   user.tier_changed:
 *     user_id (the account whose tier changed; NO tier — see the handler)
 *
 *   group-key.rotated:
 *     conversation_id, new_version, rotated_at, server_seq
 *     (no DB write — just emits a UI signal so listeners re-key)
 */

import { releaseHeldOf } from "@/data/repositories/DepositWaitingRepository";
import { releaseMessageSeqs } from "@/data/repositories/messageRanges";
import { purgeBlocksOf } from "@/data/repositories/BlockRepository";
import { CONVERSATION_WIPE_ARMED, MESSAGES_PURGED } from "@/data/repositories/conversationWipes";
import { ERASURE_CHECKPOINT_OWED } from "@/infrastructure/db/erasureCheckpoint";
import { peerTrustStaleTopic } from "@/data/crypto/v2/peerTrust";
import { forgetPeer, hidePurgedPeer } from "@/data/repositories/PeerTrustRepository";
import { readContact } from "@/infrastructure/delivery/doorKeeper";
import { logger } from "@/infrastructure/logger";
import { PROFILE_WANTED, STUB_PROFILE_STATE } from "@/data/repositories/userStub";
import { ownRosterTopic } from "@/data/crypto/v2/ownRosterDiff";
import { groupStateTopic } from "@/data/crypto/v2/groupState";
import type { UserRepository } from "@/data/repositories/UserRepositories";
import type { PeerTrustRepository } from "@/data/repositories/PeerTrustRepository";
import type { ApplyHandler, SyncEngine } from "@/infrastructure/sync/SyncEngine";
import type { Tx } from "@/infrastructure/db";
import { isUserPurged, tombstoneUser } from "@/data/repositories/purgedUsers";
import { oweUserAvatars } from "@/core/use-cases/conversations/fileEraseOwed";
import { subscriptionLineOf, upsertSubscriptionRow } from "@/data/repositories/subscriptionRows";
import { tierOverrideOf, upsertTierOverride } from "@/data/repositories/tierOverrideRows";
import { eraseSuiteFloorsForUser } from "@/data/repositories/SuiteFloorRepository";

export interface AccountApplyDeps {
  userRepo: UserRepository;
  /** The group chain for this conversation moved; refresh before the next send. */
  markGroupChainStale?: (conversationId: string) => void;
  /**
   * This device's account. Already supplied by the composed deps object —
   * declared here so the handler that needs it does not read it off a type
   * that never promised it.
   */
  selfUserId: () => string | null;
  /**
   * Where a contact's announced roster version is recorded, so the
   * announcement outlives the emit that accompanies it.
   */
  peerTrust: Pick<PeerTrustRepository, "announceRosterVersion">;
  /**
   * Ask for that contact's roster to be fetched and verified after the batch
   * settles. Pure — records intent; the fetch runs off the
   * transaction.
   */
  requestRosterRefresh: (userId: string) => void;
  /**
   * Drop what this device holds of an account's tier (SubscriptionService
   * `forgetTier`): the server's cached answer and the warm seed. Pure, in memory:
   * safe inside an apply.
   */
  forgetTier: (userId: string) => void;
}

/**
 * `user.created` on the account's own topic: the account's ids and lifecycle,
 * and NO profile field. Its name, bio and avatar are a
 * blob the account's own device published; this device learns them with
 * `ProfileSync` (`profile.fetch` of itself), opened with the root key a sibling
 * hands over. The row this writes is a stub with its named state.
 */
export const applyUserCreated =
  (_deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = data.user_id as string;
    const createdAt = data.created_at as string;
    const preferences = (data.preferences as string | null) ?? null;
    const isActive = (data.is_active as number | undefined) ?? 0;

    // Vanish tombstone: never resurrect a purged user from a replayed
    // user.created. A vanished user_id is terminal and can't legitimately return.
    if (await isUserPurged(tx, userId)) return;

    // Missing: a stub. Present (signup seeded it, or a profile is held): only the
    // lifecycle fact the event is about moves, never a profile column.
    await tx.execute(
      `INSERT INTO users
        (user_id, preferences, is_active, status, profile_state, created_at, updated_at)
       VALUES (?, ?, ?, 'OFFLINE', ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         preferences = COALESCE(excluded.preferences, users.preferences),
         is_active = excluded.is_active`,
      [userId, preferences, isActive, STUB_PROFILE_STATE, createdAt, createdAt],
    );
    tx.emit("users_changed", { userId });
    tx.emit(PROFILE_WANTED);

    // The event also carries the addresses signup registered. They
    // are not written here: the account's own rows of `wallets` have one writer,
    // the wallet's derivation from the seed (`recordOwnAddresses`, every device,
    // note 21). This event reaches only the signing-in device within the events
    // log's 7 days, and a row of its own would collide with that writer's on
    // (user_id, chain_type).
    // MUTATION: the addresses written here again — a second writer of the own rows.
  };

/**
 * subscription.created (a payment, a trial, a gift) and subscription.updated (a
 * store line created or changed: purchase, renewal, cancel, grace, hold,
 * refund, plan change): the event IS the whole line, upserted on
 * `subscription_id` through the one writer at this event's seq.
 */
const applySubscriptionLine =
  (type: "subscription.created" | "subscription.updated"): ApplyHandler =>
  async (data, tx, event) => {
    const line = subscriptionLineOf(data, type, event.seq);
    await upsertSubscriptionRow(tx, line);
    tx.emit("subscription_changed", { userId: line.user_id });
  };

export const applySubscriptionCreated = (_deps: AccountApplyDeps): ApplyHandler =>
  applySubscriptionLine("subscription.created");

export const applySubscriptionUpdated = (_deps: AccountApplyDeps): ApplyHandler =>
  applySubscriptionLine("subscription.updated");

/** A string field of a switched event or row; its absence is the server's bug, said. */
function switchedField(
  row: Record<string, unknown>,
  name: string,
  what: "the event" | "a row" = "a row",
): string {
  const value = row[name];
  if (typeof value !== "string" || value === "") {
    throw new Error(`subscription.switched: ${what} without ${name}`);
  }
  return value;
}

/**
 * subscription.switched — the development tier switch (serverless/
 * subscription-tier-switch, the development namespace only) as it once was: it
 * ended the account's active rows and, unless it switched to FREE, wrote a new
 * ADMIN row. Those rows are the server's state still, and the events log carries
 * the events for its 7 days, so a device catching up applies them. `rows` is
 * every row its commit wrote, as the server holds them, each upserted through
 * the same writer as `subscription.created` at this event's seq. `user_id` is
 * the account the switch is for; every row is that account's.
 */
export const applySubscriptionSwitched =
  (_deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const userId = switchedField(data, "user_id", "the event");
    const rows = data.rows;
    if (!Array.isArray(rows)) throw new Error("subscription.switched: no rows");
    for (const raw of rows) {
      if (typeof raw !== "object" || raw === null) {
        throw new Error("subscription.switched: a row that is not an object");
      }
      const row = raw as Record<string, unknown>;
      // The switch is the account's own: a row of anyone else is the server's bug.
      if (switchedField(row, "user_id") !== userId) {
        throw new Error("subscription.switched: a row of another account");
      }
      await upsertSubscriptionRow(tx, subscriptionLineOf(row, "subscription.switched", event.seq));
    }
    // What subscription.created emits — also for a switch to FREE of an
    // account with no active row (`rows: []`): the tier is read again.
    tx.emit("subscription_changed", { userId });
  };

/**
 * subscription.test_tier — the development tier switch (serverless/
 * subscription-tier-switch, the development namespace only) set the account's test tier:
 * the `tier_overrides` row as its commit wrote it, through the one writer at this
 * event's seq. While it holds it decides the tier (`tierWithin.ts`); a null tier
 * is a cleared one. The tier is read again.
 */
export const applySubscriptionTestTier =
  (_deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const row = tierOverrideOf(data, "subscription.test_tier", event.seq);
    await upsertTierOverride(tx, row);
    tx.emit("subscription_changed", { userId: row.user_id });
  };

/**
 * user.tier_changed — the SERVER announces that an account's tier changed, on the feed of every account related to it and on its own.
 *
 * The tier of another account is the server's word (`user.tiers`) and is cached
 * for five minutes; a chats list that stays mounted asked once and drew that
 * answer for as long as the app ran. Nothing a profile carries says it moved: the
 * tier is server-authored, so the server says so. The event carries the account
 * and NO tier: the answer is `user.tiers`', which judges the relation when it is
 * asked (a tier in the event would outlive a relation that ended after it).
 *
 * So the handler only forgets and wakes the readers: the cache entry is dropped
 * (in memory — nothing here goes to the network, an apply runs in the transaction
 * that advances the cursor) and `users_changed {userId}` is emitted after the
 * commit, which every reader of that account's tier already re-resolves on
 * (`useSubscription`, and the hooks that list several accounts).
 *
 * The account's OWN devices take the same event. For a payment, a trial or a
 * switch they have the subscription event as well and this re-resolves what it
 * already did; for a row that EXPIRED there is no other event — nothing writes at
 * that moment — so this is the only word that the tier ended, and the own tier
 * readers (`subscription_changed`: the lapse reset, the account picker) are
 * woken with it.
 */
export const applyUserTierChanged =
  (deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = data.user_id;
    if (typeof userId !== "string" || userId === "") {
      throw new Error("user.tier_changed: no user_id");
    }
    deps.forgetTier(userId);
    tx.emit("users_changed", { userId });
    if (userId === deps.selfUserId()) tx.emit("subscription_changed", { userId });
  };

// group-key.rotated is handled in groupsRooms.ts (applyGroupKeyRotated), which
// shares applyGroupKeyCreated's key/share STORAGE + selfUserId. The previous
// handler here did NO DB write (UI-signal-only) on the false premise that "the
// key material lives in the next encrypted message body" — it doesn't; the
// share travels in the rotate payload, so a rotated member stored nothing and
// could never decrypt. Removed.

/**
 * The version of the purge below: raised whenever it gains a statement, so every tombstone is
 * replayed once more under it (`reconcilePurgedUsers`, `purged_users.swept_version`).
 */
export const PURGE_SWEEP_VERSION = 1;

/**
 * The complete local purge — erase EVERY trace of a vanished user from this
 * device and record the tombstone so no replayed event resurrects
 * them. Shared by the `account.purged` apply handler (live sync) and the
 * `users.reconcile` boot replay (durable path for peers offline past the 7-day
 * events-log retention), so it is strictly idempotent: the tombstone is
 * INSERT-OR-IGNORE and every other statement is a pure DELETE / tombstone.
 *
 * `call_blocking` is intentionally omitted — it is server-only (absent from the
 * local schema); a DELETE would throw `no such table` and fail the transaction.
 */
export async function purgeUserLocally(
  uid: string,
  purgedAt: string,
  tx: Tx,
  /** This device's account — the one whose copy of a vanished peer's DM is erased. */
  selfUserId: string | null,
): Promise<void> {
  // The rows this connection wrote before the purge: the lists are told only of a purge that
  // wrote one (one writer lane, so the difference is this purge's own).
  const changesBefore = await totalChanges(tx);
  /** Rows written for the avatar debt alone: not a change to the lists (see below). */
  let avatarDebtWrites = 0;
  // Tombstone FIRST: from here on, every re-introduction path (applyUserCreated,
  // upsertProfileFromSync, participant upsertFromSync, backfill) rejects this
  // user, so a concurrent/replayed event can't resurrect them mid- or post-purge.
  await tombstoneUser(tx, uid, purgedAt);

  // Every conversation the vanished user was in, captured BEFORE the
  // participant DELETE erases the rows this lookup joins on, so every one gets
  // a per-conversation change emit AFTER the deletes and an OPEN member list or
  // chat refreshes LIVE. A DM is not erased here: the server has no
  // DM to name, and the vanished contact's DM is erased by the `account.vanishing`
  // applier (or its door's `ACCOUNT_VANISHED`), `erasePeerVanished`, which arms
  // the erase before it calls this.
  const convs = await tx.getAll<{ conversation_id: string; conversation_type: string }>(
    `SELECT c.conversation_id, c.conversation_type FROM conversations c
     JOIN conversation_participants p ON p.conversation_id = c.conversation_id
     WHERE p.user_id = ?`,
    [uid],
  );

  // Read cursors that point at one of the vanished user's messages need no
  // repair. The unread queries used to watermark on a lookup of the cursor
  // message, so deleting it left `m.sent_at > NULL` and a badge stuck at 0, and
  // this re-pointed every such cursor first. The cursor now carries its own
  // position (`last_read_seq`, migration 0068), which outlives the message
  // it was taken from — and is the true watermark, where the re-pointed one
  // was an older message's.

  // Erase every footprint row — pure DELETEs, idempotent on redelivery / reconcile
  // replay. All tables verified present in the LOCAL schema.
  // Attachment rows hang off the purged user's messages (no user column of their
  // own) — delete them via the message join BEFORE the messages go, or the
  // subquery finds nothing and they orphan (no trace at the raw-row level).
  //
  // NOT in a conversation an erase is owed for — the DM `erasePeerVanished` armed: the
  // erase deletes these rows itself, and it names the files to delete FROM
  // them. Deleted here first, the vanished peer's photo stayed on the disk with
  // nothing left to name it (seen on a phone).
  //
  // ONLY a DM with an erase pending — whatever armed it: the vanish, or the
  // `conversation.deleted` the server fans for each of the vanished user's DMs,
  // which may apply first and leave the reason "deleted". The vanished user's
  // messages here can only be in a DM with them, and once they are purged that
  // DM cannot reopen (the tombstone stops it coming back), so its erase is full
  // and deletes these rows itself, files first. Read from the stored intents,
  // not from this call: on a boot re-purge the DM is no longer found through the
  // peer's membership, and an erase still pending must keep its rows. A GROUP's
  // pending erase may be of the past only, and is not excluded.
  const NOT_BEING_ERASED = `conversation_id NOT IN
     (SELECT w.conversation_id FROM conversation_wipes w
        JOIN conversations c ON c.conversation_id = w.conversation_id
       WHERE w.wiped_at IS NULL AND c.conversation_type = 'DIRECT')`;
  // What goes now leaves memory too, BEFORE its files are erased (events fire
  // in order): a chat not open now keeps its last window warm, and re-opening it
  // painted their messages and downloaded again a photo the erase had just
  // deleted, which no row then named (seen on a phone).
  const purged = await tx.getAll<{ conversation_id: string; message_id: string }>(
    `SELECT conversation_id, message_id FROM messages WHERE sender_id = ? AND ${NOT_BEING_ERASED}`,
    [uid],
  );
  const purgedByConversation = new Map<string, string[]>();
  for (const m of purged) {
    const ids = purgedByConversation.get(m.conversation_id) ?? [];
    ids.push(m.message_id);
    purgedByConversation.set(m.conversation_id, ids);
  }
  for (const [conversationId, messageIds] of purgedByConversation) {
    tx.emit(MESSAGES_PURGED, { conversationId, messageIds });
  }
  // The files decrypted from what goes now, named FIRST — the rows are all that
  // names them (migration 0093). In a group nothing erases the conversation, so
  // without this a vanished member's photos stayed on the disk for good (device
  // test). The erase drain deletes them, leaving any file another
  // row still names.
  if (selfUserId && selfUserId !== uid) {
    const owed = await tx.execute(
      `INSERT INTO file_erase_owed (account_id, row_json, armed_at)
       SELECT ?, json_object(
                'message_id', ma.message_id, 'attachment_type', ma.attachment_type,
                'file_name', ma.file_name, 'encrypted_file_url', ma.encrypted_file_url,
                'mime_type', ma.mime_type, 'thumbnail_url', ma.thumbnail_url,
                'file_hash', ma.file_hash, 'client_local_path', ma.client_local_path),
              ?
         FROM message_attachments ma
         JOIN messages m ON m.message_id = ma.message_id
        WHERE m.sender_id = ? AND m.${NOT_BEING_ERASED}`,
      [selfUserId, purgedAt, uid],
    );
    // Their avatars too, read before their row goes (0094). The debt is the drain's, not a
    // change any list shows: its insert is not counted (a hidden peer's replay owes it again
    // after each drain, and told every list to re-read at every sync).
    // MUTATION: counted — a vanished friend still open re-reads the lists at every sync.
    const beforeAvatars = await totalChanges(tx);
    const avatars = await oweUserAvatars(tx, selfUserId, uid, purgedAt);
    avatarDebtWrites += (await totalChanges(tx)) - beforeAvatars;
    // The drain runs now, as for an armed erase.
    if (owed.rowsAffected > 0 || avatars) tx.emit(CONVERSATION_WIPE_ARMED);
  }
  // Everything keyed by their messages, as the conversation erase lists it — a
  // pin, a reaction or a receipt left on a message that is gone is still a
  // trace of it.
  for (const table of [
    "message_attachments",
    "message_reactions",
    "message_open_state",
    "message_receipts",
    "message_pins",
  ]) {
    await tx.execute(
      `DELETE FROM ${table}
        WHERE message_id IN (SELECT message_id FROM messages WHERE sender_id = ? AND ${NOT_BEING_ERASED})`,
      [uid],
    );
  }
  // Their positions are no longer held here: each range around one
  // is split, so none claims a row that is gone. Read before the rows go,
  // through the predicate that removes them.
  await releaseMessageSeqs(
    tx,
    await tx.getAll<{ conversation_id: string; created_seq: number | null }>(
      `SELECT conversation_id, created_seq FROM messages WHERE sender_id = ? AND ${NOT_BEING_ERASED}`,
      [uid],
    ),
  );
  const messagesGone = await tx.execute(
    `DELETE FROM messages WHERE sender_id = ? AND ${NOT_BEING_ERASED}`,
    [uid],
  );
  // Their messages' earlier page images leave the WAL too.
  if (messagesGone.rowsAffected > 0) tx.emit(ERASURE_CHECKPOINT_OWED);
  await tx.execute(`DELETE FROM message_reactions WHERE user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM message_receipts WHERE user_id = ?`, [uid]);
  // The pins they made on others' messages: the server deletes them
  // in the vanish's commit, so a pin kept here is one no other device holds.
  const pinsBy = await tx.getAll<{ conversation_id: string }>(
    `SELECT DISTINCT conversation_id FROM message_pins WHERE pinned_by = ?`,
    [uid],
  );
  await tx.execute(`DELETE FROM message_pins WHERE pinned_by = ?`, [uid]);
  for (const p of pinsBy) tx.emit(`pins_changed:${p.conversation_id}`);
  await tx.execute(`DELETE FROM conversation_participants WHERE user_id = ?`, [uid]);
  // Their sender chains, every conversation and every device of theirs, at
  // once: the account is gone, its messages went just above, and
  // nothing can still arrive from it — a chain kept is a key that opens only
  // what the server no longer holds. No window and no barrier, unlike a member
  // who merely left (`prunePeerEpochs`). The tombstone above keeps the sender
  // chain writer from learning one again (SenderKeyRepository.save).
  await tx.execute(`DELETE FROM sender_keys WHERE sender_user_id = ?`, [uid]);
  // And the rest of what let this device talk to them: every
  // pairwise session with any of their devices — the chain state that opens
  // their messages — the records of which of our sender keys were handed to
  // them, and the roster versions held for them. The tombstone is what keeps
  // each from being made again: an envelope from them is refused before it is
  // opened (`openDirectEnvelope`, `sender-purged`) and the three writers check it.
  await tx.execute(`DELETE FROM ratchet_sessions WHERE peer_user_id = ?`, [uid]);
  // And the marks of their sessions dropped with a removed device (local 0335):
  // header keys of an account that is gone; its envelopes are refused before any is read.
  await tx.execute(`DELETE FROM revoked_session_marks WHERE peer_user_id = ?`, [uid]);
  // The pairs' suite floors and marks, kept outside the sessions.
  await eraseSuiteFloorsForUser(uid, tx);
  await tx.execute(`DELETE FROM sender_key_recipients WHERE user_id = ?`, [uid]);
  // What our copies entitled their devices to, and their wants answered (local 0330).
  await tx.execute(`DELETE FROM group_copy_key_entitlements WHERE user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM group_key_want_answers WHERE user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM roster_held_versions WHERE user_id = ?`, [uid]);
  // The ledgers that remembered them: the handshakes answered with
  // their devices (replay protection for sessions that no longer exist), the
  // retry answers given to their devices, and the rate log of the sessions this
  // device started with them. None is an action still owed — an answer queued
  // for them is moot, and a request from them is refused at the door.
  await tx.execute(`DELETE FROM answered_handshakes WHERE peer_user_id = ?`, [uid]);
  // What they deposited and this device holds on the server unjudged, a key or an admission
  // away: nothing will open it now (released, the server deletes it).
  const released = await releaseHeldOf(tx, uid, "all", "purged", Date.now());
  if (released > 0) logger.info("mailbox.held_released", { why: "purged", count: released });
  await tx.execute(`DELETE FROM retry_answers WHERE requester_user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM session_reset_log WHERE requester_user_id = ?`, [uid]);
  // NOT group_departure_owed: a row there is a debt this device owes the GROUP
  // — to move its chain head past a member who left unsigned — and a vanished
  // member who left is exactly one. The row names them only as the entry to
  // drop; `drainGroupDepartures` pays it from the server's word and the chain,
  // not from anything of theirs kept here, and deletes the row when it does.
  // Every block naming them, either way — person, group and call blocks,
  // standing and ended — so a vanished user leaves no trace here; the block
  // repository refuses to learn them again (purged_users).
  await purgeBlocksOf(tx, uid);
  // call_history stores the OTHER party in the `participants` JSON string (as a
  // quoted id), NOT in callee_user_id (frequently NULL) — so match that too, or
  // the vanished user lingers in the Calls tab (mirrors CallHistoryRepository.
  // deleteAllForUser's pattern).
  await tx.execute(
    `DELETE FROM call_history
     WHERE initiator_user_id = ? OR callee_user_id = ?
        OR (participants IS NOT NULL AND participants LIKE ?)`,
    [uid, uid, `%"${uid}"%`],
  );
  // WHAT WAS VERIFIED ABOUT THEM GOES TOO, and it did not.
  //
  // The comment above this block says every footprint row is erased, and these
  // three were missed — so a vanished account left behind a live attestation:
  // a pinned account key, a roster, and a "Verified on <date>" that outlived
  // the person it was about. That is the worst shape for a leftover, because
  // the UI reads it as a positive assurance rather than as stale data.
  //
  // All of it, the pin included: this account no longer exists, so there is no
  // key left to protect — unlike a deleted DM, which keeps it (`forgetPeer`).
  //
  // EXCEPT what the account's own vanish is judged by, while a contact record of it is open. The server's word (`account.purged`, the boot's replay) can land before the
  // contact's signed `account.vanishing`, or before a door's `ACCOUNT_VANISHED`; with the pin and
  // the roster gone, neither could ever be verified, the DM was never erased, and every copy
  // queued to them retried for ever. The server's word is not the verdict: the pin and the roster
  // stay, hidden from every reader but the vanish judge (`PeerTrustRepository`'s `NOT_PURGED`),
  // until `erasePeerVanished` closes the contact and purges again — or the contact closes some
  // other way and the boot's replay of this purge (`reconcilePurgedUsers`) finds it closed.
  // MUTATION: `forgetPeer` whatever the contact — the verified notice after it is unverifiable.
  const contact = selfUserId && selfUserId !== uid ? await readContact(tx, uid) : null;
  const contactOpen = !!contact && contact.state !== "closed";
  if (contactOpen) await hidePurgedPeer(uid, tx);
  else await forgetPeer(uid, tx);
  await tx.execute(`DELETE FROM subscriptions WHERE user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM wallets WHERE user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM wallet_asks WHERE peer_user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM wallet_answers_sent WHERE peer_user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM wallet_wants_answered WHERE peer_user_id = ?`, [uid]);
  await tx.execute(`DELETE FROM users WHERE user_id = ?`, [uid]);

  // Repaint every surface that could have shown them — per-conversation signals
  // so an OPEN group member list / chat refreshes LIVE (this is what made the
  // vanished user linger in the group until a reload), plus the global list
  // signals for the chats / friends screens. Only when this purge wrote a row: the replay of a
  // tombstone already swept (every network sync, `reconcilePurgedUsers`) changes nothing, and
  // told every list to re-read once per vanished user.
  // MUTATION: told unconditionally — the chat list replays a re-read per vanished user, about one
  //   a second, at every network sync.
  const changed = (await totalChanges(tx)) - changesBefore - avatarDebtWrites > 0;
  // Done under this version: the replay passes over it from now on. A peer only hidden (its
  // contact still open) stays owed, and its replay finishes it once the contact closes.
  // MUTATION: stamped while hidden — a vanished friend's keys are never forgotten.
  if (!contactOpen) {
    await tx.execute(
      `UPDATE purged_users SET swept_version = ?
        WHERE user_id = ? AND (swept_version IS NULL OR swept_version < ?)`,
      [PURGE_SWEEP_VERSION, uid, PURGE_SWEEP_VERSION],
    );
  }
  if (!changed) return;
  for (const c of convs) {
    tx.emit(`participants_changed:${c.conversation_id}`);
    tx.emit(`messages_changed:${c.conversation_id}`);
  }
  tx.emit("users_changed", { userId: uid });
  tx.emit("conversations_changed");
  tx.emit("messages_changed_global");
  tx.emit("reactions_changed_global");
  tx.emit("receipts_changed_global");
}

/**
 * `account.purged` apply handler — dispatched on the fanout event. Thin wrapper
 * over `purgeUserLocally` (shared with the `users.reconcile` boot replay).
 */
export const applyAccountPurged =
  (deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const uid = data.user_id as string;
    if (!uid) return;
    const purgedAt = (data.purged_at as string | undefined) ?? new Date().toISOString();
    await purgeUserLocally(uid, purgedAt, tx, deps.selfUserId());
  };

/**
 * `member.purged` apply handler — the same purge, from a
 * conversation's own topic. A vanish tells the members of that moment on their
 * feeds (`account.purged`); a member who joins a public group later reads the
 * group's topic from the start instead, and is told there, once per
 * conversation the account was a member of (a room included), after the
 * account's events on it. Purging here gives that device the tombstone, so the
 * account's reactions, pins and rows its replay laid in go, and nothing later
 * brings them back. Idempotent: a member of the moment that also gets
 * `account.purged` purges once more, and nothing changes.
 *
 * This device's own account is never purged from a conversation topic: its own
 * vanish is the account topic's (`account.vanished`, judged on the signature).
 */
export const applyMemberPurged =
  (deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const uid = data.user_id as string;
    if (!uid || uid === deps.selfUserId()) return;
    const purgedAt = (data.purged_at as string | undefined) ?? new Date().toISOString();
    await purgeUserLocally(uid, purgedAt, tx, deps.selfUserId());
  };

/**
 * roster.changed — a contact's signed device roster moved.
 *
 * Emitted onto every conversation topic of the account whose roster changed,
 * so it reaches exactly the people whose view of "who can read my messages"
 * just went stale, and nobody else.
 *
 * IT DOES NOT FETCH, IT ASKS. An apply handler runs inside the transaction that
 * advances the topic cursor; a network call from here would hold that
 * transaction open across a round trip. So it records that the contact's roster
 * must be refreshed, and the refresh runs after the batch settles.
 *
 * It used to leave the refresh to whichever screen was displaying the contact.
 * That was enough while a roster only fed a badge, and it stopped being enough
 * with multi-device: the roster decides which of a contact's
 * phones a message is sealed to, who is owed our group keys, and whose first
 * message we believe — none of which may depend on a screen having been open.
 * Bounded per contact by `SenderTrustRefresher`'s cooldown.
 *
 * IT DOES WRITE, and for a while it did not, which made the announcement
 * useless whenever nobody was listening. An emit is transient: a contact who
 * added a device while the friends list was closed kept a green verified tick,
 * because the event had been received, applied, and dropped. Recording the
 * announced version leaves the fact behind, so the next read of that list
 * knows its cache is stale without anyone having been watching.
 *
 * OUR OWN ACCOUNT IS NOT AN EXCEPTION, it is a different audience. A change to
 * this account's roster arrives on its account topic, and the screens that care
 * are the device list and the settings marker rather than a contact's badge —
 * so it emits the own-roster topic instead. Treating it as nothing, as this
 * once did, left the owner as the last to know: the phone that pressed Remove
 * re-read the roster before the write had landed and went on showing the
 * removed device until the app was restarted.
 */
export const applyRosterChanged =
  (deps: AccountApplyDeps): ApplyHandler =>
  async (data, tx) => {
    const userId = data.user_id as string | undefined;
    if (!userId) return;
    if (userId === deps.selfUserId()) {
      // And reviewed like any account's — through the same refresher, after
      // the batch. Our own roster decides which of our devices are owed our
      // keys, which of their first messages we believe, and which sessions
      // must go; none of that may wait for the device list to be opened.
      deps.requestRosterRefresh(userId);
      tx.emit(ownRosterTopic(userId));
      return;
    }
    const rosterVersion = Number(data.roster_version ?? 0);
    if (rosterVersion > 0) {
      await deps.peerTrust.announceRosterVersion(userId, rosterVersion, tx);
    }
    // The one line that separates "the announcement never arrived" from "it
    // arrived and nothing acted on it". Those two look identical from the
    // outside — a contact's badge that did not move — and they are opposite
    // problems, so the log has to say which.
    logger.info("peerTrust.announced", { peerUserId: userId, rosterVersion });
    deps.requestRosterRefresh(userId);
    tx.emit(peerTrustStaleTopic(userId));
  };

/**
 * group-state.changed — a group's member-signed state chain gained a link.
 *
 * Emitted onto each member's own digest topic, which they hold for the whole
 * session — a conversation topic is subscribed only while that chat is open,
 * and a membership change must reach a member whatever they are looking at.
 *
 * IT EMITS AND NOTHING ELSE. The chain has to be FETCHED and VERIFIED link by
 * link against pinned account keys before any of it can be believed, and an
 * apply handler runs inside the transaction that advances the topic cursor —
 * where a network round trip would hold that transaction open. Whoever is
 * displaying the group decides whether to spend the request.
 */
export const applyGroupStateChanged =
  (deps: { markGroupChainStale?: (conversationId: string) => void } = {}): ApplyHandler =>
  async (data, tx) => {
    const conversationId = data.conversation_id as string | undefined;
    if (!conversationId) return;
    // Still no fetch in here — but the group layer is told the chain moved, so
    // its next send refreshes instead of trusting a prefix that verifies.
    deps.markGroupChainStale?.(conversationId);
    tx.emit(groupStateTopic(conversationId));
  };

/** Register every account apply handler on a SyncEngine. */
export function registerAccountApplyHandlers(engine: SyncEngine, deps: AccountApplyDeps): void {
  engine.registerHandler("user.created", applyUserCreated(deps));
  engine.registerHandler("subscription.created", applySubscriptionCreated(deps));
  engine.registerHandler("subscription.updated", applySubscriptionUpdated(deps));
  engine.registerHandler("subscription.switched", applySubscriptionSwitched(deps));
  engine.registerHandler("subscription.test_tier", applySubscriptionTestTier(deps));
  engine.registerHandler("user.tier_changed", applyUserTierChanged(deps));
  // Vanish full-purge — same handler for the fanout event and the boot
  // reconcile replay; idempotent + tombstone-protected, no "Deleted Account" label.
  engine.registerHandler("account.purged", applyAccountPurged(deps));
  // The same purge for a member who joined a public group after the vanish, on the group's (and each room's) own topic.
  engine.registerHandler("member.purged", applyMemberPurged(deps));
  engine.registerHandler("roster.changed", applyRosterChanged(deps));
  engine.registerHandler("group-state.changed", applyGroupStateChanged(deps));
}

/** The rows written on this connection so far (SQLite `total_changes()`), read through `tx`. */
async function totalChanges(tx: Tx): Promise<number> {
  const row = await tx.get<{ n: number }>("SELECT total_changes() AS n");
  return Number(row?.n ?? 0);
}
