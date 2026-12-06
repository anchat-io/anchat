/**
 * Where the "New messages" divider goes.
 *
 * Two things decide it, and both have been wrong in shipped builds:
 *
 *   - `findUnreadBoundary` — ONE query replacing two sequential reads. Its job
 *     is to keep three outcomes DISTINGUISHABLE: never read, read up to here,
 *     and "the cursor stands somewhere nobody knows". Collapsing the third
 *     into the first is the false "New messages on every open".
 *   - `anchorForBoundary` — pure placement over the loaded window.
 *
 * The hook around them is React and is not covered here; these are the rules it
 * carries.
 */
import { ConversationParticipantRepository } from "@/data/repositories/ParticipantRoomRepositories";
import { anchorForBoundary, boundaryFromRow } from "@/shared/unreadDivider";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const THEM = "user-them";
const CONV = "conv-1";

// Positions (`created_seq`), which is what the divider compares. `sent_at` is
// left out on purpose: nothing about read state may depend on it.
function msg(id: string, senderId: string, createdSeq: number | null) {
  return { message_id: id, sender_id: senderId, created_seq: createdSeq } as never;
}

describe("anchorForBoundary", () => {
  // visibleMessages is NEWEST-FIRST, so the oldest is at the end.
  const window = [msg("m4", THEM, 4), msg("m3", THEM, 3), msg("m2", ME, 2), msg("m1", THEM, 1)];

  it("anchors at the FIRST unread, not the last", () => {
    // Read up to m1 → m3 and m4 are unread; the divider belongs above m3.
    expect(anchorForBoundary(window, ME, { kind: "after", seq: 1 })).toBe("m3");
  });

  it("never anchors on one of my own messages", () => {
    // Read up to m1 leaves m2 (mine) after the boundary too. You cannot have
    // unread yourself, so it must be skipped rather than becoming the divider.
    expect(anchorForBoundary(window, ME, { kind: "after", seq: 1 })).not.toBe("m2");
  });

  it("is STRICTLY after the boundary", () => {
    // A message exactly at the cursor has been read.
    expect(anchorForBoundary(window, ME, { kind: "after", seq: 3 })).toBe("m4");
  });

  it("anchors at the oldest incoming when nothing was ever read", () => {
    expect(anchorForBoundary(window, ME, { kind: "unread" })).toBe("m1");
  });

  it("shows NO divider when the boundary is unknowable", () => {
    // kind:"none" is the cursor-row-missing and read-failed case. It must not
    // behave like "never read", which would put a divider above everything.
    expect(anchorForBoundary(window, ME, { kind: "none" })).toBeNull();
  });

  it("shows no divider when everything is read", () => {
    expect(anchorForBoundary(window, ME, { kind: "after", seq: 99 })).toBeNull();
  });

  it("shows no divider in a window of only my own messages", () => {
    expect(anchorForBoundary([msg("a", ME, 1)], ME, { kind: "unread" })).toBeNull();
  });
});

describe("boundaryFromRow", () => {
  it("reads a missing participant row as never read", () => {
    expect(boundaryFromRow(null)).toEqual({ kind: "unread" });
  });

  it("reads a null cursor as never read", () => {
    expect(boundaryFromRow({ cursor_id: null, cursor_seq: null })).toEqual({ kind: "unread" });
  });

  it("reads a cursor with no known position as no-boundary, not never-read", () => {
    // Treating this as "unread" puts a divider above the whole conversation on
    // every open.
    expect(boundaryFromRow({ cursor_id: "deleted", cursor_seq: null })).toEqual({
      kind: "none",
    });
  });

  it("reads a complete row as the boundary", () => {
    expect(boundaryFromRow({ cursor_id: "m1", cursor_seq: 7 })).toEqual({ kind: "after", seq: 7 });
  });
});

describe("findUnreadBoundary", () => {
  let db: TestDb;
  let repo: ConversationParticipantRepository;

  beforeEach(() => {
    db = makeTestDb();
    repo = new ConversationParticipantRepository(db);
  });
  afterEach(() => db.close());

  async function addParticipant(
    cursorId: string | null,
    cursorSeq: number | null = null,
  ): Promise<void> {
    await db.execute(
      `INSERT INTO conversation_participants
         (participant_id, conversation_id, user_id, joined_at, last_read_message_id, last_read_seq)
       VALUES ('p1', ?, ?, '2026-08-26T09:00:00.000Z', ?, ?)`,
      [CONV, ME, cursorId, cursorSeq],
    );
  }

  async function addMessage(id: string, sentAt: string): Promise<void> {
    await db.execute(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES (?, ?, ?, 'x', ?)`,
      [id, CONV, THEM, sentAt],
    );
  }

  it("returns the cursor AND its position in one read", async () => {
    await addMessage("m1", "2026-08-26T10:10:00.000Z");
    await addParticipant("m1", 7);

    expect(await repo.findUnreadBoundary(CONV, ME)).toEqual({
      cursor_id: "m1",
      cursor_seq: 7,
    });
  });

  it("reports a null cursor as never read", async () => {
    await addParticipant(null);

    expect(await repo.findUnreadBoundary(CONV, ME)).toEqual({
      cursor_id: null,
      cursor_seq: null,
    });
  });

  it("distinguishes an UNPLACED cursor from never read", async () => {
    // The cursor's position is unknown. cursor_id present, position null.
    // The caller reads this as "no divider"; reading it as "never read" is the
    // false all-unread divider this shape exists to prevent.
    await addParticipant("deleted-message");

    expect(await repo.findUnreadBoundary(CONV, ME)).toEqual({
      cursor_id: "deleted-message",
      cursor_seq: null,
    });
  });

  it("returns null when there is no participant row at all", async () => {
    expect(await repo.findUnreadBoundary(CONV, ME)).toBeNull();
  });

  it("does not read another user's cursor", async () => {
    await addMessage("m1", "2026-08-26T10:10:00.000Z");
    await addParticipant("m1", 7);

    expect(await repo.findUnreadBoundary(CONV, THEM)).toBeNull();
  });
});
