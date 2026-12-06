/**
 * Seen on a Pixel: in a group some members were drawn with NO name while
 * their device had not handed over its profile key yet. Waiting for that key is by design; the
 * blank is the bug.
 *
 * Why it was blank: a private group's projection laid its member rows without the `users` stub
 * every writer of a participant row owes (`userStub.ts`). The bubble's sender, the reply quote
 * and the member list all read the member through a join on `users`, so a member with no row was
 * nothing: the bubble drew no name line, the list skipped the row. `ProfileSync` still asked for
 * the profile (it reads participants with a LEFT JOIN), logged `profile.grant_missing`, and had no
 * row to record the state on.
 *
 * Held here:
 *  - the name resolver's order, per conversation kind: the profile's display name, else a
 *    VERIFIED handle (the only `@username` this device may draw: the server holds a tag of the
 *    name, never the name, and a username inside a profile is a claim until checked), else the
 *    neutral placeholder; a member with no row at all is the placeholder, never blank;
 *  - the projection makes the stub, so the member has a row from the start;
 *  - a device that projected before the fix gets the stub when the profile's state lands, and a
 *    stranger (no participant row) still gets no row.
 */
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { PROFILE_WANTED, ensureStubOfParticipant } from "@/data/repositories/userStub";
import { projectPrivateGroupHead } from "@/infrastructure/grouplog/projection";
import { setProfileState } from "@/infrastructure/profile/profileRows";
import { peerDisplayName } from "@/shared/formatters/userDisplay";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const GROUP_MEMBER = "Group member";
const USER = "User";

const named = { display_name: "Marta K", username: "marta", handle_verified_for: "marta" };
const handleOnly = {
  display_name: null,
  username: "marta",
  handle_verified_for: "marta",
  profile_state: "profile-grant-missing",
};
const claimOnly = { ...handleOnly, handle_verified_for: null };
const stubRow = {
  display_name: null,
  username: null,
  handle_verified_for: null,
  profile_state: "profile-grant-missing",
};

describe("the name a member is drawn by: profile name, then a verified handle, then neutral", () => {
  // A public and a private group draw names alike: in neither is the username a server fact on
  // this device, so the order and the placeholder are the group's ("Group member").
  it.each([
    ["a direct message", false, USER],
    ["a private group", true, GROUP_MEMBER],
    ["a public group", true, GROUP_MEMBER],
  ])("%s", (_kind, inGroup, neutral) => {
    // MUTATION: the display name not first — a profile's name replaced by the handle.
    expect(peerDisplayName({ ...named, profile_state: null }, inGroup)).toBe("Marta K");
    // MUTATION: the verified handle skipped — the placeholder drawn though the name is proven.
    expect(peerDisplayName(handleOnly, inGroup)).toBe("marta");
    // MUTATION: `handle_verified_for` not compared — a blob's claimed name drawn as the member's.
    expect(peerDisplayName(claimOnly, inGroup)).toBe(neutral);
    expect(peerDisplayName(stubRow, inGroup)).toBe(neutral);
  });

  it("a member this device holds no row for is the placeholder, never blank", () => {
    // MUTATION: a missing row drawn as "User" in a group, or as "" — the bubble's sender line
    // and the reply quote read a member they could not find.
    expect(peerDisplayName(undefined, true)).toBe(GROUP_MEMBER);
    expect(peerDisplayName(null, true)).toBe(GROUP_MEMBER);
    expect(peerDisplayName(undefined, false)).toBe(USER);
  });

  it("the profile arriving replaces the placeholder: the same row, now holding a name", () => {
    expect(peerDisplayName(stubRow, true)).toBe(GROUP_MEMBER);
    expect(
      peerDisplayName({ ...stubRow, display_name: "Marta K", profile_state: null }, true),
    ).toBe("Marta K");
  });
});

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const usersRow = (id: string) =>
  db.raw.prepare(`SELECT user_id, profile_state FROM users WHERE user_id = ?`).get(id) as
    { user_id: string; profile_state: string | null } | undefined;

const member = (userId: string, role: string) => ({
  userId,
  accountPublicKey: new Uint8Array(32),
  role,
  status: "ACCEPTED",
  joinedAtSeq: 0,
});

const head = (members: ReturnType<typeof member>[]) => ({
  suite: 1,
  conversationId: "g1",
  seq: 1,
  prevStateHash: new Uint8Array(32),
  kind: "create",
  members,
  settings: {
    name: "G",
    description: "",
    avatar: null,
    screenshotBlock: false,
    memberListHidden: false,
    backgroundId: "",
    settingsJson: "",
  },
  rooms: [],
  tierCerts: [],
  proof: null,
  authorUserId: "me",
  createdAt: "2026-12-02T10:00:00.000Z",
});

describe("a private group's projection gives every member a row", () => {
  it("a member the device knows only by id gets a stub in its named state, and is asked for", async () => {
    await db.runInTransaction(tx =>
      projectPrivateGroupHead(
        "g1",
        head([member("me", "OWNER"), member("marta", "MEMBER")]) as never,
        null,
        "me",
        tx as never,
        { atMs: new Map(), formerMembers: new Map(), nowMs: Date.now(), missedSinceMs: null },
      ),
    );
    // MUTATION: `ensureUserStubs` not called in `upsertMember` — no row, a nameless bubble.
    expect(usersRow("marta")).toEqual({
      user_id: "marta",
      profile_state: "profile-grant-missing",
    });
    // MUTATION: no PROFILE_WANTED — the stub waits for the next sweep to be asked for.
    expect(db.emitted.map(e => e.topic)).toContain(PROFILE_WANTED);
    expect(db.emitted).toContainEqual({ topic: "users_changed", payload: { userId: "marta" } });
  });

  it("a member who holds a profile keeps it: the stub never overwrites", async () => {
    db.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, profile_version, created_at, updated_at)
         VALUES ('marta', 'Marta K', 3, 't', 't')`,
      )
      .run();
    await db.runInTransaction(tx =>
      projectPrivateGroupHead(
        "g1",
        head([member("me", "OWNER"), member("marta", "MEMBER")]) as never,
        null,
        "me",
        tx as never,
        { atMs: new Map(), formerMembers: new Map(), nowMs: Date.now(), missedSinceMs: null },
      ),
    );
    const r = db.raw
      .prepare(`SELECT display_name, profile_state FROM users WHERE user_id = 'marta'`)
      .get();
    expect(r).toEqual({ display_name: "Marta K", profile_state: null });
  });
});

describe("a member laid before the fix gets the row when the state of their profile lands", () => {
  const participant = (userId: string) => {
    db.raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
         VALUES ('g1', 'GROUP', 'me', 't', 't')`,
      )
      .run();
    db.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at)
         VALUES (?, 'g1', ?, 't')`,
      )
      .run(`g1:${userId}`, userId);
  };

  // What `ProfileSync` does with a named state: the stub first, then the state.
  const landState = (userId: string, state: string) =>
    db.runInTransaction(async tx => {
      await ensureStubOfParticipant(tx as never, userId, "2026-12-02T10:00:00.000Z");
      await setProfileState(tx as never, userId, state as never);
    });

  it("a participant with no row: a stub, in the state the server's answer named", async () => {
    participant("marta");
    await landState("marta", "profile-not-published");
    // MUTATION: `ensureStubOfParticipant` returns early — the state has no row and the member
    // stays blank until a new head is projected.
    expect(usersRow("marta")).toEqual({
      user_id: "marta",
      profile_state: "profile-not-published",
    });
    expect(db.emitted).toContainEqual({ topic: "users_changed", payload: { userId: "marta" } });
  });

  it("a stranger (no participant row) still gets no row", async () => {
    await landState("stranger", "profile-grant-missing");
    // MUTATION: the participant check dropped — a profile screen's id becomes a users row.
    expect(usersRow("stranger")).toBeUndefined();
  });
});

describe("a public group's history: a sender who left before this device joined", () => {
  // Seen on a phone (public group, archive path): the server's snapshot lists the CURRENT
  // members only, so a sender who left has no participant row here, and before this no `users`
  // row: the window's bundled sender was null and the bubble drew no name line at all.
  const archived = (sender: string) => ({
    message_id: "m1",
    conversation_id: "pub1",
    sender_id: sender,
    encrypted_content: "archived-payload",
    content_type: "TEXT",
    encryption_version: 2,
    sent_at: "2026-12-02T09:00:00.000Z",
    version_id: null,
    server_seq: 1,
    created_seq: 1,
    server_timestamp: 1_764_666_000_000,
    is_forwarded: false,
    is_edited: false,
  });

  it("lands with a stub, and the bubble's sender is the group's placeholder", async () => {
    const messages = new MessageRepository(db as never);
    await messages.upsertFromSync(archived("gone") as never, db.tx() as never);
    // MUTATION: `ensureUserStubs` not called in `upsertFromSync` — no row, a nameless bubble.
    expect(usersRow("gone")).toEqual({ user_id: "gone", profile_state: "profile-grant-missing" });
    // A former member is no relation and is not asked about (profile-sync-apply.test.ts holds
    // that the sweep never fetches them): the stub is for the name line alone.
    // MUTATION: PROFILE_WANTED emitted for the sender — a sweep woken for nobody it may ask.
    expect(db.emitted.map(e => e.topic)).not.toContain(PROFILE_WANTED);

    const [row] = await messages.listByConversationEnriched("pub1", { lo: 0, hi: null });
    const sender = (row as { sender: Parameters<typeof peerDisplayName>[0] }).sender;
    expect(sender).not.toBeNull();
    expect(peerDisplayName(sender, true)).toBe(GROUP_MEMBER);
  });

  it("a sender who holds a profile keeps it", async () => {
    db.raw
      .prepare(
        `INSERT INTO users (user_id, display_name, profile_version, created_at, updated_at)
         VALUES ('marta', 'Marta K', 3, 't', 't')`,
      )
      .run();
    await new MessageRepository(db as never).upsertFromSync(
      archived("marta") as never,
      db.tx() as never,
    );
    expect(
      db.raw.prepare(`SELECT display_name, profile_state FROM users WHERE user_id = 'marta'`).get(),
    ).toEqual({ display_name: "Marta K", profile_state: null });
    expect(db.emitted.map(e => e.topic)).not.toContain(PROFILE_WANTED);
  });
});
