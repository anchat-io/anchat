/**
 * Which received requests the user has SEEN (migration 0167,
 * `requests_seen`), on real SQLite with the real repository and the real use case.
 *
 * The record is by identity, never by a time: one row per received request key,
 * and the account's set is only ever REPLACED (the keys listed at the moment the
 * Requests page was opened or the Chats row closed). So:
 *
 *   - the table exists from the migrations, one row per (user, key);
 *   - a mark writes exactly the keys given, and a second mark drops what is not
 *     in it any more (the answered request falls out by itself);
 *   - one account's mark never touches another account's rows;
 *   - the mark is ONE transaction that emits `conversations_changed` after the
 *     commit, and a failure part-way leaves the old set whole and emits nothing;
 *   - an empty mark is a real mark (the set becomes empty), not a no-op.
 *
 * What the set MEANS for the badge and the row is in requests-entry.test.ts.
 */
import { RequestsSeenRepository } from "@/data/repositories/RequestsSeenRepository";
import { markRequestsSeen } from "@/core/use-cases/requests/markRequestsSeen";
import { directRequestKey, inviteRequestKey, joinRequestKey } from "@/shared/requestKeys";
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { projectPrivateGroupHead } from "@/infrastructure/grouplog/projection";
import { count, makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let repo: RequestsSeenRepository;
const deps = () => ({
  db,
  requestsSeenRepo: repo,
  now: () => new Date("2026-11-02T10:00:00.000Z"),
});
const keysOf = async (userId: string) => (await repo.readFresh(userId)).seen.sort();

beforeEach(() => {
  db = makeTestDb();
  repo = new RequestsSeenRepository(db);
});
afterEach(() => db.close());

describe("the requests_seen table", () => {
  it("is created by the local migrations, keyed by (user, request key)", () => {
    const cols = db.raw.prepare(`PRAGMA table_info(requests_seen)`).all() as Array<{
      name: string;
      notnull: number;
      pk: number;
    }>;
    expect(cols.map(c => [c.name, c.notnull, c.pk])).toEqual([
      ["user_id", 1, 1],
      ["request_key", 1, 2],
      ["seen_at", 1, 0],
    ]);
  });

  it("holds a key once per user, and the same key for two users", () => {
    const ins = db.raw.prepare(`INSERT INTO requests_seen VALUES (?, ?, 't')`);
    ins.run("u1", "direct:a");
    ins.run("u2", "direct:a");
    expect(() => ins.run("u1", "direct:a")).toThrow(/UNIQUE|PRIMARY KEY/i);
  });
});

describe("markRequestsSeen", () => {
  it("starts with nothing seen", async () => {
    expect((await repo.readFresh("me")).seen).toEqual([]);
  });

  it("writes exactly the keys of the received requests listed now", async () => {
    const keys = [
      directRequestKey("c1"),
      inviteRequestKey("c2", { kind: "log", rev: 5 }),
      joinRequestKey("c3", "u9", { kind: "row", seq: 12 }),
    ];
    await markRequestsSeen({ userId: "me", receivedKeys: keys }, deps());
    expect(await keysOf("me")).toEqual(["direct:c1", "invite:c2:r5", "join:c3:s12"]);
    expect(db.raw.prepare(`SELECT DISTINCT seen_at FROM requests_seen`).all()).toEqual([
      { seen_at: "2026-11-02T10:00:00.000Z" },
    ]);
  });

  it("REPLACES the set: what is no longer listed (answered, withdrawn) falls out", async () => {
    await markRequestsSeen({ userId: "me", receivedKeys: ["direct:a", "invite:b"] }, deps());
    await markRequestsSeen({ userId: "me", receivedKeys: ["invite:b", "direct:z"] }, deps());
    expect(await keysOf("me")).toEqual(["direct:z", "invite:b"]);
  });

  it("an empty list is a real mark: the set becomes empty", async () => {
    await markRequestsSeen({ userId: "me", receivedKeys: ["direct:a"] }, deps());
    await markRequestsSeen({ userId: "me", receivedKeys: [] }, deps());
    expect((await repo.readFresh("me")).seen).toEqual([]);
  });

  it("a repeated key is one row, not a failed transaction", async () => {
    await markRequestsSeen({ userId: "me", receivedKeys: ["direct:a", "direct:a"] }, deps());
    expect(count(db, "requests_seen")).toBe(1);
  });

  it("never touches another account's rows", async () => {
    await markRequestsSeen({ userId: "other", receivedKeys: ["direct:a"] }, deps());
    await markRequestsSeen({ userId: "me", receivedKeys: ["direct:b"] }, deps());
    await markRequestsSeen({ userId: "me", receivedKeys: [] }, deps());
    expect(await keysOf("other")).toEqual(["direct:a"]);
    expect(await keysOf("me")).toEqual([]);
  });

  it("emits conversations_changed once, after the commit", async () => {
    await markRequestsSeen({ userId: "me", receivedKeys: ["direct:a", "invite:b"] }, deps());
    expect(db.emitted).toEqual([{ topic: "conversations_changed", payload: undefined }]);
  });

  it("a failure part-way leaves the old set whole and emits nothing", async () => {
    await markRequestsSeen({ userId: "me", receivedKeys: ["direct:old"] }, deps());
    db.emitted.length = 0;
    // The second insert fails (a NULL key breaks NOT NULL) after the delete ran.
    await expect(
      markRequestsSeen(
        { userId: "me", receivedKeys: ["direct:new", null as unknown as string] },
        deps(),
      ),
    ).rejects.toThrow(/NOT NULL/i);
    expect(await keysOf("me")).toEqual(["direct:old"]);
    expect(db.emitted).toEqual([]);
  });
});

/**
 * An invitation that is answered or ends takes every key of its group's invitations
 * (`invite:<conv>:…`) out of BOTH sets, in the transaction that ended it — through the public
 * group's repository writers and the private group's projection, on real SQLite.
 */
describe("an ended invitation leaves the seen and dismissed sets", () => {
  const ME = "me";
  const seed = (keys: string[]) => {
    for (const k of keys) {
      db.raw.prepare(`INSERT INTO requests_seen VALUES (?, ?, 't')`).run(ME, k);
      db.raw.prepare(`INSERT INTO requests_dismissed VALUES (?, ?, 't')`).run(ME, k);
    }
  };
  const sets = () => ({
    seen: (
      db.raw.prepare(`SELECT request_key FROM requests_seen ORDER BY 1`).all() as Array<{
        request_key: string;
      }>
    ).map(r => r.request_key),
    dismissed: (
      db.raw.prepare(`SELECT request_key FROM requests_dismissed ORDER BY 1`).all() as Array<{
        request_key: string;
      }>
    ).map(r => r.request_key),
  });
  const g1 = [
    inviteRequestKey("g1", { kind: "row", seq: 4 }),
    inviteRequestKey("g1", { kind: "row", seq: 9 }),
  ];
  // Another group's invitation, a DM request and a key of the old shape stay.
  const others = [inviteRequestKey("g10", { kind: "row", seq: 4 }), "direct:d1", "invite:g1"];
  const kept = [...others].sort();

  const invited = (conv: string, cryptoModel: string) => {
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at,
           updated_at, crypto_model) VALUES (?, 'GROUP', 'owner', 't', 't', ?)`,
      )
      .run(conv, cryptoModel);
    db.raw
      .prepare(
        `INSERT INTO conversation_participants
           (participant_id, conversation_id, user_id, role, acceptance_status, joined_at,
            invited_by, server_seq)
         VALUES (?, ?, ?, 'MEMBER', 'PENDING', 't', 'owner', 9)`,
      )
      .run(`${conv}:${ME}`, conv, ME);
  };

  it("a public group's accept (the tap) takes the group's keys out of both sets", async () => {
    invited("g1", "archive");
    seed([...g1, ...others]);
    const participants = new ConversationParticipantRepository(db as never);
    await db.runInTransaction(tx =>
      participants.updateAcceptanceLocal(`g1:${ME}`, "ACCEPTED", "t2", tx as never),
    );
    // MUTATION: `forgetEndedInvitationKeys` not called in updateAcceptanceLocal — g1's keys stay.
    expect(sets()).toEqual({ seen: kept, dismissed: kept });
  });

  it("a public group's decline (left) takes them out; a write that leaves it pending does not", async () => {
    invited("g1", "archive");
    seed([...g1, ...others]);
    const participants = new ConversationParticipantRepository(db as never);
    // The row still a live pending invitation (the invitation sent again, at a newer seq).
    await db.runInTransaction(tx =>
      participants.upsertFromSync(
        {
          participant_id: `g1:${ME}`,
          conversation_id: "g1",
          user_id: ME,
          role: "MEMBER",
          acceptance_status: "PENDING",
          joined_at: "t",
          left_at: null,
          invited_by: "owner",
          requested_by: null,
          last_read_at: null,
          last_read_message_id: null,
          last_read_seq: null,
          join_seq: null,
          last_seen_reaction_at: null,
          last_seen_mention_at: null,
          ghost_trail_exempt: null,
          server_seq: 12,
        },
        tx as never,
      ),
    );
    // MUTATION: the `NOT EXISTS` (live pending row) dropped — a standing invitation loses its keys.
    expect(sets().seen).toEqual([...g1, ...others].sort());
    await db.runInTransaction(tx => participants.markLeftLocal("g1", ME, "t3", tx as never));
    // MUTATION: not called in markLeftLocal — the declined invitation's keys stay.
    expect(sets()).toEqual({ seen: kept, dismissed: kept });
  });

  it("a private group's accept, applied as a head, takes them out in the projection", async () => {
    invited("g1", "sender-keys");
    seed([...g1, ...others]);
    const settings = {
      name: "G",
      description: "",
      avatar: null,
      screenshotBlock: false,
      memberListHidden: false,
      backgroundId: "",
      settingsJson: "",
    };
    const member = (userId: string, role: string, status: string) => ({
      userId,
      accountPublicKey: new Uint8Array(32),
      role,
      status,
      joinedAtSeq: 0,
    });
    const head = (status: string) => ({
      suite: 1,
      conversationId: "g1",
      seq: 2,
      prevStateHash: new Uint8Array(32),
      kind: status === "ACCEPTED" ? "accept" : "invite",
      members: [member("owner", "OWNER", "ACCEPTED"), member(ME, "MEMBER", status)],
      settings,
      rooms: [],
      tierCerts: [],
      proof: null,
      authorUserId: status === "ACCEPTED" ? ME : "owner",
      createdAt: "2026-11-22T10:00:00.000Z",
    });
    // The invitation standing (a head that lists me INVITED): nothing taken.
    await db.runInTransaction(tx =>
      projectPrivateGroupHead("g1", head("INVITED") as never, null, ME, tx as never, {
        atMs: new Map(),
        formerMembers: new Map(),
        nowMs: Date.now(),
        missedSinceMs: null,
      }),
    );
    expect(sets().seen).toEqual([...g1, ...others].sort());
    await db.runInTransaction(tx =>
      projectPrivateGroupHead(
        "g1",
        head("ACCEPTED") as never,
        head("INVITED") as never,
        ME,
        tx as never,
        { atMs: new Map(), formerMembers: new Map(), nowMs: Date.now(), missedSinceMs: null },
      ),
    );
    // MUTATION: `forgetEndedInvitationKeys` not called in projectPrivateGroupHead — they stay.
    expect(sets()).toEqual({ seen: kept, dismissed: kept });
  });
});
