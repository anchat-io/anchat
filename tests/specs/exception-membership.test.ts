/**
 * A privacy exception ends with the membership it belongs to.
 *
 * Deleting a chat or leaving a group used to leave its exceptions behind: the
 * app counted them but could neither list nor remove them, and rejoining a group
 * reuses the same participant row, so the old exception applied again.
 *
 * RULE FOR THIS FILE: every assertion traces to that invariant, to its limit —
 * only a membership end the server has confirmed may take an exception away.
 */
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import {
  ConversationPrivacyExceptionRepository,
  endExceptionsAfterConfirmedOp,
  endExceptionsOfDeletedConversation,
} from "@/data/repositories/ConversationPrivacyExceptionRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  applyParticipantRemoved,
  applyRoomDeleted,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import {
  applyConversationDeleted,
  applyConversationOwnerChanged,
  applyParticipantGhostTrailExemptChanged,
} from "@/infrastructure/sync/applyHandlers/conversations";
import { applyGroupBlocked } from "@/infrastructure/sync/applyHandlers/requestsBlocks";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "user-1";
const PEER = "user-2";
const CONV = "conv-1";
const TS = "2026-09-16T10:00:00.000Z";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
});
afterEach(async () => {
  await f.close();
});

const seedConversation = (id: string, over: { status?: string; type?: string } = {}) =>
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, 't', 't')`,
    )
    .run(id, over.type ?? "GROUP", over.status ?? "ACTIVE", ME);

const seedMember = (
  conv: string,
  user: string,
  over: { left?: boolean; seq?: number; ghost?: number } = {},
) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq, ghost_trail_exempt) VALUES (?, ?, ?, 'MEMBER', 't', ?, 'ACCEPTED', ?, ?)`,
    )
    .run(`${conv}:${user}`, conv, user, over.left ? TS : null, over.seq ?? null, over.ghost ?? 0);

const seedException = (conv: string, user = ME) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at) VALUES (?, ?, 1, 1, 1, 't')`,
    )
    .run(conv, user);

const exceptionHolders = (conv: string) =>
  (
    f.raw
      .prepare(`SELECT user_id FROM conversation_privacy_exceptions WHERE conversation_id = ?`)
      .all(conv) as { user_id: string }[]
  ).map(r => r.user_id);

const participant = (conv: string, user: string) =>
  f.raw
    .prepare(
      `SELECT left_at, ghost_trail_exempt FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(conv, user) as { left_at: string | null; ghost_trail_exempt: number };

const participants = () => new ConversationParticipantRepository(f.db as never);

/** A removal as the server delivers it, on either of its two carriers. */
const confirmedRemoval = (user: string, seq: number) =>
  f.db.runInTransaction(tx =>
    applyParticipantRemoved({
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      selfUserId: () => "me",
    } as never)({ conversation_id: CONV, user_id: user, left_at: TS, server_seq: seq }, tx, {
      seq,
      topic: `conversation/${CONV}`,
    } as never),
  );

const syncedRow = (over: {
  left_at: string | null;
  server_seq: number;
  status?: string;
  ghost?: number;
}) => ({
  participant_id: `${CONV}:${ME}`,
  conversation_id: CONV,
  user_id: ME,
  role: "MEMBER" as const,
  acceptance_status: (over.status ?? "ACCEPTED") as never,
  joined_at: TS,
  left_at: over.left_at,
  invited_by: null,
  requested_by: null,
  last_read_at: null,
  last_read_message_id: null,
  last_read_seq: null,
  join_seq: null,
  last_seen_reaction_at: null,
  last_seen_mention_at: null,
  // What the server says of the member's Ghost Trail exception.
  ghost_trail_exempt: over.ghost ?? 0,
  server_seq: over.server_seq,
});

describe("a leave the server confirmed ends the member's exceptions", () => {
  beforeEach(() => seedConversation(CONV));

  it("keeps the exception while the leave is only local and could still be refused", async () => {
    seedMember(CONV, ME, { ghost: 1 });
    seedException(CONV);

    await f.db.runInTransaction(tx => participants().markLeftLocal(CONV, ME, TS, tx));

    expect(exceptionHolders(CONV)).toEqual([ME]);
  });

  it("removes my exception and clears my Ghost Trail flag on the confirmed removal", async () => {
    seedMember(CONV, ME, { ghost: 1 });
    seedException(CONV);

    await confirmedRemoval(ME, 10);

    expect(exceptionHolders(CONV)).toEqual([]);
    expect(participant(CONV, ME).ghost_trail_exempt).toBe(0);
  });

  it("does not let a delayed Ghost Trail change flag a member whose removal landed", async () => {
    seedMember(CONV, PEER, { ghost: 1 });
    await confirmedRemoval(PEER, 10);

    await f.db.runInTransaction(tx =>
      applyParticipantGhostTrailExemptChanged({ participantRepo: participants() } as never)(
        { conversation_id: CONV, user_id: PEER, ghost_trail_exempt: 1 },
        tx,
        { seq: 9, topic: `conversation/${CONV}` } as never,
      ),
    );
    expect(participant(CONV, PEER).ghost_trail_exempt).toBe(0);

    // The second copy of the same removal changes no row; the flag stays cleared.
    await confirmedRemoval(PEER, 10);
    expect(participant(CONV, PEER).ghost_trail_exempt).toBe(0);
  });

  it("keeps a rejoined member hidden when the chat opens and replays the old grant", async () => {
    const ghostChange = (exempt: number, seq: number) =>
      f.db.runInTransaction(tx =>
        applyParticipantGhostTrailExemptChanged({ participantRepo: participants() } as never)(
          { conversation_id: CONV, user_id: PEER, ghost_trail_exempt: exempt, server_seq: seq },
          tx,
          { seq, topic: `conversation/${CONV}` } as never,
        ),
      );
    seedMember(CONV, PEER, { seq: 5 });
    await ghostChange(1, 6);

    // An idle device learns the removal and the rejoin from its feed…
    await confirmedRemoval(PEER, 7);
    await f.db.runInTransaction(tx =>
      participants().upsertFromSync(
        {
          ...syncedRow({ left_at: null, server_seq: 9 }),
          participant_id: `${CONV}:${PEER}`,
          user_id: PEER,
        },
        tx,
      ),
    );
    // …then opens the chat, and the conversation topic replays from before them.
    await ghostChange(1, 6);
    await confirmedRemoval(PEER, 7);

    expect(participant(CONV, PEER).left_at).toBeNull();
    expect(participant(CONV, PEER).ghost_trail_exempt).toBe(0);

    // A grant made after the rejoin still applies.
    await ghostChange(1, 10);
    expect(participant(CONV, PEER).ghost_trail_exempt).toBe(1);
  });

  it("applies a revoke even after a newer event for that member moved the row on", async () => {
    const ghostChange = (exempt: number, seq: number) =>
      f.db.runInTransaction(tx =>
        applyParticipantGhostTrailExemptChanged({ participantRepo: participants() } as never)(
          { conversation_id: CONV, user_id: PEER, ghost_trail_exempt: exempt, server_seq: seq },
          tx,
          { seq, topic: `conversation/${CONV}` } as never,
        ),
      );
    seedMember(CONV, PEER, { seq: 5 });
    await ghostChange(1, 10);

    // A role change for the same member reaches this device first, on its feed.
    await f.db.runInTransaction(tx =>
      participants().upsertFromSync(
        {
          ...syncedRow({ left_at: null, server_seq: 21 }),
          participant_id: `${CONV}:${PEER}`,
          user_id: PEER,
        },
        tx,
      ),
    );
    await ghostChange(0, 20);

    expect(participant(CONV, PEER).ghost_trail_exempt).toBe(0);
  });

  it("keeps a member who is still in when the seq guard refuses a stale removal", async () => {
    seedMember(CONV, ME, { ghost: 1, seq: 10 });
    seedException(CONV);

    await confirmedRemoval(ME, 5);

    expect(participant(CONV, ME).left_at).toBeNull();
    expect(exceptionHolders(CONV)).toEqual([ME]);
    expect(participant(CONV, ME).ghost_trail_exempt).toBe(1);
  });

  it("removes the exception when a newer synced row ends the membership (a rejected request)", async () => {
    seedMember(CONV, ME, { ghost: 1, seq: 10 });
    seedException(CONV);

    await f.db.runInTransaction(tx =>
      participants().upsertFromSync(
        syncedRow({ left_at: TS, server_seq: 20, status: "DECLINED" }),
        tx,
      ),
    );

    expect(exceptionHolders(CONV)).toEqual([]);
    expect(participant(CONV, ME).ghost_trail_exempt).toBe(0);
  });

  it("keeps the exception when the server restores a membership after a refused leave", async () => {
    seedMember(CONV, ME, { ghost: 1 });
    seedException(CONV);
    await f.db.runInTransaction(tx => participants().markLeftLocal(CONV, ME, TS, tx));

    await f.db.runInTransaction(tx =>
      participants().reconcileFromServer(
        syncedRow({ left_at: null, server_seq: 20, ghost: 1 }),
        tx,
      ),
    );

    expect(participant(CONV, ME).left_at).toBeNull();
    expect(exceptionHolders(CONV)).toEqual([ME]);
  });

  it("removes the exception when the server's reconcile says the member has left", async () => {
    seedMember(CONV, ME, { ghost: 1 });
    seedException(CONV);

    await f.db.runInTransaction(tx =>
      participants().reconcileFromServer(syncedRow({ left_at: TS, server_seq: 20 }), tx),
    );

    expect(exceptionHolders(CONV)).toEqual([]);
  });
});

describe("a leave ends only the exceptions of the membership that left", () => {
  beforeEach(() => seedConversation(CONV));
  const exceptionAt = (memberSeq: number) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_privacy_exceptions (conversation_id, user_id, ghost_trail_exempt, voice_mask_exempt, wallet_cloak_exempt, updated_at, member_seq) VALUES (?, ?, 1, 1, 1, 't', ?)`,
      )
      .run(CONV, ME, memberSeq);

  it("keeps an exception given after a return this device has not heard of yet", async () => {
    seedMember(CONV, ME, { seq: 3 });
    // The member left at 5 and came back at 8; the exception they gave at 9
    // reached this device before the return did.
    exceptionAt(9);

    await confirmedRemoval(ME, 5);

    // MUTATION: the exception's membership ignored — the later membership's
    // exception ended with the earlier leave.
    expect(exceptionHolders(CONV)).toEqual([ME]);
  });

  it("ends an exception of the membership that left", async () => {
    seedMember(CONV, ME, { seq: 3 });
    exceptionAt(3);

    await confirmedRemoval(ME, 5);

    expect(exceptionHolders(CONV)).toEqual([]);
  });

  it("a local grant belongs to the membership the device holds", async () => {
    seedMember(CONV, ME, { seq: 7 });

    await f.db.runInTransaction(tx =>
      new ConversationPrivacyExceptionRepository(f.db as never).upsertLocal(
        {
          conversation_id: CONV,
          user_id: ME,
          ghost_trail_exempt: 1,
          voice_mask_exempt: 0,
          wallet_cloak_exempt: 0,
          updated_at: TS,
        },
        tx,
      ),
    );

    expect(
      f.raw
        .prepare(`SELECT member_seq FROM conversation_privacy_exceptions WHERE conversation_id = ?`)
        .get(CONV),
    ).toEqual({ member_seq: 7 });
  });
});

describe("a leave that is still only local never takes an exception", () => {
  beforeEach(() => seedConversation(CONV));

  const pendingLeave = () =>
    f.db.runInTransaction(async tx => {
      await participants().markLeftLocal(CONV, ME, TS, tx);
      await new OutboxRepository(f.db as never, ME).enqueue(tx, {
        op: "participant.remove",
        idempotency_key: `${CONV}:leave`,
        conversation_id: CONV,
        payload: { conversation_id: CONV, target_user_id: ME, removed_at: TS },
      });
    });

  it("keeps the exception when an active row replays over the local leave", async () => {
    seedMember(CONV, ME, { seq: 10 });
    seedException(CONV);
    await f.db.runInTransaction(tx => participants().markLeftLocal(CONV, ME, TS, tx));

    await f.db.runInTransaction(tx =>
      participants().upsertFromSync(syncedRow({ left_at: null, server_seq: 10 }), tx),
    );

    expect(exceptionHolders(CONV)).toEqual([ME]);
  });

  it("keeps the exception while the leave is pending, even if a removal replays", async () => {
    seedMember(CONV, ME, { seq: 5 });
    seedException(CONV);
    await pendingLeave();

    await confirmedRemoval(ME, 3);

    expect(exceptionHolders(CONV)).toEqual([ME]);
  });

  it("does not hold back my exception for my pending removal of someone else", async () => {
    seedMember(CONV, ME);
    seedMember(CONV, PEER);
    seedException(CONV);
    await f.db.runInTransaction(tx =>
      new OutboxRepository(f.db as never, ME).enqueue(tx, {
        op: "participant.remove",
        idempotency_key: `${CONV}:remove-peer`,
        conversation_id: CONV,
        payload: { conversation_id: CONV, target_user_id: PEER, removed_at: TS },
      }),
    );

    // The owner deletes the group; that delete is confirmed while my removal of PEER is pending.
    await f.db.runInTransaction(async tx => {
      await new ConversationRepository(f.db as never).markDeletedLocal(CONV, TS, tx);
      await endExceptionsOfDeletedConversation(tx, CONV);
    });

    expect(exceptionHolders(CONV)).toEqual([]);
  });

  it("ends the exception once the server confirms the leave", async () => {
    seedMember(CONV, ME, { seq: 5 });
    seedException(CONV);
    await pendingLeave();
    await confirmedRemoval(ME, 7);
    expect(exceptionHolders(CONV)).toEqual([ME]);

    f.raw.prepare(`UPDATE outbox SET status = 'SYNCED' WHERE op = 'participant.remove'`).run();
    await f.db.runInTransaction(tx =>
      endExceptionsAfterConfirmedOp(
        tx,
        "participant.remove",
        { conversation_id: CONV, target_user_id: ME },
        ME,
      ),
    );

    expect(exceptionHolders(CONV)).toEqual([]);
  });
});

describe("a deleted conversation ends its exceptions", () => {
  it("keeps them on a local delete alone, and removes them once the delete is confirmed", async () => {
    seedConversation(CONV);
    seedConversation("conv-other");
    seedMember(CONV, PEER, { ghost: 1 });
    seedException(CONV);
    seedException("conv-other");
    const conversations = new ConversationRepository(f.db as never);

    await f.db.runInTransaction(tx => endExceptionsOfDeletedConversation(tx, CONV));
    expect(exceptionHolders(CONV)).toEqual([ME]);

    await f.db.runInTransaction(tx => conversations.markDeletedLocal(CONV, TS, tx));
    expect(exceptionHolders(CONV)).toEqual([ME]);

    await f.db.runInTransaction(tx => endExceptionsOfDeletedConversation(tx, CONV));
    expect(exceptionHolders(CONV)).toEqual([]);
    expect(participant(CONV, PEER).ghost_trail_exempt).toBe(0);
    expect(exceptionHolders("conv-other")).toEqual([ME]);
  });

  // The server names no DM, so a purge is not what ends one. A
  // vanished contact's DM is erased by its owner (`erasePeerVanished` arms the
  // wipe, whose drain deletes the conversation's exceptions with it,
  // `wipeConversation`); the purge leaves it to that.
  it("leaves our direct chat, and my exception on it, to the DM's own erase when that friend vanishes", async () => {
    seedConversation("dm-peer", { type: "DIRECT" });
    seedMember("dm-peer", ME);
    seedMember("dm-peer", PEER);
    seedException("dm-peer");

    await f.db.runInTransaction(tx => purgeUserLocally(PEER, TS, tx, "me"));

    // MUTATION: the purge erasing DMs again — a second writer of a DM's end.
    expect(exceptionHolders("dm-peer")).toEqual([ME]);
  });
});

describe("every confirmed membership end on the device ends the exceptions", () => {
  const noop = async () => undefined;
  const feed = { seq: 1, topic: `user/${ME}/feed` } as never;

  it("conversation.deleted for a group, including the exceptions held on its rooms", async () => {
    seedConversation(CONV);
    seedConversation("room-conv", { type: "CHANNEL" });
    seedMember(CONV, ME);
    seedException(CONV);
    seedException("room-conv");
    // The room as the handler finds it: in group_rooms, read in its transaction.
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('room-1', 'room-conv', ?, 'room', ?, ?)`,
      )
      .run(CONV, PEER, TS);
    const deps = {
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      blockRepo: { deleteForConversation: noop },
      roomRepo: { deleteLocal: noop },
      outboxRepo: { deleteByConversationId: noop },
      selfUserId: () => "me",
    } as never;

    await f.db.runInTransaction(tx =>
      applyConversationDeleted(deps)(
        { conversation_id: CONV, user_id: PEER, deleted_at: TS },
        tx,
        feed,
      ),
    );

    expect(exceptionHolders(CONV)).toEqual([]);
    expect(exceptionHolders("room-conv")).toEqual([]);
  });

  it("conversation.deleted as a member's leave, for a conversation not known here", async () => {
    // No conversation row on this device, so the handler takes the leave branch.
    seedMember(CONV, ME);
    seedException(CONV);
    const deps = {
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      blockRepo: { deleteForConversation: noop },
      roomRepo: { listForGroup: async () => [] },
      outboxRepo: { deleteByConversationId: noop },
      selfUserId: () => "me",
    } as never;

    await f.db.runInTransaction(tx =>
      applyConversationDeleted(deps)(
        { conversation_id: CONV, user_id: ME, deleted_at: TS },
        tx,
        feed,
      ),
    );

    expect(exceptionHolders(CONV)).toEqual([]);
  });

  it("conversation.owner-changed, for the owner who handed the group over", async () => {
    seedConversation(CONV);
    seedMember(CONV, ME, { ghost: 1 });
    seedMember(CONV, PEER);
    seedException(CONV, ME);
    const deps = {
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      selfUserId: () => "me",
    } as never;

    await f.db.runInTransaction(tx =>
      applyConversationOwnerChanged(deps)(
        {
          conversation_id: CONV,
          new_owner_user_id: PEER,
          old_owner_user_id: ME,
          server_timestamp: 1,
        },
        tx,
        feed,
      ),
    );

    expect(exceptionHolders(CONV)).toEqual([]);
    expect(participant(CONV, ME).ghost_trail_exempt).toBe(0);
  });

  // A group block's leave arrives as the blocker's own
  // participant.removed-self (applyParticipantRemoved, tested above), on the
  // membership axis. The block's event carries no membership, and ends nothing.
  it("group.blocked ends nothing: the leave rides its own event", async () => {
    seedConversation(CONV);
    seedMember(CONV, ME);
    seedException(CONV);

    await f.db.runInTransaction(tx =>
      applyGroupBlocked({
        blockRepo: new BlockRepository(f.db as never),
        selfUserId: () => ME,
      } as never)(
        {
          v: 3,
          user_id: ME,
          conversation_id: CONV,
          blocked_at: TS,
          server_seq: 3,
        },
        tx,
        feed,
      ),
    );

    expect(exceptionHolders(CONV)).toEqual([ME]);
    expect(participant(CONV, ME).left_at).toBeNull();
  });

  it("room.deleted, for exceptions still held on the room", async () => {
    seedConversation("room-conv", { type: "CHANNEL" });
    seedMember("room-conv", ME);
    seedException("room-conv");
    const deps = {
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      departureOwed: new GroupDepartureOwedRepository(f.db as never),
      roomRepo: { findById: async () => ({ conversation_id: "room-conv" }), deleteFromSync: noop },
      selfUserId: () => ME,
    } as never;

    await f.db.runInTransaction(tx =>
      applyRoomDeleted(deps)(
        {
          room_id: "room-1",
          parent_group_id: "group-1",
          conversation_id: "room-conv",
          server_timestamp: 1,
        },
        tx,
        feed,
      ),
    );

    expect(exceptionHolders("room-conv")).toEqual([]);
  });
});
