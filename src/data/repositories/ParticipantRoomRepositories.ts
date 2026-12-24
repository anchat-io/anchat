/**
 * ConversationParticipantRepository + GroupRoomRepository.
 */

import type { SqlArg, Tx } from "@/infrastructure/db";
import { ACCEPTED_MEMBER_SQL, acceptedMemberOfSql } from "@/data/sql/acceptedMember";
import { endExceptionsOfLeftMember } from "./ConversationPrivacyExceptionRepository";
import { unreadReactionCountSql } from "@/data/sql/unreadReactions";
import { pastReadPositionSql } from "@/data/sql/unreadMessages";
import { isUserPurged } from "./purgedUsers";
import { ensureParticipantUser } from "./userStub";
import { isConversationClosed } from "./conversationWipes";
import { forgetEndedInvitationKeys } from "./RequestsSeenRepository";
import { logger } from "@/infrastructure/logger";
import type { GroupSeenBody } from "@/data/crypto/v2/accountRecord";

/**
 * The account a participant row names exists in this device's world now: a stub `users` row, so the joins that read it work, and
 * `ProfileSync` is asked for the profile (`PROFILE_WANTED`). Every writer of
 * participant rows owes it — the live apply, the snapshot, the reconcile — which
 * is why it lives here, beside the writers, and not in a handler.
 */
async function stubUserOfParticipant(tx: Tx, userId: string): Promise<void> {
  await ensureParticipantUser(tx, userId, new Date().toISOString());
}

/**
 * Every write of a participant row says so on TWO topics: the conversation's own
 * (`participants_changed:<id>`, which that chat's screens read) and the one global topic
 * `PARTICIPANTS_CHANGED` — the emitter has no wildcard, and the profile distribution
 * (ProfileDistribution) must look again after EVERY change of who is in which conversation: a
 * request sent or answered, an invitation accepted, a join request sent or approved. Subscribing
 * it to `conversations_changed` alone missed the writers that only say the first.
 */
export const PARTICIPANTS_CHANGED = "participants_changed";

/**
 * Participant rows a projection wrote that say only the conversation's own topic (a group
 * log's members and rooms, a rejoin a backfill restored), with `{ conversationId }`: what
 * waits for someone to share a conversation looks again. Its own topic, not
 * `PARTICIPANTS_CHANGED`, whose listeners (the profile distribution, the group cards, the
 * notification directory) these writers have never woken.
 */
export const PARTICIPANT_ROWS_PROJECTED = "participant_rows_projected";

/**
 * Every room create, rename, reorder and delete says so on TWO topics, as a
 * participant write does: the parent group's own (`rooms_changed:<groupId>`, which
 * that group's room strip reads) and the one global `ROOMS_CHANGED`, because the
 * emitter has no wildcard and the notification directory names a
 * room in a push from every group's rooms.
 */
export const ROOMS_CHANGED = "rooms_changed";

export function emitRoomsChanged(tx: Tx, parentGroupId: string): void {
  tx.emit(`rooms_changed:${parentGroupId}`);
  tx.emit(ROOMS_CHANGED, { parentGroupId });
}

function emitParticipantsChanged(tx: Tx, conversationId: string): void {
  tx.emit(`participants_changed:${conversationId}`);
  tx.emit(PARTICIPANTS_CHANGED, { conversationId });
}

/** A row that is an open join request: its requester's own, pending, not left. */
export const OPEN_JOIN_REQUEST_SQL = `COALESCE(acceptance_status, 'ACCEPTED') = 'PENDING'
        AND requested_by = user_id AND left_at IS NULL`;

/**
 * A PENDING JOIN REQUEST IS ADMINS-ONLY DATA (the ban list's
 * rule). Its events ride the group's admins' topic, which the server
 * serves to the group's owner and admins alone, and every snapshot leaves other
 * people's requests out for anyone else. So a device holds another person's open
 * request (PENDING, `requested_by` = the requester, not left) only while this
 * account is an owner or admin of the group and only as the server last stated
 * it. Its own request it always keeps.
 *
 * `dropOthersOpenJoinRequests` removes the others' open requests this device
 * holds, in the caller's transaction:
 *  - all of them when the account is no admin of the group (a demotion, a
 *    removal, a snapshot that states no list for it): nothing will ever close
 *    them here, and an admin role later would show them stale;
 *  - when a read states the group's open requests, those it did not list
 *    (`keep` the listed requesters) at or below the conversation seq the read
 *    stood at (`atOrBelowSeq`): a request opened after the read is newer than
 *    what the read could say, and stays.
 * Deleted, not marked: the row is the server's request, and the next statement
 * of it (an admins' topic event, a snapshot) writes it again.
 */
export async function dropOthersOpenJoinRequests(
  tx: Tx,
  input: {
    conversationId: string;
    selfUserId: string;
    keep?: readonly string[];
    atOrBelowSeq?: number | null;
  },
): Promise<number> {
  const bound = input.atOrBelowSeq ?? null;
  const result = await tx.execute(
    `DELETE FROM conversation_participants
      WHERE conversation_id = ? AND user_id != ?
        AND ${OPEN_JOIN_REQUEST_SQL}
        AND user_id NOT IN (SELECT value FROM json_each(?))
        AND (? IS NULL OR server_seq IS NULL OR server_seq <= ?)`,
    [input.conversationId, input.selfUserId, JSON.stringify(input.keep ?? []), bound, bound],
  );
  if (result.rowsAffected > 0) {
    emitParticipantsChanged(tx, input.conversationId);
    // The admins' inbox (useMessageRequests) re-reads on this one.
    tx.emit("conversations_changed", { conversationId: input.conversationId });
  }
  return result.rowsAffected;
}

/**
 * A GROUP'S WHOLE MEMBER LIST, AS A READ STATED IT, CLOSES THE MEMBERS IT LEFT OUT.
 *
 * A snapshot used to state who is in a group by upserts alone: a member who left while this
 * device was away (a plain sign-out, a week behind) is not in the page, so the row it held
 * stayed active — and the cursor seeded past the departure never pulled it. A list the server
 * states COMPLETELY (`participant_lists`), read at the conversation seq `atOrBelowSeq` (its
 * tip, read first in the same batch), names everyone in the group at or after that seq. In the
 * caller's transaction, every local row that is still active and is:
 *   - not listed,
 *   - not this account's own row,
 *   - not another person's open join request (those are the admins' topic's, with their own
 *     rule: `dropOthersOpenJoinRequests`),
 *   - and at a seq below the tip (or none: a row this device wrote before any answer),
 * is marked left AT THE TIP — the committed end the sender-key retirement reads
 * (`left_seq`) — and its Ghost Trail exceptions end with it, as on a live removal. A member
 * admitted after the tip has a higher seq and stays; the delta pass from the tip brings the
 * real removal's seq for one who left just after it.
 *
 * Never on an empty list (the caller's own row is always in a stated list). Answers the
 * members it closed.
 */
export async function closeUnlistedMembers(
  tx: Tx,
  repo: Pick<ConversationParticipantRepository, "markLeftLocal">,
  input: {
    conversationId: string;
    selfUserId: string;
    keep: readonly string[];
    atOrBelowSeq: number;
    leftAt: string;
  },
): Promise<string[]> {
  if (input.keep.length === 0) return [];
  const rows = await tx.getAll<{ user_id: string }>(
    `SELECT user_id FROM conversation_participants
      WHERE conversation_id = ? AND user_id != ? AND left_at IS NULL
        AND NOT (${OPEN_JOIN_REQUEST_SQL})
        AND user_id NOT IN (SELECT value FROM json_each(?))
        AND (server_seq IS NULL OR server_seq < ?)`,
    [input.conversationId, input.selfUserId, JSON.stringify(input.keep), input.atOrBelowSeq],
  );
  for (const r of rows) {
    // MUTATION: no seq — `left_seq` stays empty, and the retired chain's reader keeps reading
    //   the member who left as one who never did.
    await repo.markLeftLocal(input.conversationId, r.user_id, input.leftAt, tx, input.atOrBelowSeq);
    await endExceptionsOfLeftMember(tx, input.conversationId, r.user_id);
  }
  return rows.map(r => r.user_id);
}

/**
 * The conversation seq at which a complete member list was read here (`members_stated_seq`):
 * raised, never lowered, in the caller's transaction.
 */
export async function recordMembersStated(
  tx: Tx,
  conversationId: string,
  seq: number,
): Promise<void> {
  await tx.execute(
    `UPDATE conversations SET members_stated_seq = ?
      WHERE conversation_id = ? AND (members_stated_seq IS NULL OR members_stated_seq < ?)`,
    [seq, conversationId, seq],
  );
}

/**
 * Whether an incoming participant state would SEAT someone a complete list read at or above its
 * seq left out: no row is held for them, the state is a membership (not left, not declined, not
 * their own open join request — the admins' topic's, with its own rule), and its seq is at or
 * below `members_stated_seq`. A row already held is ordered by its own seq as before.
 * MUTATION: not asked — a replayed approval on the admins' topic seats a member who left before
 *   this device was linked, and the group shows someone nobody added.
 */
async function belowStatedMembers(tx: Tx, row: ParticipantSyncInput): Promise<boolean> {
  if (row.left_at !== null || row.acceptance_status === "DECLINED") return false;
  if (row.acceptance_status === "PENDING" && row.requested_by === row.user_id) return false;
  const floor = await tx.get<{ seq: number | null; held: number | null }>(
    `SELECT c.members_stated_seq AS seq,
            (SELECT 1 FROM conversation_participants p
              WHERE p.conversation_id = c.conversation_id AND p.user_id = ?) AS held
       FROM conversations c WHERE c.conversation_id = ?`,
    [row.user_id, row.conversation_id],
  );
  if (!floor || floor.held === 1 || floor.seq === null) return false;
  return row.server_seq <= floor.seq;
}

export type ParticipantRole = "OWNER" | "ADMIN" | "MEMBER";
type AcceptanceStatus = "ACCEPTED" | "PENDING" | "DECLINED";

export interface ParticipantRow {
  participant_id: string;
  conversation_id: string;
  user_id: string;
  role: ParticipantRole;
  acceptance_status: AcceptanceStatus;
  joined_at: string;
  left_at: string | null;
  invited_by: string | null;
  requested_by: string | null;
  last_read_at: string | null;
  last_read_message_id: string | null;
  /**
   * Where the read cursor stands: the `created_seq` of `last_read_message_id`
   * (migrations 0067/0068) — its position in the conversation, which only the
   * server assigns. Carried beside the id because a new device does not hold
   * the message the account's cursor points at (the history floor keeps it off)
   * and every unread comparison needs the position, not the message. NULL with
   * an id set = position unknown (see 0068).
   */
  last_read_seq: number | null;
  /**
   * Where this member's view of the conversation begins (server 0049, device
   * 0070): only messages whose `created_seq` is past it count as unread. 0 =
   * "from the beginning", also when this device has not been told yet.
   */
  join_seq: number;
  last_seen_reaction_at: string | null;
  last_seen_mention_at: string | null;
  /**
   * 1 = this member lifted Ghost Trail for this conversation, so the
   * member list and the mention picker show them although their account hides.
   * The SERVER's word, projected onto the row; this device never decides it.
   */
  ghost_trail_exempt: number;
  server_seq: number | null;
  /**
   * The conversation-topic seq of the SERVER event that made this row ACCEPTED
   * (migration 0171); NULL while only this device says so. A tap turns
   * `acceptance_status` to ACCEPTED before the server has the op, and
   * `server_seq` cannot tell the tap from the acceptance (the PENDING row this
   * account was invited with already carries one), so the acceptance has its own
   * seq: written only where the server's word is applied, cleared by every local
   * write of the row. What the sender-key reconcile and the history read ask the
   * server for waits on it (`senderKeyReconcileGate`).
   */
  accepted_seq: number | null;
}

/**
 * A participant row as sync delivers it: the join floor and the Ghost Trail
 * flag may be unstated. `null` is "the payload did not say" and keeps what is
 * stored; it is never 0, which is "the member did not lift it".
 *
 * `server_seq` is always stated: the conversation-topic seq of the
 * event that last changed this membership, which is what `upsertFromSync`
 * orders the row by. A copy that cannot name one is not applied; the type holds
 * every caller to it.
 */
/** A group both accounts are in (`listGroupsInCommon`): what its row on a profile draws. */
export interface GroupInCommon {
  conversation_id: string;
  name: string | null;
  avatar_url: string | null;
  public_avatar_cid: string | null;
  is_public: number;
  last_message_at: string | null;
}

export type ParticipantSyncInput = Omit<
  ParticipantRow,
  "join_seq" | "ghost_trail_exempt" | "server_seq" | "accepted_seq"
> & {
  join_seq: number | null;
  ghost_trail_exempt: number | null;
  server_seq: number;
};

export interface RoomRow {
  room_id: string;
  parent_group_id: string;
  conversation_id: string;
  name: string;
  emoji: string | null;
  description: string | null;
  sort_order: number;
  is_default: number;
  /**
   * 1: only the owner and admins of the room's group post in it (a public
   * group's read-only room); 0: every member does. Always 0 in a private
   * group's room. Who may post is `mayPostInRoom` (src/shared/roomPosting.ts).
   */
  posting_admins_only: number;
  created_by: string;
  created_at: string;
  client_status: "PENDING" | "SYNCED" | "FAILED";
  server_seq: number | null;
}

/**
 * What a room's deletion leaves behind (group_room_tombstones, migration 0128): the seq it was deleted at, on the room's axis (the parent group's
 * topic), and the conversation the room was, once this device knows it.
 */
interface RoomTombstone {
  room_id: string;
  parent_group_id: string;
  server_seq: number;
  deleted_at: string;
  conversation_id: string;
}

interface DbHandle {
  execute: (sql: string, args?: readonly unknown[]) => Promise<{ rowsAffected: number }>;
  get: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
  getAll: <T>(sql: string, args?: readonly unknown[]) => Promise<T[]>;
  /** The write-handle read: observes a row committed a moment ago. */
  getFresh: <T>(sql: string, args?: readonly unknown[]) => Promise<T | null>;
}

/**
 * The seq a server row confirms its acceptance at (migration 0171): its own, when
 * it says ACCEPTED, none otherwise. Only the writers that apply the server's word
 * call it; a local write binds NULL.
 */
function acceptedSeqOf(row: {
  acceptance_status: AcceptanceStatus;
  server_seq: number | null;
}): number | null {
  return row.acceptance_status === "ACCEPTED" ? row.server_seq : null;
}

/**
 * The end a participant row from the server states, for `left_seq` /
 * `left_seen_at` (migration 0162): the row's own seq when it says the
 * member is out, first seen now. Both null otherwise — a row with no seq cannot
 * show that the end is the server's, and one that is not an end has none.
 */
function committedEnd(row: { left_at: string | null; server_seq: number | null }): {
  seq: number | null;
  seenAt: string | null;
} {
  if (row.left_at == null || row.server_seq == null) return { seq: null, seenAt: null };
  return { seq: row.server_seq, seenAt: new Date().toISOString() };
}

export class ConversationParticipantRepository {
  constructor(private readonly db: DbHandle) {}

  /**
   * This member lifted, or took back, Ghost Trail for one
   * conversation.
   *
   * Deliberately narrow — one column, addressed by (conversation, user).
   * Routing it through the general participant upsert would let a privacy flag
   * arrive carrying a whole row and quietly overwrite a role or an acceptance
   * state; there is no version of that failure worth the code reuse.
   */
  async setGhostTrailExemptFromSync(
    conversationId: string,
    userId: string,
    exempt: boolean,
    tx: Tx,
    serverSeq?: number | null,
  ): Promise<void> {
    const seq = serverSeq ?? null;
    // A GRANT is ordered on the conversation's seq, like every membership write. A member's device that was idle learns a removal and a rejoin
    // from its feed, then replays the conversation topic when the chat opens —
    // including the grant made before the removal. Unguarded, that old grant
    // re-flagged the rejoined member and they showed up again in mentions and
    // the member list.
    //
    // A REVOKE is never refused on seq. It can only hide a member, never expose
    // one, and the row's seq also moves on unrelated events (a role change on
    // the feed), so a seq guard would drop a real revoke and keep someone
    // visible who asked not to be. The row's seq is not advanced here for the
    // same reason: this flag must not reorder membership writes.
    //
    // Both only on a member who is still in, for a replay without a seq.
    await tx.execute(
      `UPDATE conversation_participants SET ghost_trail_exempt = ?
       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
         AND (? = 0 OR ? IS NULL OR server_seq IS NULL OR ? > server_seq)`,
      [exempt ? 1 : 0, conversationId, userId, exempt ? 1 : 0, seq, seq],
    );
    emitParticipantsChanged(tx, conversationId);
  }

  /**
   * The Ghost Trail flag a STATE read states for a member — the backfill
   * snapshot, which hands over the participants as the server holds them.
   *
   * Call it after the row itself was written by `upsertFromSync`. A snapshot is
   * the server's whole answer, not a transition, so unlike the live event it
   * converges both ways: a grant this device never heard of (a member admitted
   * after it, a new device, a feed pruned past 7 days) lands, and a revoke it
   * never heard of takes the flag off. What it must not do is put back an older
   * answer over a newer one, and that is the one comparison it makes:
   *
   *   - the snapshot's row seq at or past the local row's -> the snapshot is the
   *     later or the same state of that membership: its flag stands. The flag
   *     does not move the row's seq (see `setGhostTrailExemptFromSync`), so on
   *     equal seqs the snapshot is the only thing there is to go by;
   *   - below it -> this device already applied a newer membership change of the
   *     row, with the flag of its time: kept.
   *
   * Compared AFTER `upsertFromSync`, which never lowers the local seq, so
   * `local <= snapshot` reads "the upsert did not find a newer row". Only a
   * member who is still in: a departed member's flag ends with the membership and a snapshot lists none who left.
   */
  async settleGhostTrailExemptFromSnapshot(
    conversationId: string,
    userId: string,
    exempt: boolean,
    snapshotSeq: number | null,
    tx: Tx,
  ): Promise<void> {
    const flag = exempt ? 1 : 0;
    const res = await tx.execute(
      `UPDATE conversation_participants SET ghost_trail_exempt = ?
       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
         AND ghost_trail_exempt != ?
         AND (server_seq IS NULL OR (? IS NOT NULL AND server_seq <= ?))`,
      [flag, conversationId, userId, flag, snapshotSeq, snapshotSeq],
    );
    if (res.rowsAffected > 0) emitParticipantsChanged(tx, conversationId);
  }

  /**
   * The "New messages" boundary for one participant, in ONE read.
   *
   * The divider needs two facts: this user's read cursor, and the position of
   * the message it points at. Those were two sequential queries in two
   * different effects, each behind its own dynamic import, so the divider could
   * only exist four async hops after the rows were already on screen — and it
   * arrived by being spliced into the MIDDLE of the rendered list, moving every
   * row below it.
   *
   * The row carries both (`last_read_seq`, migration 0068), which is what
   * makes one query enough, and it keeps the three outcomes distinguishable,
   * which the caller depends on:
   *
   *   no row                 -> not a participant / never read  -> all-unread
   *   seq present            -> the boundary, with or without its message (a
   *                             receipt that landed before the message it read
   *                             through leaves cursor_id NULL, advanceReadPosition)
   *   both NULL              -> never read                      -> all-unread
   *   cursor_id, seq NULL    -> cursor at a position nobody knows -> NO divider
   *
   * The third case must not collapse into the first. An unplaceable cursor
   * means the boundary is unknowable, not that nothing has been read; treating
   * it as all-unread is the false "New messages on every open" this code
   * already paid for once.
   *
   * The position is the column, not a join on the message: a new device does
   * not hold the message its account's cursor points at (history floor), yet
   * knows where it stands.
   */
  async findUnreadBoundary(
    conversationId: string,
    userId: string,
  ): Promise<{ cursor_id: string | null; cursor_seq: number | null } | null> {
    return this.db.get<{ cursor_id: string | null; cursor_seq: number | null }>(
      `SELECT p.last_read_message_id AS cursor_id, p.last_read_seq AS cursor_seq
         FROM conversation_participants p
        WHERE p.conversation_id = ? AND p.user_id = ?`,
      [conversationId, userId],
    );
  }

  /**
   * Whether this member may hold a message created at `createdSeq` in this
   * conversation: always in a public group (an archive promises its
   * whole history); otherwise only a message created after the member joined
   * (`created_seq > join_seq`; a private group's floor is its log's, judged where its deposits
   * land, `groupJoinFloor.ts`). An unknown position, an unknown membership or a
   * departed member answers `false` — the rule cannot be applied, and placing
   * the row is the leak. Inside the transaction that would place it.
   */
  async mayHoldMessage(
    conversationId: string,
    userId: string,
    createdSeq: number | null,
    tx: Tx,
  ): Promise<boolean> {
    const row = await tx.get<{ join_seq: number; crypto_model: string }>(
      `SELECT p.join_seq, c.crypto_model
         FROM conversation_participants p
         JOIN conversations c ON c.conversation_id = p.conversation_id
        WHERE p.conversation_id = ? AND p.user_id = ? AND p.left_at IS NULL`,
      [conversationId, userId],
    );
    if (!row) return false;
    if (row.crypto_model === "archive") return true;
    // The server's floor, where the conversation has one (a member since the start has 0).
    if (row.join_seq !== 0 && !(createdSeq !== null && createdSeq > row.join_seq)) return false;
    // A private group (or a room of one) is never placed from here: its messages arrive only as
    // deposits, whose floor is its LOG's, judged by the group applier on the message's own log
    // position (`groupJoinFloor.ts`). A log position and a server seq are two units;
    // nothing here compares them.
    return true;
  }

  /** Under a `tx`, as that transaction sees it; a caller inside one owes the `tx`. */
  async find(conversationId: string, userId: string, tx?: Tx): Promise<ParticipantRow | null> {
    const sql = `SELECT * FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`;
    const args = [conversationId, userId];
    return tx ? tx.get<ParticipantRow>(sql, args) : this.db.get<ParticipantRow>(sql, args);
  }

  /**
   * `find`, on the write connection: for a read that runs right after a commit
   * and must see it (an accepted request). The plain read connection
   * lags behind the write stream.
   */
  async findFresh(conversationId: string, userId: string): Promise<ParticipantRow | null> {
    return this.db.getFresh<ParticipantRow>(
      `SELECT * FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
  }

  async listActive(conversationId: string): Promise<ParticipantRow[]> {
    return this.db.getAll<ParticipantRow>(
      `SELECT * FROM conversation_participants
       WHERE conversation_id = ? AND acceptance_status = 'ACCEPTED' AND left_at IS NULL
       ORDER BY joined_at ASC`,
      [conversationId],
    );
  }

  /**
   * The groups `myUserId` and `peerUserId` are both in, for the friend profile's
   * Groups tab: read from this device's participant rows alone.
   *
   * - Groups only (not rooms, not DMs), not deleted.
   * - Both memberships ACCEPTED and not left: an invitation, a join request or a
   *   departure is not "in" (`ACCEPTED_MEMBER_SQL`).
   * - Nothing erased from this device: the predicate of `isConversationClosed`,
   * on each candidate, as SQL.
   * - A group whose owner hides the member list says nothing of who is in it,
   *   unless this account is its owner or an admin (who sees the list).
   *
   * Newest activity first, then by name and id, so the order is total.
   */
  async listGroupsInCommon(myUserId: string, peerUserId: string): Promise<GroupInCommon[]> {
    if (myUserId === peerUserId) return [];
    return this.db.getAll<GroupInCommon>(
      `SELECT c.conversation_id, c.name, c.avatar_url, c.public_avatar_cid, c.is_public,
              c.last_message_at
         FROM conversation_participants me
         JOIN conversation_participants them
           ON them.conversation_id = me.conversation_id AND them.user_id = ?
         JOIN conversations c ON c.conversation_id = me.conversation_id
        WHERE me.user_id = ?
          AND c.conversation_type = 'GROUP'
          AND c.deleted_at IS NULL
          AND me.left_at IS NULL AND ${acceptedMemberOfSql("me")}
          AND them.left_at IS NULL AND ${acceptedMemberOfSql("them")}
          AND (c.member_list_hidden = 0 OR me.role IN ('OWNER', 'ADMIN'))
          AND NOT EXISTS (
            SELECT 1 FROM conversation_wipes w
              LEFT JOIN conversation_participants wp
                ON wp.conversation_id = w.conversation_id AND wp.user_id = w.user_id
             WHERE w.conversation_id = c.conversation_id
               AND (wp.user_id IS NULL
                    OR (wp.server_seq IS w.member_seq
                        AND (wp.left_at IS NOT NULL
                             OR COALESCE(wp.acceptance_status, 'ACCEPTED') != 'ACCEPTED'))))
        ORDER BY c.last_message_at IS NULL, c.last_message_at DESC, c.name, c.conversation_id`,
      [peerUserId, myUserId],
    );
  }

  /**
   * Lookup the OTHER participant (not `myUserId`) of a DIRECT conversation
   * for encryption purposes. Unlike `listActive`, this method includes
   * `acceptance_status = 'PENDING'` rows — the recipient of a freshly
   * created DIRECT conversation hasn't accepted yet, but the sender still
   * needs their public key to encrypt the very first (intro) message.
   * Excludes DECLINED participants — once the recipient explicitly rejects,
   * the sender is blocked at the UI layer; this guard prevents accidental
   * post-decline sends.
   */
  async findOtherForEncryption(
    conversationId: string,
    myUserId: string,
    tx?: Tx,
  ): Promise<ParticipantRow | null> {
    const sql = `SELECT * FROM conversation_participants
       WHERE conversation_id = ?
         AND user_id != ?
         AND left_at IS NULL
         AND acceptance_status != 'DECLINED'
       ORDER BY joined_at ASC
       LIMIT 1`;
    const args = [conversationId, myUserId];
    // A caller inside a transaction owes its `tx`.
    return tx ? tx.get<ParticipantRow>(sql, args) : this.db.get<ParticipantRow>(sql, args);
  }

  /**
   * The role of my ACCEPTED membership, null when I hold none — the one rights
   * are read from. A row still PENDING (an invitation, or a join
   * request such as a removed owner's) carries the role it was written with and
   * no right to use it; the server's IsAdmin refuses it the same way. Use this
   * for anything that GRANTS (admin controls, moderation); `getMyRole` stays the
   * answer to "do I still have a row in this group".
   */
  async getAcceptedRole(conversationId: string, userId: string): Promise<ParticipantRole | null> {
    const row = await this.db.get<{ role: ParticipantRole }>(
      `SELECT role FROM conversation_participants
       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL
         AND ${ACCEPTED_MEMBER_SQL}`,
      [conversationId, userId],
    );
    return row?.role ?? null;
  }

  /**
   * `via: "fresh"` reads through the write connection: for a caller that must see a
   * change that has just committed (a listener of `participants_changed`), which the
   * read connection may not show yet.
   */
  async getMyRole(
    conversationId: string,
    userId: string,
    via: "read" | "fresh" = "read",
  ): Promise<ParticipantRole | null> {
    const read = via === "fresh" ? this.db.getFresh.bind(this.db) : this.db.get.bind(this.db);
    const row = await read<{ role: ParticipantRole }>(
      `SELECT role FROM conversation_participants
       WHERE conversation_id = ? AND user_id = ? AND left_at IS NULL`,
      [conversationId, userId],
    );
    return row?.role ?? null;
  }

  /**
   * The role my RIGHT in a conversation is read from: my ACCEPTED row in its
   * GOVERNING conversation, null when I hold none. A room is its own
   * CHANNEL conversation, governed by its group: its governing conversation is
   * `group_rooms.parent_group_id`, any other conversation's is itself. The room's
   * own participant row says only that I am in the room — it carries no right —
   * so it is never read here: it once was, as a snapshot of the group's role
   * written when the row was, and a member demoted in the group kept the admin
   * controls of every room that snapshot said ADMIN for. Server-side mirror:
   * oramahost.IsAdmin, which reads the same one row.
   *
   * Accepted only: a row still PENDING (an invitation, a join request
   * such as a removed owner's) carries the role it was written with and no right
   * to use it. For a room whose `group_rooms` row has not synced yet, the
   * governing conversation is the room itself and its row answers MEMBER (room
   * rows hold no role), so no right is shown that the group has not given.
   */
  async getEffectiveRole(conversationId: string, userId: string): Promise<ParticipantRole | null> {
    const row = await this.db.get<{ role: ParticipantRole }>(
      `SELECT role FROM conversation_participants
       WHERE user_id = ? AND left_at IS NULL
         AND ${ACCEPTED_MEMBER_SQL}
         AND conversation_id = COALESCE(
           (SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?),
           ?
         )
       LIMIT 1`,
      [userId, conversationId, conversationId],
    );
    return row?.role ?? null;
  }

  /**
   * A private group's room follows the group's roster: this member is IN the
   * room, from the group's `accept` link `joinedAtSeq` (the floor ticks and receipts read, a
   * member since the start has 0). A row that exists keeps its read cursor; one that was
   * closed (the member left and came back) opens again at the new floor.
   */
  async layRoomMember(
    row: { conversationId: string; userId: string; joinedAt: string; joinedAtSeq: number },
    tx: Tx,
  ): Promise<void> {
    // Already laid as this: nothing to write, nothing to tell (this runs after every link).
    const held = await tx.get<{ left_at: string | null; joined_at_seq: number | null }>(
      `SELECT left_at, joined_at_seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
      [row.conversationId, row.userId],
    );
    if (held && held.left_at === null && held.joined_at_seq === row.joinedAtSeq) return;
    await tx.execute(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, left_at,
          joined_at_seq)
       VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', ?, NULL, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         acceptance_status = 'ACCEPTED',
         joined_at = CASE WHEN conversation_participants.left_at IS NOT NULL
                          THEN excluded.joined_at ELSE conversation_participants.joined_at END,
         left_at = NULL,
         joined_at_seq = excluded.joined_at_seq`,
      [
        `${row.conversationId}:${row.userId}`,
        row.conversationId,
        row.userId,
        row.joinedAt,
        row.joinedAtSeq,
      ],
    );
    emitParticipantsChanged(tx, row.conversationId);
  }

  /** The members of a room who are not in `stayingUserIds` any more: closed at `leftAt` (rows already closed keep their time). */
  async markRoomMembersGone(
    conversationId: string,
    stayingUserIds: readonly string[],
    leftAt: string,
    tx: Tx,
  ): Promise<void> {
    // One fixed statement (db:lint reads every statement): the staying ids travel as a JSON array.
    const r = await tx.execute(
      `UPDATE conversation_participants SET left_at = ?
        WHERE conversation_id = ? AND left_at IS NULL
          AND user_id NOT IN (SELECT value FROM json_each(?))`,
      [leftAt, conversationId, JSON.stringify(stayingUserIds)],
    );
    if (r.rowsAffected > 0) emitParticipantsChanged(tx, conversationId);
  }

  async insertLocal(
    row: Omit<
      ParticipantRow,
      | "server_seq"
      | "last_read_at"
      | "last_read_message_id"
      | "last_read_seq"
      | "join_seq"
      | "last_seen_reaction_at"
      | "last_seen_mention_at"
      | "ghost_trail_exempt"
      | "accepted_seq"
    > & { last_read_at?: string | null; last_read_message_id?: string | null },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO conversation_participants
        (participant_id, conversation_id, user_id, role, acceptance_status,
         joined_at, left_at, invited_by, requested_by, last_read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         role = excluded.role,
         acceptance_status = excluded.acceptance_status,
         left_at = excluded.left_at,
         -- Reset the request provenance too. A re-request after a declined
         -- INVITATION (invited_by set, requested_by NULL) must flip to a clean
         -- self-request (requested_by=self, invited_by NULL) — otherwise the
         -- owner's incomingJoinRequests (requested_by = user_id) never matches
         -- it and the re-request is invisible. useJoinRequest/addGroupMembers
         -- pass the correct provenance; honor it on conflict.
         requested_by = excluded.requested_by,
         invited_by = excluded.invited_by,
         -- A local write is not the server's word: whatever end the row stood on
         -- stops being the last thing known about it (migration 0162). The
         -- server's answer brings its own seq, and with it a new end if it is one.
         left_seq = NULL,
         left_seen_at = NULL,
         -- Nor is it the server's acceptance (migration 0171): the row says what
         -- this device wrote, until an event brings the server's word.
         accepted_seq = NULL`,
      [
        row.participant_id,
        row.conversation_id,
        row.user_id,
        row.role,
        row.acceptance_status,
        row.joined_at,
        row.left_at,
        row.invited_by,
        row.requested_by,
        row.last_read_at ?? null,
      ],
    );
    emitParticipantsChanged(tx, row.conversation_id);
  }

  /**
   * Authoritative reconcile write (outbox terminal-failure
   * compensation). Overwrites this conversation's local participant row with the
   * server's truth UNCONDITIONALLY — role, acceptance, left_at, provenance,
   * server_seq — with NO seq gate.
   *
   * Used ONLY by the compensation handler, which pulls the server's current
   * participant snapshot after an optimistic mutation (remove / promote / demote
   * / add / accept / transfer) died permanently in the outbox. Because that op
   * never reached the server, the server_seq did NOT advance — so upsertFromSync's
   * monotonic guards would wrongly KEEP the stale optimistic local value (e.g. a
   * left_at set by a removal the server rejected). The op is dead, so the server
   * IS the truth and local must match it verbatim.
   *
   * Deliberately does NOT touch the per-device cursor columns (last_read_*,
   * last_seen_*): those are another concern (reconcileReadState) and must never be
   * clobbered by a snapshot that may lag this device's own reads.
   */
  async reconcileFromServer(
    row: {
      participant_id: string;
      conversation_id: string;
      user_id: string;
      role: ParticipantRole;
      acceptance_status: AcceptanceStatus;
      joined_at: string;
      left_at: string | null;
      invited_by: string | null;
      requested_by: string | null;
      /** The server's word on the member's Ghost Trail exception. */
      ghost_trail_exempt: number;
      server_seq: number | null;
    },
    tx: Tx,
  ): Promise<void> {
    // Vanish tombstone: never re-materialize a purged user, same guard
    // as upsertFromSync.
    if (await isUserPurged(tx, row.user_id)) return;
    await stubUserOfParticipant(tx, row.user_id);
    const end = committedEnd(row);
    await tx.execute(
      `INSERT INTO conversation_participants
        (participant_id, conversation_id, user_id, role, acceptance_status,
         joined_at, left_at, invited_by, requested_by, ghost_trail_exempt, server_seq,
         left_seq, left_seen_at, accepted_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         role = excluded.role,
         acceptance_status = excluded.acceptance_status,
         joined_at = excluded.joined_at,
         left_at = excluded.left_at,
         invited_by = excluded.invited_by,
         requested_by = excluded.requested_by,
         ghost_trail_exempt = excluded.ghost_trail_exempt,
         server_seq = excluded.server_seq,
         -- The server's row, verbatim: its end is the committed one, or there is
         -- none. An end this row already stood on keeps the time it was first
         -- applied (migration 0162).
         left_seq = excluded.left_seq,
         left_seen_at = CASE
           WHEN excluded.left_seq IS NULL THEN NULL
           WHEN conversation_participants.left_seq IS excluded.left_seq
                AND conversation_participants.left_seen_at IS NOT NULL
             THEN conversation_participants.left_seen_at
           ELSE excluded.left_seen_at
         END,
         -- The server's row, verbatim: accepted where it says ACCEPTED, at its seq.
         accepted_seq = excluded.accepted_seq`,
      [
        row.participant_id,
        row.conversation_id,
        row.user_id,
        row.role,
        row.acceptance_status,
        row.joined_at,
        row.left_at,
        row.invited_by,
        row.requested_by,
        row.ghost_trail_exempt,
        row.server_seq,
        end.seq,
        end.seenAt,
        acceptedSeqOf(row),
      ],
    );
    // The server's word on membership; if it says left, exceptions end.
    await endExceptionsOfLeftMember(tx, row.conversation_id, row.user_id);
    // And an invitation it says is over leaves the seen and dismissed sets.
    await forgetEndedInvitationKeys(tx, row.conversation_id, row.user_id);
    emitParticipantsChanged(tx, row.conversation_id);
  }

  async updateRoleLocal(participantId: string, newRole: ParticipantRole, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE conversation_participants SET role = ? WHERE participant_id = ?`, [
      newRole,
      participantId,
    ]);
    const row = await tx.get<{ conversation_id: string }>(
      `SELECT conversation_id FROM conversation_participants WHERE participant_id = ?`,
      [participantId],
    );
    if (row) emitParticipantsChanged(tx, row.conversation_id);
  }

  /**
   * A role the server changed, written under the conversation axis: only when `serverSeq` is newer than what the row holds — so a stale
   * event cannot undo it — or unconditionally for a copy logged before the
   * server stamped a seq (null). `bumpSeq` moves the row's seq to it; false for
   * a write a seq-guarded one follows in the same change (the old owner's
   * markLeftLocal), which must still find the seq newer.
   */
  async updateRoleFromSync(
    conversationId: string,
    userId: string,
    role: ParticipantRole,
    serverSeq: number | null,
    bumpSeq: boolean,
    tx: Tx,
  ): Promise<void> {
    const seq = serverSeq ?? null;
    await tx.execute(
      `UPDATE conversation_participants
       SET role = ?,
           server_seq = CASE WHEN ? = 1 AND ? IS NOT NULL THEN ? ELSE server_seq END
       WHERE conversation_id = ? AND user_id = ?
         AND (? IS NULL OR server_seq IS NULL OR ? > server_seq)`,
      [role, bumpSeq ? 1 : 0, seq, seq, conversationId, userId, seq, seq],
    );
    emitParticipantsChanged(tx, conversationId);
  }

  async updateAcceptanceLocal(
    participantId: string,
    status: AcceptanceStatus,
    ts: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE conversation_participants
       SET acceptance_status = ?, joined_at = CASE WHEN ? = 'ACCEPTED' THEN ? ELSE joined_at END,
           -- A tap is this device's word, not the server's (migration 0171): the
           -- acceptance event brings the seq that confirms it.
           accepted_seq = NULL
       WHERE participant_id = ?`,
      [status, status, ts, participantId],
    );
    const row = await tx.get<{ conversation_id: string; user_id: string }>(
      `SELECT conversation_id, user_id FROM conversation_participants WHERE participant_id = ?`,
      [participantId],
    );
    if (row) {
      // An invitation answered here: its keys leave the seen and dismissed sets.
      await forgetEndedInvitationKeys(tx, row.conversation_id, row.user_id);
      emitParticipantsChanged(tx, row.conversation_id);
      // Also emit conversations_changed so useMessageRequests + useSummaries
      // refetch. Without this, accepting a group invitation flips the local
      // row to ACCEPTED but the chats list + Message Requests banner stay
      // stale — banner doesn't disappear, new group doesn't appear in chats
      // — until the user manually navigates away/back.
      tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
    }
  }

  /**
   * An admin's approval of `userId`'s join request, written here and now — only
   * while the request is still open (`OPEN_JOIN_REQUEST_SQL`). Returns the
   * request's participant_id when this write accepted it, null when there was
   * no open request to accept (approved already, withdrawn, declined, an
   * invitation): the caller then queues nothing.
   */
  async acceptOpenJoinRequestLocal(
    conversationId: string,
    userId: string,
    ts: string,
    tx: Tx,
  ): Promise<string | null> {
    const res = await tx.execute(
      `UPDATE conversation_participants
       SET acceptance_status = 'ACCEPTED', joined_at = ?,
           -- A tap is this device's word, not the server's: the acceptance
           -- event brings the seq that confirms it.
           accepted_seq = NULL
       WHERE conversation_id = ? AND user_id = ? AND ${OPEN_JOIN_REQUEST_SQL}`,
      [ts, conversationId, userId],
    );
    if (res.rowsAffected === 0) return null;
    const row = await tx.get<{ participant_id: string }>(
      `SELECT participant_id FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
      [conversationId, userId],
    );
    emitParticipantsChanged(tx, conversationId);
    // The admins' inbox (useMessageRequests) re-reads on this one.
    tx.emit(`conversations_changed`, { conversationId });
    return row?.participant_id ?? null;
  }

  /**
   * Mark a participant left, and end their role with the membership:
   * a MEMBER from here on, unless this device's `conversations.created_by` names
   * them the group's owner — the server's rule (RoleOnReturnSQL), so a hand-over
   * must have moved created_by before it marks the old owner left.
   *
   * `serverSeq` (optional, trailing) is the CANONICAL conversation-topic seq of
   * a SYNCED removal event. When provided it is written under a
   * monotonic guard so the removal advances the row's single comparable LWW
   * axis (canonicalSeq, same axis upsertFromSync writes) instead of stranding a
   * stale value that a later legitimate re-add would lose against — and the
   * removal itself becomes monotonic (a stale replay of an old removal does NOT
   * re-set left_at on a since-rejoined member; a never-synced optimistic row
   * with server_seq IS NULL always accepts it).
   *
   * Local optimistic-write callers (leave/remove/cancel use cases + hooks) omit
   * it: there is no synced removal seq yet, so the row's server_seq is left
   * untouched and the UPDATE is unconditional (the apply echo later reconciles
   * the canonical seq via upsertFromSync / this method with the seq).
   *
   * `serverSeq` is trailing+optional so the local-write call sites keep their
   * existing `(...leftAt, tx)` shape; only the sync apply path passes the seq.
   */
  async markLeftLocal(
    conversationId: string,
    userId: string,
    leftAt: string,
    tx: Tx,
    serverSeq?: number | null,
  ): Promise<void> {
    const seq = serverSeq ?? null;
    await tx.execute(
      `UPDATE conversation_participants
       SET left_at = ?,
           -- The role ends with the membership, as the server writes it
           -- (participant-remove, oramahost RoleOnReturnSQL): a member
           -- who left and is invited again is a MEMBER until promoted. The one
           -- role that survives is the group owner's, read from the
           -- conversation's created_by — never from the role string on the row,
           -- which a hand-over leaves stale on an owner who had already left.
           -- A hand-over moves created_by BEFORE it marks the old owner left
           -- (transferOwnership, applyConversationOwnerChanged), so the old
           -- owner reads MEMBER here. A conversation this device holds no row
           -- of says nothing about who owns it: the role is left as it is.
           role = CASE
             WHEN EXISTS (SELECT 1 FROM conversations oc
                          WHERE oc.conversation_id = conversation_participants.conversation_id
                            AND oc.conversation_type = 'GROUP'
                            AND oc.created_by = conversation_participants.user_id) THEN 'OWNER'
             WHEN NOT EXISTS (SELECT 1 FROM conversations oc
                              WHERE oc.conversation_id = conversation_participants.conversation_id)
               THEN role
             ELSE 'MEMBER'
           END,
           server_seq = CASE
             WHEN ? IS NOT NULL THEN ?
             ELSE server_seq
           END,
           -- The committed end and when this device first applied it (migration
           -- 0162): written only where the server's seq is, so a tap — which
           -- writes left_at and no seq — never claims to be one. What reads them
           -- is SenderKeyRepository.listRetiredPeerChains.
           left_seq = CASE
             WHEN ? IS NOT NULL THEN ?
             ELSE left_seq
           END,
           left_seen_at = CASE
             WHEN ? IS NOT NULL THEN ?
             ELSE left_seen_at
           END
       WHERE conversation_id = ? AND user_id = ?
         AND (
           ? IS NULL
           OR server_seq IS NULL
           OR ? > server_seq
         )`,
      [leftAt, seq, seq, seq, seq, seq, new Date().toISOString(), conversationId, userId, seq, seq],
    );
    // A declined, cancelled or removed invitation: its keys leave both sets.
    await forgetEndedInvitationKeys(tx, conversationId, userId);
    emitParticipantsChanged(tx, conversationId);
    // Leaving a conversation changes whether it appears in the user's chat
    // list and request tabs — emit the same broad signals `markDeletedLocal`
    // uses so `useSummaries` / `useMessageRequests` re-fetch. Without this,
    // the canceller sees their cancelled request still sitting in the Sent
    // tab even though the local row has `left_at` set.
    tx.emit(`conversations_changed`, { conversationId });
    tx.emit(`conversation_meta_changed:${conversationId}`);
  }

  async updateLastSeenReactionAtIfExists(
    userId: string,
    conversationId: string,
    ts: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE conversation_participants
       SET last_seen_reaction_at = ?
       WHERE conversation_id = ? AND user_id = ?`,
      [ts, conversationId, userId],
    );
  }

  async updateLastSeenMentionAt(
    userId: string,
    conversationId: string,
    ts: string,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `UPDATE conversation_participants
       SET last_seen_mention_at = ?
       WHERE conversation_id = ? AND user_id = ?`,
      [ts, conversationId, userId],
    );
  }

  /**
   * ADVANCE-ONLY seen-cursor write for the cross-device sync apply path
   * (`participant.seen-cursor.advanced`). Unlike the two local-write helpers
   * above (which blindly SET — the local device only ever moves its own cursor
   * forward), the apply handler must guard against a stale / out-of-order
   * `sync.deltas` replay or a multi-device race rewinding a cursor a fresher
   * event already advanced. ISO-8601 compares lexicographically; only writes
   * when the incoming ts is strictly newer. Whichever cursor(s) are present.
   */
  async advanceSeenCursors(
    userId: string,
    conversationId: string,
    cursors: { reactionAt?: string | null; mentionAt?: string | null },
    tx: Tx,
  ): Promise<void> {
    if (cursors.reactionAt) {
      await tx.execute(
        `UPDATE conversation_participants
         SET last_seen_reaction_at = ?
         WHERE conversation_id = ? AND user_id = ?
           AND (last_seen_reaction_at IS NULL OR last_seen_reaction_at < ?)`,
        [cursors.reactionAt, conversationId, userId, cursors.reactionAt],
      );
    }
    if (cursors.mentionAt) {
      await tx.execute(
        `UPDATE conversation_participants
         SET last_seen_mention_at = ?
         WHERE conversation_id = ? AND user_id = ?
           AND (last_seen_mention_at IS NULL OR last_seen_mention_at < ?)`,
        [cursors.mentionAt, conversationId, userId, cursors.mentionAt],
      );
    }
  }

  /**
   * A participant row the server states, applied under ONE comparison.
   *
   * The row's `server_seq` is the conversation-topic seq of the event that last
   * changed its MEMBERSHIP: the server allocates it first in that event's own
   * commit and every copy of the event, the backfill and the participants
   * snapshot carry it (3155). So two states of one membership are ordered by it
   * and by nothing else:
   *
   *   - a STRICTLY newer `server_seq` (or a row that holds none yet, such as one
   *     this device wrote itself before the server answered) wins the WHOLE
   *     membership state at once: role, acceptance, left_at, the committed end
   *     (`left_seq`, `left_seen_at`), joined_at, invited_by, requested_by, the
   *     Ghost Trail flag when the payload says it, and the seq itself;
   *   - an equal or older one changes none of it, in either direction. Equal is
   *     the same state again, and a stale replay is not news: a re-applied
   *     conversation.created (its `participants` always carry the state at
   *     creation) cannot un-accept a DM, a replayed join-request.rejected cannot
   *     put left_at back on a member approved after it, a stale
   *     rejection cannot decline a newer request and a stale request cannot revive
   *     a newer rejection.
   *
   * There are no per-field rules besides: the CASEs this replaces (acceptance
   * never reverting from ACCEPTED, DECLINED sticky, left_at in one direction)
   * were kept for rows stamped on other counters before 3155 — a DM row stamped
   * with a feed seq by the old create-direct, a room row with its parent group's
   * seq. The app runs on a namespace where no such row exists (the development namespace, every
   * device fresh), so the seq decides alone.
   *
   * A row with no seq cannot take part: `server_seq` is a number here. Every
   * caller carries the conversation-axis seq of the event it applies (an event
   * handler through `toParticipantRow(data, event)`, the backfill from the
   * server's row, which throws on one without) or does not come through here (a
   * tap writes with `insertLocal` / `markLeftLocal` / `updateAcceptanceLocal`
   * before any server answer, and the compensation of a refused one with
   * `reconcileFromServer`).
   *
   * What stays on its own rule, because it is a POSITION and not membership:
   *   - the read cursor (`last_read_message_id` / `last_read_seq`): advances to a
   *     strictly further message, never retreats, learns an unknown position —
   *     a stale membership event must not undo a fresher read, and a newer one
   *     must not rewind it;
   *   - the seen cursors (`last_seen_reaction_at` / `last_seen_mention_at`):
   *     advance-only timestamps, so a restore moves them forward onto
   *     a row a payload without them inserted first;
   *   - the join floor `join_seq`: only moves forward (a member admitted again
   *     starts later, never earlier), and a payload that did not say arrives as
   *     0 and changes nothing. `null` on the way in means "not said".
   * `last_read_at` is written on insert only, as before.
   */
  async upsertFromSync(row: ParticipantSyncInput, tx: Tx): Promise<void> {
    // Vanish tombstone: never re-add a purged user to a conversation
    // from a replayed participants.added / conversation.created / join event.
    // This is the guard that keeps a vanished member out of group member lists
    // permanently (the "unknown ghost re-appears in the group" we hit).
    if (await isUserPurged(tx, row.user_id)) return;
    // A complete list read at a seq at or above this state's did not name them: an older
    // event seats nobody the list left out (`members_stated_seq`).
    if (await belowStatedMembers(tx, row)) {
      logger.info("participant.below_stated_members", {
        conversationId: row.conversation_id,
        seq: row.server_seq,
      });
      return;
    }
    await stubUserOfParticipant(tx, row.user_id);
    const end = committedEnd(row);
    // The one comparison. Every membership column below takes `excluded` under
    // it and keeps the stored value otherwise.
    const NEWER = `(conversation_participants.server_seq IS NULL
                    OR excluded.server_seq > conversation_participants.server_seq)`;
    await tx.execute(
      `INSERT INTO conversation_participants
        (participant_id, conversation_id, user_id, role, acceptance_status,
         joined_at, left_at, invited_by, requested_by,
         last_read_at, last_read_message_id, last_read_seq, last_seen_reaction_at,
         last_seen_mention_at, server_seq, join_seq, ghost_trail_exempt,
         left_seq, left_seen_at, accepted_seq)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
               COALESCE(?, (SELECT created_seq FROM messages WHERE message_id = ?)),
               ?, ?, ?, COALESCE(?, 0), COALESCE(?, 0), ?, ?, ?)
       ON CONFLICT(conversation_id, user_id) DO UPDATE SET
         -- MEMBERSHIP: all of it follows the seq, together (see above).
         role = CASE WHEN ${NEWER} THEN excluded.role
                     ELSE conversation_participants.role END,
         acceptance_status = CASE WHEN ${NEWER} THEN excluded.acceptance_status
                                  ELSE conversation_participants.acceptance_status END,
         joined_at = CASE WHEN ${NEWER} THEN excluded.joined_at
                          ELSE conversation_participants.joined_at END,
         left_at = CASE WHEN ${NEWER} THEN excluded.left_at
                        ELSE conversation_participants.left_at END,
         -- Request provenance: a member who left then re-requested must read
         -- requested_by = self on the owner's synced row, or the owner's
         -- incomingJoinRequests never matches the re-request (the ghost-request
         -- bug); a re-invite after a declined request reads invited_by.
         requested_by = CASE WHEN ${NEWER} THEN excluded.requested_by
                             ELSE conversation_participants.requested_by END,
         invited_by = CASE WHEN ${NEWER} THEN excluded.invited_by
                           ELSE conversation_participants.invited_by END,
         -- The Ghost Trail flag is the server's projection of the
         -- member's exception, carried by every payload that is a whole copy of
         -- the row, and it does not move the row's seq: a second copy of a role
         -- change arriving after the grant that followed it would otherwise put
         -- the older 0 back. So it is taken from a strictly newer state only, and
         -- only when the payload said it (bound NULL; excluded cannot tell it
         -- from 0). The backfill snapshot converges on equal seqs too, in
         -- settleGhostTrailExemptFromSnapshot.
         ghost_trail_exempt = CASE
           WHEN ? IS NOT NULL AND ${NEWER} THEN excluded.ghost_trail_exempt
           ELSE conversation_participants.ghost_trail_exempt
         END,
         -- The committed end follows the membership exactly:
         -- a strictly newer state either IS an end (the incoming
         -- seq, first seen now) or is not (a re-join clears it); an equal or older
         -- one changes neither.
         left_seq = CASE WHEN ${NEWER} THEN excluded.left_seq
                         ELSE conversation_participants.left_seq END,
         left_seen_at = CASE WHEN ${NEWER} THEN excluded.left_seen_at
                             ELSE conversation_participants.left_seen_at END,
         -- The server's acceptance follows the membership too (migration 0171): a
         -- strictly newer state that says ACCEPTED confirms it at its seq, one
         -- that says anything else takes the confirmation away, and an equal or
         -- older one changes nothing — a tap's unconfirmed ACCEPTED is not made
         -- confirmed by a replay of the invitation.
         accepted_seq = CASE WHEN ${NEWER} THEN excluded.accepted_seq
                             ELSE conversation_participants.accepted_seq END,
         -- The seq is monotonic: a stale or re-fanned event (a fresh-login
         -- backfill re-embeds participant rows from conversation.created at
         -- their ORIGINAL, lower seq) never lowers the floor, or a later replayed
         -- removal at a middle seq would out-seq it and evict a member who was
         -- removed and then re-joined.
         server_seq = CASE WHEN ${NEWER} THEN excluded.server_seq
                           ELSE conversation_participants.server_seq END,
         -- POSITIONS, each on its own rule (see above). The id and its position
         -- move together: the two CASEs take the same branch, one yielding the
         -- id, the other the position.
         --   * incoming names no cursor          -> keep
         --   * none here yet (no message, no position) -> take
         --   * a position here with no message (a receipt that landed before
         --     its message, advanceReadPosition) is a position like any other:
         --     only a further one moves it, an equal one names its message
         --   * same cursor                       -> keep the id, learn the
         --                                          position if it was unknown
         --   * position here unknown, incoming known -> take (an unplaceable
         --                                          cursor counts nothing; a
         --                                          placeable one does)
         --   * incoming strictly further         -> take
         -- The position is last_read_seq: the cursor message's place in the
         -- conversation, assigned by the server (migrations 0067/0068), carried
         -- with the cursor and falling back to the local message when the sender
         -- left it out. A time the SENDER chooses never decides read state.
         last_read_message_id = CASE
           WHEN excluded.last_read_message_id IS NULL
             THEN conversation_participants.last_read_message_id
           WHEN conversation_participants.last_read_message_id IS NULL
                AND conversation_participants.last_read_seq IS NULL
             THEN excluded.last_read_message_id
           WHEN excluded.last_read_message_id = conversation_participants.last_read_message_id
             THEN conversation_participants.last_read_message_id
           WHEN conversation_participants.last_read_seq IS NULL
                AND excluded.last_read_seq IS NOT NULL
             THEN excluded.last_read_message_id
           WHEN excluded.last_read_seq > conversation_participants.last_read_seq
             THEN excluded.last_read_message_id
           WHEN conversation_participants.last_read_message_id IS NULL
                AND excluded.last_read_seq = conversation_participants.last_read_seq
             THEN excluded.last_read_message_id
           ELSE conversation_participants.last_read_message_id
         END,
         last_read_seq = CASE
           WHEN excluded.last_read_message_id IS NULL
             THEN conversation_participants.last_read_seq
           WHEN conversation_participants.last_read_message_id IS NULL
                AND conversation_participants.last_read_seq IS NULL
             THEN excluded.last_read_seq
           WHEN excluded.last_read_message_id = conversation_participants.last_read_message_id
             THEN COALESCE(conversation_participants.last_read_seq, excluded.last_read_seq)
           WHEN conversation_participants.last_read_seq IS NULL
                AND excluded.last_read_seq IS NOT NULL
             THEN excluded.last_read_seq
           WHEN excluded.last_read_seq > conversation_participants.last_read_seq
             THEN excluded.last_read_seq
           ELSE conversation_participants.last_read_seq
         END,
         -- The join floor only ever moves forward: a member admitted again
         -- after leaving starts later, never earlier. A payload that does not
         -- carry it arrives as 0 and changes nothing — which is why it is not
         -- part of the membership state above: an equal-seq copy that DOES carry
         -- it must still be able to lift a floor a copy without it left at 0.
         join_seq = MAX(conversation_participants.join_seq, excluded.join_seq),
         -- Seen-cursors are ADVANCE-ONLY, like last_read_message_id.
         -- These two are timestamps, not positions: ISO-8601, which compares
         -- lexicographically. A backfill/snapshot restore must
         -- be able to move the cursor FORWARD onto a row a NULL-carrying live
         -- event (participants.added / conversation.created never carry a seen
         -- cursor) inserted first — otherwise the restored cursor is dropped and
         -- every historical reaction/mention re-flashes as unread. Never rewind.
         last_seen_reaction_at = CASE
           WHEN excluded.last_seen_reaction_at IS NULL
             THEN conversation_participants.last_seen_reaction_at
           WHEN conversation_participants.last_seen_reaction_at IS NULL
             THEN excluded.last_seen_reaction_at
           WHEN excluded.last_seen_reaction_at > conversation_participants.last_seen_reaction_at
             THEN excluded.last_seen_reaction_at
           ELSE conversation_participants.last_seen_reaction_at
         END,
         last_seen_mention_at = CASE
           WHEN excluded.last_seen_mention_at IS NULL
             THEN conversation_participants.last_seen_mention_at
           WHEN conversation_participants.last_seen_mention_at IS NULL
             THEN excluded.last_seen_mention_at
           WHEN excluded.last_seen_mention_at > conversation_participants.last_seen_mention_at
             THEN excluded.last_seen_mention_at
           ELSE conversation_participants.last_seen_mention_at
         END`,
      [
        row.participant_id,
        row.conversation_id,
        row.user_id,
        row.role,
        row.acceptance_status,
        row.joined_at,
        row.left_at,
        row.invited_by,
        row.requested_by,
        row.last_read_at,
        row.last_read_message_id,
        row.last_read_seq,
        row.last_read_message_id,
        row.last_seen_reaction_at,
        row.last_seen_mention_at,
        row.server_seq,
        row.join_seq,
        row.ghost_trail_exempt,
        end.seq,
        end.seenAt,
        acceptedSeqOf(row),
        // The guard in the conflict clause reads it again, after the VALUES.
        row.ghost_trail_exempt,
      ],
    );
    // The row as the seq guard left it: an invitation the server says is accepted, declined,
    // cancelled or removed leaves the seen and dismissed sets.
    await forgetEndedInvitationKeys(tx, row.conversation_id, row.user_id);
    emitParticipantsChanged(tx, row.conversation_id);
    // Also emit conversations_changed so chat-list + message-requests hooks
    // re-query. Without this, a new PENDING group invitation lands in local
    // DB but `useMessageRequests` never refreshes (it subscribes to
    // `conversations_changed`, not the conversation-scoped
    // `participants_changed:${conversation_id}`) — invitation stays invisible
    // until the user manually navigates. The server +
    // apply pipeline now correctly delivers PENDING rows but the UI didn't
    // react because the emit channel didn't reach the request inbox.
    // A newer event can end the membership (a removal, a rejected request); the
    // exceptions end with it. Only when the incoming row says so: a
    // replay of an active row must not act on a leave that is still only local.
    if (row.left_at != null) {
      await endExceptionsOfLeftMember(tx, row.conversation_id, row.user_id);
    }
    tx.emit(`conversations_changed`, { conversationId: row.conversation_id });
  }

  /**
   * Advance the per-(conversation, user) read-state cursor to `messageId`,
   * but ONLY if it points to a strictly newer message than the current
   * cursor (compared by position, `last_read_seq`). No cursor and no position →
   * unconditional set; a position with no message (`advanceReadPosition`) is
   * moved only by a further position, or named by a message at it. Out-of-order applies and multi-device races cannot move
   * the cursor backward.
   *
   * `seq` is the position when the caller knows it — the server sends it with
   * a cursor another device moved, because this device may not hold that
   * message (history floor), or a receipt read through a position past every
   * message held here (`applyReadThrough` names the newest held, which may be the
   * cursor's own message). NULL → the local message's `created_seq`. The same
   * cursor learns an unknown position AND a further one; a known position
   * replaces an unknown one; nothing moves it back.
   *
   * Called from:
   *  - markAsRead use case (local read, through `advanceReadCursorToHeld`)
   *  - applyReceiptsRead apply handler (remote read for self via sync)
   *
   * The unread count query in MessageRepository.getTotalUnreadCount keys
   * off this column; advancing here is the contract that makes unread
   * counts (and the iOS badge) react to reads. A planned cleanup retires
   * per-message receipt rows entirely.
   *
   * Answers whether the row moved: the guard below decides it on the write
   * connection, inside the caller's transaction, so a caller may hang a write on
   * it (a receipt is queued only for a cursor that moved).
   */
  async advanceReadCursor(
    conversationId: string,
    userId: string,
    messageId: string,
    seq: number | null,
    tx: Tx,
  ): Promise<boolean> {
    return this.advanceCursor(conversationId, userId, messageId, seq, false, tx);
  }

  /**
   * `advanceReadCursor` for a read of this device's own: through a message it holds,
   * at the position read with it before the transaction. Moves nothing when that
   * message is no longer held — erased, or its conversation wiped, after it was read
   * and before the transaction ran — so nothing is read through a message that is
   * gone, and the caller, which queues a receipt only for a cursor that moved, queues
   * none. Decided in the same UPDATE, on the messages primary key: no statement more.
   */
  async advanceReadCursorToHeld(
    conversationId: string,
    userId: string,
    target: { message_id: string; created_seq: number },
    tx: Tx,
  ): Promise<boolean> {
    return this.advanceCursor(
      conversationId,
      userId,
      target.message_id,
      target.created_seq,
      true,
      tx,
    );
  }

  private async advanceCursor(
    conversationId: string,
    userId: string,
    messageId: string,
    seq: number | null,
    heldOnly: boolean,
    tx: Tx,
  ): Promise<boolean> {
    // MUTATION: the held-message condition dropped — a read whose message a wipe took
    // queues a receipt behind the wipe.
    const held = heldOnly
      ? `
         AND EXISTS (SELECT 1 FROM messages WHERE message_id = ? AND conversation_id = ?)`
      : "";
    const res = await tx.execute(
      `WITH incoming(pos) AS (
         SELECT COALESCE(?, (SELECT created_seq FROM messages WHERE message_id = ?))
       )
       UPDATE conversation_participants
       SET last_read_message_id = ?,
           -- The further position wins, the same cursor message included: a read
           -- through a position past every message held here names the newest
           -- held, which may be the cursor's own message, and its position is
           -- still the fact (kept at the message's, the read
           -- was lost and the message it read landed unread and was notified).
           -- MUTATION: COALESCE(last_read_seq, pos) for the same cursor — that.
           last_read_seq = CASE
             WHEN last_read_seq IS NULL OR (SELECT pos FROM incoming) > last_read_seq
               THEN (SELECT pos FROM incoming)
             ELSE last_read_seq
           END
       WHERE conversation_id = ?
         AND user_id = ?
         AND (
           (last_read_message_id IS NULL AND last_read_seq IS NULL)
           OR (last_read_message_id = ? AND last_read_seq IS NULL)
           OR (last_read_seq IS NULL AND (SELECT pos FROM incoming) IS NOT NULL)
           OR (SELECT pos FROM incoming) > last_read_seq
           OR (last_read_message_id IS NULL AND (SELECT pos FROM incoming) = last_read_seq)
         )${held}`,
      heldOnly
        ? [seq, messageId, messageId, conversationId, userId, messageId, messageId, conversationId]
        : [seq, messageId, messageId, conversationId, userId, messageId],
    );
    emitParticipantsChanged(tx, conversationId);
    return res.rowsAffected > 0;
  }

  /**
   * Advance the read POSITION alone: a receipt read through `seq` and this
   * device holds no message at or below it (the message and the receipt are two
   * deposits from two senders, and the receipt opened first). The position is
   * the fact every unread rule reads (`pastReadPositionSql`), so a message that
   * lands later at or below it is read at once; the cursor message is NULL until
   * a later advance names one (`advanceReadCursor`, an equal position included).
   *
   * Monotonic as `advanceReadCursor`: only a strictly further position moves it,
   * and a known one replaces an unknown. Answers whether it moved.
   */
  async advanceReadPosition(
    conversationId: string,
    userId: string,
    seq: number,
    tx: Tx,
  ): Promise<boolean> {
    // MUTATION: `OR 1 = 1` — an older receipt landing late rewinds the position.
    const res = await tx.execute(
      `UPDATE conversation_participants
          SET last_read_message_id = NULL, last_read_seq = ?
        WHERE conversation_id = ? AND user_id = ?
          AND (last_read_seq IS NULL OR ? > last_read_seq)`,
      [seq, conversationId, userId, seq],
    );
    const moved = res.rowsAffected > 0;
    if (moved) emitParticipantsChanged(tx, conversationId);
    return moved;
  }
}

export interface RoomWithConversation extends RoomRow {
  conversation_name: string | null;
  last_message_at: string | null;
  encryption_version: number;
  unread_count: number;
  /**
   * Unread reactions on my messages in this room.
   *
   * Separate from `unread_count` rather than folded into it: they are different
   * things to a reader, the chat list already keeps them apart, and the two are
   * cleared by different cursors — `last_read_message_id` for messages,
   * `last_seen_reaction_at` for reactions. Adding them together here would make
   * a strip badge that one of the two cursors could never clear.
   */
  unread_reaction_count: number;
}

/**
 * Put back, from their tombstones, the rooms this device deleted that the
 * server never deleted (`local_row`, 0136) — the rows `where` names, on the
 * tombstone's columns. A room a newer copy wrote back since stays as it is
 * (OR IGNORE). Its args are `where`'s.
 *
 * A copy kept before who may post was a column of the room has no
 * `posting_admins_only`: the room was open to every member then (0). Read as
 * NULL into a NOT NULL column, the OR IGNORE would drop the room silently.
 */
export function restoreRoomsSql(where: string): string {
  return `INSERT OR IGNORE INTO group_rooms
     (room_id, conversation_id, parent_group_id, name, description, emoji,
      is_default, sort_order, posting_admins_only, created_by, created_at, client_status, server_seq)
   SELECT json_extract(local_row, '$.room_id'), json_extract(local_row, '$.conversation_id'),
          json_extract(local_row, '$.parent_group_id'), json_extract(local_row, '$.name'),
          json_extract(local_row, '$.description'), json_extract(local_row, '$.emoji'),
          json_extract(local_row, '$.is_default'), json_extract(local_row, '$.sort_order'),
          COALESCE(json_extract(local_row, '$.posting_admins_only'), 0),
          json_extract(local_row, '$.created_by'), json_extract(local_row, '$.created_at'),
          json_extract(local_row, '$.client_status'), json_extract(local_row, '$.server_seq')
   FROM group_room_tombstones WHERE local_row IS NOT NULL AND ${where}`;
}

/**
 * What `mayPostInRoom` judges a write into `conversationId` by, read in `tx`:
 * the room row it is (null for a conversation that is no room — a group's
 * General, a DM) and `userId`'s role in the room's GROUP, from an accepted,
 * current row (null when they hold none). Never the room's own participant row.
 */
export async function roomPostingIn(
  tx: Tx,
  conversationId: string,
  userId: string,
): Promise<{ room: { posting_admins_only: number } | null; groupRole: ParticipantRole | null }> {
  const row = await tx.get<{ posting_admins_only: number; group_role: ParticipantRole | null }>(
    `SELECT gr.posting_admins_only,
            (SELECT p.role FROM conversation_participants p
              WHERE p.conversation_id = gr.parent_group_id AND p.user_id = ?
                AND p.left_at IS NULL AND ${acceptedMemberOfSql("p")}) AS group_role
       FROM group_rooms gr WHERE gr.conversation_id = ?`,
    [userId, conversationId],
  );
  if (!row) return { room: null, groupRole: null };
  return { room: { posting_admins_only: row.posting_admins_only }, groupRole: row.group_role };
}

/** The group is deleted, or erased from this device: no room of it is written. */
async function roomParentGone(tx: Tx, parentGroupId: string): Promise<boolean> {
  if (await isConversationClosed(tx, parentGroupId)) return true;
  const parent = await tx.get<{ deleted_at: string | null }>(
    `SELECT deleted_at FROM conversations WHERE conversation_id = ?`,
    [parentGroupId],
  );
  return parent?.deleted_at != null;
}

export class GroupRoomRepository {
  constructor(private readonly db: DbHandle) {}

  // Pass `tx` when reading inside a transaction that may have written this row
  // (a room created and deleted within one sync batch lands in one tx) —
  // top-level reads run on a separate read connection that cannot see
  // uncommitted rows. Outside a transaction, omit it.
  async findById(roomId: string, tx?: Tx): Promise<RoomRow | null> {
    return (tx ?? this.db).get<RoomRow>(`SELECT * FROM group_rooms WHERE room_id = ?`, [roomId]);
  }

  async listForGroup(parentGroupId: string, tx?: Tx): Promise<RoomRow[]> {
    return (tx ?? this.db).getAll<RoomRow>(
      `SELECT * FROM group_rooms WHERE parent_group_id = ? ORDER BY sort_order ASC`,
      [parentGroupId],
    );
  }

  /**
   * List rooms + the conversation columns the UI needs (name, last_message_at)
   * and a per-user unread count. Mirrors the legacy
   * GroupRoomRepository.getRoomsByGroup but reads from local SQLite only.
   */
  async getRoomsByGroup(parentGroupId: string, userId?: string): Promise<RoomWithConversation[]> {
    if (userId) {
      return this.db.getAll<RoomWithConversation>(
        `SELECT gr.*,
                c.name AS conversation_name,
                c.last_message_at,
                c.encryption_version,
                COALESCE((
                  SELECT COUNT(*)
                  FROM messages m2
                  LEFT JOIN conversation_participants cp2
                    ON cp2.conversation_id = m2.conversation_id AND cp2.user_id = ?
                    AND cp2.left_at IS NULL
                  WHERE m2.conversation_id = gr.conversation_id
                    AND m2.sender_id != ?
                    AND m2.deleted_at IS NULL
                    AND m2.created_seq > cp2.join_seq
                    AND ${pastReadPositionSql("m2", "cp2")}
                ), 0) AS unread_count,
                ${unreadReactionCountSql("gr.conversation_id")} AS unread_reaction_count
         FROM group_rooms gr
         INNER JOIN conversations c ON c.conversation_id = gr.conversation_id
         WHERE gr.parent_group_id = ?
         ORDER BY gr.sort_order ASC, gr.created_at ASC`,
        // Three more for the reaction subquery — see unreadReactionCountSql for
        // the order. They sit between the message filters and the group id
        // because that is where its placeholders appear in the SELECT.
        [userId, userId, userId, userId, userId, parentGroupId],
      );
    }
    return this.db.getAll<RoomWithConversation>(
      `SELECT gr.*, c.name AS conversation_name, c.last_message_at, c.encryption_version,
              0 AS unread_count, 0 AS unread_reaction_count
       FROM group_rooms gr
       INNER JOIN conversations c ON c.conversation_id = gr.conversation_id
       WHERE gr.parent_group_id = ?
       ORDER BY gr.sort_order ASC, gr.created_at ASC`,
      [parentGroupId],
    );
  }

  /**
   * What is waiting in General — the parent group's own conversation, which the
   * strip shows as a chip beside the rooms.
   *
   * Returns BOTH counts for the same reason `getRoomsByGroup` does: General is a
   * chip like any other, and a reader who has an unseen reaction there would
   * otherwise see every room say so except the one they are most likely to be
   * in.
   */
  async getParentGroupUnread(
    parentGroupId: string,
    userId: string,
  ): Promise<{ unreadCount: number; unreadReactionCount: number }> {
    const row = await this.db.get<{ unread_count: number; unread_reaction_count: number }>(
      `SELECT COALESCE((
         SELECT COUNT(*)
         FROM messages m
         LEFT JOIN conversation_participants cp
           ON cp.conversation_id = m.conversation_id AND cp.user_id = ?
           AND cp.left_at IS NULL
         WHERE m.conversation_id = ?
           AND m.sender_id != ?
           AND m.deleted_at IS NULL
           AND m.created_seq > cp.join_seq
           AND ${pastReadPositionSql("m", "cp")}
       ), 0) AS unread_count,
       ${unreadReactionCountSql("?")} AS unread_reaction_count`,
      // The reaction subquery's conversation is bound rather than named: there
      // is no outer row here to take it from, unlike the rooms query.
      [userId, parentGroupId, userId, userId, parentGroupId, userId, userId],
    );
    return {
      unreadCount: row?.unread_count ?? 0,
      unreadReactionCount: row?.unread_reaction_count ?? 0,
    };
  }

  async getParentGroupId(conversationId: string): Promise<string | null> {
    const row = await this.db.get<{ parent_group_id: string }>(
      `SELECT parent_group_id FROM group_rooms WHERE conversation_id = ?`,
      [conversationId],
    );
    return row?.parent_group_id ?? null;
  }

  async insertLocal(row: Omit<RoomRow, "client_status" | "server_seq">, tx: Tx): Promise<void> {
    await tx.execute(
      `INSERT INTO group_rooms
        (room_id, parent_group_id, conversation_id, name, emoji, description,
         sort_order, is_default, posting_admins_only, created_by, created_at, client_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')`,
      [
        row.room_id,
        row.parent_group_id,
        row.conversation_id,
        row.name,
        row.emoji,
        row.description,
        row.sort_order,
        row.is_default,
        row.posting_admins_only,
        row.created_by,
        row.created_at,
      ],
    );
    emitRoomsChanged(tx, row.parent_group_id);
  }

  async updateLocal(roomId: string, changes: RoomLocalChanges, tx: Tx): Promise<void> {
    const keys = ROOM_LOCAL_COLUMNS.filter(k => k in changes);
    if (keys.length === 0) return;
    const sets = keys.map(k => `${k} = ?`).join(", ");
    const args: SqlArg[] = keys.map(k => changes[k] as SqlArg);
    args.push(roomId);
    const result = await tx.execute(
      `UPDATE group_rooms SET ${sets}, client_status = 'PENDING' WHERE room_id = ?`,
      args,
    );
    if (result.rowsAffected === 0) {
      console.warn(
        `[RoomRepository] updateLocal: no row for ${roomId}; outbox will still ship the change`,
      );
    }
    const row = await tx.get<{ parent_group_id: string }>(
      `SELECT parent_group_id FROM group_rooms WHERE room_id = ?`,
      [roomId],
    );
    if (row) emitRoomsChanged(tx, row.parent_group_id);
  }

  async deleteLocal(roomId: string, parentGroupId: string, tx: Tx): Promise<void> {
    // A tombstone at the version the room had here, so a copy of it no newer
    // — on its way from another topic before the delete's own echo — does not
    // put it back. The echo moves it to the delete's seq; a
    // copy of a room the server holds after (newer) still lands. The room as
    // it stood is kept in it (local_row, 0136) until the server agrees: a
    // refused delete puts it back (`restoreRefusedDelete`).
    await tx.execute(
      `INSERT INTO group_room_tombstones
         (room_id, parent_group_id, server_seq, deleted_at, conversation_id, local_row)
       SELECT room_id, parent_group_id, COALESCE(server_seq, 0), ?, conversation_id,
              json_object('room_id', room_id, 'conversation_id', conversation_id,
                          'parent_group_id', parent_group_id, 'name', name,
                          'description', description, 'emoji', emoji,
                          'is_default', is_default, 'sort_order', sort_order,
                          'posting_admins_only', posting_admins_only,
                          'created_by', created_by, 'created_at', created_at,
                          'client_status', client_status, 'server_seq', server_seq)
       FROM group_rooms WHERE room_id = ?
       ON CONFLICT(room_id) DO UPDATE SET
         server_seq = MAX(group_room_tombstones.server_seq, excluded.server_seq),
         local_row  = excluded.local_row`,
      [new Date().toISOString(), roomId],
    );
    await tx.execute(`DELETE FROM group_rooms WHERE room_id = ?`, [roomId]);
    emitRoomsChanged(tx, parentGroupId);
  }

  /**
   * The server refused this device's delete of `roomId`: the room still
   * exists there, so it comes back here as it stood, and its tombstone goes.
   * Only a tombstone this device's delete wrote and no delete from the server
   * has since confirmed (`local_row` set) — a room the server did delete stays
   * deleted. Returns whether it restored the room.
   */
  async restoreRefusedDelete(roomId: string, tx: Tx): Promise<boolean> {
    const stone = await tx.get<{ parent_group_id: string }>(
      `SELECT parent_group_id FROM group_room_tombstones
        WHERE room_id = ? AND local_row IS NOT NULL`,
      [roomId],
    );
    if (!stone) return false;
    // Not into a group deleted or erased here: no room of one is ever
    // written (writeGroupRoom, upsertFromSync). Its tombstone stays.
    if (await roomParentGone(tx, stone.parent_group_id)) return false;
    await tx.execute(restoreRoomsSql(`room_id = ?`), [roomId]);
    await tx.execute(`DELETE FROM group_room_tombstones WHERE room_id = ?`, [roomId]);
    emitRoomsChanged(tx, stone.parent_group_id);
    return true;
  }

  /**
   * The server acknowledged this device's delete of `roomId`: its tombstone no
   * longer keeps the room to restore (`local_row`), whatever comes after — a
   * refusal of a stale retry, an erase cancelling outbox rows. The tombstone
   * itself stays, refusing older copies, until the delete's own echo moves it.
   */
  async confirmDeleted(roomId: string, tx: Tx): Promise<void> {
    await tx.execute(`UPDATE group_room_tombstones SET local_row = NULL WHERE room_id = ?`, [
      roomId,
    ]);
  }

  /**
   * Sync-path room delete (room.deleted) — the row goes and a tombstone stays
   * at the delete's seq, so an older room.created / room.updated delivered
   * later from another topic cannot write the room back (`upsertFromSync` refuses at or below it).
   *
   * `serverSeq` is the canonical seq — the parent group's, the axis every room
   * event stands on. The row goes only when it is no newer than the delete: a
   * row above it is a room the server holds after this delete. Redelivery is a
   * no-op: the tombstone keeps the highest seq it was given.
   *
   * `conversationId` is the conversation the deleted room was, as the delete
   * names it.
   */
  async deleteFromSync(
    input: {
      roomId: string;
      parentGroupId: string;
      serverSeq: number;
      deletedAt: string;
      conversationId: string;
    },
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_room_tombstones
         (room_id, parent_group_id, server_seq, deleted_at, conversation_id)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(room_id) DO UPDATE SET
         server_seq = MAX(group_room_tombstones.server_seq, excluded.server_seq),
         local_row  = NULL`,
      [input.roomId, input.parentGroupId, input.serverSeq, input.deletedAt, input.conversationId],
    );
    await tx.execute(
      `DELETE FROM group_rooms
       WHERE room_id = ? AND (server_seq IS NULL OR server_seq <= ?)`,
      [input.roomId, input.serverSeq],
    );
    emitRoomsChanged(tx, input.parentGroupId);
  }

  /** The deletion a room's sync copies are weighed against, if it has one. */
  async findTombstone(roomId: string, tx: Tx): Promise<RoomTombstone | null> {
    return tx.get<RoomTombstone>(`SELECT * FROM group_room_tombstones WHERE room_id = ?`, [roomId]);
  }

  /**
   * Sync-path room write — idempotent + monotonic, mirroring
   * ConversationParticipantRepository.upsertFromSync.
   *
   * Rooms are now MULTI-TOPIC: room.* is fanned to each member's user/<uid>/feed
   * in addition to conversation/<parentGroupId>, so room rows need
   * the same idempotent + monotonic sync write as participants/conversations.
   *
   * - INSERT ... ON CONFLICT(room_id) DO UPDATE of the MUTABLE columns only.
   *   Identity columns (parent_group_id, conversation_id, created_by, created_at)
   *   are immutable and deliberately omitted from DO UPDATE — touching
   *   conversation_id would also risk the separate UNIQUE(conversation_id)
   *   constraint. Leaving them out makes the creator's own self-echo a pure
   *   no-op against the already-present row (fixes the bare-INSERT PK collision
   *   that rolled back the whole topic batch).
   * - client_status='SYNCED' (canonical server row, NOT a pending local write).
   *   insertLocal/updateLocal keep hardcoding PENDING for the
   *   optimistic local-write path only.
   * - Monotonic guard (`server_seq IS NULL OR excluded.server_seq >= server_seq`)
   *   so a stale replay can't revert a newer name/sort_order or downgrade SYNCED.
   *   AN EVENT AT THE ROW'S OWN SEQ IS APPLIED AGAIN: it is the server's state
   *   at that seq, so applying it twice writes the same row, and this device's
   *   own edits still on their way are laid back over it
   *   (`reapplyPendingUpdates`). What a strict compare lost: a room edit
   *   refused while the row stood at the parent topic's tip — its refusal hands
   *   the room back at that same seq, and the phone kept the value the server
   *   refused (a composer opened or closed for good).
   *   `serverSeq` is the CANONICAL conversation/<parentGroupId> seq (the server
   *   stamps it into the feed-fanned event's data.server_seq; the apply handler
   *   resolves it via canonicalSeq), giving one comparable axis across topics.
   * - Never at or below a deletion: a room.deleted leaves a tombstone
   *   at its seq (`deleteFromSync`), and a copy no newer than it is the room
   *   the delete ended — it writes nothing, neither the insert nor the update.
   *   The SELECT's WHERE is that guard; it also gives the upsert the WHERE an
   *   INSERT ... SELECT must have before ON CONFLICT.
   */
  async upsertFromSync(
    row: Omit<RoomRow, "client_status" | "server_seq">,
    serverSeq: number,
    tx: Tx,
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO group_rooms
        (room_id, parent_group_id, conversation_id, name, emoji, description,
         sort_order, is_default, posting_admins_only, created_by, created_at, client_status, server_seq)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'SYNCED', ?
       WHERE NOT EXISTS (SELECT 1 FROM group_room_tombstones t
                         WHERE t.room_id = ? AND t.server_seq >= ?)
       ON CONFLICT(room_id) DO UPDATE SET
         name = excluded.name,
         emoji = excluded.emoji,
         description = excluded.description,
         sort_order = excluded.sort_order,
         is_default = excluded.is_default,
         posting_admins_only = excluded.posting_admins_only,
         client_status = 'SYNCED',
         server_seq = excluded.server_seq
       WHERE group_rooms.server_seq IS NULL
          OR excluded.server_seq >= group_rooms.server_seq`,
      [
        row.room_id,
        row.parent_group_id,
        row.conversation_id,
        row.name,
        row.emoji,
        row.description,
        row.sort_order,
        row.is_default,
        row.posting_admins_only,
        row.created_by,
        row.created_at,
        serverSeq,
        row.room_id,
        serverSeq,
      ],
    );
    await this.reapplyPendingUpdates(row.room_id, row.parent_group_id, tx);
    emitRoomsChanged(tx, row.parent_group_id);
  }

  /**
   * This device's own edits of the room still on their way, laid back over the
   * server's row just written — as `ConversationRepository.reapplyPendingUpdates`
   * does for a group. Only writes that may still land: waiting, in flight, or
   * parked to be sent again at boot (`FAILED`, `terminal = 0`) — never one the
   * server refused, whose value it does not hold. Read in `tx`, on the write
   * connection: the outbox row was committed by the edit's own transaction.
   */
  private async reapplyPendingUpdates(
    roomId: string,
    parentGroupId: string,
    tx: Tx,
  ): Promise<void> {
    const pending = await tx.getAll<{ payload: string }>(
      `SELECT payload FROM outbox
        WHERE op = 'room.update' AND conversation_id = ?
          AND json_extract(payload, '$.room_id') = ?
          AND (status IN ('PENDING', 'INFLIGHT') OR (status = 'FAILED' AND terminal = 0))
        ORDER BY enqueued_at, rowid`,
      [parentGroupId, roomId],
    );
    for (const { payload } of pending) {
      const changes = (JSON.parse(payload) as { changes?: RoomLocalChanges }).changes ?? {};
      const keys = ROOM_LOCAL_COLUMNS.filter(k => k in changes);
      if (keys.length === 0) continue;
      const sets = keys.map(k => `${k} = ?`).join(", ");
      await tx.execute(
        `UPDATE group_rooms SET ${sets}, client_status = 'PENDING' WHERE room_id = ?`,
        [...keys.map(k => changes[k] as SqlArg), roomId],
      );
    }
  }
}

/**
 * Advance the own participant row's seen cursors to a `group-seen` record's (any conversation
 * that exists on devices only: a private group, its rooms, a DM). Also the call the
 * conversation's own-row writer makes when it lays the own row (the group's membership
 * applier, `projectDm`), so a cursor recorded before the row existed is not lost.
 *
 * It tells what a sibling's advance must tell, and only when a row moved: the open chat reads
 * its cursors on `participants_changed:<id>` and its reactions on `reactions_changed_conv:<id>`,
 * and the chat list recomputes both badges on `reactions_changed_global` alone.
 */
export async function layConversationSeen(
  tx: Tx,
  selfUserId: string,
  conversationId: string,
  body: GroupSeenBody,
): Promise<void> {
  let mentionMoved = false;
  let reactionMoved = false;
  if (body.mention_at) {
    const { rowsAffected } = await tx.execute(
      `UPDATE conversation_participants
          SET last_seen_mention_at = ?
        WHERE conversation_id = ? AND user_id = ?
          AND (last_seen_mention_at IS NULL OR last_seen_mention_at < ?)`,
      [body.mention_at, conversationId, selfUserId, body.mention_at],
    );
    mentionMoved = rowsAffected > 0;
  }
  if (body.reaction_at) {
    const { rowsAffected } = await tx.execute(
      `UPDATE conversation_participants
          SET last_seen_reaction_at = ?
        WHERE conversation_id = ? AND user_id = ?
          AND (last_seen_reaction_at IS NULL OR last_seen_reaction_at < ?)`,
      [body.reaction_at, conversationId, selfUserId, body.reaction_at],
    );
    reactionMoved = rowsAffected > 0;
  }
  if (!mentionMoved && !reactionMoved) return;
  tx.emit(`participants_changed:${conversationId}`);
  if (reactionMoved) tx.emit(`reactions_changed_conv:${conversationId}`);
  // MUTATION: not emitted — the list's badge stays until the list reads again for another reason.
  tx.emit("reactions_changed_global");
}

/** What an own `room.update` writes to the room's row ahead of the server. */
export type RoomLocalChanges = Partial<{
  name: string;
  emoji: string | null;
  description: string | null;
  sort_order: number;
  posting_admins_only: number;
}>;

/**
 * The columns an own `room.update` writes locally, in a fixed list, so no key a
 * payload holds becomes SQL.
 */
const ROOM_LOCAL_COLUMNS = [
  "name",
  "emoji",
  "description",
  "sort_order",
  "posting_admins_only",
] as const satisfies readonly (keyof RoomLocalChanges)[];
