/**
 * A pending join request is admins-only data, on the device,
 * through the real apply handlers, the real snapshot apply and real SQLite with
 * the app's own migrations.
 *
 * The bug: a member promoted to admin saw a stale request the owner did not
 * have. The member's device had stored it from the group's topic (every member
 * syncs it), and the ban's decline that closed it reached only the admins of
 * that moment. Now:
 *  - the request's events ride the admins' topic; their handlers lay the row in
 *    by its conversation seq (`./applyHandlers/joinRequests.ts`);
 *  - a promotion this device applies follows that topic and asks for the group's
 *    open requests as the server holds them now (GROUP_JOIN_REQUESTS_WANTED →
 *    `reconcileGroupJoinRequests`), which replaces what the device holds;
 *  - a demotion, a removal, a snapshot that names no list for the group: no other
 *    person's open request stays; the device's own request always does;
 *  - a snapshot that states the group's open requests replaces the held ones, up
 *    to the conversation seq it read them at.
 *
 * RULE FOR THIS FILE: every assertion traces to the design above.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  GROUP_JOIN_REQUESTS_WANTED,
  GroupBanRepository,
} from "@/data/repositories/GroupBanRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { INCOMING_JOIN_REQUESTS_SQL } from "@/data/sql/incomingJoinRequests";
import {
  applyGroupBanLifted,
  applyGroupBanSet,
} from "@/infrastructure/sync/applyHandlers/groupBans";
import {
  applyParticipantRemoved,
  applyParticipantUpserted,
  type GroupsRoomsApplyDeps,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import {
  applyJoinRequestRow,
  JOIN_REQUEST_EVENTS,
  registerJoinRequestApplyHandlers,
} from "@/infrastructure/sync/applyHandlers/joinRequests";
import {
  applyBackfillPage,
  newHeldRows,
  type BackfillPage,
} from "@/infrastructure/sync/backfillSnapshot";
import { reconcileGroupJoinRequests } from "@/infrastructure/sync/reconcileGroupJoinRequests";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "user-me";
const OWNER = "user-owner";
const ASKER = "user-asker";
const LATE = "user-late";
const GROUP = "group-1";
const OTHER_GROUP = "group-2";
const T = "2026-11-06T10:00:00.000Z";
const ADMINS = `group/${GROUP}/admins`;

let f: LocalDbFixture;
let participantRepo: ConversationParticipantRepository;
let groupBanRepo: GroupBanRepository;
let wanted: string[];

beforeEach(async () => {
  f = await makeLocalDb();
  participantRepo = new ConversationParticipantRepository(f.db as never);
  groupBanRepo = new GroupBanRepository(f.db as never);
  for (const g of [GROUP, OTHER_GROUP]) {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public)
         VALUES (?, 'GROUP', ?, ?, ?, 1)`,
      )
      .run(g, OWNER, T, T);
    member(g, OWNER, "OWNER", 1);
  }
  wanted = [];
  f.emitter.on(GROUP_JOIN_REQUESTS_WANTED, p =>
    wanted.push((p as { conversationId: string }).conversationId),
  );
});
afterEach(async () => {
  await f.close();
});

function member(group: string, user: string, role: string, seq: number): void {
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
       VALUES (?, ?, ?, ?, 'ACCEPTED', ?, ?)`,
    )
    .run(`${group}:${user}`, group, user, role, T, seq);
}
/** An open request as a device held one before requests were admins-only (from the group's topic). */
function heldRequest(group: string, user: string, seq: number): void {
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, requested_by, server_seq)
       VALUES (?, ?, ?, 'MEMBER', 'PENDING', ?, ?, ?)`,
    )
    .run(`${group}:${user}`, group, user, T, user, seq);
}
const requestRow = (
  user: string,
  seq: number,
  over: Record<string, unknown> = {},
): Record<string, unknown> => ({
  participant_id: `${GROUP}:${user}`,
  conversation_id: GROUP,
  user_id: user,
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: T,
  left_at: null,
  invited_by: null,
  requested_by: user,
  server_seq: seq,
  ...over,
});
const inbox = (): string[] =>
  (f.raw.prepare(INCOMING_JOIN_REQUESTS_SQL).all(ME) as { requester_user_id: string }[])
    .map(r => r.requester_user_id)
    .sort();
const held = (group = GROUP): string[] =>
  (
    f.raw
      .prepare(
        `SELECT user_id FROM conversation_participants
          WHERE conversation_id = ? AND acceptance_status = 'PENDING' AND requested_by = user_id
            AND left_at IS NULL ORDER BY user_id`,
      )
      .all(group) as { user_id: string }[]
  ).map(r => r.user_id);

const roomsDeps = () =>
  ({
    participantRepo,
    selfUserId: () => ME,
    enqueueKeyReconcile: () => undefined,
    noteConversationAuthorized: () => undefined,
    noteMembershipEnded: () => undefined,
    departureOwed: { owe: async () => undefined },
  }) as unknown as GroupsRoomsApplyDeps;
const onGroupTopic = (seq: number, type = "participant.role-changed") =>
  ({ topic: `conversation/${GROUP}`, seq, type }) as never;
const onAdminsTopic = (seq: number, type: string) => ({ topic: ADMINS, seq, type }) as never;
const roleChanged = (role: string, seq: number) =>
  f.db.runInTransaction(tx =>
    applyParticipantUpserted(roomsDeps())(
      {
        participant_id: `${GROUP}:${ME}`,
        conversation_id: GROUP,
        user_id: ME,
        role,
        acceptance_status: "ACCEPTED",
        joined_at: T,
        left_at: null,
        server_seq: seq,
      },
      tx,
      onGroupTopic(seq),
    ),
  );
const requestEvent = (type: string, data: Record<string, unknown>, adminsSeq: number) =>
  f.db.runInTransaction(tx =>
    applyJoinRequestRow({ participantRepo }, type)(data, tx, onAdminsTopic(adminsSeq, type)),
  );
/** The server's participants snapshot, answering `rows` read at conversation seq `readAt`. */
const snapshotRpc = (rows: Record<string, unknown>[], readAt: number | null = 50) => ({
  invoke: jest.fn(async () => ({
    conversation_id: GROUP,
    participants: rows,
    created_by: OWNER,
    owner_seq: readAt,
  })) as never,
});
const reconcile = (rpc: { invoke: never }) =>
  reconcileGroupJoinRequests(
    { rpc: rpc as never, db: f.db as never, participantRepo, selfUserId: ME },
    GROUP,
  );

describe("the request events on the admins' topic", () => {
  it("are created, rejected and closed, each laid in as the row the server wrote", async () => {
    const registered: string[] = [];
    registerJoinRequestApplyHandlers(
      { registerHandler: (t: string) => registered.push(t) } as never,
      { participantRepo },
    );
    // MUTATION: a type unregistered — its events fail the topic's sync.
    expect(registered).toEqual([...JOIN_REQUEST_EVENTS]);
    expect(JOIN_REQUEST_EVENTS).toEqual([
      "join-request.created",
      "join-request.rejected",
      "join-request.closed",
    ]);

    member(GROUP, ME, "ADMIN", 2);
    await requestEvent("join-request.created", requestRow(ASKER, 5), 1);
    expect(inbox()).toEqual([ASKER]);
    // A replay of the open request after its close changes nothing (the conversation seq).
    await requestEvent(
      "join-request.closed",
      requestRow(ASKER, 6, { left_at: "2026-11-06T11:00:00.000Z" }),
      2,
    );
    await requestEvent("join-request.created", requestRow(ASKER, 5), 1);
    expect(inbox()).toEqual([]);
    await requestEvent("join-request.created", requestRow(LATE, 7), 3);
    await requestEvent(
      "join-request.rejected",
      requestRow(LATE, 8, { acceptance_status: "DECLINED", left_at: T }),
      4,
    );
    expect(inbox()).toEqual([]);
  });

  it("a malformed one is a server bug, thrown — never a request skipped", async () => {
    // MUTATION: the check dropped — a row without its seq lands unordered.
    await expect(
      requestEvent("join-request.created", requestRow(ASKER, 5, { server_seq: undefined }), 1),
    ).rejects.toThrow("join-request.created without its server_seq");
    await expect(
      requestEvent("join-request.closed", requestRow(ASKER, 5, { participant_id: "" }), 1),
    ).rejects.toThrow("join-request.closed without its participant_id");
  });
});

describe("member → ban → unban → promote", () => {
  it("ends with an empty inbox: the stale request a member held is gone", async () => {
    // A plain member, who stored ASKER's request from the group's topic before
    // The state of the device in the bug.
    member(GROUP, ME, "MEMBER", 2);
    heldRequest(GROUP, ASKER, 5);
    expect(inbox()).toEqual([]); // a member's inbox shows none: the role gates it

    // While a member, the ban and the unban ride the admins' topic, which this
    // device does not read. Then it is promoted.
    await roleChanged("ADMIN", 10);

    // MUTATION: no read asked for on a promotion — the stale row shows.
    expect(wanted).toEqual([GROUP]);
    // The admins' topic replays from 0: the request, its decline by the ban, the
    // ban and its lifting.
    await requestEvent("join-request.created", requestRow(ASKER, 5), 1);
    await f.db.runInTransaction(tx =>
      applyGroupBanSet({ groupBanRepo })(
        {
          conversation_id: GROUP,
          user_id: ASKER,
          banned_by: OWNER,
          banned_at: 1,
          server_seq: 2,
        },
        tx,
        onAdminsTopic(2, "group.ban_set"),
      ),
    );
    await requestEvent(
      "join-request.rejected",
      requestRow(ASKER, 6, { acceptance_status: "DECLINED", left_at: T }),
      3,
    );
    await f.db.runInTransaction(tx =>
      applyGroupBanLifted({ groupBanRepo })(
        { conversation_id: GROUP, user_id: ASKER, server_seq: 4 },
        tx,
        onAdminsTopic(4, "group.ban_lifted"),
      ),
    );
    // And the read the promotion asked for: the server holds no open request.
    await reconcile(snapshotRpc([requestRow(OWNER, 1, { acceptance_status: "ACCEPTED" })]));

    expect(inbox()).toEqual([]);
  });

  it("a request older than the admins' topic's week reaches the promoted admin through the read", async () => {
    member(GROUP, ME, "MEMBER", 2);
    await roleChanged("ADMIN", 10);
    // The replay holds nothing of it (pruned, or opened before requests were admins-only).
    const requesters = await reconcile(snapshotRpc([requestRow(ASKER, 5)]));
    // MUTATION: the read's open requests not written — the admin never sees it.
    expect(inbox()).toEqual([ASKER]);
    // The requesters it laid in are answered, so their profiles are asked for afresh.
    // MUTATION: `open` not returned — the new admin draws "User ?" for up to an hour.
    expect(requesters).toEqual([ASKER]);
  });

  it("the stale request alone, the read alone clears it", async () => {
    member(GROUP, ME, "MEMBER", 2);
    heldRequest(GROUP, ASKER, 5);
    await roleChanged("ADMIN", 10);
    // MUTATION: the read's unlisted held requests kept — the bug, as it was.
    await reconcile(snapshotRpc([]));
    expect(inbox()).toEqual([]);
  });
});

describe("the read a promotion asks for", () => {
  beforeEach(() => member(GROUP, ME, "ADMIN", 2));

  it("keeps a request opened after the read", async () => {
    heldRequest(GROUP, ASKER, 40); // closed by the time of the read
    heldRequest(GROUP, LATE, 60); // opened after the read stood (50)
    // Only the requests the read listed are answered (none here), never a held one.
    expect(await reconcile(snapshotRpc([], 50))).toEqual([]);
    // MUTATION: the bound dropped — a request newer than the read is deleted.
    expect(held()).toEqual([LATE]);
  });

  it("an answer without its participants or its seq is an error, and nothing changes", async () => {
    heldRequest(GROUP, ASKER, 5);
    await expect(
      reconcile({ invoke: jest.fn(async () => ({ owner_seq: 3 })) as never }),
    ).rejects.toThrow("without its participants");
    // MUTATION: an absent seq read as "no bound" — every held request goes.
    await expect(reconcile(snapshotRpc([], null))).rejects.toThrow("without the seq it read at");
    expect(held()).toEqual([ASKER]);
  });

  it("a promotion of a device that follows the topic already asks for nothing again", async () => {
    await roleChanged("ADMIN", 10); // the topic registered now
    wanted.length = 0;
    await roleChanged("ADMIN", 11);
    expect(wanted).toEqual([]);
  });
});

describe("a demotion or a removal", () => {
  beforeEach(() => member(GROUP, ME, "ADMIN", 2));

  it("deletes the other people's open requests this device holds", async () => {
    await roleChanged("ADMIN", 3); // follows the admins' topic
    heldRequest(GROUP, ASKER, 5);
    expect(inbox()).toEqual([ASKER]);

    await roleChanged("MEMBER", 9);

    // MUTATION: endAdminTopic without the requests — a later promotion shows them stale.
    expect(held()).toEqual([]);
  });

  it("a removal from the group takes them too", async () => {
    heldRequest(GROUP, ASKER, 5);
    await f.db.runInTransaction(tx =>
      applyParticipantRemoved(roomsDeps())(
        { conversation_id: GROUP, user_id: ME, left_at: T, server_seq: 12 },
        tx,
        onGroupTopic(12, "participant.removed-self"),
      ),
    );
    expect(held()).toEqual([]);
  });
});

describe("the snapshot's request lists", () => {
  const ASKED_LATER = "2999-01-01T00:00:00.000Z";
  const infra = () =>
    ({
      db: f.db,
      conversationRepo: new ConversationRepository(f.db as never),
      syncStateRepo: new SyncStateRepository(f.db as never),
      groupBanRepo,
      participantRepo,
      syncEngine: { subscribeTopic: () => undefined },
      emitter: { emit: () => undefined, emitImmediate: () => undefined },
    }) as never;
  const page = (over: Partial<BackfillPage>) =>
    ({
      conversations: [
        { conversation_id: GROUP, conversation_type: "GROUP" },
        { conversation_id: OTHER_GROUP, conversation_type: "GROUP" },
      ],
      topic_tips: { [`conversation/${GROUP}`]: 50, [`conversation/${OTHER_GROUP}`]: 50 },
      cursor: null,
      ...over,
    }) as never;
  const apply = (p: never) => applyBackfillPage(p, infra(), ME, ASKED_LATER, newHeldRows());

  beforeEach(() => {
    member(GROUP, ME, "ADMIN", 2);
    member(OTHER_GROUP, ME, "MEMBER", 2);
  });

  it("replace an administered group's held requests up to the tip, and leave a newer one", async () => {
    heldRequest(GROUP, "stale", 7);
    heldRequest(GROUP, LATE, 60); // after the tip the page read (50)

    await apply(
      page({
        group_bans: [],
        group_ban_lists: [GROUP],
        group_join_requests: [requestRow(ASKER, 20)],
        join_request_lists: [GROUP],
      }),
    );

    // MUTATION: the listed request not written; the stale one kept; the newer one dropped.
    expect(held()).toEqual([LATE, ASKER].sort());
  });

  it("hold no other person's request in a group the page names no list for — the own request stays", async () => {
    heldRequest(OTHER_GROUP, ASKER, 5);
    // The device's own request in a third group it only asked to join.
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public)
         VALUES ('group-3', 'GROUP', ?, ?, ?, 1)`,
      )
      .run(OWNER, T, T);
    heldRequest("group-3", ME, 4);
    heldRequest("group-3", ASKER, 4);

    await apply(
      page({
        conversations: [
          { conversation_id: GROUP, conversation_type: "GROUP" },
          { conversation_id: OTHER_GROUP, conversation_type: "GROUP" },
          { conversation_id: "group-3", conversation_type: "GROUP" },
        ],
        participants: [
          {
            participant_id: `group-3:${ME}`,
            conversation_id: "group-3",
            user_id: ME,
            role: "MEMBER",
            acceptance_status: "PENDING",
            joined_at: T,
            requested_by: ME,
            server_seq: 4,
            ghost_trail_exempt: 0,
          },
        ],
        group_bans: [],
        group_ban_lists: [GROUP],
        group_join_requests: [],
        join_request_lists: [GROUP],
      }),
    );

    // MUTATION: only the listed groups applied — a member's device keeps the stale request.
    expect(held(OTHER_GROUP)).toEqual([]);
    // MUTATION: the own request taken with the others'.
    expect(held("group-3")).toEqual([ME]);
  });

  it("the request lists alone decide, whatever the ban lists say", async () => {
    heldRequest(OTHER_GROUP, ASKER, 5);
    // MUTATION: the requests' own "no list" branch dropped — only a ban list
    // present beside it (endAdminTopic) would clean the member's group.
    await apply(page({ group_join_requests: [], join_request_lists: [GROUP] }));
    expect(held(OTHER_GROUP)).toEqual([]);
  });

  it("a list without its requests is no statement: nothing changes", async () => {
    heldRequest(GROUP, ASKER, 5);
    heldRequest(OTHER_GROUP, ASKER, 5);
    // MUTATION: the list read without the requests — an empty list, every request closed.
    await apply(page({ join_request_lists: [GROUP] }));
    expect(held()).toEqual([ASKER]);
    expect(held(OTHER_GROUP)).toEqual([ASKER]);
  });

  it("a page that carries no list changes nothing: not read is not nobody asking", async () => {
    heldRequest(GROUP, ASKER, 5);
    heldRequest(OTHER_GROUP, ASKER, 5);
    await apply(page({}));
    // MUTATION: an absent list read as an empty one — a failed read closes every request.
    expect(held()).toEqual([ASKER]);
    expect(held(OTHER_GROUP)).toEqual([ASKER]);
  });

  it("a served request that is not an open request of its requester is a server bug, thrown", async () => {
    await expect(
      apply(
        page({
          group_bans: [],
          group_ban_lists: [GROUP],
          group_join_requests: [requestRow(ASKER, 20, { acceptance_status: "ACCEPTED" })],
          join_request_lists: [GROUP],
        }),
      ),
    ).rejects.toThrow("is not an open request");
  });
});
