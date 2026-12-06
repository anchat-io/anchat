/**
 * MessageRepository + ConversationParticipantRepository against real SQLite.
 *
 * The two biggest repositories, and the two hottest: upsertFromSync runs on
 * EVERY incoming message and EVERY membership event. Both are last-writer-wins
 * on server_seq, and both carry a vanish tombstone guard. Neither behaviour can
 * be checked with a fake db — the gating lives inside the ON CONFLICT clause.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant the source states.
 */
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { makeTestDb, count, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const purge = (userId: string) =>
  db.raw
    .prepare(`INSERT INTO purged_users (user_id, purged_at) VALUES (?, ?)`)
    .run(userId, "2026-01-01T00:00:00.000Z");

const msg = (over: Record<string, unknown> = {}) => ({
  message_id: "m1",
  conversation_id: "c1",
  sender_id: "u1",
  encrypted_content: "cipher-v1",
  content_type: "TEXT",
  encryption_version: 3,
  sent_at: "2026-01-01T00:00:00.000Z",
  server_seq: 10,
  server_timestamp: "2026-01-01T00:00:00.000Z",
  is_forwarded: false,
  is_edited: false,
  ...over,
});

const row = (messageId = "m1") =>
  db.raw.prepare(`SELECT * FROM messages WHERE message_id = ?`).get(messageId) as
    | {
        encrypted_content: string;
        server_seq: number;
        client_status: string;
        deleted_at: string | null;
      }
    | undefined;

describe("MessageRepository.upsertFromSync", () => {
  it("refuses a purged sender's message", async () => {
    purge("u1");
    const repo = new MessageRepository(db);

    await repo.upsertFromSync(msg() as never, db.tx() as never);

    // A device that was BACKGROUND during a vanish misses the sender's
    // messages, then catch-up delivers them AFTER the purge. Without this the
    // messages re-materialise in the group — DMs stay hidden behind the
    // tombstoned conversation, so only groups showed it.
    expect(count(db, "messages")).toBe(0);
  });

  it("ignores an older server_seq", async () => {
    const repo = new MessageRepository(db);
    await repo.upsertFromSync(msg({ server_seq: 10 }) as never, db.tx() as never);

    await repo.upsertFromSync(
      msg({ server_seq: 5, encrypted_content: "stale-cipher" }) as never,
      db.tx() as never,
    );

    // Last-writer-wins on server_seq, enforced in the ON CONFLICT WHERE clause.
    // Pages can arrive out of order; an older one overwriting a newer would
    // resurrect pre-edit content or an undeleted body.
    expect(row()!.encrypted_content).toBe("cipher-v1");
    expect(row()!.server_seq).toBe(10);
  });

  it("accepts a newer server_seq", async () => {
    const repo = new MessageRepository(db);
    await repo.upsertFromSync(msg({ server_seq: 10 }) as never, db.tx() as never);

    await repo.upsertFromSync(
      msg({ server_seq: 11, encrypted_content: "edited-cipher" }) as never,
      db.tx() as never,
    );

    // The guard must not be so strict it freezes the row — edits arrive this way.
    expect(row()!.encrypted_content).toBe("edited-cipher");
    expect(row()!.server_seq).toBe(11);
  });

  it("promotes an optimistic PENDING row to SENT", async () => {
    const repo = new MessageRepository(db);
    await repo.insertLocal(
      { ...msg({ server_seq: null }), client_status: "PENDING" } as never,
      db.tx() as never,
    );
    expect(row()!.client_status).toBe("PENDING");

    await repo.upsertFromSync(msg({ server_seq: 10 }) as never, db.tx() as never);

    // The optimistic-send path writes PENDING locally and the server ack lands
    // here. Leaving it PENDING keeps the 🕐 clock on a delivered message
    // forever.
    expect(row()!.client_status).toBe("SENT");
  });

  it("promotes a FAILED row to SENT when the server confirms it after all", async () => {
    const repo = new MessageRepository(db);
    await repo.insertLocal(
      { ...msg({ server_seq: null }), client_status: "PENDING" } as never,
      db.tx() as never,
    );
    await repo.markFailed("m1", "TIMEOUT", db.tx() as never);
    expect(row()!.client_status).toBe("FAILED");

    await repo.upsertFromSync(msg({ server_seq: 10 }) as never, db.tx() as never);

    // A write can fail client-side (timeout) and still have landed. When the
    // event comes back, the row is proof it succeeded — showing it as failed
    // invites the user to send a duplicate.
    expect(row()!.client_status).toBe("SENT");
  });

  it("emits both the per-conversation and the global change topic", async () => {
    const repo = new MessageRepository(db);
    const tx = db.tx();

    await repo.upsertFromSync(msg() as never, tx as never);

    // The chat screen listens per-conversation; the chat LIST listens globally.
    // Dropping either leaves one of the two stale until an unrelated re-render.
    // `users_changed` first: this sender was new to the device, so the message wrote its stub
    // row, and the screens that name it redraw with the group's placeholder.
    expect(db.emitted.map(e => e.topic)).toEqual([
      "users_changed",
      "messages_changed:c1",
      "messages_changed_global",
    ]);
  });
});

describe("MessageRepository.deleteFromSync", () => {
  it("applies a delete that is newer than the local row", async () => {
    const repo = new MessageRepository(db);
    await repo.upsertFromSync(msg({ server_seq: 10 }) as never, db.tx() as never);

    await repo.deleteFromSync("m1", "2026-01-02T00:00:00.000Z", 11, db.tx() as never);

    expect(row()!.deleted_at).toBe("2026-01-02T00:00:00.000Z");
  });

  it("ignores a delete that is older than the local row", async () => {
    const repo = new MessageRepository(db);
    await repo.upsertFromSync(msg({ server_seq: 10 }) as never, db.tx() as never);

    await repo.deleteFromSync("m1", "2026-01-02T00:00:00.000Z", 9, db.tx() as never);

    // A replayed old delete must not remove a message that was since restored
    // or re-sent under a newer seq.
    expect(row()!.deleted_at).toBeNull();
  });
});

describe("ConversationParticipantRepository.upsertFromSync", () => {
  const part = (over: Record<string, unknown> = {}) => ({
    participant_id: "p1",
    conversation_id: "c1",
    user_id: "u1",
    role: "MEMBER",
    acceptance_status: "PENDING",
    joined_at: "2026-01-01T00:00:00.000Z",
    left_at: null,
    invited_by: null,
    requested_by: null,
    last_read_at: null,
    last_read_message_id: null,
    last_read_seq: null,
    join_seq: null,
    last_seen_reaction_at: null,
    last_seen_mention_at: null,
    server_seq: 10,
    ...over,
  });

  const pRow = () =>
    db.raw.prepare(`SELECT * FROM conversation_participants WHERE user_id = 'u1'`).get() as
      | { acceptance_status: string; server_seq: number; last_seen_reaction_at: string | null }
      | undefined;

  it("refuses to re-add a purged user", async () => {
    purge("u1");
    const repo = new ConversationParticipantRepository(db);

    await repo.upsertFromSync(part() as never, db.tx() as never);

    // Keeps a vanished member out of group member lists permanently — the
    // "unknown ghost re-appears in the group" case.
    expect(count(db, "conversation_participants")).toBe(0);
  });

  it("refuses a purged user through reconcileFromServer too", async () => {
    purge("u1");
    const repo = new ConversationParticipantRepository(db);

    await repo.reconcileFromServer(part() as never, db.tx() as never);

    // reconcileFromServer is the OTHER way a participant row is written — the
    // periodic full-membership reconcile, not the event stream. It carries its
    // own copy of the guard, so it needs its own test: a mutation to one is
    // invisible to a test of the other. (Found exactly that way: a mutation
    // aimed at upsertFromSync landed here instead and nothing failed.)
    expect(count(db, "conversation_participants")).toBe(0);
  });

  it("does not let a STALE replay revert ACCEPTED to PENDING", async () => {
    const repo = new ConversationParticipantRepository(db);
    await repo.upsertFromSync(
      part({ acceptance_status: "ACCEPTED", server_seq: 20 }) as never,
      db.tx() as never,
    );

    // A re-applied conversation.created carries the ORIGINAL pre-accept state.
    await repo.upsertFromSync(
      part({ acceptance_status: "PENDING", server_seq: 10 }) as never,
      db.tx() as never,
    );

    // The legacy upsert stomped acceptance blindly, which put the recipient
    // back in "pending invite" after they had already accepted.
    expect(pRow()!.acceptance_status).toBe("ACCEPTED");
  });

  it("DOES let a newer re-invite set PENDING again", async () => {
    const repo = new ConversationParticipantRepository(db);
    await repo.upsertFromSync(
      part({ acceptance_status: "ACCEPTED", server_seq: 20 }) as never,
      db.tx() as never,
    );

    // Admin removed then re-added the user: a legitimate NEW event.
    await repo.upsertFromSync(
      part({ acceptance_status: "PENDING", server_seq: 21 }) as never,
      db.tx() as never,
    );

    // The monotonic guard is gated on server_seq precisely so it protects
    // against stale replays without freezing the re-invite flow.
    expect(pRow()!.acceptance_status).toBe("PENDING");
  });

  const membership = () =>
    db.raw
      .prepare(
        `SELECT acceptance_status, left_at FROM conversation_participants WHERE user_id = 'u1'`,
      )
      .get() as { acceptance_status: string; left_at: string | null };

  const REJECTED_AT = "2026-01-01T00:01:00.000Z";

  it("keeps an approved requester in when the old rejection replays", async () => {
    const repo = new ConversationParticipantRepository(db);
    // Every event carries the conversation-topic seq, whichever topic delivers it.
    const created = part({ requested_by: "u1", server_seq: 4 });
    const rejected = part({
      acceptance_status: "DECLINED",
      left_at: REJECTED_AT,
      requested_by: "u1",
      server_seq: 5,
    });
    const reRequested = part({
      requested_by: "u1",
      joined_at: "2026-01-01T00:02:00.000Z",
      server_seq: 6,
    });
    const approved = part({
      acceptance_status: "ACCEPTED",
      joined_at: "2026-01-01T00:03:00.000Z",
      server_seq: 7,
    });

    // Live, on the requester's own topics: refused, asks again, is approved.
    await repo.upsertFromSync(rejected as never, db.tx() as never);
    await repo.insertLocal(reRequested as never, db.tx() as never);
    await repo.upsertFromSync(approved as never, db.tx() as never);
    // Opening the group catches the conversation topic up from 0, so the whole
    // history replays — the old rejection included.
    for (const event of [created, rejected, reRequested, approved]) {
      await repo.upsertFromSync(event as never, db.tx() as never);
    }

    // The device log of the report: the rejection re-stamped left_at and every
    // later event kept it, so getMyRole (left_at IS NULL) found no role and the
    // chat threw the just-approved member out.
    expect(membership()).toEqual({ acceptance_status: "ACCEPTED", left_at: null });
  });

  it("does not let a stale rejection mark a newer member as gone", async () => {
    const repo = new ConversationParticipantRepository(db);
    await repo.upsertFromSync(
      part({ acceptance_status: "ACCEPTED", server_seq: 20 }) as never,
      db.tx() as never,
    );

    await repo.upsertFromSync(
      part({ acceptance_status: "DECLINED", left_at: REJECTED_AT, server_seq: 10 }) as never,
      db.tx() as never,
    );

    // The rule markLeftLocal applies to removals that carry a seq: an old
    // "gone" is not news.
    expect(membership()).toEqual({ acceptance_status: "ACCEPTED", left_at: null });
  });

  it("still applies a newer rejection to a pending request", async () => {
    const repo = new ConversationParticipantRepository(db);
    await repo.upsertFromSync(
      part({ requested_by: "u1", server_seq: 10 }) as never,
      db.tx() as never,
    );

    await repo.upsertFromSync(
      part({
        acceptance_status: "DECLINED",
        left_at: REJECTED_AT,
        requested_by: "u1",
        server_seq: 11,
      }) as never,
      db.tx() as never,
    );

    // The guard is for stale replays only; a real refusal must land.
    expect(membership()).toEqual({ acceptance_status: "DECLINED", left_at: REJECTED_AT });
  });

  it("applies a rejection to a request the server has not stamped yet", async () => {
    const repo = new ConversationParticipantRepository(db);
    // A request written locally before any server event: no server_seq yet.
    await repo.insertLocal(part({ requested_by: "u1" }) as never, db.tx() as never);

    await repo.upsertFromSync(
      part({
        acceptance_status: "DECLINED",
        left_at: REJECTED_AT,
        requested_by: "u1",
        server_seq: 5,
      }) as never,
      db.tx() as never,
    );

    // Anything the server stamps is newer than a row it has never stamped.
    expect(membership()).toEqual({ acceptance_status: "DECLINED", left_at: REJECTED_AT });
  });

  it("keeps a new request when the same rejection arrives again on another topic", async () => {
    const repo = new ConversationParticipantRepository(db);
    const rejected = part({
      acceptance_status: "DECLINED",
      left_at: REJECTED_AT,
      requested_by: "u1",
      server_seq: 5,
    });
    await repo.upsertFromSync(rejected as never, db.tx() as never);
    // Asks again: insertLocal clears left_at and leaves the row's seq at 5.
    await repo.insertLocal(
      part({ requested_by: "u1", joined_at: "2026-01-01T00:02:00.000Z" }) as never,
      db.tx() as never,
    );

    // join-request-reject publishes one rejection on the conversation AND the
    // requests topic, with the same server_seq; the second copy is the old news.
    await repo.upsertFromSync(rejected as never, db.tx() as never);

    expect(membership()).toEqual({ acceptance_status: "PENDING", left_at: null });
  });

  it("keeps a declined request declined when its history replays", async () => {
    const repo = new ConversationParticipantRepository(db);
    const created = part({ requested_by: "u1", server_seq: 4 });
    const rejected = part({
      acceptance_status: "DECLINED",
      left_at: REJECTED_AT,
      requested_by: "u1",
      server_seq: 5,
    });
    await repo.upsertFromSync(rejected as never, db.tx() as never);

    // Catching the conversation topic up from 0.
    await repo.upsertFromSync(created as never, db.tx() as never);
    await repo.upsertFromSync(rejected as never, db.tx() as never);

    // DECLINED follows server_seq alone, like left_at: the older request cannot
    // revive it, so the row keeps saying what the server says.
    expect(membership()).toEqual({ acceptance_status: "DECLINED", left_at: REJECTED_AT });
  });

  it("does not let a stale approval undo a newer rejection", async () => {
    const repo = new ConversationParticipantRepository(db);
    await repo.upsertFromSync(
      part({
        acceptance_status: "DECLINED",
        left_at: REJECTED_AT,
        requested_by: "u1",
        server_seq: 10,
      }) as never,
      db.tx() as never,
    );

    // An approval from an earlier request/approve cycle, replayed.
    await repo.upsertFromSync(
      part({ acceptance_status: "ACCEPTED", server_seq: 7 }) as never,
      db.tx() as never,
    );

    expect(membership()).toEqual({ acceptance_status: "DECLINED", left_at: REJECTED_AT });
  });
});

describe("ConversationParticipantRepository.advanceSeenCursors", () => {
  beforeEach(async () => {
    await new ConversationParticipantRepository(db).upsertFromSync(
      {
        participant_id: "p1",
        conversation_id: "c1",
        user_id: "u1",
        role: "MEMBER",
        acceptance_status: "ACCEPTED",
        joined_at: "2026-01-01T00:00:00.000Z",
        left_at: null,
        server_seq: 1,
      } as never,
      db.tx() as never,
    );
  });

  const seen = () =>
    (
      db.raw
        .prepare(`SELECT last_seen_reaction_at FROM conversation_participants WHERE user_id='u1'`)
        .get() as { last_seen_reaction_at: string | null }
    ).last_seen_reaction_at;

  it("advances a cursor forwards", async () => {
    await new ConversationParticipantRepository(db).advanceSeenCursors(
      "u1",
      "c1",
      { reactionAt: "2026-01-02T00:00:00.000Z" },
      db.tx() as never,
    );

    expect(seen()).toBe("2026-01-02T00:00:00.000Z");
  });

  it("never moves a cursor backwards", async () => {
    const repo = new ConversationParticipantRepository(db);
    await repo.advanceSeenCursors(
      "u1",
      "c1",
      { reactionAt: "2026-01-02T00:00:00.000Z" },
      db.tx() as never,
    );

    await repo.advanceSeenCursors(
      "u1",
      "c1",
      { reactionAt: "2026-01-01T12:00:00.000Z" },
      db.tx() as never,
    );

    // Cross-device: a stale apply arriving after a fresher read must not undo
    // it, or already-seen reactions light up as unread again.
    expect(seen()).toBe("2026-01-02T00:00:00.000Z");
  });
});

describe("MessageRepository.markFailed", () => {
  const seed = (status: string) =>
    db.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
           content_type, encryption_version, sent_at, client_status)
         VALUES ('m1', 'c1', 'u1', 'x', 'TEXT', 4, '2026-10-28T10:00:00.000Z', ?)`,
      )
      .run(status);
  const reason = () =>
    (
      db.raw
        .prepare(`SELECT client_status AS s, client_failed_reason AS r FROM messages`)
        .get() as {
        s: string;
        r: string | null;
      }
    ).r;
  const fail = async (why: string) => {
    db.emitted.length = 0;
    await db.runInTransaction(tx => new MessageRepository(db).markFailed("m1", why, tx as never));
  };

  it("fails a PENDING message with its reason and says so", async () => {
    seed("PENDING");
    await fail("recipient-inactive");
    expect(reason()).toBe("recipient-inactive");
    expect(db.emitted.map(e => e.topic)).toEqual(
      expect.arrayContaining(["messages_changed:c1", "messages_changed_global"]),
    );
  });

  it("does not undo a message the server has accepted, and emits nothing", async () => {
    seed("SENT");
    await fail("rejected:TIER_GATE");
    // MUTATION: without the PENDING guard a late refusal turns a delivered
    // message red.
    expect(
      (db.raw.prepare(`SELECT client_status AS s FROM messages`).get() as { s: string }).s,
    ).toBe("SENT");
    expect(reason()).toBeNull();
    expect(db.emitted).toHaveLength(0);
  });

  it("changes nothing the second time, and emits nothing", async () => {
    seed("PENDING");
    await fail("blocked");
    await fail("rejected:X");
    expect(reason()).toBe("blocked");
    expect(db.emitted).toHaveLength(0);
  });

  it("forgets why when the server's own copy settles the message as SENT", async () => {
    seed("PENDING");
    await fail("roster-unverified");
    await new MessageRepository(db).upsertFromSync(
      msg({ message_id: "m1", server_seq: 5, sender_id: "u1" }) as never,
      db.tx() as never,
    );
    // MUTATION: the reason survives the transition and shows on the next failure's gap.
    expect(
      (db.raw.prepare(`SELECT client_status AS s FROM messages`).get() as { s: string }).s,
    ).toBe("SENT");
    expect(reason()).toBeNull();
  });
});
