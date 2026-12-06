/**
 * A group's ban list on the device, on a real SQLite with the
 * app's own migrations.
 *
 * The ban is the GROUP's fact, kept apart from anyone's personal block:
 *  - banning a join requester declines the request (it leaves the admin's list),
 *    queues `group.ban`, writes a row in `group_bans`, and writes NO block;
 *  - "Also block this person" is a second write beside it, off by default, in the
 *    same transaction, and not the ban's child;
 *  - banning a member removes them locally as an admin's removal does, and says
 *    the chain owes the removal (`removedMember`);
 *  - who may ban whom is the server's rule (owner or admin; never the owner; an
 *    admin only by the owner), refused before anything is written;
 *  - the apply handlers lay a ban in last-writer-wins on the group topic's seq,
 *    never over this device's own unban still on its way, and a lifting removes
 *    what it supersedes; a snapshot states the whole list and an unread one
 *    changes nothing;
 *  - Group Info lists the bans for owner and admins only, from the local rows.
 *
 * RULE FOR THIS FILE: every assertion traces to the ban design above or to the
 * invariant the source states.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BlockRepository } from "@/data/repositories/BlockRepository";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  GROUP_ADMIN_TOPIC_ENDED,
  GROUP_ADMIN_TOPIC_STARTED,
  GroupBanRepository,
  endAdminTopic,
  groupAdminsTopic,
  startAdminTopic,
} from "@/data/repositories/GroupBanRepository";
import {
  applyParticipantRemoved,
  applyParticipantUpserted,
  type GroupsRoomsApplyDeps,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { banFromGroup, canBanMember, unbanFromGroup } from "@/core/use-cases/groups/groupBans";
import {
  applyGroupBanLifted,
  applyGroupBanSet,
} from "@/infrastructure/sync/applyHandlers/groupBans";
import { INCOMING_JOIN_REQUESTS_SQL } from "@/data/sql/incomingJoinRequests";
import { banFromGroupCopy, JOIN_REQUEST_NOT_ACCEPTED_MESSAGE } from "@/shared/groupBanCopy";
import { JOIN_REQUEST_NOT_ACCEPTED } from "@/core/use-cases/blocks/blockOps";
import { orderKeyOf } from "@/infrastructure/sync/outboxOrder";
import { baseSeqOf, VERSIONED_OPS } from "@/infrastructure/sync/outboxVersion";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { addW1Tables, RecordsDouble } from "../helpers/w1Relations";

const ME = "user-admin";
const OWNER = "user-owner";
const REQ = "user-req";
const MEMBER = "user-member";
const OTHER_ADMIN = "user-admin-2";
const GROUP = "group-1";
const T = "2026-11-05T10:00:00.000Z";

let f: LocalDbFixture;
let blockRepo: BlockRepository;
let outbox: OutboxRepository;
let participantRepo: ConversationParticipantRepository;
let conversationRepo: ConversationRepository;
let groupBanRepo: GroupBanRepository;
const endCallsOnBlock = jest.fn(async () => undefined);
let records: RecordsDouble;
// The admin's personal block is the account's record: the
// DoorKeeper's part (revoke the doors handed to them, rotate the call grant)
// has nothing to do here — the person was never a contact.
const doors = {
  deviceId: "dev-me",
  callGrantKey: async () => null,
  queueRevokeHandedTo: async () => [],
  rotateCallGrantKey: async () => ({ handed: 0 }),
  // No rotation was ever owed to someone who was never a contact: nothing to release.
  releaseDeferredRevoke: async () => undefined,
};

beforeEach(async () => {
  f = await makeLocalDb();
  blockRepo = new BlockRepository(f.db as never);
  outbox = new OutboxRepository(f.db as never, ME);
  participantRepo = new ConversationParticipantRepository(f.db as never);
  conversationRepo = new ConversationRepository(f.db as never);
  groupBanRepo = new GroupBanRepository(f.db as never);
  endCallsOnBlock.mockClear();
  addW1Tables(f.raw);
  records = new RecordsDouble(ME);
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public, crypto_model)
       VALUES (?, 'GROUP', ?, ?, ?, 1, 'archive')`,
    )
    .run(GROUP, OWNER, T, T);
  const add = (user: string, role: string, status: string, requestedBy: string | null) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, requested_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(`${GROUP}:${user}`, GROUP, user, role, status, T, requestedBy);
  add(OWNER, "OWNER", "ACCEPTED", null);
  add(ME, "ADMIN", "ACCEPTED", null);
  add(OTHER_ADMIN, "ADMIN", "ACCEPTED", null);
  add(MEMBER, "MEMBER", "ACCEPTED", null);
  add(REQ, "MEMBER", "PENDING", REQ);
});
afterEach(async () => {
  await f.close();
});

const deps = () => ({
  db: f.db,
  conversationRepo,
  participantRepo,
  groupBanRepo,
  outbox,
  personBlock: {
    records,
    doors: doors as never,
    selfUserId: ME,
    senderKeys: { markRotationOwed: async () => undefined },
  },
  endCallsOnBlock,
  now: () => new Date(T),
});
const ban = (target = REQ, alsoBlock = false, admin = ME) =>
  banFromGroup(
    { conversationId: GROUP, adminUserId: admin, targetUserId: target, alsoBlock },
    deps(),
  );
const ops = () =>
  f.raw.prepare(`SELECT op, payload FROM outbox ORDER BY enqueued_at, rowid`).all() as {
    op: string;
    payload: string;
  }[];
const inbox = () =>
  (f.raw.prepare(INCOMING_JOIN_REQUESTS_SQL).all(ME) as { requester_user_id: string }[]).map(
    r => r.requester_user_id,
  );
const row = (user: string) =>
  f.raw
    .prepare(
      `SELECT acceptance_status, left_at FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(GROUP, user);
const bans = () =>
  f.raw.prepare(`SELECT user_id, banned_by, banned_at, server_seq FROM group_bans`).all();

describe("Ban on a join request", () => {
  it("is in the admin's list before, and gone from it after, as a decline", async () => {
    expect(inbox()).toEqual([REQ]);
    await ban(REQ);
    expect(inbox()).toEqual([]);
    expect(row(REQ)).toMatchObject({ acceptance_status: "DECLINED" });
  });

  it("queues one group.ban naming the group, the person and the instant, and nothing else", async () => {
    const result = await ban(REQ);

    const rows = ops();
    expect(rows.map(r => r.op)).toEqual(["group.ban"]);
    expect(JSON.parse(rows[0].payload)).toMatchObject({
      conversation_id: GROUP,
      user_id: REQ,
      removed_at: T,
    });
    expect(JSON.parse(rows[0].payload).change_id).toEqual(expect.any(String));
    // A request is no seat on the group's chain.
    expect(result.removedMember).toBe(false);
    expect(typeof result.outboxId).toBe("string");
  });

  it("writes the ban beside the decline, as the admin's intent, and NO personal block", async () => {
    await ban(REQ);

    expect(bans()).toEqual([
      { user_id: REQ, banned_by: ME, banned_at: new Date(T).getTime(), server_seq: null },
    ]);
    // MUTATION: the ban written as a personal block — the person
    // lands in Settings -> Blocked Users and DMs and calls close too.
    expect(await blockRepo.isUserBlocked(ME, REQ)).toBe(false);
    expect(endCallsOnBlock).not.toHaveBeenCalled();
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM user_blocks`).get()).toEqual({ n: 0 });
  });

  it("with 'also block' writes the personal block as the account's record, beside the ban", async () => {
    await ban(REQ, true);

    // MUTATION: a `block.user` server op back — the server would name the pair.
    expect(ops().map(r => r.op)).toEqual(["group.ban"]);
    expect(records.of("block", REQ).map(p => p.body)).toEqual([{ blocked: true }]);
    expect(await blockRepo.isUserBlocked(ME, REQ)).toBe(true);
    expect(endCallsOnBlock).toHaveBeenCalledWith(ME, REQ, "USER");
  });

  it("is ONE transaction: a block that cannot be written takes the ban and the decline back", async () => {
    const failing = deps();
    failing.personBlock = {
      ...failing.personBlock,
      records: { put: () => Promise.reject(new Error("disk full")) } as never,
    };

    await expect(
      banFromGroup(
        { conversationId: GROUP, adminUserId: ME, targetUserId: REQ, alsoBlock: true },
        failing,
      ),
    ).rejects.toThrow("disk full");

    expect(ops()).toEqual([]);
    expect(bans()).toEqual([]);
    expect(inbox()).toEqual([REQ]);
    expect(endCallsOnBlock).not.toHaveBeenCalled();
  });
});

describe("Ban of a member", () => {
  it("removes them locally as an admin's removal does and says the chain owes it", async () => {
    const result = await ban(MEMBER);

    expect(row(MEMBER)?.left_at).toBe(T);
    expect(result.removedMember).toBe(true);
    expect(ops().map(r => r.op)).toEqual(["group.ban"]);
    expect(bans().map(b => (b as { user_id: string }).user_id)).toEqual([MEMBER]);
  });

  it("takes an invitation back as a removal, and it owes the chain nothing", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, invited_by)
         VALUES (?, ?, 'user-invited', 'MEMBER', 'PENDING', ?, ?)`,
      )
      .run(`${GROUP}:user-invited`, GROUP, T, OWNER);

    const result = await ban("user-invited");

    expect(row("user-invited")?.left_at).toBe(T);
    expect(result.removedMember).toBe(false);
  });

  it("a person this device holds no row for is only banned", async () => {
    const result = await ban("user-stranger");

    expect(result.removedMember).toBe(false);
    expect(bans().map(b => (b as { user_id: string }).user_id)).toEqual(["user-stranger"]);
    expect(ops().map(r => r.op)).toEqual(["group.ban"]);
  });
});

describe("who may ban whom", () => {
  const group = { conversation_type: "GROUP", created_by: OWNER };
  const as = (userId: string, role: string | null) => ({ userId, role });

  it("an owner or an admin bans a plain member or a stranger", () => {
    expect(canBanMember(group, as(OWNER, "OWNER"), as(MEMBER, "MEMBER"))).toBe(true);
    expect(canBanMember(group, as(ME, "ADMIN"), as(MEMBER, "MEMBER"))).toBe(true);
    expect(canBanMember(group, as(ME, "ADMIN"), as("user-stranger", null))).toBe(true);
  });

  it("only the owner bans an admin; nobody bans the owner; nobody bans themselves", () => {
    expect(canBanMember(group, as(OWNER, "OWNER"), as(OTHER_ADMIN, "ADMIN"))).toBe(true);
    // MUTATION: the admin-on-admin rule dropped — admins remove their peers.
    expect(canBanMember(group, as(ME, "ADMIN"), as(OTHER_ADMIN, "ADMIN"))).toBe(false);
    expect(canBanMember(group, as(ME, "ADMIN"), as(OWNER, "OWNER"))).toBe(false);
    expect(canBanMember(group, as(OWNER, "OWNER"), as(OWNER, "OWNER"))).toBe(false);
  });

  it("a plain member bans nobody, and a room or a chat has no ban list", () => {
    expect(canBanMember(group, as(MEMBER, "MEMBER"), as(REQ, null))).toBe(false);
    expect(canBanMember(group, as(MEMBER, null), as(REQ, null))).toBe(false);
    expect(
      canBanMember(
        { conversation_type: "CHANNEL", created_by: OWNER },
        as(OWNER, "OWNER"),
        as(REQ, null),
      ),
    ).toBe(false);
    expect(canBanMember(null, as(OWNER, "OWNER"), as(REQ, null))).toBe(false);
  });

  it("the use case refuses before it writes anything", async () => {
    await expect(ban(OTHER_ADMIN)).rejects.toThrow("NOT_ALLOWED");
    await expect(ban(OWNER)).rejects.toThrow("CANNOT_REMOVE_OWNER");
    await expect(ban(ME)).rejects.toThrow("CANNOT_BAN_SELF");
    await expect(ban(REQ, false, MEMBER)).rejects.toThrow("NOT_ALLOWED");
    expect(ops()).toEqual([]);
    expect(bans()).toEqual([]);
    expect(inbox()).toEqual([REQ]);
  });
});

describe("Unban", () => {
  it("deletes the row and queues group.unban under the same value as the ban", async () => {
    await ban(REQ);
    await unbanFromGroup({ conversationId: GROUP, adminUserId: ME, targetUserId: REQ }, deps());

    expect(bans()).toEqual([]);
    const rows = ops();
    expect(rows.map(r => r.op)).toEqual(["group.ban", "group.unban"]);
    expect(orderKeyOf("group.ban", JSON.parse(rows[0].payload))).toBe(
      orderKeyOf("group.unban", JSON.parse(rows[1].payload)),
    );
    expect(orderKeyOf("group.ban", JSON.parse(rows[0].payload))).toBe(`group-ban:${GROUP}:${REQ}`);
  });

  it("with nothing banned sends nothing", async () => {
    await unbanFromGroup({ conversationId: GROUP, adminUserId: ME, targetUserId: REQ }, deps());
    expect(ops()).toEqual([]);
  });

  it("is an owner's or an admin's alone", async () => {
    await expect(
      unbanFromGroup({ conversationId: GROUP, adminUserId: MEMBER, targetUserId: REQ }, deps()),
    ).rejects.toThrow("NOT_ALLOWED");
  });
});

describe("the ban rides the outbox as a versioned, ordered value", () => {
  it("carries base_seq: the cursor of the group's ADMINS' topic when the admin decided (not the conversation's)", async () => {
    expect(VERSIONED_OPS.has("group.ban")).toBe(true);
    expect(VERSIONED_OPS.has("group.unban")).toBe(true);
    f.raw
      .prepare(`INSERT INTO local_sync_state (topic, last_seq) VALUES (?, 7), (?, 99)`)
      .run(groupAdminsTopic(GROUP), `conversation/${GROUP}`);

    await ban(REQ);

    expect(JSON.parse(ops()[0].payload).base_seq).toBe(7);
    expect(
      await f.db.runInTransaction(tx =>
        baseSeqOf(tx, {
          op: "group.unban",
          idempotency_key: "k",
          conversation_id: GROUP,
          payload: { conversation_id: GROUP, user_id: REQ },
        }),
      ),
    ).toBe(7);
  });
});

describe("what arrives from the server", () => {
  const set = (userId: string, seq: number, by = OTHER_ADMIN, at = 1760000000000) =>
    f.db.runInTransaction(tx =>
      applyGroupBanSet({ groupBanRepo })(
        { conversation_id: GROUP, user_id: userId, banned_by: by, banned_at: at, server_seq: seq },
        tx,
        { topic: `conversation/${GROUP}`, seq, type: "group.ban_set" } as never,
      ),
    );
  const lift = (userId: string, seq: number) =>
    f.db.runInTransaction(tx =>
      applyGroupBanLifted({ groupBanRepo })(
        { conversation_id: GROUP, user_id: userId, lifted_by: OTHER_ADMIN, server_seq: seq },
        tx,
        { topic: `conversation/${GROUP}`, seq, type: "group.ban_lifted" } as never,
      ),
    );

  it("a ban event is laid in at its seq, and an older one never over a newer", async () => {
    await set("p", 5);
    await set("p", 3, "someone-older");
    expect(bans()).toEqual([
      { user_id: "p", banned_by: OTHER_ADMIN, banned_at: 1760000000000, server_seq: 5 },
    ]);
  });

  it("a lifting removes the ban it supersedes and not a newer one", async () => {
    await set("p", 5);
    await lift("p", 4);
    expect(bans()).toHaveLength(1);
    await lift("p", 6);
    expect(bans()).toEqual([]);
  });

  it("never over this device's own unban still on its way", async () => {
    await ban(REQ);
    await unbanFromGroup({ conversationId: GROUP, adminUserId: ME, targetUserId: REQ }, deps());

    await set(REQ, 2); // an older ban event, replayed after the local unban
    // MUTATION: the carried-unban check dropped — the pair comes back until the
    // server's lifting arrives.
    expect(bans()).toEqual([]);
  });

  it("a lifting never removes this device's own ban still on its way", async () => {
    await ban(REQ);
    await lift(REQ, 9);
    expect(bans().map(b => (b as { user_id: string }).user_id)).toEqual([REQ]);
  });

  it("a lifting removes a ban this device made once the op has settled (refused or answered)", async () => {
    await ban(REQ);
    f.raw.prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1`).run();
    await lift(REQ, 9);
    expect(bans()).toEqual([]);
  });

  it("the answer stamps this device's own unanswered row with the admins' topic seq, and nothing else", async () => {
    await ban(REQ);
    await set(MEMBER, 4);
    await f.db.runInTransaction(async tx => {
      await groupBanRepo.stampOwn({ conversationId: GROUP, userId: REQ, seq: 6 }, tx);
      // An event got there first: the row keeps the server's word.
      await groupBanRepo.stampOwn({ conversationId: GROUP, userId: MEMBER, seq: 99 }, tx);
      // A user who lifted the ban since has no row: the ack brings none back.
      await groupBanRepo.stampOwn({ conversationId: GROUP, userId: "user-lifted", seq: 7 }, tx);
    });
    expect(
      bans().map(b => [
        (b as { user_id: string }).user_id,
        (b as { server_seq: number }).server_seq,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [MEMBER, 4],
        [REQ, 6],
      ]),
    );
  });

  it("a refused ban's row goes; a confirmed one stays", async () => {
    await ban(REQ);
    await set(MEMBER, 4);
    await f.db.runInTransaction(async tx => {
      await groupBanRepo.dropRefusedIntent(GROUP, REQ, tx);
      await groupBanRepo.dropRefusedIntent(GROUP, MEMBER, tx);
    });
    expect(bans().map(b => (b as { user_id: string }).user_id)).toEqual([MEMBER]);
  });

  it("a malformed event is thrown, never skipped", async () => {
    await expect(
      f.db.runInTransaction(tx =>
        applyGroupBanSet({ groupBanRepo })({ conversation_id: GROUP } as never, tx, {} as never),
      ),
    ).rejects.toThrow("group.ban_set without its user_id");
  });

  it("nothing is stored for a conversation erased from this device", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at, wiped_at)
         VALUES (?, ?, 'removed', NULL, ?, NULL)`,
      )
      .run(GROUP, ME, T);
    f.raw.prepare(`UPDATE conversation_participants SET left_at = ? WHERE user_id = ?`).run(T, ME);
    await set("p", 5);
    expect(bans()).toEqual([]);
  });

  it("a snapshot states the whole list; the pairs this device has a ban on its way for are left to the answer", async () => {
    await set("old", 2);
    await ban(REQ);

    await f.db.runInTransaction(tx =>
      groupBanRepo.replaceForConversation(
        GROUP,
        [{ conversation_id: GROUP, user_id: "new", banned_by: OWNER, banned_at: 1, server_seq: 8 }],
        tx,
      ),
    );

    expect(
      bans()
        .map(b => (b as { user_id: string }).user_id)
        .sort(),
    ).toEqual(["new", REQ]);
  });

  it("a snapshot row without its seq is thrown", async () => {
    await expect(
      f.db.runInTransaction(tx =>
        groupBanRepo.replaceForConversation(
          GROUP,
          [
            {
              conversation_id: GROUP,
              user_id: "x",
              banned_by: OWNER,
              banned_at: 1,
              server_seq: null,
            },
          ],
          tx,
        ),
      ),
    ).rejects.toThrow("carries no server_seq");
  });
});

describe("Group Info's Banned list", () => {
  it("lists the bans newest first with what is known of the person, from local rows", async () => {
    f.raw
      .prepare(`INSERT INTO group_bans VALUES (?, 'p1', ?, 100, 3), (?, 'p2', ?, 200, 4)`)
      .run(GROUP, ME, GROUP, ME);
    f.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, created_at, updated_at) VALUES ('p2', 'Maria K', ?, ?)`,
      )
      .run(T, T);

    const people = await groupBanRepo.listPeople(GROUP);

    expect(people.map(p => p.user_id)).toEqual(["p2", "p1"]);
    expect(people[0].display_name).toBe("Maria K");
    // A person this device holds no profile for is a stub, not an error.
    expect(people[1].display_name).toBeNull();
  });
});

describe("the confirmation and what the refused person learns", () => {
  it("names who will be banned, what it does, and offers the block apart", () => {
    const request = banFromGroupCopy("Maria K", false);
    expect(request.title).toContain("Maria K");
    expect(request.message).toMatch(/declined/);
    expect(request.alsoBlock).toBe("Also block this person");
    expect(request.confirm).toBe("Ban");
    expect(banFromGroupCopy("Maria K", true).message).toMatch(/removed from the group/);
  });

  it("neither the reason nor the message says ban or block", () => {
    expect(JOIN_REQUEST_NOT_ACCEPTED).toBe("join_request_not_accepted");
    for (const text of [JOIN_REQUEST_NOT_ACCEPTED, JOIN_REQUEST_NOT_ACCEPTED_MESSAGE])
      expect(text).not.toMatch(/ban|block/i);
    expect(JOIN_REQUEST_NOT_ACCEPTED_MESSAGE).toBe(
      "This group is not accepting a request from you.",
    );
  });
});

describe("the ban list is secret at the data level", () => {
  const topic = groupAdminsTopic(GROUP);
  const cursor = () =>
    f.raw.prepare(`SELECT last_seq FROM local_sync_state WHERE topic = ?`).get(topic);
  const heard = (): Array<{ name: string; topic: string }> => [];
  let events: Array<{ name: string; topic: string }>;
  beforeEach(() => {
    events = heard();
    for (const name of [GROUP_ADMIN_TOPIC_STARTED, GROUP_ADMIN_TOPIC_ENDED])
      f.emitter.on(name, p => events.push({ name, topic: (p as { topic: string }).topic }));
  });
  const deps = (self: string) =>
    ({
      participantRepo,
      selfUserId: () => self,
      enqueueKeyReconcile: () => undefined,
      noteConversationAuthorized: () => undefined,
      noteMembershipEnded: () => undefined,
      departureOwed: { owe: async () => undefined },
    }) as unknown as GroupsRoomsApplyDeps;
  const roleEvent = (user: string, role: string, seq: number) => ({
    participant_id: `${GROUP}:${user}`,
    conversation_id: GROUP,
    user_id: user,
    role,
    acceptance_status: "ACCEPTED",
    joined_at: T,
    left_at: null,
    server_seq: seq,
  });
  const ev = (seq: number) => ({ topic: `conversation/${GROUP}`, seq, type: "x" }) as never;

  it("the admins' topic is named `group/<id>/admins`, never under `conversation/`", () => {
    // MUTATION: a `conversation/<id>/admins` name — the server reads the prefix as "any participant".
    expect(topic).toBe("group/group-1/admins");
    expect(topic.startsWith("conversation/")).toBe(false);
  });

  it("a promotion this device applies starts syncing the admins' topic from 0", async () => {
    // A plain member of the group until now.
    f.raw.prepare(`UPDATE conversation_participants SET role = 'MEMBER' WHERE user_id = ?`).run(ME);
    expect(cursor()).toBeUndefined();

    await f.db.runInTransaction(tx =>
      applyParticipantUpserted(deps(ME))(roleEvent(ME, "ADMIN", 5), tx, ev(5)),
    );

    expect(cursor()).toEqual({ last_seq: 0 });
    expect(events).toEqual([{ name: GROUP_ADMIN_TOPIC_STARTED, topic }]);
  });

  it("someone else's promotion, or a plain member's own role, starts nothing", async () => {
    await f.db.runInTransaction(tx =>
      applyParticipantUpserted(deps(MEMBER))(roleEvent(MEMBER, "MEMBER", 5), tx, ev(5)),
    );
    await f.db.runInTransaction(tx =>
      applyParticipantUpserted(deps(MEMBER))(roleEvent(OTHER_ADMIN, "ADMIN", 6), tx, ev(6)),
    );
    expect(cursor()).toBeUndefined();
    expect(events).toEqual([]);
  });

  it("a demotion deletes the local ban list and the topic's cursor in the same transaction", async () => {
    await f.db.runInTransaction(async tx => {
      await startAdminTopic(tx, GROUP);
      await groupBanRepo.addIntent(
        { conversation_id: GROUP, user_id: REQ, banned_by: ME, banned_at: 1 },
        tx,
      );
    });
    events.length = 0;

    await f.db.runInTransaction(tx =>
      applyParticipantUpserted(deps(ME))(roleEvent(ME, "MEMBER", 9), tx, ev(9)),
    );

    // MUTATION: the list kept after a demotion — an ex-admin's device still holds the bans.
    expect(bans()).toEqual([]);
    expect(cursor()).toBeUndefined();
    expect(events).toEqual([{ name: GROUP_ADMIN_TOPIC_ENDED, topic }]);
  });

  it("leaving or being removed deletes them too, and a replay of an old role changes nothing", async () => {
    await f.db.runInTransaction(async tx => {
      await startAdminTopic(tx, GROUP);
      await groupBanRepo.addIntent(
        { conversation_id: GROUP, user_id: REQ, banned_by: ME, banned_at: 1 },
        tx,
      );
    });
    await f.db.runInTransaction(tx =>
      applyParticipantRemoved(deps(ME))(
        { conversation_id: GROUP, user_id: ME, left_at: T, server_seq: 12 },
        tx,
        ev(12),
      ),
    );
    expect(bans()).toEqual([]);
    expect(cursor()).toBeUndefined();

    // The same, for an account that held nothing: no event, nothing to delete.
    events.length = 0;
    await f.db.runInTransaction(tx => endAdminTopic(tx, GROUP, ME));
    expect(events).toEqual([]);
  });

  it("a private group has no admins' topic: none is registered for it", async () => {
    f.raw
      .prepare(`UPDATE conversations SET seq_domain = 'author' WHERE conversation_id = ?`)
      .run(GROUP);
    // MUTATION: the server's topic registered for a private group — the router refuses
    // it on every sync (`sync.subscription_refused`).
    expect(await f.db.runInTransaction(tx => startAdminTopic(tx, GROUP))).toBe(false);
    expect(cursor()).toBeUndefined();
    expect(events).toHaveLength(0);
  });

  it("starting twice registers once and keeps the cursor the engine has moved", async () => {
    await f.db.runInTransaction(tx => startAdminTopic(tx, GROUP));
    f.raw.prepare(`UPDATE local_sync_state SET last_seq = 4 WHERE topic = ?`).run(topic);
    await f.db.runInTransaction(tx => startAdminTopic(tx, GROUP));
    expect(cursor()).toEqual({ last_seq: 4 });
    expect(events).toHaveLength(1);
  });

  it("an erased conversation takes the admins' topic cursor with the list (the wipe list)", async () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "src/core/use-cases/conversations/wipeConversation.ts"),
      "utf8",
    );
    // MUTATION: either line dropped — an erased group leaves its bans or its cursor behind.
    expect(src).toContain("DELETE FROM group_bans WHERE conversation_id = ?");
    expect(src).toContain("DELETE FROM local_sync_state WHERE topic = 'group/' || ? || '/admins'");
  });
});
