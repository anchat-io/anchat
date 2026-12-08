/**
 * What a device reads from its own rows about public group cards: the real
 * `GroupCardRepository` over real SQLite with the local migrations.
 *
 * RULE FOR THIS FILE: every assertion traces to a sentence of
 * `GroupCardRepository.ts` — a public GROUP this account is a current, accepted
 * member of (never one of its rooms, never a private group); "shows its card" is
 * Ghost Trail off, this account's own exception for that group, or a message or a
 * reaction of its own there that the server placed and that stands, and a flag
 * that cannot be read is hidden; the newest archive key held; what was last settled;
 * the public groups shared with another account, both as current members.
 */
import { GroupCardRepository } from "@/data/repositories/GroupCardRepository";
import { count, makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const BOB = "user-bob";
const CAROL = "user-carol";
const T = "2026-11-02T12:00:00.000Z";

let db: TestDb;
let repo: GroupCardRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new GroupCardRepository(db);
});
afterEach(() => db.close());

function user(userId: string, ghostTrail = false): void {
  db.raw
    .prepare(
      `INSERT INTO users (user_id, ghost_trail_enabled, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    )
    .run(userId, ghostTrail ? 1 : 0, T, T);
}

function conversation(
  id: string,
  over: Partial<{
    type: string;
    cryptoModel: string;
    deletedAt: string | null;
    status: string | null;
  }> = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at, is_public, crypto_model, deleted_at, status)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(
      id,
      over.type ?? "GROUP",
      BOB,
      T,
      T,
      over.cryptoModel ?? "archive",
      over.deletedAt ?? null,
      over.status === undefined ? "ACTIVE" : over.status,
    );
}

function member(
  conversationId: string,
  userId: string,
  over: Partial<{ status: string | null; leftAt: string | null; exempt: boolean }> = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at, left_at, ghost_trail_exempt)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `${conversationId}:${userId}`,
      conversationId,
      userId,
      over.status === undefined ? "ACCEPTED" : over.status,
      T,
      over.leftAt ?? null,
      over.exempt ? 1 : 0,
    );
}

function archiveKey(conversationId: string, keyId: string, createdAt: string): void {
  db.raw
    .prepare(
      `INSERT INTO archive_keys (conversation_id, key_id, sealed_key, created_at) VALUES (?, ?, 'sealed', ?)`,
    )
    .run(conversationId, keyId, createdAt);
}

const ids = async () => (await repo.listOwnGroups(ME, "fresh")).map(g => g.conversationId);

describe("the public groups this account is a current member of", () => {
  it("a public group it is in is listed, with no key and nothing settled", async () => {
    user(ME);
    conversation("g1");
    member("g1", ME);
    expect(await repo.listOwnGroups(ME, "fresh")).toEqual([
      {
        conversationId: "g1",
        visible: true,
        hiddenBySetting: false,
        newestKeyId: null,
        settled: null,
      },
    ]);
    expect(await repo.ownGroup(ME, "g1", "fresh")).toEqual({
      visible: true,
      hiddenBySetting: false,
      newestKeyId: null,
    });
  });

  it("a membership with no acceptance status recorded counts as accepted", async () => {
    user(ME);
    conversation("g1");
    member("g1", ME, { status: null });
    expect(await ids()).toEqual(["g1"]);
  });

  it("never a private group, a room, a group left, an invitation, a deleted or an ended group", async () => {
    user(ME);
    conversation("public");
    member("public", ME);
    // MUTATION: `crypto_model` not asked — a private group's member publishes a
    // row for a group that has no archive key and no such promise.
    conversation("private", { cryptoModel: "sender-keys" });
    member("private", ME);
    // MUTATION: `conversation_type` not asked — a card is written per room.
    conversation("room", { type: "CHANNEL" });
    member("room", ME);
    conversation("direct", { type: "DIRECT" });
    member("direct", ME);
    conversation("left");
    member("left", ME, { leftAt: T });
    conversation("invited");
    member("invited", ME, { status: "PENDING" });
    conversation("declined");
    member("declined", ME, { status: "REJECTED" });
    conversation("deleted", { deletedAt: T });
    member("deleted", ME);
    conversation("ended", { status: "DELETED" });
    member("ended", ME);
    conversation("no-status", { status: null });
    member("no-status", ME);
    conversation("not-mine");
    member("not-mine", BOB);

    expect(await ids()).toEqual(["no-status", "public"]);
    for (const id of [
      "private",
      "room",
      "direct",
      "left",
      "invited",
      "declined",
      "deleted",
      "ended",
      "not-mine",
      "nowhere",
    ]) {
      expect([id, await repo.ownGroup(ME, id, "fresh")]).toEqual([id, null]);
      expect([id, await repo.showsCardIn(ME, id, "fresh")]).toEqual([id, false]);
    }
  });

  it("reads through a transaction as it reads fresh", async () => {
    user(ME);
    conversation("g1");
    member("g1", ME);
    const tx = db.tx() as never;
    expect((await repo.listOwnGroups(ME, tx)).map(g => g.conversationId)).toEqual(["g1"]);
    expect(await repo.ownGroup(ME, "g1", tx)).toEqual({
      visible: true,
      hiddenBySetting: false,
      newestKeyId: null,
    });
    expect(await repo.showsCardIn(ME, "g1", tx)).toBe(true);
  });
});

describe("whether the account shows its card in a group", () => {
  it("Ghost Trail off: shown everywhere", async () => {
    user(ME, false);
    conversation("g1");
    member("g1", ME);
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(true);
  });

  it("Ghost Trail on: hidden, except in the group it made an exception for", async () => {
    user(ME, true);
    conversation("g1");
    member("g1", ME);
    conversation("g2");
    member("g2", ME, { exempt: true });
    // MUTATION: the exception not read — a member that chose to be listed in one
    // group stays a placeholder there for every newcomer.
    expect(await repo.listOwnGroups(ME, "fresh")).toEqual([
      {
        conversationId: "g1",
        visible: false,
        hiddenBySetting: true,
        newestKeyId: null,
        settled: null,
      },
      {
        conversationId: "g2",
        visible: true,
        hiddenBySetting: false,
        newestKeyId: null,
        settled: null,
      },
    ]);
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
    expect(await repo.showsCardIn(ME, "g2", "fresh")).toBe(true);
  });

  it("another member's Ghost Trail or exception says nothing about this account", async () => {
    user(ME, false);
    user(BOB, true);
    conversation("g1");
    member("g1", ME);
    member("g1", BOB, { exempt: false });
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(true);
    expect(await repo.showsCardIn(BOB, "g1", "fresh")).toBe(false);
  });

  it("an own row that is not there reads as hidden, never as shown", async () => {
    // No `users` row for this account: its Ghost Trail cannot be read.
    conversation("g1");
    member("g1", ME);
    conversation("g2");
    member("g2", ME, { exempt: true });
    // MUTATION: `COALESCE(u.ghost_trail_enabled, 0)` — the unreadable flag reads
    // as "off", and an account whose Ghost Trail is on publishes its card.
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
    expect((await repo.ownGroup(ME, "g1", "fresh"))?.visible).toBe(false);
    // Its own exception still shows it there: that flag was read.
    expect(await repo.showsCardIn(ME, "g2", "fresh")).toBe(true);
  });
});

describe("a hidden account that showed itself in the group shows its card there", () => {
  function message(
    id: string,
    conversationId: string,
    over: Partial<{ sender: string; seq: number | null; deletedAt: string | null }> = {},
  ): void {
    db.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, server_seq, deleted_at)
         VALUES (?, ?, ?, 'x', ?, ?, ?)`,
      )
      .run(
        id,
        conversationId,
        over.sender ?? ME,
        T,
        over.seq === undefined ? 1 : over.seq,
        over.deletedAt ?? null,
      );
  }
  function reaction(
    messageId: string,
    over: Partial<{ status: string; seq: number | null; removed: boolean }> = {},
  ): void {
    db.raw
      .prepare(
        `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at, client_status, server_seq, removed)
         VALUES (?, ?, ?, 'x', ?, ?, ?, ?)`,
      )
      .run(
        `r-${messageId}`,
        messageId,
        ME,
        T,
        over.status ?? "SYNCED",
        over.seq === undefined ? 2 : over.seq,
        over.removed ? 1 : 0,
      );
  }
  function room(conversationId: string, parent: string): void {
    db.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES (?, ?, ?, 'room', ?, ?)`,
      )
      .run(`room:${conversationId}`, conversationId, parent, BOB, T);
  }
  beforeEach(() => {
    user(ME, true);
    conversation("g1");
    member("g1", ME);
  });

  it("an own message the server placed, not deleted: shown, and still hidden by the setting", async () => {
    message("m-1", "g1");
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(true);
    expect((await repo.listOwnGroups(ME, "fresh"))[0]).toMatchObject({
      visible: true,
      hiddenBySetting: true,
    });
  });

  it("a message not yet placed, a deleted one, or someone else's: still hidden", async () => {
    // MUTATION: `server_seq` not required — a card is tried before its message lands.
    message("m-pending", "g1", { seq: null });
    message("m-deleted", "g1", { deletedAt: T });
    message("m-bob", "g1", { sender: BOB });
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
  });

  it("a message in one of the group's rooms counts for the group; one in another group does not", async () => {
    conversation("g2");
    message("m-far", "g2");
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
    room("room-1", "g1");
    // MUTATION: the room clause dropped — a member who wrote only in a room stays nameless.
    message("m-room", "room-1");
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(true);
  });

  it("an own reaction the server placed, on a standing message: shown", async () => {
    message("m-bob", "g1", { sender: BOB });
    reaction("m-bob");
    // MUTATION: reactions left out — a member who only reacted writes no card.
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(true);
  });

  it("a reaction still pending, removed, or on a deleted message: hidden", async () => {
    message("m-1", "g1", { sender: BOB });
    reaction("m-1", { status: "PENDING", seq: null });
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
    db.raw.prepare(`DELETE FROM message_reactions`).run();
    reaction("m-1", { removed: true });
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
    db.raw.prepare(`DELETE FROM message_reactions`).run();
    message("m-2", "g1", { sender: BOB, deletedAt: T });
    reaction("m-2");
    expect(await repo.showsCardIn(ME, "g1", "fresh")).toBe(false);
  });
});

describe("the newest archive key held", () => {
  it("is the one this device obtained last, of that group alone", async () => {
    user(ME);
    conversation("g1");
    member("g1", ME);
    conversation("g2");
    member("g2", ME);
    archiveKey("g1", "key-old", "2026-11-01T00:00:00.000Z");
    archiveKey("g1", "key-new", "2026-11-03T00:00:00.000Z");
    archiveKey("g1", "key-mid", "2026-11-02T00:00:00.000Z");
    archiveKey("g2", "key-other", "2026-11-09T00:00:00.000Z");
    const groups = await repo.listOwnGroups(ME, "fresh");
    expect(groups.map(g => [g.conversationId, g.newestKeyId])).toEqual([
      ["g1", "key-new"],
      ["g2", "key-other"],
    ]);
    expect((await repo.ownGroup(ME, "g1", "fresh"))?.newestKeyId).toBe("key-new");
  });

  it("two obtained at one instant have one answer, the same at every read", async () => {
    user(ME);
    conversation("g1");
    member("g1", ME);
    archiveKey("g1", "key-a", T);
    archiveKey("g1", "key-b", T);
    expect((await repo.ownGroup(ME, "g1", "fresh"))?.newestKeyId).toBe("key-b");
    expect((await repo.listOwnGroups(ME, "fresh"))[0].newestKeyId).toBe("key-b");
  });
});

describe("what was last settled for a group", () => {
  const settle = (
    id: string,
    inputs: { visible: boolean; profileEpoch: number; newestKeyId: string | null },
  ) => db.runInTransaction(tx => repo.settle(id, inputs, tx as never));

  beforeEach(() => {
    user(ME);
    conversation("g1");
    member("g1", ME);
    conversation("g2");
    member("g2", ME);
  });

  it("is read back with the group, and replaced by the next settle", async () => {
    await settle("g1", { visible: true, profileEpoch: 3, newestKeyId: "key-1" });
    expect((await repo.listOwnGroups(ME, "fresh")).map(g => [g.conversationId, g.settled])).toEqual(
      [
        ["g1", { visible: true, profileEpoch: 3, newestKeyId: "key-1" }],
        ["g2", null],
      ],
    );
    // MUTATION: `ON CONFLICT DO NOTHING` — the first settle stands for ever, the
    // inputs never equal it again, and every pass queues a write.
    await settle("g1", { visible: false, profileEpoch: 4, newestKeyId: null });
    expect((await repo.listOwnGroups(ME, "fresh"))[0].settled).toEqual({
      visible: false,
      profileEpoch: 4,
      newestKeyId: null,
    });
    expect(count(db, "group_cards_out")).toBe(1);
  });

  it("forgetting one group leaves the other's", async () => {
    await settle("g1", { visible: true, profileEpoch: 3, newestKeyId: "key-1" });
    await settle("g2", { visible: true, profileEpoch: 3, newestKeyId: "key-2" });
    await db.runInTransaction(tx => repo.forget("g1", tx as never));
    expect((await repo.listOwnGroups(ME, "fresh")).map(g => [g.conversationId, g.settled])).toEqual(
      [
        ["g1", null],
        ["g2", { visible: true, profileEpoch: 3, newestKeyId: "key-2" }],
      ],
    );
  });

  it("a settle that is rolled back settled nothing", async () => {
    await expect(
      db.runInTransaction(async tx => {
        await repo.settle("g1", { visible: true, profileEpoch: 3, newestKeyId: "k" }, tx as never);
        throw new Error("the transaction did not commit");
      }),
    ).rejects.toThrow("did not commit");
    expect(count(db, "group_cards_out")).toBe(0);
  });
});

describe("the public groups shared with another account", () => {
  it("names each group both are current, accepted members of, per account", async () => {
    conversation("g1");
    member("g1", ME);
    member("g1", BOB);
    member("g1", CAROL);
    conversation("g2");
    member("g2", ME);
    member("g2", BOB);
    const shared = await repo.sharedGroupsOf(ME, [BOB, CAROL, "nobody"], "fresh");
    expect([...shared.entries()]).toEqual([
      [BOB, ["g1", "g2"]],
      [CAROL, ["g1"]],
    ]);
  });

  it("only where both are members now: not a group either left, was only invited to, or a room", async () => {
    conversation("both");
    member("both", ME);
    member("both", BOB);
    conversation("bob-left");
    member("bob-left", ME);
    member("bob-left", BOB, { leftAt: T });
    conversation("bob-invited");
    member("bob-invited", ME);
    member("bob-invited", BOB, { status: "PENDING" });
    conversation("i-left");
    member("i-left", ME, { leftAt: T });
    member("i-left", BOB);
    conversation("i-am-invited");
    member("i-am-invited", ME, { status: "PENDING" });
    member("i-am-invited", BOB);
    // MUTATION: the room not excluded — a card is asked for in a conversation
    // the server keeps none for, and the group that has it is tried later or never.
    conversation("room", { type: "CHANNEL" });
    member("room", ME);
    member("room", BOB);
    conversation("private", { cryptoModel: "sender-keys" });
    member("private", ME);
    member("private", BOB);
    conversation("deleted", { deletedAt: T });
    member("deleted", ME);
    member("deleted", BOB);
    conversation("without-me");
    member("without-me", BOB);

    expect([...(await repo.sharedGroupsOf(ME, [BOB], "fresh")).entries()]).toEqual([
      [BOB, ["both"]],
    ]);
  });

  it("this account is never its own co-member, and no ids asked is no read", async () => {
    conversation("g1");
    member("g1", ME);
    member("g1", BOB);
    expect((await repo.sharedGroupsOf(ME, [ME], "fresh")).size).toBe(0);
    expect((await repo.sharedGroupsOf(ME, [], "fresh")).size).toBe(0);
  });

  it("a hundred accounts are one read", async () => {
    conversation("g1");
    member("g1", ME);
    const others = Array.from({ length: 100 }, (_, i) => `user-${String(i).padStart(3, "0")}`);
    for (const id of others) member("g1", id);
    const shared = await repo.sharedGroupsOf(ME, others, "fresh");
    expect(shared.size).toBe(100);
    expect([...shared.values()].every(list => list.length === 1 && list[0] === "g1")).toBe(true);
  });
});
