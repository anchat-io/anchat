/**
 * A departure ends the role with the membership.
 *
 * participant-remove sets the row's role to MEMBER in the statement that sets
 * `left_at` (the OWNER's role excepted), and participant-add starts a
 * re-invitation as a MEMBER. The local row follows the server's: a leave or
 * removal it applies reads MEMBER, and the re-invitation's `participants.added`
 * carries the role the server wrote and replaces whatever the old row held.
 *
 * RULE FOR THIS FILE: every assertion traces to that — the local
 * `conversation_participants` row says what the server's says, under the same
 * seq axis (a stale replay changes nothing).
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "owner" }) },
}));

import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { GroupDepartureOwedRepository } from "@/data/repositories/GroupDepartureOwedRepository";
import { INCOMING_JOIN_REQUESTS_SQL } from "@/data/sql/incomingJoinRequests";
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { reconcileConversationParticipants } from "@/infrastructure/sync/reconcileConversations";
import { acceptanceStatusOf } from "@/data/sql/acceptedMember";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import {
  addGroupMembers,
  changeMemberRole,
  createGroupRoom,
  deleteGroupRoom,
  removeMember,
  transferGroupOwnership,
  updateGroupRoom,
} from "@/core/use-cases/groups";
import {
  applyParticipantRemoved,
  applyParticipantsAdded,
  toParticipantRow,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { applyConversationOwnerChanged } from "@/infrastructure/sync/applyHandlers/conversations";
import { installGroupFlows } from "@/core/use-cases/groups/groupFlowsRuntime";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { CONV as PRIVATE_CONV, world } from "../helpers/groupFixtures";
import { heldAs } from "../helpers/privateGroupRuntime";
import { makeTestDb } from "../helpers/sqlite";

const CONV = "conv-1";
const TS = "2026-10-28T10:00:00.000Z";

let f: LocalDbFixture;

beforeEach(async () => {
  f = await makeLocalDb();
  f.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
       VALUES (?, 'GROUP', 'ACTIVE', 'owner', 't', 't', 'archive')`,
    )
    .run(CONV);
});
afterEach(async () => {
  await f.close();
});

const seed = (user: string, role: string, seq: number, leftAt: string | null = null) =>
  f.raw
    .prepare(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, server_seq)
       VALUES (?, ?, ?, ?, 't', ?, 'ACCEPTED', ?)`,
    )
    .run(`${CONV}:${user}`, CONV, user, role, leftAt, seq);

const row = (user: string) =>
  f.raw
    .prepare(
      `SELECT role, left_at, acceptance_status, server_seq FROM conversation_participants
       WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CONV, user) as {
    role: string;
    left_at: string | null;
    acceptance_status: string;
    server_seq: number | null;
  };

const participants = () => new ConversationParticipantRepository(f.db as never);

/** A departure as the server delivers it (participant.removed / .removed-self). */
const removal = (user: string, seq: number) =>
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

/** The re-invitation as participant-add announces it: the row as the commit wrote it. */
const reinvitation = (user: string, role: string, seq: number) =>
  f.db.runInTransaction(tx =>
    applyParticipantsAdded({
      participantRepo: participants(),
      userRepo: { upsertFromSync: async () => undefined },
      enqueueKeyReconcile: () => undefined,
    } as never)(
      {
        conversation_id: CONV,
        participants: [
          {
            participant_id: `${CONV}:${user}`,
            conversation_id: CONV,
            user_id: user,
            role,
            acceptance_status: "PENDING",
            joined_at: TS,
            left_at: null,
            invited_by: "owner",
            server_seq: seq,
          },
        ],
      },
      tx,
      { seq, topic: `conversation/${CONV}` } as never,
    ),
  );

describe("a departure the server announced ends the local role", () => {
  it("reads MEMBER after an ADMIN's leave or removal", async () => {
    seed("admin-1", "ADMIN", 3);

    await removal("admin-1", 10);

    expect(row("admin-1")).toMatchObject({ role: "MEMBER", server_seq: 10 });
    expect(row("admin-1").left_at).toBe(TS);
  });

  it("keeps the OWNER's role, as the server does", async () => {
    seed("owner", "OWNER", 1);

    await removal("owner", 10);

    expect(row("owner")).toMatchObject({ role: "OWNER", server_seq: 10 });
    expect(row("owner").left_at).toBe(TS);
  });

  it("is not undone or repeated by a stale replay: an old departure changes nothing", async () => {
    seed("admin-1", "ADMIN", 20);

    await removal("admin-1", 10);

    expect(row("admin-1")).toMatchObject({ role: "ADMIN", left_at: null, server_seq: 20 });
  });

  it("leaves a member who never left, and every other row, as they were", async () => {
    seed("admin-1", "ADMIN", 3);
    seed("admin-2", "ADMIN", 4);

    await removal("admin-1", 10);

    expect(row("admin-2")).toMatchObject({ role: "ADMIN", left_at: null, server_seq: 4 });
  });
});

describe("the re-invitation replaces the old role with the server's", () => {
  it("a former ADMIN's row reads MEMBER and PENDING once the re-invitation lands", async () => {
    seed("admin-1", "ADMIN", 3, TS);

    await reinvitation("admin-1", "MEMBER", 11);

    expect(row("admin-1")).toMatchObject({
      role: "MEMBER",
      left_at: null,
      acceptance_status: "PENDING",
      server_seq: 11,
    });
  });

  it("a leave followed by a re-invitation: MEMBER throughout, never ADMIN again", async () => {
    seed("admin-1", "ADMIN", 3);

    await removal("admin-1", 10);
    expect(row("admin-1").role).toBe("MEMBER");
    await reinvitation("admin-1", "MEMBER", 11);

    expect(row("admin-1")).toMatchObject({ role: "MEMBER", left_at: null, server_seq: 11 });
  });
});

describe("the optimistic leave and the server's echo of it", () => {
  it("an ADMIN's local leave (no seq) reads MEMBER and leaves server_seq as it was; the echo is idempotent", async () => {
    seed("admin-1", "ADMIN", 3);

    await f.db.runInTransaction(tx => participants().markLeftLocal(CONV, "admin-1", TS, tx));

    expect(row("admin-1")).toMatchObject({ role: "MEMBER", server_seq: 3 });
    expect(row("admin-1").left_at).toBe(TS);

    await removal("admin-1", 10);
    expect(row("admin-1")).toMatchObject({ role: "MEMBER", server_seq: 10 });
    expect(row("admin-1").left_at).toBe(TS);

    await removal("admin-1", 10);
    expect(row("admin-1")).toMatchObject({ role: "MEMBER", server_seq: 10 });
  });
});

describe("the owner is whoever the conversation's created_by names", () => {
  const leaveLocally = (user: string, conv = CONV) =>
    f.db.runInTransaction(tx => participants().markLeftLocal(conv, user, TS, tx));
  const created = (by: string) =>
    f.raw
      .prepare(`UPDATE conversations SET created_by = ? WHERE conversation_id = ?`)
      .run(by, CONV);

  it("the group's owner keeps the OWNER role through a local departure", async () => {
    seed("owner", "OWNER", 1);

    await leaveLocally("owner");

    expect(row("owner")).toMatchObject({ role: "OWNER", server_seq: 1 });
    expect(row("owner").left_at).toBe(TS);
  });

  it("an OWNER role created_by no longer names is stale, and ends with the departure", async () => {
    created("successor");
    seed("owner", "OWNER", 1);

    await leaveLocally("owner");

    expect(row("owner").role).toBe("MEMBER");
  });

  it("a conversation this device holds no row of says nothing of ownership: the role stays", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
         VALUES ('ghost:owner', 'ghost', 'owner', 'OWNER', 't', 'ACCEPTED', 1)`,
      )
      .run();

    await leaveLocally("owner", "ghost");

    const r = f.raw
      .prepare(
        `SELECT role, left_at FROM conversation_participants WHERE conversation_id = 'ghost'`,
      )
      .get() as { role: string; left_at: string | null };
    expect(r).toEqual({ role: "OWNER", left_at: TS });
  });

  it("a hand-over the server announced leaves the old owner a MEMBER and the successor the only OWNER", async () => {
    created("owner");
    seed("owner", "OWNER", 1);
    seed("successor", "ADMIN", 2);
    const data = {
      conversation_id: CONV,
      new_owner_user_id: "successor",
      old_owner_user_id: "owner",
      server_seq: 20,
      server_timestamp: 1,
    };

    await f.db.runInTransaction(tx =>
      applyConversationOwnerChanged({
        conversationRepo: new ConversationRepository(f.db as never),
        participantRepo: participants(),
        selfUserId: () => "me",
        departureOwed: new GroupDepartureOwedRepository(f.db as never),
      } as never)(data, tx, {
        seq: 20,
        topic: `conversation/${CONV}`,
        type: "conversation.owner-changed",
        data,
      } as never),
    );

    expect(row("owner")).toMatchObject({ role: "MEMBER" });
    expect(row("owner").left_at).not.toBeNull();
    expect(row("successor")).toMatchObject({ role: "OWNER", left_at: null });
  });

  it("the REAL local hand-over (transferGroupOwnership) leaves the old owner a MEMBER and the successor the only OWNER", async () => {
    created("owner");
    seed("owner", "OWNER", 1);
    seed("successor", "ADMIN", 2);

    await transferGroupOwnership(
      { conversationId: CONV, ownerUserId: "owner", newOwnerUserId: "successor" },
      {
        db: f.db,
        conversationRepo: new ConversationRepository(f.db as never),
        participantRepo: participants(),
        outbox: new OutboxRepository(f.db as never, "owner"),
      } as never,
    );

    expect(row("owner").role).toBe("MEMBER");
    expect(row("owner").left_at).not.toBeNull();
    expect(row("successor").role).toBe("OWNER");
    expect(
      f.raw.prepare(`SELECT created_by FROM conversations WHERE conversation_id = ?`).get(CONV),
    ).toEqual({ created_by: "successor" });
  });
});

describe("rights are read off an ACCEPTED membership on the client too", () => {
  const seedPending = (user: string, role: string, extra: { requestedBy?: string } = {}) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, requested_by, server_seq)
         VALUES (?, ?, ?, ?, 't', NULL, 'PENDING', ?, 1)`,
      )
      .run(`${CONV}:${user}`, CONV, user, role, extra.requestedBy ?? null);

  it("getAcceptedRole: an accepted role is returned, a pending OWNER's is not", async () => {
    seed("admin-1", "ADMIN", 3);
    seedPending("owner", "OWNER");

    expect(await participants().getAcceptedRole(CONV, "admin-1")).toBe("ADMIN");
    expect(await participants().getAcceptedRole(CONV, "owner")).toBeNull();
  });

  it("getMyRole still answers 'do I have a row in this group' for a pending one", async () => {
    seedPending("owner", "OWNER");

    expect(await participants().getMyRole(CONV, "owner")).toBe("OWNER");
  });

  it("getEffectiveRole: a pending OWNER holds no governance, an accepted ADMIN does, and a room takes the group's accepted row alone", async () => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES ('room-1', 'CHANNEL', 'ACTIVE', 'owner', 't', 't', 'archive')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r1', 'room-1', ?, 'one', 'owner', 't')`,
      )
      .run(CONV);
    seed("admin-1", "ADMIN", 3);
    seedPending("owner", "OWNER");
    for (const u of ["admin-1", "owner"]) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants
             (participant_id, conversation_id, user_id, role, joined_at, acceptance_status, server_seq)
           VALUES (?, 'room-1', ?, 'MEMBER', 't', 'ACCEPTED', 1)`,
        )
        .run(`room-1:${u}`, u);
    }

    expect(await participants().getEffectiveRole(CONV, "owner")).toBeNull();
    // The room is governed by its group: the group's row is PENDING, so
    // there is no right at all — the room row's own MEMBER is not read.
    expect(await participants().getEffectiveRole("room-1", "owner")).toBeNull();
    expect(await participants().getEffectiveRole("room-1", "admin-1")).toBe("ADMIN");
  });

  it("the join-request inbox lists requests to an accepted admin and to no pending OWNER", async () => {
    seed("admin-1", "ADMIN", 3);
    seedPending("owner", "OWNER");
    seedPending("asker", "MEMBER", { requestedBy: "asker" });

    const rows = (user: string) =>
      f.db.getAll<{ requester_user_id: string }>(INCOMING_JOIN_REQUESTS_SQL, [user]);

    expect((await rows("admin-1")).map(r => r.requester_user_id)).toEqual(["asker"]);
    expect(await rows("owner")).toEqual([]);
  });
});

describe("a PENDING OWNER's row holds no right in any admin use case", () => {
  const PENDING_OWNER = "pending-owner";

  beforeEach(() => {
    f.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, joined_at, left_at, acceptance_status, requested_by, server_seq)
         VALUES (?, ?, ?, 'OWNER', 't', NULL, 'PENDING', ?, 1)`,
      )
      .run(`${CONV}:${PENDING_OWNER}`, CONV, PENDING_OWNER, PENDING_OWNER);
    seed("member", "MEMBER", 2);
    // The transfer's successor is a real admin, so only the caller's own right can refuse it.
    seed("target-admin", "ADMIN", 3);
  });

  const deps = () =>
    ({
      db: f.db,
      conversationRepo: new ConversationRepository(f.db as never),
      participantRepo: participants(),
      roomRepo: {
        insertLocal: async () => undefined,
        updateLocal: async () => undefined,
        deleteLocal: async () => undefined,
      },
      outbox: new OutboxRepository(f.db as never, PENDING_OWNER),
    }) as never;

  const adminOps: [string, () => Promise<unknown>][] = [
    [
      "addGroupMembers",
      () =>
        addGroupMembers(
          { conversationId: CONV, adminUserId: PENDING_OWNER, userIdsToAdd: ["someone"] },
          deps(),
        ),
    ],
    [
      "changeMemberRole",
      () =>
        changeMemberRole(
          {
            conversationId: CONV,
            adminUserId: PENDING_OWNER,
            targetUserId: "member",
            newRole: "ADMIN",
          },
          deps(),
        ),
    ],
    [
      "removeMember",
      () =>
        removeMember(
          { conversationId: CONV, adminUserId: PENDING_OWNER, targetUserId: "member" },
          deps(),
        ),
    ],
    [
      "transferGroupOwnership",
      () =>
        transferGroupOwnership(
          { conversationId: CONV, ownerUserId: PENDING_OWNER, newOwnerUserId: "target-admin" },
          deps(),
        ),
    ],
    [
      "createGroupRoom",
      () =>
        createGroupRoom({ parentGroupId: CONV, adminUserId: PENDING_OWNER, name: "room" }, deps()),
    ],
    [
      "updateGroupRoom",
      () =>
        updateGroupRoom(
          { roomId: "r1", parentGroupId: CONV, adminUserId: PENDING_OWNER, changes: { name: "x" } },
          deps(),
        ),
    ],
    [
      "deleteGroupRoom",
      () =>
        deleteGroupRoom({ roomId: "r1", parentGroupId: CONV, adminUserId: PENDING_OWNER }, deps()),
    ],
  ];

  it.each(adminOps)("%s is refused NOT_ALLOWED, and writes nothing", async (_name, op) => {
    await expect(op()).rejects.toMatchObject({ code: "NOT_ALLOWED" });

    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM outbox`).get()).toEqual({ n: 0 });
  });

  it("the same op is allowed to an ACCEPTED OWNER (the guard reads the acceptance, not the user)", async () => {
    seed("accepted-owner", "OWNER", 3);

    await expect(
      removeMember(
        { conversationId: CONV, adminUserId: "accepted-owner", targetUserId: "member" },
        deps(),
      ),
    ).resolves.toBeDefined();
  });
});

// The same rule in a PRIVATE group: an account only INVITED holds the chain but is no
// manager (a pending row can never be an owner there: a state has exactly one ACCEPTED
// owner). Every admin write is a link its author's own device judges first
// (`judgeLink`), refuses by name, and writes nothing: no link, no deposit.
describe("in a private group: an invited account holds no right in any admin use case", () => {
  afterEach(() => installGroupFlows(null));

  const ops: [string, (deps: never) => Promise<unknown>][] = [
    [
      "addGroupMembers",
      deps =>
        addGroupMembers(
          { conversationId: PRIVATE_CONV, adminUserId: "inv", userIdsToAdd: ["someone"] },
          deps,
        ),
    ],
    [
      "changeMemberRole",
      deps =>
        changeMemberRole(
          {
            conversationId: PRIVATE_CONV,
            adminUserId: "inv",
            targetUserId: "mem",
            newRole: "ADMIN",
          },
          deps,
        ),
    ],
    [
      "removeMember",
      deps =>
        removeMember(
          { conversationId: PRIVATE_CONV, adminUserId: "inv", targetUserId: "mem" },
          deps,
        ),
    ],
    [
      "transferGroupOwnership",
      deps =>
        transferGroupOwnership(
          { conversationId: PRIVATE_CONV, ownerUserId: "inv", newOwnerUserId: "adm" },
          deps,
        ),
    ],
    [
      "createGroupRoom",
      deps =>
        createGroupRoom({ parentGroupId: PRIVATE_CONV, adminUserId: "inv", name: "room" }, deps),
    ],
  ];

  it.each(ops)("%s is refused by the rules, and writes nothing", async (_name, op) => {
    const db = makeTestDb();
    try {
      installGroupFlows(await heldAs(db, "inv", world().chain));
      const count = (t: string) => db.raw.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get();
      const before = [
        count("outbox"),
        count("group_log_overlay"),
        count("conversation_participants"),
      ];
      // MUTATION: the `isManager` / owner check dropped from a link kind in groupRules.ts.
      await expect(op({ db } as never)).rejects.toMatchObject({
        reason: "GROUP_AUTHOR_NOT_ALLOWED",
      });
      expect([
        count("outbox"),
        count("group_log_overlay"),
        count("conversation_participants"),
      ]).toEqual(before);
    } finally {
      db.close();
    }
  });
});

describe("a status the server says as '' is ACCEPTED on the client, like its NULL", () => {
  const wire = (acceptance_status: unknown) =>
    toParticipantRow(
      {
        participant_id: "p",
        conversation_id: CONV,
        user_id: "u",
        role: "MEMBER",
        acceptance_status,
      },
      { seq: 1, topic: `conversation/${CONV}`, type: "x" } as never,
    ).acceptance_status;

  it("'', null and an absent status read ACCEPTED; a status that is there is kept", () => {
    expect(wire("")).toBe("ACCEPTED");
    expect(wire(null)).toBe("ACCEPTED");
    expect(wire(undefined)).toBe("ACCEPTED");
    expect(wire("PENDING")).toBe("PENDING");
    expect(wire("DECLINED")).toBe("DECLINED");
  });

  it("a participants.added row with '' is stored ACCEPTED, so an admin query reads it", async () => {
    await f.db.runInTransaction(tx =>
      applyParticipantsAdded({
        participantRepo: participants(),
        userRepo: { upsertFromSync: async () => undefined },
        enqueueKeyReconcile: () => undefined,
      } as never)(
        {
          conversation_id: CONV,
          participants: [
            {
              participant_id: `${CONV}:legacy`,
              conversation_id: CONV,
              user_id: "legacy",
              role: "ADMIN",
              acceptance_status: "",
              joined_at: TS,
              left_at: null,
              server_seq: 5,
            },
          ],
        },
        tx,
        { seq: 5, topic: `conversation/${CONV}` } as never,
      ),
    );

    expect(row("legacy").acceptance_status).toBe("ACCEPTED");
    expect(await participants().getAcceptedRole(CONV, "legacy")).toBe("ADMIN");
  });
});

describe("the participants reconcile reads the snapshot's '' status as ACCEPTED", () => {
  const reconcile = (status: unknown) =>
    reconcileConversationParticipants(
      {
        rpc: {
          invoke: async () => ({
            participants: [
              {
                participant_id: `${CONV}:legacy`,
                user_id: "legacy",
                role: "ADMIN",
                acceptance_status: status,
                joined_at: TS,
                left_at: null,
                invited_by: null,
                requested_by: null,
                ghost_trail_exempt: 0,
                server_seq: 4,
              },
            ],
          }),
        },
        participantRepo: participants(),
        conversationRepo: new ConversationRepository(f.db as never),
        db: f.db,
        emitter: { emit: () => undefined },
      } as never,
      CONV,
    );

  it("a row the server's Go string says as '' reads ACCEPTED, so its admin role holds", async () => {
    await reconcile("");

    expect(row("legacy").acceptance_status).toBe("ACCEPTED");
    expect(await participants().getAcceptedRole(CONV, "legacy")).toBe("ADMIN");
  });

  it("a status the server never writes is an error, and nothing is written", async () => {
    await expect(reconcile("WEIRD")).rejects.toThrow(/unknown acceptance status "WEIRD"/);

    expect(
      f.raw
        .prepare(`SELECT COUNT(*) AS n FROM conversation_participants WHERE user_id = 'legacy'`)
        .get(),
    ).toEqual({ n: 0 });
  });
});

describe("acceptanceStatusOf", () => {
  it("throws, with the value, on a non-empty value that is not a status", () => {
    expect(() => acceptanceStatusOf("accepted")).toThrow(/unknown acceptance status "accepted"/);
    expect(() => acceptanceStatusOf(1)).toThrow(/unknown acceptance status 1/);
    expect(() => acceptanceStatusOf(false)).toThrow(/unknown acceptance status false/);
  });

  it("keeps the three statuses and reads absent, null and '' as ACCEPTED", () => {
    expect(["ACCEPTED", "PENDING", "DECLINED"].map(acceptanceStatusOf)).toEqual([
      "ACCEPTED",
      "PENDING",
      "DECLINED",
    ]);
    expect([undefined, null, ""].map(acceptanceStatusOf)).toEqual([
      "ACCEPTED",
      "ACCEPTED",
      "ACCEPTED",
    ]);
  });
});
