/**
 * A participant row is plain last-writer-wins on its seq.
 *
 * `ConversationParticipantRepository.upsertFromSync` used to keep a CASE per
 * transition (acceptance never reverting from ACCEPTED, DECLINED sticky, left_at
 * in one direction), for rows once stamped on other counters. The
 * app runs on a namespace where every row stands on the conversation topic's
 * seq, so ONE comparison decides: a strictly newer `server_seq` wins the whole
 * membership state, an equal or older one changes none of it. The read cursor,
 * the seen cursors and the join floor are positions, not membership, and keep
 * their own monotonic rules.
 *
 * RULE FOR THIS FILE: every case runs the real repository (or the real apply
 * handler / backfill) against real local SQLite.
 */
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import {
  ConversationParticipantRepository,
  type ParticipantRow,
  type ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import { UserRepository } from "@/data/repositories/UserRepositories";
import { applyBackfillPage, newHeldRows } from "@/infrastructure/sync/backfillSnapshot";
import { applyConversationUpserted } from "@/infrastructure/sync/applyHandlers/conversations";
import {
  applyMessageRequestAccepted,
  applyParticipantRemoved,
  applyParticipantUpserted,
  applyParticipantsAdded,
  toParticipantRow,
} from "@/infrastructure/sync/applyHandlers/groupsRooms";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const CONV = "g1";
const USER = "user-c";
const ME = "user-b";

let db: TestDb;
let participants: ConversationParticipantRepository;

beforeEach(async () => {
  db = makeTestDb();
  participants = new ConversationParticipantRepository(db as never);
  await new ConversationRepository(db as never).upsertFromSync(
    { conversation_id: CONV, conversation_type: "GROUP", server_seq: 2 } as never,
    db.tx() as never,
  );
});
afterEach(() => db.close());

const tx = () => db.tx() as never;

/** The state every case starts from, at seq 10. */
const BASE = {
  role: "MEMBER",
  acceptance_status: "PENDING",
  joined_at: "t0",
  left_at: null as string | null,
  invited_by: "inv0",
  requested_by: "req0" as string | null,
};

function input(over: Partial<ParticipantSyncInput> & { server_seq: number }): ParticipantSyncInput {
  return {
    participant_id: `p-${USER}`,
    conversation_id: CONV,
    user_id: USER,
    role: BASE.role as ParticipantRow["role"],
    acceptance_status: BASE.acceptance_status as ParticipantRow["acceptance_status"],
    joined_at: BASE.joined_at,
    left_at: BASE.left_at,
    invited_by: BASE.invited_by,
    requested_by: BASE.requested_by,
    last_read_at: null,
    last_read_message_id: null,
    last_read_seq: null,
    join_seq: null,
    last_seen_reaction_at: null,
    last_seen_mention_at: null,
    ghost_trail_exempt: 0,
    ...over,
  };
}

const put = (over: Partial<ParticipantSyncInput> & { server_seq: number }) =>
  participants.upsertFromSync(input(over), tx());
const read = async () => (await participants.find(CONV, USER)) as ParticipantRow;

// Each membership field with the value a different state of the membership
// carries. `left_at` brings the committed end with it (migration 0162).
const FIELDS: [string, Partial<ParticipantSyncInput>, (r: ParticipantRow) => unknown, unknown][] = [
  ["role", { role: "ADMIN" }, r => r.role, "ADMIN"],
  ["acceptance_status", { acceptance_status: "ACCEPTED" }, r => r.acceptance_status, "ACCEPTED"],
  ["joined_at", { joined_at: "t1" }, r => r.joined_at, "t1"],
  ["left_at", { left_at: "L1" }, r => r.left_at, "L1"],
  ["invited_by", { invited_by: "inv1" }, r => r.invited_by, "inv1"],
  ["requested_by", { requested_by: null }, r => r.requested_by, null],
  ["ghost_trail_exempt", { ghost_trail_exempt: 1 }, r => r.ghost_trail_exempt, 1],
];

describe("every membership field follows the seq alone", () => {
  describe.each(FIELDS)("%s", (_name, changed, pick, newValue) => {
    let before: unknown;
    beforeEach(async () => {
      await put({ server_seq: 10 });
      before = pick(await read());
      expect(before).not.toEqual(newValue);
    });

    it("an older event changes nothing", async () => {
      await put({ ...changed, server_seq: 9 });
      expect(pick(await read())).toEqual(before);
      expect((await read()).server_seq).toBe(10);
    });

    it("an event at the row's own seq changes nothing", async () => {
      await put({ ...changed, server_seq: 10 });
      expect(pick(await read())).toEqual(before);
      expect((await read()).server_seq).toBe(10);
    });

    it("a strictly newer event wins, and the seq moves with it", async () => {
      await put({ ...changed, server_seq: 11 });
      expect(pick(await read())).toEqual(newValue);
      expect((await read()).server_seq).toBe(11);
    });
  });

  it("a strictly newer event wins the WHOLE state at once; an older one wins none of it", async () => {
    // A re-join: every field differs, left_at cleared (a leave would end the
    // member's Ghost Trail exception with it, so it is tested apart).
    const all: Partial<ParticipantSyncInput> = {
      role: "ADMIN",
      acceptance_status: "ACCEPTED",
      joined_at: "t1",
      left_at: null,
      invited_by: "inv1",
      requested_by: null,
      ghost_trail_exempt: 1,
    };
    const was = { ...BASE, left_at: "L0", ghost_trail_exempt: 0, server_seq: 10 };
    await put({ left_at: "L0", server_seq: 10 });
    await put({ ...all, server_seq: 9 });
    expect(await read()).toMatchObject(was);
    await put({ ...all, server_seq: 10 });
    expect(await read()).toMatchObject(was);

    await put({ ...all, server_seq: 11 });
    expect(await read()).toMatchObject({
      role: "ADMIN",
      acceptance_status: "ACCEPTED",
      joined_at: "t1",
      left_at: null,
      invited_by: "inv1",
      requested_by: null,
      ghost_trail_exempt: 1,
      server_seq: 11,
    });
  });

  it("an older event never lowers the seq, so a later replay still finds it stale", async () => {
    await put({ server_seq: 10 });
    await put({ role: "ADMIN", server_seq: 4 });
    await put({ acceptance_status: "ACCEPTED", server_seq: 8 }); // a middle seq, replayed
    expect(await read()).toMatchObject({
      role: "MEMBER",
      acceptance_status: "PENDING",
      server_seq: 10,
    });
  });

  it("acceptance goes both ways on a newer event (a re-invite) and neither way on an older", async () => {
    await put({ acceptance_status: "ACCEPTED", server_seq: 10 });
    await put({ acceptance_status: "PENDING", server_seq: 9 }); // a replayed create
    expect((await read()).acceptance_status).toBe("ACCEPTED");
    await put({ acceptance_status: "PENDING", server_seq: 12 }); // the re-invite
    expect((await read()).acceptance_status).toBe("PENDING");
  });

  it("a rejection holds against an older or equal request and gives way to a newer one", async () => {
    await put({ acceptance_status: "DECLINED", left_at: "L1", server_seq: 10 });
    await put({ acceptance_status: "PENDING", left_at: null, server_seq: 9 });
    await put({ acceptance_status: "ACCEPTED", left_at: null, server_seq: 10 });
    expect(await read()).toMatchObject({ acceptance_status: "DECLINED", left_at: "L1" });
    await put({ acceptance_status: "PENDING", left_at: null, server_seq: 14 });
    expect(await read()).toMatchObject({ acceptance_status: "PENDING", left_at: null });
  });

  it("a replayed rejection does not put left_at on a member approved after it", async () => {
    await put({ acceptance_status: "ACCEPTED", left_at: null, server_seq: 12 });
    await put({ acceptance_status: "DECLINED", left_at: "L1", server_seq: 8 });
    expect(await read()).toMatchObject({ acceptance_status: "ACCEPTED", left_at: null });
  });

  it("the committed end follows the membership: newer sets or clears it, older and equal do not", async () => {
    const end = async () => {
      const r = await db.get<{ left_seq: number | null; left_seen_at: string | null }>(
        `SELECT left_seq, left_seen_at FROM conversation_participants
          WHERE conversation_id = ? AND user_id = ?`,
        [CONV, USER],
      );
      return r as { left_seq: number | null; left_seen_at: string | null };
    };
    await put({ left_at: "L1", server_seq: 10 });
    expect((await end()).left_seq).toBe(10);
    const seen = (await end()).left_seen_at;
    expect(seen).not.toBeNull();

    await put({ left_at: null, server_seq: 9 }); // a replayed join
    await put({ left_at: null, server_seq: 10 });
    expect(await end()).toEqual({ left_seq: 10, left_seen_at: seen });

    await put({ left_at: null, server_seq: 13 }); // the re-join
    expect(await end()).toEqual({ left_seq: null, left_seen_at: null });

    await put({ left_at: "L2", server_seq: 9 }); // a replayed leave
    await put({ left_at: "L2", server_seq: 13 });
    expect(await end()).toEqual({ left_seq: null, left_seen_at: null });
    expect((await read()).left_at).toBeNull();
  });

  it("the Ghost Trail flag a newer event does not state keeps what is stored (never 0)", async () => {
    await put({ ghost_trail_exempt: 1, server_seq: 10 });
    await put({ role: "ADMIN", ghost_trail_exempt: null, server_seq: 11 });
    expect(await read()).toMatchObject({ role: "ADMIN", ghost_trail_exempt: 1, server_seq: 11 });
  });

  it("a row this device wrote itself, with no seq yet, takes the server's first word whatever its seq", async () => {
    await participants.insertLocal(
      {
        participant_id: `p-${USER}`,
        conversation_id: CONV,
        user_id: USER,
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        joined_at: "tap",
        left_at: null,
        invited_by: null,
        requested_by: USER,
      },
      tx(),
    );
    expect((await read()).server_seq).toBeNull();
    await put({ acceptance_status: "PENDING", joined_at: "srv", server_seq: 1 });
    expect(await read()).toMatchObject({
      acceptance_status: "PENDING",
      joined_at: "srv",
      server_seq: 1,
    });
  });
});

describe("the cursors are positions on their own rules, apart from the membership", () => {
  const cursor = (id: string, seq: number): Partial<ParticipantSyncInput> => ({
    last_read_message_id: id,
    last_read_seq: seq,
  });

  beforeEach(async () => {
    await put({ ...cursor("m10", 10), join_seq: 4, server_seq: 10 });
  });

  it("an older membership event still advances a read cursor, and changes no membership", async () => {
    await put({ role: "ADMIN", ...cursor("m20", 20), server_seq: 5 });
    expect(await read()).toMatchObject({
      role: "MEMBER",
      server_seq: 10,
      last_read_message_id: "m20",
      last_read_seq: 20,
    });
  });

  it("an event at the row's own seq advances the cursor and changes no membership", async () => {
    await put({ role: "ADMIN", ...cursor("m20", 20), server_seq: 10 });
    expect(await read()).toMatchObject({ role: "MEMBER", last_read_seq: 20 });
  });

  it("a newer membership event never moves the read cursor back", async () => {
    await put({ role: "ADMIN", ...cursor("m3", 3), server_seq: 11 });
    expect(await read()).toMatchObject({
      role: "ADMIN",
      last_read_message_id: "m10",
      last_read_seq: 10,
    });
  });

  it("a cursor on the same message learns an unknown position, and a payload that names none changes nothing", async () => {
    await put({ ...cursor("m10", 10), server_seq: 10 });
    await put({ role: "ADMIN", server_seq: 12 }); // names no cursor
    expect(await read()).toMatchObject({ last_read_message_id: "m10", last_read_seq: 10 });
  });

  it("the join floor only moves forward, on any seq", async () => {
    await put({ join_seq: 9, server_seq: 3 }); // older membership, higher floor
    expect((await read()).join_seq).toBe(9);
    await put({ join_seq: 2, server_seq: 15 }); // newer membership, lower floor
    expect((await read()).join_seq).toBe(9);
    await put({ join_seq: null, server_seq: 16 }); // not said
    expect((await read()).join_seq).toBe(9);
  });

  it("the seen cursors advance only, whatever the membership says", async () => {
    await put({
      last_seen_reaction_at: "2026-10-01T00:00:00.000Z",
      last_seen_mention_at: "2026-10-02T00:00:00.000Z",
      server_seq: 10,
    });
    // Both older, on a NEWER membership event: neither rewinds.
    await put({
      last_seen_reaction_at: "2026-09-01T00:00:00.000Z",
      last_seen_mention_at: "2026-09-02T00:00:00.000Z",
      server_seq: 20,
    });
    expect(await read()).toMatchObject({
      last_seen_reaction_at: "2026-10-01T00:00:00.000Z",
      last_seen_mention_at: "2026-10-02T00:00:00.000Z",
    });
    // Both further, on an OLDER membership event: both advance.
    await put({
      last_seen_reaction_at: "2026-11-01T00:00:00.000Z",
      last_seen_mention_at: "2026-11-02T00:00:00.000Z",
      server_seq: 5,
    });
    expect(await read()).toMatchObject({
      last_seen_reaction_at: "2026-11-01T00:00:00.000Z",
      last_seen_mention_at: "2026-11-02T00:00:00.000Z",
      server_seq: 20,
    });
  });
});

// The handlers build the row and its seq; the sequences end where the server's
// last word on the membership says, whatever order the copies arrive in.
describe("the real sequences end in the right state", () => {
  const selfIs = (self: string) =>
    ({
      participantRepo: participants,
      conversationRepo: new ConversationRepository(db as never),
      userRepo: Object.assign(new UserRepository(db as never), {
        upsertFromSync: async () => undefined,
      }),
      selfUserId: () => self,
      enqueueKeyReconcile: () => undefined,
      noteConversationAuthorized: () => undefined,
      noteMembershipEnded: () => undefined,
      departureOwed: { owe: async () => undefined },
    }) as never;

  const ev = (type: string, seq: number, topic = `conversation/${CONV}`) =>
    ({ topic, seq, type }) as never;

  const wire = (over: Record<string, unknown>) => ({
    participant_id: `p-${USER}`,
    conversation_id: CONV,
    user_id: USER,
    role: "MEMBER",
    acceptance_status: "PENDING",
    joined_at: "t0",
    left_at: null,
    invited_by: "user-a",
    requested_by: null,
    ...over,
  });

  const state = async () => {
    const r = await read();
    return { status: r.acceptance_status, left: r.left_at !== null, seq: r.server_seq };
  };

  describe("a DM accept", () => {
    const DM = "d1";
    const dmRow = async (user: string) => participants.find(DM, user);

    const created = (self: string, seq: number) =>
      applyConversationUpserted(selfIs(self))(
        {
          conversation_id: DM,
          conversation_type: "DIRECT",
          status: "PENDING_ACCEPTANCE",
          server_seq: seq,
          // The embedded rows carry no seq of their own: the create's.
          participants: [
            {
              ...wire({}),
              conversation_id: DM,
              user_id: "alice",
              participant_id: "d1:alice",
              acceptance_status: "ACCEPTED",
              invited_by: null,
            },
            {
              ...wire({}),
              conversation_id: DM,
              user_id: "bob",
              participant_id: "d1:bob",
              acceptance_status: "PENDING",
              invited_by: null,
            },
          ],
          user_profiles: [],
        },
        tx(),
        // Delivered on a feed, whose counter is unrelated to the conversation's.
        ev("conversation.created", 900, "user/x/feed"),
      );
    const accepted = (self: string, seq: number) =>
      applyMessageRequestAccepted(selfIs(self))(
        wire({
          conversation_id: DM,
          user_id: "bob",
          participant_id: "d1:bob",
          acceptance_status: "ACCEPTED",
          invited_by: null,
          server_seq: seq,
        }),
        tx(),
        ev("message-request.accepted", seq, `conversation/${DM}`),
      );

    it.each(["alice", "bob"])(
      "ends accepted on %s's phone, and a replayed create does not undo it",
      async self => {
        await created(self, 4);
        expect((await dmRow("bob"))?.acceptance_status).toBe("PENDING");
        await accepted(self, 7);
        expect(await dmRow("bob")).toMatchObject({ acceptance_status: "ACCEPTED", server_seq: 7 });
        await created(self, 4); // the create, fanned again (a backfill, a second feed)
        expect(await dmRow("bob")).toMatchObject({ acceptance_status: "ACCEPTED", server_seq: 7 });
        expect((await dmRow("alice"))?.acceptance_status).toBe("ACCEPTED");
      },
    );

    it("the accept tapped here is kept against the create replayed before the server answers, and the echo then settles it", async () => {
      await created("bob", 4);
      const bob = await dmRow("bob");
      await participants.updateAcceptanceLocal(bob!.participant_id, "ACCEPTED", "tap", tx());
      await created("bob", 4);
      expect((await dmRow("bob"))?.acceptance_status).toBe("ACCEPTED");
      await accepted("bob", 7);
      expect(await dmRow("bob")).toMatchObject({ acceptance_status: "ACCEPTED", server_seq: 7 });
    });
  });

  describe("a group invite, a removal and a re-invite", () => {
    const added = (self: string, seq: number, over: Record<string, unknown> = {}) =>
      applyParticipantsAdded(selfIs(self))(
        { conversation_id: CONV, participants: [wire({ server_seq: seq, ...over })] },
        tx(),
        ev("participants.added", seq),
      );
    const joined = (self: string, seq: number) =>
      applyParticipantUpserted(selfIs(self))(
        wire({ acceptance_status: "ACCEPTED", server_seq: seq }),
        tx(),
        ev("participant.role-changed", seq),
      );
    const removed = (self: string, seq: number) =>
      applyParticipantRemoved(selfIs(self))(
        { conversation_id: CONV, user_id: USER, left_at: "L1", server_seq: seq },
        tx(),
        ev("participant.removed", seq),
      );

    it.each([USER, "user-a"])(
      "ends where the last word says on %s's phone, whichever copy arrives last",
      async self => {
        await added(self, 5);
        expect(await state()).toEqual({ status: "PENDING", left: false, seq: 5 });
        await joined(self, 8);
        expect(await state()).toEqual({ status: "ACCEPTED", left: false, seq: 8 });
        await removed(self, 12);
        expect(await state()).toEqual({ status: "ACCEPTED", left: true, seq: 12 });
        await added(self, 15); // the re-invite
        expect(await state()).toEqual({ status: "PENDING", left: false, seq: 15 });

        // Every older copy again, in the worst order.
        await removed(self, 12);
        await joined(self, 8);
        await added(self, 5);
        expect(await state()).toEqual({ status: "PENDING", left: false, seq: 15 });

        await joined(self, 18); // accepts the second invitation
        expect(await state()).toEqual({ status: "ACCEPTED", left: false, seq: 18 });
      },
    );

    it("a removal replayed after the re-invite does not evict the member who returned", async () => {
      await added(ME, 5);
      await removed(ME, 12);
      await added(ME, 15);
      await removed(ME, 12);
      expect((await read()).left_at).toBeNull();
    });
  });

  describe("a join request rejected", () => {
    const requested = (seq: number) =>
      applyParticipantUpserted(selfIs(USER))(
        wire({ requested_by: USER, invited_by: null, server_seq: seq }),
        tx(),
        ev("join-request.created", seq),
      );
    const rejected = (seq: number) =>
      applyParticipantUpserted(selfIs(USER))(
        wire({
          requested_by: USER,
          invited_by: null,
          acceptance_status: "DECLINED",
          left_at: "L1",
          server_seq: seq,
        }),
        tx(),
        ev("join-request.rejected-self", seq),
      );
    const approved = (seq: number) =>
      applyParticipantUpserted(selfIs(USER))(
        wire({
          requested_by: USER,
          invited_by: null,
          acceptance_status: "ACCEPTED",
          server_seq: seq,
        }),
        tx(),
        ev("join-request.approved-self", seq),
      );

    it("stays rejected when the request is replayed after it", async () => {
      await requested(5);
      await rejected(7);
      expect(await state()).toEqual({ status: "DECLINED", left: true, seq: 7 });
      await requested(5);
      await rejected(7);
      expect(await state()).toEqual({ status: "DECLINED", left: true, seq: 7 });
    });

    it("a request after a rejection, then an approval, ends accepted whatever is replayed", async () => {
      await requested(5);
      await rejected(7);
      await requested(9);
      expect(await state()).toEqual({ status: "PENDING", left: false, seq: 9 });
      await approved(11);
      await rejected(7); // the one event that reaches the path with left_at set
      await requested(5);
      await requested(9);
      expect(await state()).toEqual({ status: "ACCEPTED", left: false, seq: 11 });
      expect((await read()).requested_by).toBe(USER);
    });
  });

  it("toParticipantRow states the seq of the event it was built for", () => {
    const row = toParticipantRow(wire({}), ev("participant.role-changed", 6));
    expect(row.server_seq).toBe(6);
    expect(toParticipantRow(wire({ server_seq: 3 }), ev("x", 6)).server_seq).toBe(3);
  });
});

describe("the backfill obeys the same rule", () => {
  const backfill = (rows: Record<string, unknown>[]) => {
    const anything = (): unknown =>
      new Proxy(
        {},
        {
          get: (_t, key) =>
            key === "then" ? undefined : async () => (String(key).startsWith("list") ? [] : null),
        },
      );
    const infra = new Proxy(
      {
        db: { runInTransaction: <T>(fn: (t: unknown) => Promise<T>) => fn(db.tx()) },
        participantRepo: participants,
        emitter: { emit: () => undefined, emitImmediate: () => undefined },
      } as Record<string, unknown>,
      { get: (t, key: string) => (key in t ? t[key] : anything()) },
    );
    return applyBackfillPage(
      {
        cursor: 1,
        conversations: [{ conversation_id: CONV, conversation_type: "GROUP", server_seq: 41 }],
        participants: rows,
      } as never,
      infra as never,
      ME,
      new Date().toISOString(),
      newHeldRows(),
    );
  };
  const wireRow = (over: Record<string, unknown>) => ({
    participant_id: `p-${USER}`,
    conversation_id: CONV,
    user_id: USER,
    role: "MEMBER",
    acceptance_status: "PENDING",
    joined_at: "t0",
    left_at: null,
    invited_by: "inv0",
    requested_by: "req0",
    ghost_trail_exempt: 0,
    ...over,
  });

  beforeEach(async () => {
    await backfill([wireRow({ server_seq: 30 })]);
    expect(await read()).toMatchObject({ role: "MEMBER", server_seq: 30 });
  });

  const changed = {
    role: "ADMIN",
    acceptance_status: "ACCEPTED",
    joined_at: "t1",
    left_at: "L1",
    invited_by: "inv1",
    requested_by: null,
  };

  it("a page older than the row changes none of the membership", async () => {
    await backfill([wireRow({ ...changed, server_seq: 20 })]);
    expect(await read()).toMatchObject({ ...BASE, server_seq: 30 });
  });

  it("a page at the row's own seq changes none of it", async () => {
    await backfill([wireRow({ ...changed, server_seq: 30 })]);
    expect(await read()).toMatchObject({ ...BASE, server_seq: 30 });
  });

  it("a newer page lands all of it, a change missed offline", async () => {
    await backfill([wireRow({ ...changed, server_seq: 45 })]);
    expect(await read()).toMatchObject({ ...changed, server_seq: 45 });
  });

  it("a row with no server_seq is malformed: thrown, not written", async () => {
    await expect(backfill([wireRow({ role: "ADMIN" })])).rejects.toThrow(/carries no server_seq/);
    expect((await read()).role).toBe("MEMBER");
  });
});
