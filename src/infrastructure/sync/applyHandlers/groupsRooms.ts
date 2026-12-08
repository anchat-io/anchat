/**
 * SyncEngine apply handlers — groups + rooms + participants slice.
 *
 * Event coverage:
 *   - participants.added (PLURAL — bulk add on conversation topic)
 *   - participant.removed / .removed-self
 *   - participant.role-changed
 *   - room.created / .updated / .deleted
 *
 * Wake-payload contract:
 *
 *   participants.added:
 *     conversation_id, participants: ParticipantRow[]
 *
 *   participant.removed / .removed-self:
 *     conversation_id, user_id, left_at, server_seq
 *
 *   participant.role-changed:
 *     conversation_id, user_id, role, server_seq
 *     (server BuildParticipantWake carries the full canonical row; the
 *      seq-gated upsertFromSync applies it, so only the role actually changes)
 *
 *   room.created / .updated:
 *     Full RoomRow — room_id, parent_group_id, conversation_id, name,
 *     emoji, description, sort_order, is_default, created_at, server_seq
 *
 *   room.deleted:
 *     room_id, parent_group_id, server_timestamp, server_seq
 *
 *   Every room event stands on ONE axis — the parent group's seq, stamped as
 *   server_seq into every copy, whichever topic delivered it. The delete leaves
 *   a tombstone at its seq; a create or update at or below it writes nothing.
 */

import { armConversationWipe, armRemovalWithRooms } from "@/data/repositories/conversationWipes";
import type {
  ConversationParticipantRepository,
  GroupRoomRepository,
  ParticipantRow,
  ParticipantSyncInput,
  RoomRow,
} from "@/data/repositories/ParticipantRoomRepositories";
import type { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import type { ConversationRepository } from "@/data/repositories/ConversationRepository";
import type { Tx } from "@/infrastructure/db";
import type { ApplyHandler, SyncEngine, SyncEvent } from "@/infrastructure/sync/SyncEngine";
import { acceptanceStatusOf } from "@/data/sql/acceptedMember";
import { canonicalSeq } from "./_seq";
import {
  endExceptionsOfDeletedConversation,
  endExceptionsOfLeftMember,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import type { UserRepository } from "@/data/repositories/UserRepositories";
import {
  endAdminTopic,
  GROUP_JOIN_REQUESTS_WANTED,
  startAdminTopic,
} from "@/data/repositories/GroupBanRepository";

export interface GroupsRoomsApplyDeps {
  participantRepo: ConversationParticipantRepository;
  /**
   * A member who left while the chain may still list them: the members who
   * stay owe the head that drops them (drainGroupDepartures).
   */
  departureOwed: Pick<GroupDepartureOwedRepository, "owe">;
  roomRepo: GroupRoomRepository;
  // A room IS a conversation (group_rooms.conversation_id), so
  // deleting one has to tombstone that conversation, not only drop the room
  // row. Already supplied by AllApplyDeps via ConversationApplyDeps — declaring
  // it here needs no CompositionRoot change.
  conversationRepo: ConversationRepository;
  // Group join/invite events carry the joining/joined members' PROFILE
  // (display_name, avatar + avatar_encryption_key, preferences), so a join
  // requester's encrypted avatar renders in the owner's inbox.
  userRepo: UserRepository;
  selfUserId: () => string | null;
  // Apply handlers are a PURE fold — they never fire a network
  // side-effect (group-key grant) directly, because during replay they run on
  // point-in-time state (a later `participant.removed-self` on a different topic
  // hasn't landed yet). They only RECORD intent here; the SyncEngine drains the
  // queue after the batch settles, so the grant reconcile reads FINAL membership.
  enqueueKeyReconcile: (conversationId: string) => void;
  // A membership event is the moment this device may READ the conversation.
  // A chat opened before that moment — the accept opens it while the op is
  // still in the outbox — holds a subscription the server never bridged and a
  // pull it refused, and no wake on that topic can ever reach it. Same shape
  // as the reconcile above: record here, the SyncEngine re-takes the
  // subscription after this commits. A no-op when it is already live.
  noteConversationAuthorized: (conversationId: string) => void;
  /**
   * This user's membership of a conversation ended (participant.removed-self,
   * applied — never a replay of one already handled): a Space this device sits
   * in there is over (CallManager.membershipEnded). Intent only,
   * acted on after the batch, outside the transaction.
   */
  noteMembershipEnded: (conversationId: string) => void;
}

/**
 * Build a ParticipantRow from event payload. Pass the full `event` when
 * applying inside an apply handler so the row's server_seq is the CANONICAL
 * conversation-topic seq (`canonicalSeq` prefers the server-stamped
 * `data.server_seq`, falling back to `event.seq` only for single-topic /
 * pre-stamp events).
 *
 * A participant row is multi-topic (conversation/<id>, user/<uid>/feed,
 * user/<admin>/requests), each with an INDEPENDENT NextSeq counter. Storing
 * the delivering-topic `event.seq` poisons upsertFromSync's monotonic guard
 * (it would compare two unrelated counters → cross-topic LWW contamination). Using canonicalSeq
 * writes one comparable axis.
 *
 * `event` is required: the row's seq is what `upsertFromSync`
 * orders the membership by, and a row built without one would have none to be
 * ordered by. Embedded `participants[]` entries from a conversation.created
 * payload (which carry no per-entry server_seq) are stamped with the
 * conversation's seq by the caller before they come here (see
 * applyConversationUpserted).
 */
export function toParticipantRow(
  data: Record<string, unknown>,
  event: SyncEvent,
): ParticipantSyncInput {
  return {
    participant_id: data.participant_id as string,
    conversation_id: data.conversation_id as string,
    user_id: data.user_id as string,
    role: (data.role as ParticipantRow["role"]) ?? "MEMBER",
    // The server says a missing status as '' (ParticipantJSON); NULL means
    // ACCEPTED there (COALESCE), so '' does here.
    acceptance_status: acceptanceStatusOf(data.acceptance_status),
    joined_at: (data.joined_at as string) ?? new Date().toISOString(),
    left_at: (data.left_at as string | null) ?? null,
    invited_by: (data.invited_by as string | null) ?? null,
    requested_by: (data.requested_by as string | null) ?? null,
    // No read time is served: read state is a position.
    last_read_at: null,
    last_read_message_id: (data.last_read_message_id as string | null) ?? null,
    // The cursor's position, from the server (participants wake). Absent → the
    // repository places it by the local message, if this device holds it.
    last_read_seq: typeof data.last_read_seq === "number" ? data.last_read_seq : null,
    // Where the member's view begins (server join floor, device 0070). Absent →
    // null, which never lowers what the device already holds.
    join_seq: typeof data.join_seq === "number" ? data.join_seq : null,
    last_seen_reaction_at: (data.last_seen_reaction_at as string | null) ?? null,
    last_seen_mention_at: (data.last_seen_mention_at as string | null) ?? null,
    // Whether the member lifted Ghost Trail here: the participant
    // payloads are whole copies of the row, so they say it, and a device that
    // learns a member from one — admitted after the grant, a new device — gets
    // the flag the grant's own event can no longer bring. Absent -> null, "not
    // said", which keeps what is stored; never 0, which says the member did not.
    ghost_trail_exempt:
      typeof data.ghost_trail_exempt === "number" ? data.ghost_trail_exempt : null,
    server_seq: canonicalSeq(data, event),
  };
}

/**
 * Single participant upsert — used for .role-changed.
 */
/**
 * What this account's role in a group means for the group's ADMINS' topic, where
 * its ban list and its join requests arrive (decision
 * The list is secret at the data level, and a pending request is too). An
 * accepted, current owner or admin of a GROUP syncs that topic from 0 (the
 * promotion it applies is the trigger) and, the topic newly followed, asks for the
 * group's open requests as the server holds them now (GROUP_JOIN_REQUESTS_WANTED,
 * after the commit: the replay brings only what the events log still keeps);
 * anyone else holds nothing of it — a demotion, a leave or a removal deletes the
 * local list and other people's open requests and drops the topic's cursor, in
 * the transaction that applies the change. Read from the row as the apply left it
 * (its own seq guard decided), so a replay of an old role changes nothing.
 */
async function followAdminTopic(
  deps: GroupsRoomsApplyDeps,
  tx: Tx,
  conversationId: string,
): Promise<void> {
  const self = deps.selfUserId();
  if (!self) return;
  const row = await deps.participantRepo.find(conversationId, self, tx);
  const group = await tx.get<{ conversation_type: string }>(
    `SELECT conversation_type FROM conversations WHERE conversation_id = ?`,
    [conversationId],
  );
  const admin =
    !!row &&
    row.left_at === null &&
    row.acceptance_status === "ACCEPTED" &&
    (row.role === "OWNER" || row.role === "ADMIN") &&
    group?.conversation_type === "GROUP";
  if (admin) {
    if (await startAdminTopic(tx, conversationId)) {
      tx.emit(GROUP_JOIN_REQUESTS_WANTED, { conversationId });
    }
  } else await endAdminTopic(tx, conversationId, self);
}

export const applyParticipantUpserted =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    await deps.participantRepo.upsertFromSync(toParticipantRow(data, event), tx);
    // This account's own role changed (a promotion, a demotion): the admins' topic follows.
    if (typeof data.conversation_id === "string" && data.user_id === deps.selfUserId()) {
      await followAdminTopic(deps, tx, data.conversation_id);
    }
    // The requester's profile is not in this event: the participant row made a
    // stub `users` row and ProfileSync pulls the profile.

    // The public-join path (join-request.approved / -self)
    // routed here had NO settle-time key-share backstop, unlike participants.added
    // / message-request.accepted which enqueue a reconcile. Record the intent so a
    // key-holder that processes this event grants any new member their share after
    // the batch settles — symmetric with the other join paths. Pure intent-record
    // (no network here); the SyncEngine drains it post-settle with the
    // self-participant guard authoritative (see applyParticipantsAdded). Idempotent
    // + a no-op when nothing is missing, so firing it for created/role-changed too
    // is harmless.
    const convId = data.conversation_id as string | undefined;
    if (convId) {
      deps.enqueueKeyReconcile(convId);
      deps.noteConversationAuthorized(convId);
    }
  };

/**
 * Bulk add — wake carries `participants: ParticipantRow[]`. Loops and
 * upserts each. Idempotent by participant_id.
 *
 * Group-key delivery to the new members is NO LONGER triggered here.
 * The old fire-and-forget GroupKeyManager.distributeKeysToMembersWithoutShares
 * call was a no-op on the JOINER's device (it has no key to wrap shares from)
 * and unreliable on admins (it only ran if an admin happened to process this
 * exact event with its chat open). The deterministic actor is now the acting
 * admin's `addGroupMembers` use case, which — after enqueuing the membership
 * op — computes the new members' hybrid-wrapped shares and enqueues a durable
 * `group-key.distribute` outbox op; the server then fans a per-recipient
 * `group-key.created` to each member's idle `user/<uid>/feed` so an idle
 * joiner stores the key without opening the chat (applyGroupKeyCreated).
 */
export const applyParticipantsAdded =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const participants = (data.participants as Record<string, unknown>[]) ?? [];
    for (const p of participants) {
      await deps.participantRepo.upsertFromSync(toParticipantRow(p, event), tx);
    }

    // Durable share grant: if this device holds the group key it must
    // grant each new member their durable share — but NOT from inside apply. The
    // apply is a pure fold; firing the grant here ran it on point-in-time replay
    // state (the later `participant.removed-self` for a group we left arrives on
    // a DIFFERENT topic and hasn't applied yet), so a re-import re-granted keys
    // for left groups → AUTH_FORBIDDEN storm. Record intent only; the SyncEngine
    // drains it after the batch settles (final membership known) and the
    // reconcile's self-participant guard is then authoritative. Live joins still
    // deliver: a live `participants.added` drains right after its wake commits.
    const convIdAdded =
      (data.conversation_id as string) ?? (participants[0]?.conversation_id as string);
    if (convIdAdded) deps.enqueueKeyReconcile(convIdAdded);
  };

export const applyParticipantRemoved =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    // When the one removed is this user, the conversation is erased
    // from this device — armed after the seq-guarded close below, which is what
    // tells a removal from a replay of one already handled (armConversationWipe).
    const self = deps.selfUserId();
    // Pass the CANONICAL conversation-topic seq so the removal
    // advances the row's single comparable LWW axis under markLeftLocal's
    // monotonic guard — instead of stranding a stale per-topic seq that a
    // later legitimate re-add would lose against.
    const seq = canonicalSeq(data, event);
    await deps.participantRepo.markLeftLocal(
      data.conversation_id as string,
      data.user_id as string,
      (data.left_at as string) ?? new Date().toISOString(),
      tx,
      seq,
    );
    // Confirmed by the server, so the member's exceptions end — also on
    // the second copy of the same removal, which the seq guard refuses.
    await endExceptionsOfLeftMember(tx, data.conversation_id as string, data.user_id as string);
    if (self && data.user_id === self) {
      // Out of the group: nothing of its ban list nor of other people's open
      // requests stays on this device, and its admins' topic is dropped, in this
      // transaction.
      await endAdminTopic(tx, data.conversation_id as string, self);
      const closed = await armRemovalWithRooms(tx, {
        conversationId: data.conversation_id as string,
        userId: self,
        reason: "removed",
        appliedSeq: seq,
      });
      // The named notice of the end of this account's partyhood in a Space of
      // that group: only when this removal closed the
      // membership — a replay of one handled before must not end a Space
      // joined since a re-admission.
      if (closed) deps.noteMembershipEnded(data.conversation_id as string);
    } else if (self) {
      // Someone else left: if their departure went unsigned, the head still
      // lists them, and the members who stay owe the link that drops them.
      // Recorded, never acted on, inside an apply; the drain reads the chain.
      await deps.departureOwed.owe(
        data.conversation_id as string,
        data.user_id as string,
        self,
        new Date().toISOString(),
        tx,
      );
    }
  };

/**
 * Message-request accepted — flips the recipient's participant row to
 * ACCEPTED AND the conversation.status from PENDING_ACCEPTANCE to ACTIVE.
 * The legacy applyParticipantUpserted handler only touched the participant
 * row; the conv stayed at PENDING_ACCEPTANCE on the sender's device, which
 * useSummaries / useFriends filter out (chat list query gates on
 * `c.status IS NULL OR c.status = 'ACTIVE'`). Net effect: the sender's
 * "Sent" inbox cleared but the new chat never showed up anywhere — friend
 * "disappeared". Server-side message-request-accept also UPDATEs
 * conversations.status now so both sides converge.
 */
export const applyMessageRequestAccepted =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    await deps.participantRepo.upsertFromSync(toParticipantRow(data, event), tx);
    const conversationId = data.conversation_id as string;
    if (conversationId) {
      await tx.execute(
        `UPDATE conversations
         SET status = 'ACTIVE'
         WHERE conversation_id = ? AND status = 'PENDING_ACCEPTANCE'`,
        [conversationId],
      );
      tx.emit("conversations_changed", { conversationId });
      // The chat itself reads its row on this topic (`useConversation`), not
      // on the list's: without it a chat already open — the sender's, opened
      // from the push of the reply — kept "Waiting for … to accept" over an
      // ACTIVE row until it was left and opened again.
      tx.emit(`conversation_meta_changed:${conversationId}`);
    }
    // THE CHAT OPENED BY THE ACCEPT IS WAITING FOR THIS.
    //
    // Accepting replaces the requests screen with the chat at once, while
    // this op is still in the outbox — so that screen mounted BEFORE the
    // server made this caller a member, and everything it asked for was
    // answered for a non-member. The history probe and the sender-key
    // reconcile no longer ask until this row is stamped (`accepted_seq`, the
    // gate): this commit's `participants_changed` re-arms the probe
    // and the reconcile intent recorded below starts the keys. The topic pull was
    // refused, and the wire subscription
    // was never bridged — so the membership the server publishes on that
    // topic cannot reach this device. The emit re-queries; the note below
    // re-takes the subscription and re-pulls once this commits. Without the
    // second, the loader stayed up over zero rows until some later live event
    // happened by. Rooms fine, General stuck, public and private alike.
    if (conversationId) {
      tx.emit(`messages_changed:${conversationId}`);
      deps.noteConversationAuthorized(conversationId);
    }
    // Durable share grant: the accepted member's bundle just arrived,
    // so a key-holder must grant its share — but as a pure fold, apply only
    // records intent. The SyncEngine reconciles after the batch settles, on final
    // membership, with the self-participant guard authoritative (see
    // applyParticipantsAdded for the full rationale).
    if (conversationId) deps.enqueueKeyReconcile(conversationId);
  };

/**
 * Build a RoomRow (sans client_status/server_seq) from a room.created /
 * room.updated wake. The server carries the FULL canonical RoomRow in the
 * event payload (BuildRoomWake) so upsertFromSync has every column on both the
 * INSERT and the ON CONFLICT DO UPDATE branch — required because a feed-fanned
 * room.updated may reach an idle member who never received room.created.
 */
function toRoomRow(data: Record<string, unknown>): Omit<RoomRow, "client_status" | "server_seq"> {
  return {
    room_id: data.room_id as string,
    parent_group_id: data.parent_group_id as string,
    conversation_id: data.conversation_id as string,
    name: data.name as string,
    emoji: (data.emoji as string | null) ?? null,
    description: (data.description as string | null) ?? null,
    sort_order: (data.sort_order as number) ?? 0,
    is_default: (data.is_default as number) ?? 0,
    // Who may post. A copy logged before the server carried the key has none:
    // the room was open to every member then.
    posting_admins_only: data.posting_admins_only === 1 ? 1 : 0,
    created_by: data.created_by as string,
    created_at: (data.created_at as string) ?? new Date().toISOString(),
  };
}

// room.created / room.updated are now MULTI-TOPIC (fanned to each member's
// /feed in addition to conversation/<parentGroupId>), so the room
// row needs the same idempotent + monotonic sync write as participants and
// conversations. upsertFromSync writes client_status='SYNCED' + server_seq
// (canonical conversation/<parent> seq, stamped by the server into
// data.server_seq) under a monotonic guard — NOT insertLocal/updateLocal,
// which hardcode PENDING and would (a) collide on the creator's own echo
// and (b) mis-stamp a synced row as a pending local write.
//
// A copy at or below a room's deletion is the room the delete ended,
// read late from the other topic: it writes nothing (the repository's guard).
// It does carry what the delete could not — the conversation the room was —
// so when the delete arrived before this device ever held the room, the
// conversation is ended now, once, as the delete would have ended it.
/**
 * Write the room row from a room.created / room.updated copy. Answers whether
 * the copy was WRITTEN: a copy of a deleted room, or of a room under a deleted
 * group, writes nothing and must not be taken for the room's creation landing.
 */
async function upsertRoomCopy(
  deps: GroupsRoomsApplyDeps,
  data: Record<string, unknown>,
  tx: Tx,
  event: SyncEvent,
): Promise<boolean> {
  const row = toRoomRow(data);
  const seq = canonicalSeq(data, event);
  const tombstone = await deps.roomRepo.findTombstone(row.room_id, tx);
  // A copy at or below a delete's seq is of a room the server deleted — the
  // delete ended its conversation itself (it names it).
  if (tombstone && seq <= tombstone.server_seq) return false;
  // A room of a group deleted here is gone with it: a group's delete is
  // final, and drops its rooms without a delete of each — a late copy of one
  // would put it back under a group that no longer exists.
  const parent = await deps.conversationRepo.findById(row.parent_group_id, tx);
  if (parent?.deleted_at) return false;
  await deps.roomRepo.upsertFromSync(row, seq, tx);
  return true;
}

export const applyRoomUpdated =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    await upsertRoomCopy(deps, data, tx, event);
  };

/**
 * room.created. For the room THIS account created it is also the moment the
 * server makes the creator a reader of the room's conversation.
 *
 * Creating a room takes the creator into it at once, while `room.create` is
 * still in the outbox, so the screen asks for the room's subscription, history
 * and sender keys of a server that has no such room yet. Every one of those
 * answers is right ("not a participant", `authorized: false`, AUTH_FORBIDDEN)
 * and each has an expiry date — the room is created a moment later. Nothing
 * asked again, so the loader over the new room stayed until the user left the
 * group's chat and came back.
 *
 * Same shape as the accept (`applyMessageRequestAccepted`): record, in this
 * pure fold, what must be asked again once the transaction commits. The
 * history latch releases on `messages_changed`; a subscription or a pull the
 * server refused is taken again by the engine (`noteAuthorized`); the sender
 * keys are fetched by the reconcile the queue drains on settle.
 *
 * A room created by someone else while this account was already a member asks
 * for nothing: the room's other members open it after this copy has reached
 * them, and a reconcile per member per room is a cost a large group should not
 * pay.
 *
 * A ROOM THIS ACCOUNT WAS ADMITTED INTO is the exception. The
 * admission puts the member in every room in its own commit (oh.MirrorIntoRooms)
 * and the admitting device queues a key hand-over per room; the shares then
 * wait in the server's mailbox until this device runs the room's archive
 * reconcile, and the server's `archive-key.delivered` goes to the room's topic,
 * which nothing here listens to before the room is opened. So the room's key was
 * fetched only when the room was opened or one of its messages failed to open.
 * The membership event comes before the rooms' copies (part "" before "1" and
 * "2"), so it cannot list them on a first admission; the room's own copy can
 * tell: a room announced at or below the member's join floor of the group (its
 * copy's seq is the group topic's) existed before this admission, and reached
 * this account through it. A room created later sits above the floor.
 */
export const applyRoomCreated =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    if (!(await upsertRoomCopy(deps, data, tx, event))) return;
    const self = deps.selfUserId();
    if (!self) return;
    const roomConversationId = data.conversation_id as string;
    if (data.created_by === self) {
      tx.emit(`messages_changed:${roomConversationId}`);
      deps.noteConversationAuthorized(roomConversationId);
      deps.enqueueKeyReconcile(roomConversationId);
      return;
    }
    const group = await deps.participantRepo.find(data.parent_group_id as string, self, tx);
    if (
      group &&
      group.left_at === null &&
      group.acceptance_status === "ACCEPTED" &&
      typeof group.join_seq === "number" &&
      canonicalSeq(data, event) <= group.join_seq
    ) {
      deps.enqueueKeyReconcile(roomConversationId);
    }
  };

/**
 * Everything of a deleted room's conversation on this device ends with it.
 *
 * The server performs THREE writes for a room delete
 * (serverless/room-delete/function.go): drop group_rooms, tombstone the
 * room's conversation, and mark its participants left. This handler used to
 * mirror only the first, so a deleted room left a conversations row with
 * deleted_at IS NULL and a participant row with left_at IS NULL — a live
 * conversation the user still looked like a member of.
 *
 * Nothing surfaced it, because every current reader routes around it: the
 * unread queries start FROM group_rooms (deleted), the chats list renders
 * only GROUP|DIRECT, topics are subscribed on open rather than enumerated,
 * and a room is not a route. Each of those is an accident of a query shape,
 * not a guarantee — the next thing that enumerates conversations finds a
 * dead room and treats it as live. Mirroring the server is what makes the
 * local DB the source of truth it is declared to be.
 *
 * The room is gone, so is everything of it on this device — the
 * wipe is armed first, as it always was.
 */
async function endRoomConversation(
  deps: GroupsRoomsApplyDeps,
  tx: Tx,
  conversationId: string,
  deletedAt: string,
): Promise<void> {
  const self = deps.selfUserId();
  if (self) {
    await armConversationWipe(tx, {
      conversationId,
      userId: self,
      reason: "room_deleted",
      markSelfLeft: true,
    });
  }
  await deps.conversationRepo.markDeletedLocal(conversationId, deletedAt, tx);
  await endExceptionsOfDeletedConversation(tx, conversationId);
  if (self) {
    await deps.participantRepo.markLeftLocal(conversationId, self, deletedAt, tx);
  }
}

export const applyRoomDeleted =
  (deps: GroupsRoomsApplyDeps): ApplyHandler =>
  async (data, tx, event) => {
    const roomId = data.room_id as string;
    const parentGroupId = data.parent_group_id as string;
    // The room's axis: the parent group's seq, stamped into every copy
    // (serverless/room-delete), the same axis room.created / room.updated
    // stand on — so the tombstone compares with them whichever topic
    // delivered each.
    const seq = canonicalSeq(data, event);
    // server_timestamp is when the server committed the delete, so it beats
    // the device clock. The payload has no deleted_at field (unlike
    // conversation.deleted), hence the conversion rather than a direct read.
    const deletedAt =
      typeof data.server_timestamp === "number"
        ? new Date(data.server_timestamp).toISOString()
        : new Date().toISOString();

    // The conversation this room IS, named by the delete itself: a device that
    // never held the room still ends it on the delete alone.
    const roomConversationId = data.conversation_id;
    if (typeof roomConversationId !== "string" || !roomConversationId) {
      throw new Error("room.deleted without the room's conversation_id");
    }
    // `tx`, not the read connection — a room created and deleted inside one
    // sync batch shares a transaction, and the read connection sees only
    // committed rows.
    const room = await deps.roomRepo.findById(roomId, tx);
    // A row newer than this delete is a room the server holds after it: the
    // delete leaves its tombstone and ends nothing of that room.
    const supersedes = typeof room?.server_seq === "number" && room.server_seq > seq;

    // Tombstone at the delete's seq — idempotent, so at-least-once redelivery
    // is safe, and an older room.created / room.updated read later from the
    // other topic writes nothing.
    await deps.roomRepo.deleteFromSync(
      {
        roomId,
        parentGroupId,
        serverSeq: seq,
        deletedAt,
        conversationId: roomConversationId,
      },
      tx,
    );

    if (!supersedes) {
      await endRoomConversation(deps, tx, roomConversationId, deletedAt);
    }
  };

export function registerGroupsRoomsApplyHandlers(
  engine: SyncEngine,
  deps: GroupsRoomsApplyDeps,
): void {
  engine.registerHandler("participants.added", applyParticipantsAdded(deps));
  engine.registerHandler("participant.role-changed", applyParticipantUpserted(deps));
  engine.registerHandler("participant.removed", applyParticipantRemoved(deps));
  engine.registerHandler("participant.removed-self", applyParticipantRemoved(deps));

  // Join requests live in conversation_participants (acceptance_status =
  // 'PENDING' until approved). An approval is the new member's membership,
  // on the group's topic (and its close on the admins' topic, the same row):
  // it upserts the row. The request's own events — created, rejected, closed —
  // ride the admins' topic alone (./joinRequests.ts).
  engine.registerHandler("join-request.approved", applyParticipantUpserted(deps));
  engine.registerHandler("join-request.approved-self", applyParticipantUpserted(deps));
  // The requester's own inbox hears its request DECLINED (DECLINED and
  // left_at, the row as the server wrote it): applyParticipantUpserted (→
  // upsertFromSync via toParticipantRow) lands the canonical DECLINED state
  // under the monotonic seq guard — NOT applyParticipantRemoved/markLeftLocal,
  // which only sets left_at and would strand the row at PENDING.
  // participant.removed / .removed-self stay on
  // applyParticipantRemoved — a genuine leave/remove is left_at-only with
  // status unchanged; do NOT overload the two handlers.
  engine.registerHandler("join-request.rejected-self", applyParticipantUpserted(deps));

  // Message-request acceptance flips both the participant's acceptance_status
  // to ACCEPTED AND the conversation.status from PENDING_ACCEPTANCE to
  // ACTIVE so the new chat surfaces in the sender's chat list. See
  // applyMessageRequestAccepted comment for the chat-list filter that
  // made the legacy participant-only update produce a "missing friend".
  engine.registerHandler("message-request.accepted", applyMessageRequestAccepted(deps));

  engine.registerHandler("room.created", applyRoomCreated(deps));
  engine.registerHandler("room.updated", applyRoomUpdated(deps));
  engine.registerHandler("room.deleted", applyRoomDeleted(deps));

  // Group key + per-member shares broadcast on the
  // conversation topic so every device receives the canonical key row
  // and stores its own share locally.
  // Rotation on member removal. Registered HERE (not account.ts) so it
  // shares applyGroupKeyCreated's key/share storage + selfUserId; the old
  // account.ts handler stored nothing (UI-signal-only) and is removed.
}
