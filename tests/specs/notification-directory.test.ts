/**
 * The notification directory, the names a content-free push is
 * composed into on the device.
 *
 *   - its names are the ones the UI draws (`peerDisplayName`): a verified handle,
 *     an unverified claim, a vanished account and a profile that has not arrived
 *     each give the same text here as on screen;
 *   - it is built from the real schema (real SQLite, the real repository);
 *   - the writer writes at start, coalesces a burst into one write, skips an
 *     unchanged directory, makes one more pass for a change during a write, and
 *     writes nothing after `stop()` (which waits for the write in flight).
 */
import { NotificationDirectoryRepository } from "@/data/repositories/NotificationDirectoryRepository";
import {
  NOTIFY_DIRECTORY_SETTLE_MS,
  NOTIFY_DIRECTORY_TOPICS,
  NotificationDirectoryWriter,
  type NotificationDirectoryWriterDeps,
} from "@/infrastructure/notify/NotificationDirectoryWriter";
import {
  buildNotificationDirectory,
  serializeNotificationDirectory,
  type DirectorySnapshot,
  type DirectoryUserRow,
} from "@/infrastructure/notify/notificationDirectory";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

/** The clock of every snapshot: 2026-11-13T12:00:00Z. */
const NOW_MS = Date.parse("2026-11-13T12:00:00.000Z");

const user = (over: Partial<DirectoryUserRow> & { user_id: string }): DirectoryUserRow => ({
  display_name: null,
  username: null,
  handle_verified_for: null,
  profile_state: null,
  deleted_at: null,
  ...over,
});

describe("buildNotificationDirectory: the names are the UI's names", () => {
  const people: DirectoryUserRow[] = [
    user({ user_id: "named", display_name: "Maria", profile_state: null }),
    user({ user_id: "verified", username: "nikos", handle_verified_for: "nikos" }),
    user({
      user_id: "claimed",
      username: "eve",
      handle_verified_for: null,
      profile_state: "signer-unknown",
    }),
    user({ user_id: "waiting", profile_state: "profile-grant-missing" }),
    user({ user_id: "stub" }),
    user({ user_id: "gone", username: "[deleted]" }),
    user({ user_id: "gone2", display_name: "Old", deleted_at: "2026-10-01T00:00:00Z" }),
  ];
  const snapshot: DirectorySnapshot = {
    conversations: [],
    rooms: [],
    users: people,
    pending: [],
    mutes: [],
    nowMs: NOW_MS,
  };

  it.each(people.map(p => [p.user_id, p] as const))("%s is peerDisplayName's text", (id, row) => {
    expect(buildNotificationDirectory(snapshot).users[id]).toBe(peerDisplayName(row));
  });

  it("gives the privacy placeholders, never a claimed handle", () => {
    const { users } = buildNotificationDirectory(snapshot);
    expect(users.claimed).toBe("Profile unavailable");
    expect(users.waiting).toBe("User");
    expect(users.stub).toBe("User");
    expect(users.gone).toBe("Deleted Account");
    expect(JSON.stringify(users)).not.toContain("eve");
  });

  it("names a DIRECT conversation for the other person, a group by its name or 'Group', a room by its name", () => {
    const dir = buildNotificationDirectory({
      users: people,
      conversations: [
        { conversation_id: "d1", conversation_type: "DIRECT", name: null, peer_user_id: "named" },
        { conversation_id: "d2", conversation_type: "DIRECT", name: null, peer_user_id: "claimed" },
        {
          conversation_id: "g1",
          conversation_type: "GROUP",
          name: "Book club",
          peer_user_id: null,
        },
        { conversation_id: "g2", conversation_type: "GROUP", name: null, peer_user_id: null },
      ],
      rooms: [{ room_conversation_id: "r1", parent_group_id: "g1", name: "general" }],
      pending: [],
      mutes: [],
      nowMs: NOW_MS,
    });
    expect(dir.conversations).toEqual({
      d1: { kind: "direct", title: "Maria" },
      d2: { kind: "direct", title: "Profile unavailable" },
      g1: { kind: "group", title: "Book club" },
      g2: { kind: "group", title: "Group" },
      r1: { kind: "room", title: "general", parentGroupId: "g1" },
    });
  });

  it("maps a waiting participant to who it is, so a join request can be named", () => {
    const dir = buildNotificationDirectory({
      users: people,
      conversations: [],
      rooms: [],
      mutes: [],
      nowMs: NOW_MS,
      pending: [{ participant_id: "part-1", user_id: "named" }],
    });
    expect(dir.pendingParticipants).toEqual({ "part-1": "named" });
    expect(dir.users.named).toBe("Maria");
  });

  it.each([
    ["a stub", "stub"],
    ["a profile whose grant has not arrived", "waiting"],
    ["a profile that cannot be shown", "claimed"],
    ["a vanished account", "gone"],
  ])(
    "leaves out a waiting participant who is %s, so no placeholder is composed as a name",
    (_l, id) => {
      const dir = buildNotificationDirectory({
        users: people,
        conversations: [],
        rooms: [],
        mutes: [],
        nowMs: NOW_MS,
        pending: [
          { participant_id: "p-unknown", user_id: id },
          { participant_id: "p-named", user_id: "named" },
        ],
      });
      expect(dir.pendingParticipants).toEqual({ "p-named": "named" });
      // The users map keeps the placeholder: conversation titles use it.
      expect(dir.users[id]).toBe(peerDisplayName(people.find(p => p.user_id === id)));
    },
  );

  it("serializes the same content to the same bytes, whatever the order", () => {
    const a = buildNotificationDirectory({
      users: [user({ user_id: "b", display_name: "B" }), user({ user_id: "a", display_name: "A" })],
      conversations: [],
      rooms: [],
      pending: [],
      mutes: [],
      nowMs: NOW_MS,
    });
    const b = buildNotificationDirectory({
      users: [user({ user_id: "a", display_name: "A" }), user({ user_id: "b", display_name: "B" })],
      conversations: [],
      rooms: [],
      pending: [],
      mutes: [],
      nowMs: NOW_MS,
    });
    expect(serializeNotificationDirectory(a)).toBe(serializeNotificationDirectory(b));
  });
});

describe("contacts: the person-keyed entry the iPhone extension judges a deposit by", () => {
  const snap = (over: Partial<DirectorySnapshot>): DirectorySnapshot => ({
    nowMs: NOW_MS,
    users: [],
    pending: [],
    mutes: [],
    rooms: [],
    conversations: [
      { conversation_id: "d1", conversation_type: "DIRECT", name: null, peer_user_id: "ann" },
      { conversation_id: "d2", conversation_type: "DIRECT", name: null, peer_user_id: "bob" },
      { conversation_id: "g1", conversation_type: "GROUP", name: "Club", peer_user_id: null },
    ],
    ...over,
  });

  it("one entry per person of a DIRECT conversation, with that conversation, and none for a group", () => {
    const { contacts } = buildNotificationDirectory(snap({}));
    expect(contacts).toEqual({
      ann: { conversationId: "d1", muted: false },
      bob: { conversationId: "d2", muted: false },
    });
  });

  it("a mute is the device's own record: for ever is muted, a future end is muted until it, a past end is not muted", () => {
    // MUTATION: `muted` taken as "a mute row exists" — a mute that ended in the past keeps silencing a friend.
    const { contacts } = buildNotificationDirectory(
      snap({
        mutes: [
          { conversation_id: "d1", muted_until: null },
          { conversation_id: "d2", muted_until: "2026-11-13T12:00:00.001Z" },
          { conversation_id: "g1", muted_until: null },
        ],
      }),
    );
    expect(contacts.ann).toEqual({ conversationId: "d1", muted: true });
    expect(contacts.bob).toEqual({
      conversationId: "d2",
      muted: true,
      mutedUntil: "2026-11-13T12:00:00.001Z",
    });
    const past = buildNotificationDirectory(
      snap({ mutes: [{ conversation_id: "d1", muted_until: "2026-11-13T12:00:00.000Z" }] }),
    ).contacts;
    expect(past.ann).toEqual({ conversationId: "d1", muted: false });
  });

  it("a mute end that is not a time is refused, not read as no mute", () => {
    expect(() =>
      buildNotificationDirectory(snap({ mutes: [{ conversation_id: "d1", muted_until: "soon" }] })),
    ).toThrow("not a time");
  });

  it("two DIRECT conversations with one person: the lowest id", () => {
    const { contacts } = buildNotificationDirectory(
      snap({
        conversations: [
          { conversation_id: "d9", conversation_type: "DIRECT", name: null, peer_user_id: "ann" },
          { conversation_id: "d1", conversation_type: "DIRECT", name: null, peer_user_id: "ann" },
        ],
      }),
    );
    expect(contacts.ann.conversationId).toBe("d1");
  });

  it("is written sorted into the file, under `contacts`, with no version bump", () => {
    const dir = buildNotificationDirectory(snap({}));
    const parsed = JSON.parse(serializeNotificationDirectory(dir));
    expect(parsed.v).toBe(1);
    expect(Object.keys(parsed.contacts)).toEqual(["ann", "bob"]);
  });
});

describe("groups: the conversation-keyed entry the iPhone extension names and mutes a group deposit by", () => {
  const snap = (over: Partial<DirectorySnapshot>): DirectorySnapshot => ({
    nowMs: NOW_MS,
    users: [],
    pending: [],
    mutes: [],
    rooms: [],
    conversations: [
      { conversation_id: "d1", conversation_type: "DIRECT", name: null, peer_user_id: "ann" },
      { conversation_id: "g1", conversation_type: "GROUP", name: "Club", peer_user_id: null },
      { conversation_id: "g2", conversation_type: "GROUP", name: null, peer_user_id: null },
      { conversation_id: "g3", conversation_type: "GROUP", name: "", peer_user_id: null },
    ],
    ...over,
  });

  it("one entry per GROUP, keyed by its conversation id, named as the chat list draws it, none for a DM", () => {
    // MUTATION: a DIRECT conversation written as a group (a DM's id would name a deposit's group).
    const { groups } = buildNotificationDirectory(snap({}));
    expect(groups).toEqual({
      g1: { name: "Club", muted: false },
      g2: { name: "Group", muted: false },
      g3: { name: "Group", muted: false },
    });
  });

  it("a group's mute has a contact's shape: for ever, until a future end, and not at all once it has passed", () => {
    // MUTATION: `muted` taken as "a mute row exists" — a group whose mute ended stays silent.
    const { groups } = buildNotificationDirectory(
      snap({
        mutes: [
          { conversation_id: "g1", muted_until: null },
          { conversation_id: "g2", muted_until: "2026-11-13T12:00:00.001Z" },
          { conversation_id: "g3", muted_until: "2026-11-13T12:00:00.000Z" },
          { conversation_id: "d1", muted_until: null },
        ],
      }),
    );
    expect(groups.g1).toEqual({ name: "Club", muted: true });
    expect(groups.g2).toEqual({
      name: "Group",
      muted: true,
      mutedUntil: "2026-11-13T12:00:00.001Z",
    });
    expect(groups.g3).toEqual({ name: "Group", muted: false });
    expect(groups.d1).toBeUndefined();
  });

  it("a group's mute end that is not a time is refused, not read as no mute", () => {
    expect(() =>
      buildNotificationDirectory(snap({ mutes: [{ conversation_id: "g1", muted_until: "soon" }] })),
    ).toThrow("not a time");
  });

  it("a group's mute does not move onto a person's DM or the reverse", () => {
    const dir = buildNotificationDirectory(
      snap({ mutes: [{ conversation_id: "g1", muted_until: null }] }),
    );
    expect(dir.contacts.ann.muted).toBe(false);
    const dm = buildNotificationDirectory(
      snap({ mutes: [{ conversation_id: "d1", muted_until: null }] }),
    );
    expect(dm.contacts.ann.muted).toBe(true);
    expect(dm.groups.g1.muted).toBe(false);
  });

  it("is written sorted into the file, under `groups`, with no version bump, and never a message", () => {
    const parsed = JSON.parse(serializeNotificationDirectory(buildNotificationDirectory(snap({}))));
    expect(parsed.v).toBe(1);
    expect(Object.keys(parsed.groups)).toEqual(["g1", "g2", "g3"]);
    expect(Object.keys(parsed.groups.g1).sort()).toEqual(["muted", "name"]);
  });
});

describe("the writer keeps the groups current: created, renamed, muted, unmuted, left", () => {
  function groupHarness() {
    const state = {
      conversations: [
        { conversation_id: "g1", conversation_type: "GROUP", name: "Club", peer_user_id: null },
      ] as DirectorySnapshot["conversations"],
      mutes: [] as DirectorySnapshot["mutes"],
    };
    const handlers = new Map<string, () => void>();
    const writes: string[] = [];
    const pending: Array<() => void> = [];
    const writer = new NotificationDirectoryWriter({
      accountId: "acct",
      readSnapshot: async () => ({
        nowMs: NOW_MS,
        users: [],
        pending: [],
        rooms: [],
        conversations: state.conversations,
        mutes: state.mutes,
      }),
      write: async (_a, json) => void writes.push(json),
      subscribe: (topic, handler) => {
        handlers.set(topic, handler);
        return () => handlers.delete(topic);
      },
      schedule: (_ms, fn) => void pending.push(fn),
      run: (_l, work, onFailure) => void work().catch(onFailure),
    });
    const settle = async () => {
      while (pending.length) pending.shift()?.();
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
    };
    // What a change to a conversation emits (a rename, a mute projection, a join, a leave).
    const change = async () => {
      handlers.get("conversations_changed")?.();
      await settle();
    };
    const groups = () => JSON.parse(writes[writes.length - 1]).groups;
    return { writer, state, writes, change, settle, groups };
  }

  it("writes the group at start, then each rename, mute, unmute, creation and departure", async () => {
    const h = groupHarness();
    h.writer.start();
    await h.settle();
    expect(h.groups()).toEqual({ g1: { name: "Club", muted: false } });

    h.state.conversations = [{ ...h.state.conversations[0], name: "Club 2" }];
    await h.change();
    expect(h.groups()).toEqual({ g1: { name: "Club 2", muted: false } });

    h.state.mutes = [{ conversation_id: "g1", muted_until: null }];
    await h.change();
    expect(h.groups()).toEqual({ g1: { name: "Club 2", muted: true } });

    h.state.mutes = [];
    await h.change();
    expect(h.groups().g1.muted).toBe(false);

    h.state.conversations = [
      ...h.state.conversations,
      { conversation_id: "g2", conversation_type: "GROUP", name: "New", peer_user_id: null },
    ];
    await h.change();
    expect(Object.keys(h.groups())).toEqual(["g1", "g2"]);

    // Left or erased: the repository no longer lists it, so the next write drops it.
    h.state.conversations = h.state.conversations.filter(c => c.conversation_id !== "g1");
    await h.change();
    expect(Object.keys(h.groups())).toEqual(["g2"]);
    expect(h.writes).toHaveLength(6);
  });
});

describe("mutes ride on the conversation they belong to", () => {
  const base: DirectorySnapshot = {
    nowMs: NOW_MS,
    users: [],
    pending: [],
    mutes: [],
    conversations: [
      { conversation_id: "g1", conversation_type: "GROUP", name: "Club", peer_user_id: null },
      { conversation_id: "g2", conversation_type: "GROUP", name: "Other", peer_user_id: null },
    ],
    rooms: [{ room_conversation_id: "r1", parent_group_id: "g1", name: "general" }],
  };

  it("writes absent for an unmuted conversation, null for ever, the instant for a timed mute", () => {
    // MUTATION: writing `mutedUntil: undefined`/"" for a forever mute reads as not muted.
    const dir = buildNotificationDirectory({
      ...base,
      mutes: [
        { conversation_id: "g1", muted_until: null },
        { conversation_id: "r1", muted_until: "2099-01-01T00:00:00.000Z" },
      ],
    });
    expect("mutedUntil" in dir.conversations.g2).toBe(false);
    expect(dir.conversations.g1.mutedUntil).toBeNull();
    expect(dir.conversations.r1.mutedUntil).toBe("2099-01-01T00:00:00.000Z");
    const text = serializeNotificationDirectory(dir);
    expect(JSON.parse(text).conversations.g1).toHaveProperty("mutedUntil", null);
    expect(JSON.parse(text).conversations.g2).not.toHaveProperty("mutedUntil");
  });

  it("keeps an expired instant as written: the composer judges it against its clock", () => {
    const dir = buildNotificationDirectory({
      ...base,
      mutes: [{ conversation_id: "g2", muted_until: "2020-01-01T00:00:00.000Z" }],
    });
    expect(dir.conversations.g2.mutedUntil).toBe("2020-01-01T00:00:00.000Z");
  });

  it("writes nothing for a mute of a conversation the directory does not hold", () => {
    const dir = buildNotificationDirectory({
      ...base,
      mutes: [{ conversation_id: "gone", muted_until: null }],
    });
    expect(dir.conversations.gone).toBeUndefined();
  });

  it("a mute change rewrites the directory: the writer listens to the topic the mute projection emits", () => {
    // MUTATION: dropping conversations_changed from the topics leaves a mute unwritten.
    expect(NOTIFY_DIRECTORY_TOPICS).toContain("conversations_changed");
  });

  it("is read from conversation_mutes for this account only, rooms included", async () => {
    const db = makeTestDb();
    try {
      const ins = db.raw.prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at)
         VALUES (?, 'GROUP', ?, 'me', 't', 't')`,
      );
      ins.run("g", "Club");
      db.raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
           VALUES ('p', 'g', 'me', 't')`,
        )
        .run();
      db.raw
        .prepare(
          `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at) VALUES ('rid', 'r', 'g', 'general', 'me', 't')`,
        )
        .run();
      const mute = db.raw.prepare(
        `INSERT INTO conversation_mutes (mute_id, conversation_id, user_id, muted_until, muted_at)
         VALUES (?, ?, ?, ?, 't')`,
      );
      mute.run("m1", "g", "me", null);
      mute.run("m2", "r", "me", "2099-01-01T00:00:00.000Z");
      mute.run("m3", "g", "someone-else", null);
      const dir = buildNotificationDirectory(
        await new NotificationDirectoryRepository(db).readSnapshot("me"),
      );
      expect(dir.conversations.g.mutedUntil).toBeNull();
      expect(dir.conversations.r.mutedUntil).toBe("2099-01-01T00:00:00.000Z");
    } finally {
      db.close();
    }
  });
});

describe("NotificationDirectoryRepository: read from the real schema", () => {
  let db: TestDb;
  beforeEach(() => {
    db = makeTestDb();
  });
  afterEach(() => db.close());

  const addConv = (
    id: string,
    type: string,
    name: string | null,
    deletedAt: string | null = null,
  ) =>
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, name, created_by, created_at, updated_at, deleted_at)
         VALUES (?, ?, ?, 'me', 't', 't', ?)`,
      )
      .run(id, type, name, deletedAt);
  const addPart = (pid: string, conv: string, uid: string, leftAt: string | null = null) =>
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, left_at)
         VALUES (?, ?, ?, 't', ?)`,
      )
      .run(pid, conv, uid, leftAt);
  const addUser = (id: string, name: string | null) =>
    db.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, created_at, updated_at) VALUES (?, ?, 't', 't')`,
      )
      .run(id, name);

  it("lists the conversations the account is in, their rooms and the people it shares them with", async () => {
    addUser("me", "Me");
    addUser("ann", "Ann");
    addUser("bob", "Bob");
    addUser("stranger", "Stranger");
    addConv("dm", "DIRECT", null);
    addPart("p1", "dm", "me");
    addPart("p2", "dm", "ann");
    addConv("grp", "GROUP", "Club");
    addPart("p3", "grp", "me");
    addPart("p4", "grp", "bob");
    addConv("room", "CHANNEL", null);
    db.raw
      .prepare(
        `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
         VALUES ('rid', 'room', 'grp', 'general', 'me', 't')`,
      )
      .run();
    // Not the account's: a conversation it left, one deleted, one it was never in.
    addConv("left", "GROUP", "Left");
    addPart("p5", "left", "me", "2026-10-01");
    addPart("p6", "left", "stranger");
    addConv("dead", "GROUP", "Dead", "2026-10-02");
    addPart("p7", "dead", "me");
    addConv("other", "GROUP", "Other");
    addPart("p8", "other", "stranger");
    // A request to join the group: not a member yet, so it is the account's to name.
    addUser("asker", "Asker");
    addPart("p9", "grp", "asker");
    db.raw
      .prepare(
        `UPDATE conversation_participants SET acceptance_status = 'PENDING' WHERE participant_id = 'p9'`,
      )
      .run();

    const dir = buildNotificationDirectory(
      await new NotificationDirectoryRepository(db).readSnapshot("me"),
    );
    expect(Object.keys(dir.conversations).sort()).toEqual(["dm", "grp", "room"]);
    expect(dir.conversations.dm).toEqual({ kind: "direct", title: "Ann" });
    expect(dir.conversations.room).toEqual({
      kind: "room",
      title: "general",
      parentGroupId: "grp",
    });
    expect(Object.keys(dir.users).sort()).toEqual(["ann", "asker", "bob", "me"]);
    expect(dir.pendingParticipants).toEqual({ p9: "asker" });
    // The groups the account is in, by conversation id: not a DM, a room, one it left, one
    // deleted or one it was never in.
    expect(dir.groups).toEqual({ grp: { name: "Club", muted: false } });
  });
});

describe("NotificationDirectoryWriter", () => {
  const snapshot = (name: string): DirectorySnapshot => ({
    conversations: [],
    rooms: [],
    pending: [],
    mutes: [],
    nowMs: NOW_MS,
    users: [user({ user_id: "u1", display_name: name })],
  });

  function harness() {
    const handlers = new Map<string, () => void>();
    const writes: Array<{ accountId: string; json: string }> = [];
    const pending: Array<() => void> = [];
    let current = "Ann";
    const state = { holdWrites: false, releaseWrite: (): void => undefined };
    const deps: NotificationDirectoryWriterDeps = {
      accountId: "acct",
      readSnapshot: async () => snapshot(current),
      write: async (accountId, json) => {
        if (state.holdWrites) await new Promise<void>(r => (state.releaseWrite = r));
        writes.push({ accountId, json });
      },
      subscribe: (topic, handler) => {
        handlers.set(topic, handler);
        return () => handlers.delete(topic);
      },
      schedule: (ms, fn) => {
        expect(ms).toBe(NOTIFY_DIRECTORY_SETTLE_MS);
        pending.push(fn);
      },
      run: (_label, work, onFailure) => void work().catch(onFailure),
    };
    const writer = new NotificationDirectoryWriter(deps);
    return {
      writer,
      handlers,
      writes,
      pending,
      state,
      rename: (n: string) => (current = n),
      fire: (topic: string) => handlers.get(topic)?.(),
      settle: async () => {
        while (pending.length) pending.shift()?.();
        await new Promise(r => setImmediate(r));
        await new Promise(r => setImmediate(r));
      },
    };
  }

  it("writes the whole directory when it starts, and listens on both topics", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    expect(h.writes).toHaveLength(1);
    expect(h.writes[0].accountId).toBe("acct");
    expect(JSON.parse(h.writes[0].json).users).toEqual({ u1: "Ann" });
    expect([...h.handlers.keys()].sort()).toEqual(
      ["conversations_changed", "participants_changed", "rooms_changed", "users_changed"].sort(),
    );
  });

  it.each(["users_changed", "conversations_changed", "participants_changed", "rooms_changed"])(
    "a change on %s writes the directory again",
    async topic => {
      const h = harness();
      h.writer.start();
      await h.settle();
      h.rename("Anna");
      h.fire(topic);
      await h.settle();
      expect(h.writes).toHaveLength(2);
    },
  );

  it("coalesces a burst of changes into one write", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    h.rename("Anna");
    for (let i = 0; i < 20; i++) h.fire(i % 2 ? "users_changed" : "conversations_changed");
    expect(h.pending).toHaveLength(1);
    await h.settle();
    expect(h.writes).toHaveLength(2);
    expect(JSON.parse(h.writes[1].json).users).toEqual({ u1: "Anna" });
  });

  it("skips a write whose directory is the one already written", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    h.fire("users_changed");
    await h.settle();
    expect(h.writes).toHaveLength(1);
  });

  it("makes one more pass for a change that lands during a write", async () => {
    const h = harness();
    h.state.holdWrites = true;
    h.writer.start();
    await new Promise(r => setImmediate(r));
    h.rename("Anna");
    h.fire("users_changed");
    await h.settle(); // the timer fires while the first write is held
    h.state.holdWrites = false;
    h.state.releaseWrite();
    await h.settle();
    expect(h.writes.map(w => JSON.parse(w.json).users.u1)).toEqual(["Ann", "Anna"]);
  });

  it("writes nothing after stop(), and stop() waits for the write in flight", async () => {
    const h = harness();
    h.state.holdWrites = true;
    h.writer.start();
    await new Promise(r => setImmediate(r));
    let stopped = false;
    const stopping = h.writer.stop().then(() => (stopped = true));
    await new Promise(r => setImmediate(r));
    expect(stopped).toBe(false);
    h.state.releaseWrite();
    await stopping;
    expect(h.writes).toHaveLength(1);
    expect(h.handlers.size).toBe(0);
    h.rename("Anna");
    h.fire("users_changed");
    await h.settle();
    expect(h.writes).toHaveLength(1);
  });

  it("does not write for a change already scheduled when stop() came", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    h.rename("Anna");
    h.fire("users_changed"); // the timer is pending
    await h.writer.stop();
    await h.settle(); // ... and fires after the stop
    expect(h.writes).toHaveLength(1);
  });

  it("does not write what it read before stop() came", async () => {
    let releaseRead: () => void = () => undefined;
    const writes: string[] = [];
    const writer = new NotificationDirectoryWriter({
      accountId: "acct",
      readSnapshot: async () => {
        await new Promise<void>(r => (releaseRead = r));
        return snapshot("Ann");
      },
      write: async (_a, json) => void writes.push(json),
      subscribe: () => () => undefined,
      schedule: () => undefined,
      run: (_label, work, onFailure) => void work().catch(onFailure),
    });
    writer.start();
    await new Promise(r => setImmediate(r));
    const stopping = writer.stop();
    releaseRead();
    await stopping;
    expect(writes).toEqual([]);
  });

  it("writes again after a stop and a start, even for an unchanged directory (it may have been erased)", async () => {
    const h = harness();
    h.writer.start();
    await h.settle();
    await h.writer.stop();
    h.writer.start();
    await h.settle();
    expect(h.writes).toHaveLength(2);
  });

  it("reports a failed write and keeps listening", async () => {
    const failures: unknown[] = [];
    const base = harness();
    const writer = new NotificationDirectoryWriter({
      accountId: "acct",
      readSnapshot: async () => snapshot("Ann"),
      write: async () => {
        throw new Error("native refused");
      },
      subscribe: (topic, handler) => {
        base.handlers.set(topic, handler);
        return () => undefined;
      },
      schedule: (_ms, fn) => base.pending.push(fn),
      run: (_label, work, onFailure) =>
        void work().catch(err => {
          failures.push(err);
          onFailure(err);
        }),
    });
    writer.start();
    await base.settle();
    expect(failures).toHaveLength(1);
    expect(base.handlers.size).toBe(4);
  });
});

describe("badgeBase: the icon's badge the iPhone extension adds to (a deposit push carries no count)", () => {
  const base = { count: 4, at: 1_763_035_200_000 };
  const snap = (over: Partial<DirectorySnapshot> = {}): DirectorySnapshot => ({
    conversations: [],
    rooms: [],
    pending: [],
    mutes: [],
    nowMs: NOW_MS,
    users: [],
    ...over,
  });

  it("is written under `badgeBase` when the snapshot carries one, and absent otherwise", () => {
    const withBase = JSON.parse(
      serializeNotificationDirectory(buildNotificationDirectory(snap({ badgeBase: base }))),
    );
    expect(withBase.badgeBase).toEqual(base);
    expect(withBase.v).toBe(1);
    const without = JSON.parse(serializeNotificationDirectory(buildNotificationDirectory(snap())));
    expect("badgeBase" in without).toBe(false);
  });

  function badgeHarness(unread: { n: number }, clock: { t: number }, withBadge = true) {
    const writes: string[] = [];
    const pending: Array<() => void> = [];
    const deps: NotificationDirectoryWriterDeps = {
      accountId: "acct",
      readSnapshot: async () => snap(),
      write: async (_a, json) => void writes.push(json),
      badge: withBadge ? { unreadCount: async () => unread.n, now: () => clock.t } : undefined,
      subscribe: () => () => undefined,
      schedule: (_ms, fn) => void pending.push(fn),
      run: (_label, work, onFailure) => void work().catch(onFailure),
    };
    const writer = new NotificationDirectoryWriter(deps);
    const settle = async () => {
      for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r));
    };
    const last = () => JSON.parse(writes[writes.length - 1]).badgeBase;
    return { writer, writes, settle, last };
  }

  it("is seeded at start from the unread total the app sets on the icon, stamped with the clock", async () => {
    const h = badgeHarness({ n: 7 }, { t: 1000 });
    h.writer.start();
    await h.settle();
    expect(h.last()).toEqual({ count: 7, at: 1000 });
  });

  it("is rewritten at once whenever the app sets the badge, even to the same count (the time resets the extension's count)", async () => {
    const clock = { t: 1000 };
    const h = badgeHarness({ n: 7 }, clock);
    h.writer.start();
    await h.settle();
    clock.t = 2000;
    h.writer.badgeSet(3);
    await h.settle();
    expect(h.last()).toEqual({ count: 3, at: 2000 });
    clock.t = 3000;
    // MUTATION: a set to the count already written skipped as unchanged — the extension's count
    // would never start over.
    h.writer.badgeSet(3);
    await h.settle();
    expect(h.writes).toHaveLength(3);
    expect(h.last()).toEqual({ count: 3, at: 3000 });
  });

  it("a name change rewrites the directory with the base it already holds, not a new one", async () => {
    const clock = { t: 1000 };
    const h = badgeHarness({ n: 7 }, clock);
    h.writer.start();
    await h.settle();
    clock.t = 5000;
    h.writer.badgeSet(2);
    await h.settle();
    clock.t = 9000;
    await h.writer.stop();
    h.writer.start();
    await h.settle();
    // After a stop and start the base is seeded again (the file may have been erased).
    expect(h.last()).toEqual({ count: 7, at: 9000 });
  });

  it("a set before start or after stop writes nothing", async () => {
    const h = badgeHarness({ n: 7 }, { t: 1000 });
    h.writer.badgeSet(1);
    await h.settle();
    expect(h.writes).toHaveLength(0);
    h.writer.start();
    await h.settle();
    await h.writer.stop();
    const n = h.writes.length;
    h.writer.badgeSet(2);
    await h.settle();
    expect(h.writes).toHaveLength(n);
  });

  it("a build that shares no badge (Android) writes no badgeBase and ignores a set", async () => {
    const h = badgeHarness({ n: 7 }, { t: 1000 }, false);
    h.writer.start();
    await h.settle();
    h.writer.badgeSet(3);
    await h.settle();
    expect(h.writes).toHaveLength(1);
    expect("badgeBase" in JSON.parse(h.writes[0])).toBe(false);
  });
});

describe("ringKeys: what a ring push is opened with", () => {
  const base: DirectorySnapshot = {
    conversations: [],
    rooms: [],
    pending: [],
    mutes: [],
    nowMs: NOW_MS,
    users: [],
  };
  const key = (peer: string, generation: number) => ({
    peer_user_id: peer,
    key: Buffer.alloc(32, generation + peer.length).toString("base64"),
    generation,
  });

  it("is written sorted, with the mailbox, and absent from a build that shares none", () => {
    const text = serializeNotificationDirectory(
      buildNotificationDirectory({
        ...base,
        ring: {
          mailboxId: "9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90",
          keys: [key("bob", 0), key("al", 2), key("al", 1)],
        },
      }),
    );
    const parsed = JSON.parse(text);
    expect(parsed.ringKeys).toEqual([key("al", 1), key("al", 2), key("bob", 0)]);
    expect(parsed.ringMailboxId).toBe("9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90");
    const none = JSON.parse(serializeNotificationDirectory(buildNotificationDirectory(base)));
    expect("ringKeys" in none || "ringMailboxId" in none).toBe(false);
    // No mailbox yet: the keys, and no mailbox.
    const noMailbox = JSON.parse(
      serializeNotificationDirectory(
        buildNotificationDirectory({ ...base, ring: { mailboxId: null, keys: [key("al", 1)] } }),
      ),
    );
    expect(noMailbox.ringKeys).toHaveLength(1);
    expect("ringMailboxId" in noMailbox).toBe(false);
  });

  it("the writer reads the ring with the names and listens on the ring's topics", async () => {
    const handlers = new Map<string, () => void>();
    const writes: string[] = [];
    let keys = [key("al", 1)];
    const writer = new NotificationDirectoryWriter({
      accountId: "acct",
      readSnapshot: async () => base,
      write: async (_a, json) => void writes.push(json),
      subscribe: (topic, handler) => {
        handlers.set(topic, handler);
        return () => handlers.delete(topic);
      },
      schedule: (_ms, fn) => fn(),
      run: (_l, work, onFailure) => void work().catch(onFailure),
      ring: {
        read: async () => ({ mailboxId: "9f1c2b8e6a3d4e1f9b2a1c0d3e5f7a90", keys }),
        topics: ["contacts_changed", "mailbox_changed"],
      },
    });
    writer.start();
    await new Promise(r => setImmediate(r));
    expect(JSON.parse(writes[0]!).ringKeys).toEqual([key("al", 1)]);
    expect([...handlers.keys()]).toEqual(
      expect.arrayContaining([...NOTIFY_DIRECTORY_TOPICS, "contacts_changed", "mailbox_changed"]),
    );
    keys = [key("al", 1), key("cy", 0)];
    handlers.get("contacts_changed")!();
    await new Promise(r => setImmediate(r));
    expect(writes).toHaveLength(2);
    expect(JSON.parse(writes[1]!).ringKeys).toHaveLength(2);
    await writer.stop();
  });
});
