/**
 * A member admitted after others learns who is in the group.
 *
 * A invited B and C. C accepted first — below B's join
 * floor — so the acceptance never reached B, who kept C PENDING from the invite
 * and showed a member list of one. The admission's snapshot (`conversation.
 * updated` on the newcomer's feed) now carries every current participant,
 * stamped with the admission's conversation seq, and the device applies it as
 * membership state.
 *
 * RULE FOR THIS FILE: every case traces to that scar, on a real database.
 */
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { UserRepository } from "@/data/repositories/UserRepositories";
import { applyBackfillPage, newHeldRows } from "@/infrastructure/sync/backfillSnapshot";
import {
  applyConversationOwnerChanged,
  applyConversationUpserted,
} from "@/infrastructure/sync/applyHandlers/conversations";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let participants: ConversationParticipantRepository;

beforeEach(async () => {
  db = makeTestDb();
  participants = new ConversationParticipantRepository(db as never);
  const conversations = new ConversationRepository(db as never);
  await conversations.upsertFromSync(
    { conversation_id: "g1", conversation_type: "GROUP", server_seq: 2 } as never,
    db.tx() as never,
  );
  // The invite's state on B's device: B accepted, C still PENDING.
  for (const [user, status, seq] of [
    ["user-b", "ACCEPTED", 4],
    ["user-c", "PENDING", 2],
  ] as const) {
    await participants.upsertFromSync(
      {
        participant_id: `p-${user}`,
        conversation_id: "g1",
        user_id: user,
        role: "MEMBER",
        acceptance_status: status,
        joined_at: "t",
        left_at: null,
        invited_by: "user-a",
        requested_by: null,
        last_read_at: null,
        last_read_message_id: null,
        last_read_seq: null,
        join_seq: null,
        last_seen_reaction_at: null,
        last_seen_mention_at: null,
        server_seq: seq,
      } as never,
      db.tx() as never,
    );
  }
});
afterEach(() => db.close());

const apply = (data: Record<string, unknown>) =>
  applyConversationUpserted({
    conversationRepo: new ConversationRepository(db as never),
    participantRepo: participants,
    userRepo: new UserRepository(db as never),
    selfUserId: () => "user-b",
  } as never)(
    data,
    db.tx() as never,
    {
      topic: "user/user-b/feed",
      seq: 12,
      type: "conversation.updated",
      data,
    } as never,
  );

const member = (user: string, status: string) => ({
  participant_id: `p-${user}`,
  conversation_id: "g1",
  user_id: user,
  role: "MEMBER",
  acceptance_status: status,
  joined_at: "t",
  left_at: null,
});

const active = async () => (await participants.listActive("g1")).map(p => p.user_id).sort();

it("shows a member who accepted before this one was admitted", async () => {
  expect(await active()).toEqual(["user-b"]); // the scar

  await apply({
    conversation_id: "g1",
    conversation_type: "GROUP",
    server_seq: 40, // the admission's conversation seq
    participants: [member("user-b", "ACCEPTED"), member("user-c", "ACCEPTED")],
    user_profiles: [],
  });

  expect(await active()).toEqual(["user-b", "user-c"]);
});

it("changes no membership when the snapshot could not say it", async () => {
  // The server leaves `participants` out when it could not read them: absent,
  // never an empty list that would read as nobody else being here.
  await apply({ conversation_id: "g1", conversation_type: "GROUP", server_seq: 40 });

  const c = await participants.find("g1", "user-c");
  expect(c?.acceptance_status).toBe("PENDING");
  expect(c?.left_at).toBeNull();
});

// The role was the one membership field written with no seq
// check, so an older event — this very snapshot, applied after a promote that
// landed first — put the old role back.
describe("a role follows the conversation's seq", () => {
  const role = async (user: string) => (await participants.find("g1", user))?.role;
  const snapshot = (seq: number, members: Record<string, unknown>[]) =>
    apply({
      conversation_id: "g1",
      conversation_type: "GROUP",
      server_seq: seq,
      participants: members,
    });

  it("is not put back by an older snapshot", async () => {
    await snapshot(9, [{ ...member("user-c", "ACCEPTED"), role: "ADMIN" }]);
    await snapshot(5, [{ ...member("user-c", "ACCEPTED"), role: "MEMBER" }]);
    expect(await role("user-c")).toBe("ADMIN");
  });

  it("is taken from a newer one", async () => {
    await snapshot(9, [{ ...member("user-c", "ACCEPTED"), role: "ADMIN" }]);
    await snapshot(12, [{ ...member("user-c", "ACCEPTED"), role: "MEMBER" }]);
    expect(await role("user-c")).toBe("MEMBER");
  });

  it("an ownership change holds against an older snapshot, and the old owner still leaves", async () => {
    await participants.upsertFromSync(
      {
        ...member("user-a", "ACCEPTED"),
        role: "OWNER",
        invited_by: null,
        requested_by: null,
        last_read_at: null,
        last_read_message_id: null,
        last_read_seq: null,
        join_seq: null,
        last_seen_reaction_at: null,
        last_seen_mention_at: null,
        server_seq: 3,
      } as never,
      db.tx() as never,
    );
    const changed = {
      conversation_id: "g1",
      new_owner_user_id: "user-b",
      old_owner_user_id: "user-a",
      server_seq: 20,
      server_timestamp: 1,
    };
    await applyConversationOwnerChanged({
      conversationRepo: new ConversationRepository(db as never),
      participantRepo: participants,
      selfUserId: () => "user-b",
      departureOwed: { owe: async () => undefined },
    } as never)(
      changed,
      db.tx() as never,
      {
        topic: "user/user-b/feed",
        seq: 13,
        type: "conversation.owner-changed",
        data: changed,
      } as never,
    );

    // The admission snapshot, older than the change, arrives after it.
    await snapshot(15, [{ ...member("user-b", "ACCEPTED"), role: "MEMBER" }]);

    expect(await role("user-b")).toBe("OWNER");
    const a = await participants.find("g1", "user-a");
    expect(a?.role).toBe("MEMBER");
    expect(a?.left_at).not.toBeNull();
  });
});

// Ticket 3155: the server stamps a participant row with the seq of the event
// that changed its membership or role, so the backfill's row seq compares with
// the events this device applied. The role is gated by it there too — the
// interim unguarded write is gone.
describe("a backfill's role follows the row's seq", () => {
  const backfill = (rowSeq: number, role: string) => {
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
        db: { runInTransaction: <T>(fn: (tx: unknown) => Promise<T>) => fn(db.tx()) },
        participantRepo: participants,
        emitter: { emit: () => undefined, emitImmediate: () => undefined },
      } as Record<string, unknown>,
      { get: (t, key: string) => (key in t ? t[key] : anything()) },
    );
    return applyBackfillPage(
      {
        cursor: 1,
        conversations: [{ conversation_id: "g1", conversation_type: "GROUP", server_seq: 41 }],
        participants: [
          { ...member("user-c", "ACCEPTED"), role, ghost_trail_exempt: 0, server_seq: rowSeq },
        ],
      } as never,
      infra as never,
      "user-b",
      new Date().toISOString(),
      newHeldRows(),
    );
  };

  it("lands a demotion this device missed offline", async () => {
    await snapshot40Admin();
    await backfill(45, "MEMBER"); // demoted at 45, while this device was away
    expect((await participants.find("g1", "user-c"))?.role).toBe("MEMBER");
  });

  it("puts back no role older than what this device applied", async () => {
    await snapshot40Admin();
    await backfill(30, "MEMBER"); // the row as it stood before the promotion
    expect((await participants.find("g1", "user-c"))?.role).toBe("ADMIN");
  });
});

async function snapshot40Admin() {
  await apply({
    conversation_id: "g1",
    conversation_type: "GROUP",
    server_seq: 40,
    participants: [{ ...member("user-c", "ACCEPTED"), role: "ADMIN" }],
  });
  expect((await participants.find("g1", "user-c"))?.role).toBe("ADMIN");
}
