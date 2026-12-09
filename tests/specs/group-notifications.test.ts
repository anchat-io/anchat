/**
 * What a private group tells the person, and the three records that replace what the server
 * kept for the account.
 *
 * RULE FOR THIS FILE: every assertion traces to the headers of depositNotifications.ts /
 * recordProjections.ts.
 *
 *   1. the Android decision, from the OPENED row: a group not muted tells; a muted group is
 *      silent; a muted group rings for a mention only; a room is muted by its group; an edit,
 *      a public group, an own message tell nothing; an invitation and a pin follow the rule;
 *   2. the records: seen cursors advance only, a block shows without the conversation, an
 *      exemption is laid whole and a tombstone removes it.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeRecords } from "../helpers/accountRecords";
import {
  notificationMark,
  owedNotifications,
} from "@/infrastructure/delivery/depositNotifications";
import {
  advanceConversationSeen,
  setGroupBlockRecord,
  setGroupExemptRecord,
} from "@/core/use-cases/groups/groupAccountRecords";
import { sealRecord, openRecord, deriveRecordsRoot } from "@/data/crypto/v2/accountRecord";
import { TEST_SEED } from "../helpers/accountRecords";

const ME = "me";
const BOB = "bob";

describe("what a private group owes the person (Android, from the opened row)", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const conv = (id: string, type: string, model: string, mine: string | null = "ACCEPTED") => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(id, type, BOB, model);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES (?, ?, ?, ?, 't')`,
      )
      .run(`p-${id}`, id, ME, mine);
  };
  const msg = (id: string, c: string, sender: string, mentions?: string[]) =>
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, metadata)
         VALUES (?, ?, ?, 'x', 't', ?)`,
      )
      .run(id, c, sender, mentions ? JSON.stringify({ mentioned_user_ids: mentions }) : null);
  const mute = (c: string) =>
    f.raw
      .prepare(
        `INSERT INTO conversation_mutes (mute_id, conversation_id, user_id, muted_until, muted_at) VALUES (?, ?, ?, NULL, 't')`,
      )
      .run(`mu-${c}`, c, ME);
  const owedSince = async (mark: Awaited<ReturnType<typeof notificationMark>>) =>
    owedNotifications(f.db, ME, mark, await notificationMark(f.db));

  it("an unmuted group tells its newest message; a muted one is silent; a muted one rings for a mention", async () => {
    conv("g-open", "GROUP", "sender-keys");
    conv("g-muted", "GROUP", "sender-keys");
    conv("g-muted-mention", "GROUP", "sender-keys");
    mute("g-muted");
    mute("g-muted-mention");
    const mark = await notificationMark(f.db);
    msg("a1", "g-open", BOB);
    msg("a2", "g-open", BOB);
    msg("b1", "g-muted", BOB);
    msg("b2", "g-muted", BOB, ["someone-else"]);
    msg("c1", "g-muted-mention", BOB);
    msg("c2", "g-muted-mention", BOB, [ME]);
    // Every group's message carries its group's name as this device holds it (the composer
    // prefers it to the directory, rewritten after the pull). MUTATION: the mention clause
    // dropped from the mute test — c2 stays silent;
    // the mute not read — g-muted tells.
    expect(await owedSince(mark)).toEqual([
      {
        kind: "message",
        conversationId: "g-open",
        roomConversationId: null,
        messageId: "a2",
        senderUserId: BOB,
        groupName: "Group",
      },
      {
        kind: "mention",
        conversationId: "g-muted-mention",
        roomConversationId: null,
        messageId: "c2",
        senderUserId: BOB,
        groupName: "Group",
      },
    ]);
  });

  it("the Settings switch off tells nothing, a mention included; no settings row is on", async () => {
    conv("dm", "DIRECT", "sender-keys");
    conv("g", "GROUP", "sender-keys");
    let mark = await notificationMark(f.db);
    msg("m1", "dm", BOB);
    // No user_settings row: on, as the server reads it.
    expect((await owedSince(mark)).map(o => o.messageId)).toEqual(["m1"]);
    f.raw
      .prepare(`INSERT INTO user_settings (user_id, notifications_enabled) VALUES (?, 0)`)
      .run(ME);
    mark = await notificationMark(f.db);
    msg("m2", "dm", BOB);
    msg("m3", "g", BOB, [ME]);
    // MUTATION: the switch not read — the pull tells deposits with notifications off.
    expect(await owedSince(mark)).toEqual([]);
  });

  it("the mention clause is exactly: a GROUP message whose list holds this account, from someone else, not deleted", async () => {
    conv("dm-muted", "DIRECT", "sender-keys");
    conv("g-muted", "GROUP", "sender-keys");
    conv("g-open", "GROUP", "sender-keys");
    mute("dm-muted");
    mute("g-muted");
    const mark = await notificationMark(f.db);
    // A DM has no mentions: a body that says so rings nothing in a muted DM.
    msg("d1", "dm-muted", BOB, [ME]);
    // Others named, not this account; this account among several; the list inside other metadata.
    msg("g1", "g-muted", BOB, ["x", "y"]);
    msg("g2", "g-muted", BOB, ["x", ME, "y"]);
    // Own, and deleted: told to nobody, whatever they name.
    msg("g3", "g-muted", ME, [ME]);
    msg("g4", "g-muted", BOB, [ME]);
    f.raw.prepare(`UPDATE messages SET deleted_at = 't' WHERE message_id = 'g4'`).run();
    // An unmuted group tells a mention as a mention (the post then skips the native mute check,
    // which JS has already judged), and a message that names nobody as a message.
    msg("o1", "g-open", BOB, [ME]);
    // MUTATIONS: the `<> 'DIRECT'` guard dropped (d1 rings); the comparison bound to the wrong
    // id or any element accepted (g1 rings); `json_each` read as the first element only (g2 is
    // silent); the sender or deleted test dropped (g3, g4 ring); the SELECT's flag always 0 (o1
    // reads as a plain message).
    expect(await owedSince(mark)).toEqual([
      {
        kind: "mention",
        conversationId: "g-muted",
        roomConversationId: null,
        messageId: "g2",
        senderUserId: BOB,
        groupName: "Group",
      },
      {
        kind: "mention",
        conversationId: "g-open",
        roomConversationId: null,
        messageId: "o1",
        senderUserId: BOB,
        groupName: "Group",
      },
    ]);
  });

  it("a room is muted by its group, and a mention in it still rings; a room's message names its group and the room, as a wake does", async () => {
    conv("g", "GROUP", "sender-keys");
    conv("room", "CHANNEL", "sender-keys");
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r1', 'room', 'g', 'Room', ?, 't')`,
      )
      .run(BOB);
    mute("g");
    const mark = await notificationMark(f.db);
    msg("r-plain", "room", BOB);
    expect(await owedSince(mark)).toEqual([]);
    const mark2 = await notificationMark(f.db);
    msg("r-mention", "room", BOB, [ME]);
    // MUTATION: the parent group's mute not read — the plain room message above rings.
    expect(await owedSince(mark2)).toEqual([
      {
        kind: "mention",
        conversationId: "g",
        roomConversationId: "room",
        messageId: "r-mention",
        senderUserId: BOB,
        groupName: "Group",
        roomName: "Room",
      },
    ]);
  });

  it("an own message, a deleted one, a public group and a mention of someone else tell nothing", async () => {
    conv("g", "GROUP", "sender-keys");
    conv("pub", "GROUP", "archive");
    const mark = await notificationMark(f.db);
    msg("own", "g", ME, [ME]);
    msg("del", "g", BOB);
    f.raw.prepare(`UPDATE messages SET deleted_at = 't' WHERE message_id = 'del'`).run();
    msg("pub1", "pub", BOB, [ME]);
    expect(await owedSince(mark)).toEqual([]);
  });

  it("a metadata that is not JSON mentions nobody and breaks nothing", async () => {
    conv("g", "GROUP", "sender-keys");
    mute("g");
    const mark = await notificationMark(f.db);
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, metadata)
         VALUES ('bad', 'g', ?, 'x', 't', 'mentioned_user_ids not json')`,
      )
      .run(BOB);
    expect(await owedSince(mark)).toEqual([]);
  });

  it("names who wrote the newest message and who made the pin, so a group's text can say it", async () => {
    conv("g", "GROUP", "sender-keys");
    conv("dm", "DIRECT", "sender-keys");
    msg("old", "g", ME);
    const mark = await notificationMark(f.db);
    msg("g1", "g", BOB);
    msg("g2", "g", "carol");
    msg("d1", "dm", BOB);
    f.raw
      .prepare(
        `INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at) VALUES ('ps', 'g', 'old', 'dave', 't')`,
      )
      .run();
    // MUTATION: the sender read from the first message instead of the newest, `pinned_by` left out
    // of the pin's select, or the column not carried into the notification.
    expect(await owedSince(mark)).toEqual([
      {
        kind: "message",
        conversationId: "g",
        roomConversationId: null,
        messageId: "g2",
        senderUserId: "carol",
        groupName: "Group",
      },
      {
        kind: "message",
        conversationId: "dm",
        roomConversationId: null,
        messageId: "d1",
        senderUserId: BOB,
      },
      {
        kind: "pin",
        conversationId: "g",
        roomConversationId: null,
        messageId: "old",
        senderUserId: "dave",
        groupName: "Group",
      },
    ]);
  });

  it("a private group's invitation laid in is told once, as an invitation, muted or not; its later projection tells nothing", async () => {
    const mark = await notificationMark(f.db);
    mute("g-inv");
    // The follow's projection: the group and this account's PENDING row, in a later interval.
    conv("g-inv", "GROUP", "sender-keys", "PENDING");
    conv("g-pub", "GROUP", "archive", "PENDING");
    const to = await notificationMark(f.db);
    // MUTATION: the invitation handed in not told — a pulled `glog.invite` posts nothing.
    expect(
      await owedNotifications(f.db, ME, mark, to, [
        { conversationId: "g-inv", inviterUserId: BOB },
      ]),
    ).toEqual([
      {
        kind: "invitation",
        conversationId: "g-inv",
        roomConversationId: null,
        messageId: null,
        senderUserId: BOB,
      },
    ]);
    // MUTATION: the PENDING row of a private group told again — the invitation posts twice.
    expect(await owedNotifications(f.db, ME, mark, to)).toEqual([]);
    f.raw
      .prepare(`INSERT INTO user_settings (user_id, notifications_enabled) VALUES (?, 0)`)
      .run(ME);
    // MUTATION: the Settings switch not read for an invitation.
    expect(
      await owedNotifications(f.db, ME, to, to, [{ conversationId: "g-inv", inviterUserId: BOB }]),
    ).toEqual([]);
  });

  it('a plain room message and a room\'s pin name the group and the room: the title is "Group · Room"', async () => {
    conv("g", "GROUP", "sender-keys");
    conv("room", "CHANNEL", "sender-keys");
    f.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('r1', 'room', 'g', 'Room', ?, 't')`,
      )
      .run(BOB);
    msg("own-in-room", "room", ME);
    const mark = await notificationMark(f.db);
    msg("r1m", "room", BOB);
    f.raw
      .prepare(
        `INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at) VALUES ('pr', 'room', 'own-in-room', ?, 't')`,
      )
      .run(BOB);
    // MUTATION: a room named as its own conversation alone (no group) — the composer titles it
    // with the room's name only, and the group is lost from the notification.
    expect(await owedSince(mark)).toEqual([
      {
        kind: "message",
        conversationId: "g",
        roomConversationId: "room",
        messageId: "r1m",
        senderUserId: BOB,
        groupName: "Group",
        roomName: "Room",
      },
      {
        kind: "pin",
        conversationId: "g",
        roomConversationId: "room",
        messageId: "own-in-room",
        senderUserId: BOB,
        groupName: "Group",
        roomName: "Room",
      },
    ]);
  });

  it("a pin in a private group follows the mute, and a mention never lifts it", async () => {
    conv("g-open", "GROUP", "sender-keys");
    conv("g-muted", "GROUP", "sender-keys");
    mute("g-muted");
    msg("m-open", "g-open", ME);
    msg("m-muted", "g-muted", ME, [ME]);
    const mark = await notificationMark(f.db);
    for (const [id, c, m] of [
      ["p1", "g-open", "m-open"],
      ["p2", "g-muted", "m-muted"],
    ]) {
      f.raw
        .prepare(
          `INSERT INTO message_pins (pin_id, conversation_id, message_id, pinned_by, pinned_at) VALUES (?, ?, ?, ?, 't')`,
        )
        .run(id, c, m, BOB);
    }
    expect(await owedSince(mark)).toEqual([
      {
        kind: "pin",
        conversationId: "g-open",
        roomConversationId: null,
        messageId: "m-open",
        senderUserId: BOB,
        groupName: "Group",
      },
    ]);
  });
});

describe("the group records", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
  });
  afterEach(async () => {
    await f.close();
  });
  const seenOf = () =>
    f.raw
      .prepare(
        `SELECT last_seen_mention_at AS m, last_seen_reaction_at AS r FROM conversation_participants WHERE conversation_id = 'g' AND user_id = ?`,
      )
      .get(ME);
  const withMember = () => {
    f.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at)
         VALUES ('g', 'GROUP', 'ACTIVE', ?, 't', 't')`,
      )
      .run(BOB);
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES ('p', 'g', ?, 'ACCEPTED', 't')`,
      )
      .run(ME);
  };

  it("seen cursors only advance, in the record and in the row, and an unmoved cursor writes nothing", async () => {
    withMember();
    const h = makeRecords(f, { userId: ME });
    const deps = { records: h.sync };
    const T1 = "2026-11-01T10:00:00.000Z";
    const T2 = "2026-11-02T10:00:00.000Z";
    expect(
      await f.db.runInTransaction(tx =>
        advanceConversationSeen(deps, { conversationId: "g", mentionAt: T2, reactionAt: T1 }, tx),
      ),
    ).toBe(true);
    expect(seenOf()).toEqual({ m: T2, r: T1 });
    // MUTATION: a plain overwrite — the older instant rewinds the cursor and a read mention is unread again.
    expect(
      await f.db.runInTransaction(tx =>
        advanceConversationSeen(deps, { conversationId: "g", mentionAt: T1 }, tx),
      ),
    ).toBe(false);
    expect(await h.sync.read("group-seen", "g")).toEqual({ mention_at: T2, reaction_at: T1 });
    expect(seenOf()).toEqual({ m: T2, r: T1 });
  });

  it("the row's projection of a seen record only advances too: an older record laid later rewinds nothing", async () => {
    withMember();
    const { layConversationSeen } = await import("@/data/repositories/ParticipantRoomRepositories");
    const T1 = "2026-11-01T10:00:00.000Z";
    const T2 = "2026-11-02T10:00:00.000Z";
    const lay = (mention_at: string | null, reaction_at: string | null) =>
      f.db.runInTransaction(tx => layConversationSeen(tx, ME, "g", { mention_at, reaction_at }));
    await lay(T2, T2);
    // An older record of the same group, as another device's later put or a replay brings it.
    await lay(T1, T1);
    // MUTATION: the `< ?` guards dropped from the UPDATEs — the older instants rewind both
    // cursors and every read mention and reaction is unread again.
    expect(seenOf()).toEqual({ m: T2, r: T2 });
    // One cursor behind and one ahead move independently; an empty record writes nothing.
    await lay(T1, "2026-11-03T10:00:00.000Z");
    expect(seenOf()).toEqual({ m: T2, r: "2026-11-03T10:00:00.000Z" });
    await lay(null, null);
    expect(seenOf()).toEqual({ m: T2, r: "2026-11-03T10:00:00.000Z" });
  });

  it("a seen record laid before the member row exists is not lost: the applier lays it with layConversationSeen", async () => {
    const h = makeRecords(f, { userId: ME });
    const T = "2026-11-02T10:00:00.000Z";
    await f.db.runInTransaction(tx =>
      advanceConversationSeen({ records: h.sync }, { conversationId: "g", mentionAt: T }, tx),
    );
    withMember();
    const { layConversationSeen } = await import("@/data/repositories/ParticipantRoomRepositories");
    await f.db.runInTransaction(tx =>
      layConversationSeen(tx, ME, "g", { mention_at: T, reaction_at: null }),
    );
    expect(seenOf()).toEqual({ m: T, r: null });
  });

  it("a block shows with its name though the conversation is gone, and an unblock removes it", async () => {
    const h = makeRecords(f, { userId: ME });
    await f.db.runInTransaction(tx =>
      setGroupBlockRecord(
        { records: h.sync },
        { conversationId: "gone", blocked: true, name: "Club" },
        tx,
      ),
    );
    // MUTATION: the erase guard applied to the block — a blocked (left, erased) group shows no block.
    expect(
      f.raw
        .prepare(`SELECT conversation_id AS c, name AS n FROM group_blocks WHERE user_id = ?`)
        .all(ME),
    ).toEqual([{ c: "gone", n: "Club" }]);
    await f.db.runInTransaction(tx =>
      setGroupBlockRecord({ records: h.sync }, { conversationId: "gone", blocked: false }, tx),
    );
    expect(f.raw.prepare(`SELECT COUNT(*) AS n FROM group_blocks`).get()).toEqual({ n: 0 });
  });

  it("an exemption is laid whole, and all flags off is a tombstone that leaves no row", async () => {
    withMember();
    const h = makeRecords(f, { userId: ME });
    const rowOf = () =>
      f.raw
        .prepare(
          `SELECT ghost_trail_exempt AS g, voice_mask_exempt AS v, wallet_cloak_exempt AS w FROM conversation_privacy_exceptions WHERE conversation_id = 'g' AND user_id = ?`,
        )
        .get(ME);
    await f.db.runInTransaction(tx =>
      setGroupExemptRecord(
        { records: h.sync },
        {
          conversationId: "g",
          ghostTrail: true,
          walletCloak: false,
          voiceMask: true,
          setAt: 1_762_560_000_000,
        },
        tx,
      ),
    );
    expect(rowOf()).toEqual({ g: 1, v: 1, w: 0 });
    await f.db.runInTransaction(tx =>
      setGroupExemptRecord(
        { records: h.sync },
        {
          conversationId: "g",
          ghostTrail: false,
          walletCloak: false,
          voiceMask: false,
          setAt: 1_762_560_001_000,
        },
        tx,
      ),
    );
    expect(rowOf()).toBeUndefined();
    expect(await h.sync.read("group-exempt", "g")).toBeNull();
  });

  it("the three kinds seal, open and refuse a malformed body by name", () => {
    const root = deriveRecordsRoot(TEST_SEED);
    const bodies = [
      ["group-seen", { mention_at: null, reaction_at: "2026-11-01T10:00:00.000Z" }],
      ["group-block", { blocked: true, name: "Club" }],
      ["group-exempt", { ghost_trail: true, wallet_cloak: false, voice_mask: false, set_at: 5 }],
    ] as const;
    for (const [kind, body] of bodies) {
      const sealed = sealRecord({ root, userId: ME, kind, key: "g", setAt: 7, body });
      const opened = openRecord({
        root,
        userId: ME,
        recordId: sealed.recordId,
        blob: sealed.blob,
        kind,
        key: "g",
      } as never);
      expect(opened.body).toEqual(body);
    }
    expect(() =>
      sealRecord({
        root,
        userId: ME,
        kind: "group-seen",
        key: "g",
        setAt: 7,
        body: { mention_at: "yesterday", reaction_at: null },
      }),
    ).toThrow(/record-malformed/);
  });
});
