/**
 * A membership event this device never applied is found on connect.
 *
 * The events stream can drop an event while the cursor passes it (`reconcileConversations.ts`),
 * and the connect-time reconcile repaired messages only: a lost departure kept a member who had
 * left active on this device for good. The summary asked on every connect now also states each
 * group's highest membership seq; a device whose own rows of that group are all below it reads
 * the group whole and converges.
 *
 * Real SQLite, the real repositories and reconcile; the server's answers scripted.
 */
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "me" }) },
}));

import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { reconcileConversations } from "@/infrastructure/sync/reconcileConversations";
import { PROFILE_WANTED } from "@/data/repositories/userStub";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

beforeEach(() => {
  for (const m of ["info", "warn"] as const) jest.spyOn(logger, m).mockImplementation(() => {});
  jest.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("on connect: a membership event this device never applied", () => {
  const G = "g1";
  let f: LocalDbFixture;
  let snapshots: number;
  let summary: Record<string, unknown>;
  let serverRows: Array<Record<string, unknown>>;

  const infra = () =>
    ({
      rpc: {
        invoke: async (op: string) => {
          if (op === "conversation.sync-summary") return summary;
          if (op === "conversation.participants-snapshot") {
            snapshots += 1;
            return { participants: serverRows, created_by: "a", owner_seq: 8 };
          }
          throw new Error(`unscripted ${op}`);
        },
      },
      participantRepo: new ConversationParticipantRepository(f.db as never),
      conversationRepo: new ConversationRepository(f.db as never),
      db: f.db,
      emitter: { emit: () => undefined },
    }) as never;

  const row = (userId: string, seq: number, left: string | null = null) => ({
    participant_id: `p-${userId}`,
    conversation_id: G,
    user_id: userId,
    role: userId === "a" ? "OWNER" : "MEMBER",
    acceptance_status: "ACCEPTED",
    joined_at: "t",
    left_at: left,
    invited_by: null,
    requested_by: null,
    ghost_trail_exempt: 0,
    server_seq: seq,
  });

  beforeEach(async () => {
    f = await makeLocalDb();
    snapshots = 0;
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, seq_domain)
         VALUES (?, 'GROUP', 'ACTIVE', 'a', 't', 't', 'server')`,
      )
      .run(G);
    for (const [u, s] of [
      ["a", 1],
      ["me", 3],
      ["se", 5],
    ] as const) {
      f.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
           VALUES (?, ?, ?, 'MEMBER', 'ACCEPTED', 't', ?)`,
        )
        .run(`p-${u}`, G, u, s);
    }
    // "se" left at 8; the event never reached this device.
    serverRows = [row("a", 1), row("me", 3), row("se", 8, "t8")];
  });
  afterEach(async () => {
    await f.close();
  });

  const activeHere = () =>
    (
      f.raw
        .prepare(
          `SELECT user_id FROM conversation_participants WHERE conversation_id = ? AND left_at IS NULL ORDER BY user_id`,
        )
        .all(G) as Array<{ user_id: string }>
    ).map(r => r.user_id);

  it("the summary's membership seq above every row held: that group is read whole and converged", async () => {
    summary = { conversations: [], membership_seqs: [{ conversation_id: G, members_seq: 8 }] };
    await reconcileConversations(infra());
    // MUTATION: the membership seqs not read — the dropped departure is never repaired.
    expect(snapshots).toBe(1);
    expect(activeHere()).toEqual(["a", "me"]);
    // The whole list at seq 8: an older event seats nobody it left out.
    // MUTATION: not recorded — a replayed approval seats the member this reconcile closed.
    expect(
      (
        f.raw
          .prepare(`SELECT members_stated_seq FROM conversations WHERE conversation_id = ?`)
          .get(G) as {
          members_stated_seq: number;
        }
      ).members_stated_seq,
    ).toBe(8);
  });

  it("equal, lower, or absent (an older server): nothing is read", async () => {
    summary = { conversations: [], membership_seqs: [{ conversation_id: G, members_seq: 5 }] };
    await reconcileConversations(infra());
    summary = { conversations: [], membership_seqs: [{ conversation_id: G, members_seq: 2 }] };
    await reconcileConversations(infra());
    summary = { conversations: [] };
    await reconcileConversations(infra());
    // MUTATION: `!==` — every group a lagging follower answers for is read whole on each connect.
    expect(snapshots).toBe(0);
    expect(activeHere()).toEqual(["a", "me", "se"]);
  });

  it("a group still behind after it was read whole is not read again at the same seq", async () => {
    // A row the converge cannot hold (a vanished account's) keeps the device below the summary.
    summary = {
      conversations: [],
      membership_seqs: [{ conversation_id: "g-behind", members_seq: 9 }],
    };
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, seq_domain)
         VALUES ('g-behind', 'GROUP', 'ACTIVE', 'a', 't', 't', 'server')`,
      )
      .run();
    serverRows = [{ ...row("a", 1), conversation_id: "g-behind", participant_id: "pb-a" }];
    await reconcileConversations(infra());
    await reconcileConversations(infra());
    // MUTATION: no memory of the seq — one leader read per connect for good.
    expect(snapshots).toBe(1);
    // A membership event after it: read again.
    summary = {
      conversations: [],
      membership_seqs: [{ conversation_id: "g-behind", members_seq: 10 }],
    };
    await reconcileConversations(infra());
    expect(snapshots).toBe(2);
  });

  it("a group already read whole at the summary's seq is not read again on a new start", async () => {
    // The highest row is a vanished member's, which the converge does not write; the seq the
    // whole list was read at is held instead.
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, seq_domain, members_stated_seq)
         VALUES ('g-stated', 'GROUP', 'ACTIVE', 'a', 't', 't', 'server', 8)`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, role, acceptance_status, joined_at, server_seq)
         VALUES ('ps-me', 'g-stated', 'me', 'MEMBER', 'ACCEPTED', 't', 3)`,
      )
      .run();
    summary = {
      conversations: [],
      membership_seqs: [{ conversation_id: "g-stated", members_seq: 8 }],
    };
    await reconcileConversations(infra());
    // MUTATION: the rows alone compared — read whole on every cold start, for good.
    expect(snapshots).toBe(0);
  });

  it("a member the reconcile seats is asked for its profile", async () => {
    serverRows = [row("a", 1), row("me", 3), row("se", 5), row("new", 7)];
    summary = { conversations: [], membership_seqs: [{ conversation_id: G, members_seq: 7 }] };
    const wanted: unknown[] = [];
    f.emitter.on(PROFILE_WANTED, () => wanted.push(1));
    await reconcileConversations(infra());
    expect(activeHere()).toEqual(["a", "me", "new", "se"]);
    expect(wanted.length).toBeGreaterThan(0);
  });
});
