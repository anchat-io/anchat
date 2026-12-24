/**
 * A read cursor stands at a POSITION the server assigned, carried with it
 * (migrations 0067/0068).
 *
 * Two bugs, one cause. A restored phone showed no unread counts in any direct
 * chat or private group: every unread query looked the cursor's message up to
 * learn where it stood, and the history floor keeps that message off a new
 * device. And the position it looked up was `sent_at` — a time the SENDER
 * chooses: a message dated in the future pinned every reader's cursor, and a
 * message written offline yesterday, delivered today, landed behind the
 * reader's cursor and never counted as unread though nobody had seen it.
 *
 * Now: every message has `created_seq`, its place in the conversation, assigned
 * by the server once and never moved; the cursor carries `last_read_seq`.
 */
import {
  ConversationParticipantRepository,
  type ParticipantSyncInput,
} from "@/data/repositories/ParticipantRoomRepositories";
import { MessageRepository, type ServerMessageInput } from "@/data/repositories/MessageRepository";
import { purgeUserLocally } from "@/infrastructure/sync/applyHandlers/account";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const THEM = "user-them";
const CONV = "conv-1";

// The message the account's cursor names: sent before this device existed,
// so never on it.
const CURSOR_ID = "m-before-this-device";
const CURSOR_SEQ = 40;

let db: TestDb;
let participants: ConversationParticipantRepository;
let messages: MessageRepository;

beforeEach(async () => {
  db = makeTestDb();
  participants = new ConversationParticipantRepository(db);
  messages = new MessageRepository(db as never);
  await db.execute(
    `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
     VALUES (?, 'DIRECT', ?, 't', 't')`,
    [CONV, ME],
  );
});
afterEach(() => db.close());

/** A message as sync delivers it: placed by the server. */
function incoming(
  id: string,
  createdSeq: number | null,
  over: Partial<ServerMessageInput> = {},
): ServerMessageInput {
  return {
    message_id: id,
    conversation_id: CONV,
    sender_id: THEM,
    encrypted_content: "x",
    content_type: "TEXT",
    encryption_version: 4,
    sent_at: "2026-09-24T12:00:00.000Z",
    server_seq: createdSeq ?? 0,
    created_seq: createdSeq,
    server_timestamp: 0,
    version_id: "0".repeat(32),
    ...over,
  };
}

async function deliver(m: ServerMessageInput): Promise<void> {
  await messages.upsertFromSync(m, db.tx() as never);
}

function row(over: Partial<ParticipantSyncInput>): ParticipantSyncInput {
  return {
    participant_id: "p-me",
    conversation_id: CONV,
    user_id: ME,
    role: "MEMBER",
    acceptance_status: "ACCEPTED",
    joined_at: "2026-09-01T00:00:00.000Z",
    left_at: null,
    invited_by: null,
    requested_by: null,
    last_read_at: null,
    last_read_message_id: null,
    last_read_seq: null,
    join_seq: null,
    last_seen_reaction_at: null,
    last_seen_mention_at: null,
    ghost_trail_exempt: null,
    server_seq: 5,
    ...over,
  };
}

function cursor(): { id: string | null; seq: number | null } {
  return db.raw
    .prepare(
      `SELECT last_read_message_id AS id, last_read_seq AS seq
         FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(CONV, ME) as { id: string | null; seq: number | null };
}

function createdSeqOf(id: string): number | null {
  const r = db.raw.prepare(`SELECT created_seq FROM messages WHERE message_id = ?`).get(id) as
    { created_seq: number | null } | undefined;
  return r?.created_seq ?? null;
}

describe("a cursor whose message this device does not hold", () => {
  it("still counts what came after it", async () => {
    await deliver(incoming("m-after-1", 41));
    await deliver(incoming("m-after-2", 42));
    await participants.upsertFromSync(
      row({ last_read_message_id: CURSOR_ID, last_read_seq: CURSOR_SEQ }),
      db.tx(),
    );

    expect(cursor()).toEqual({ id: CURSOR_ID, seq: CURSOR_SEQ });
    expect(await messages.getTotalUnreadCount(ME)).toBe(2);
  });

  it("places the divider by the position alone", async () => {
    await participants.upsertFromSync(
      row({ last_read_message_id: CURSOR_ID, last_read_seq: CURSOR_SEQ }),
      db.tx(),
    );
    expect(await participants.findUnreadBoundary(CONV, ME)).toEqual({
      cursor_id: CURSOR_ID,
      cursor_seq: CURSOR_SEQ,
    });
  });

  it("is placed by a cursor event that carries the position", async () => {
    await deliver(incoming("m-after-1", 41));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, CURSOR_ID, CURSOR_SEQ, db.tx());

    expect(cursor()).toEqual({ id: CURSOR_ID, seq: CURSOR_SEQ });
    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });
});

describe("the position is the server's, not the sender's clock", () => {
  it("counts a message written offline and delivered late as unread", async () => {
    // Read up to 41. Then a message arrives that its sender wrote yesterday,
    // offline: its sent_at is older than everything read, but it reached the
    // conversation now. Nobody here has seen it.
    await deliver(incoming("m-read", 41, { sent_at: "2026-09-24T12:00:00.000Z" }));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-read", null, db.tx());
    await deliver(incoming("m-late", 42, { sent_at: "2026-09-23T08:00:00.000Z" }));

    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });

  it("does not let a future date pin the cursor", async () => {
    // Dated in the year 9999 (message-create now refuses it, but no reader may
    // depend on that): it stands where the server put it, and the cursor moves
    // past it to the next message.
    await deliver(incoming("m-future", 41, { sent_at: "9999-12-31T23:59:59.999Z" }));
    await deliver(incoming("m-next", 42, { sent_at: "2026-09-24T12:05:00.000Z" }));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-future", null, db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-next", null, db.tx());

    expect(cursor()).toEqual({ id: "m-next", seq: 42 });
    expect(await messages.getTotalUnreadCount(ME)).toBe(0);
  });

  it("marks read up to the newest by position, not by date", async () => {
    await deliver(incoming("m-date-newest", 41, { sent_at: "2026-09-24T13:00:00.000Z" }));
    await deliver(incoming("m-arrived-last", 42, { sent_at: "2026-09-23T08:00:00.000Z" }));
    expect(await messages.getNewestIncoming(CONV, ME)).toEqual({
      message_id: "m-arrived-last",
      created_seq: 42,
    });
  });
});

describe("a cursor advance answers whether it moved", () => {
  it("moves to a further position", async () => {
    await deliver(incoming("m-1", 41));
    await deliver(incoming("m-2", 42));
    await participants.upsertFromSync(row({}), db.tx());
    expect(await participants.advanceReadCursor(CONV, ME, "m-1", 41, db.tx())).toBe(true);
    expect(await participants.advanceReadCursor(CONV, ME, "m-2", 42, db.tx())).toBe(true);
    expect(cursor()).toEqual({ id: "m-2", seq: 42 });
  });

  it("does not move for the same cursor again", async () => {
    await deliver(incoming("m-1", 41));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-1", 41, db.tx());
    // MUTATION (advanceReadCursor answering true whatever the UPDATE did): true.
    expect(await participants.advanceReadCursor(CONV, ME, "m-1", 41, db.tx())).toBe(false);
  });

  it("moves to name the message at a position that names none", async () => {
    // A receipt from another device read through 41 before m-1 landed here.
    await participants.upsertFromSync(row({ last_read_seq: 41 }), db.tx());
    await deliver(incoming("m-1", 41));
    expect(await participants.advanceReadCursor(CONV, ME, "m-1", 41, db.tx())).toBe(true);
    expect(cursor()).toEqual({ id: "m-1", seq: 41 });
  });

  it("does not move back to an older position", async () => {
    await deliver(incoming("m-1", 41));
    await deliver(incoming("m-2", 42));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-2", 42, db.tx());
    expect(await participants.advanceReadCursor(CONV, ME, "m-1", 41, db.tx())).toBe(false);
    expect(cursor()).toEqual({ id: "m-2", seq: 42 });
  });
});

describe("a message's position never moves", () => {
  it("survives an edit, whose version is newer", async () => {
    await deliver(incoming("m-1", 41));
    // The edit bumps the row's version (server_seq) to 50; the position stays.
    await deliver(incoming("m-1", 41, { server_seq: 50, encrypted_content: "edited" }));
    expect(createdSeqOf("m-1")).toBe(41);
  });

  it("does not make an edited message unread again", async () => {
    await deliver(incoming("m-1", 41));
    await deliver(incoming("m-2", 42));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-2", null, db.tx());
    await deliver(incoming("m-1", 41, { server_seq: 50, encrypted_content: "edited" }));

    expect(await messages.getTotalUnreadCount(ME)).toBe(0);
  });

  it("is learned by a row that did not have it, even from a stale version", async () => {
    // Stored first without a position (an event from before 0067), then a
    // delivery that loses the version race still carries where it stands.
    await deliver(incoming("m-1", null, { server_seq: 60 }));
    await deliver(incoming("m-1", 41, { server_seq: 41 }));
    expect(createdSeqOf("m-1")).toBe(41);
  });

  it("is never overwritten once placed — not by a later sync, not by an ack", async () => {
    await deliver(incoming("m-1", 41));
    // A newer version carrying a different position (a server fault, or a
    // retried create that took a fresh seq after its dedup record aged out).
    await deliver(incoming("m-1", 77, { server_seq: 90 }));
    await messages.markSent("m-1", 91, 88, 0, db.tx() as never);
    expect(createdSeqOf("m-1")).toBe(41);
  });

  it("is not taken from a message in another conversation under the same id", async () => {
    await deliver(incoming("m-1", null));
    await deliver(incoming("m-1", 77, { conversation_id: "conv-other", server_seq: 90 }));
    expect(createdSeqOf("m-1")).toBeNull();
    const r = db.raw
      .prepare(`SELECT conversation_id, encrypted_content FROM messages WHERE message_id = 'm-1'`)
      .get() as { conversation_id: string; encrypted_content: string };
    expect(r).toEqual({ conversation_id: CONV, encrypted_content: "x" });
  });

  it("is set on this device's own send by the server's ack", async () => {
    await messages.insertLocal(
      {
        message_id: "m-mine",
        conversation_id: CONV,
        sender_id: ME,
        encrypted_content: "x",
        content_type: "TEXT",
        encryption_version: 4,
        sent_at: "2026-09-24T12:00:00.000Z",
        version_id: "0".repeat(32),
      },
      db.tx() as never,
    );
    expect(createdSeqOf("m-mine")).toBeNull();
    await messages.markSent("m-mine", 43, 43, 0, db.tx() as never);
    expect(createdSeqOf("m-mine")).toBe(43);
  });
});

describe("advance-only, on the position", () => {
  it("never moves back to an earlier position", async () => {
    await participants.upsertFromSync(
      row({ last_read_message_id: "m-new", last_read_seq: 50 }),
      db.tx(),
    );
    await participants.upsertFromSync(
      row({ last_read_message_id: CURSOR_ID, last_read_seq: CURSOR_SEQ }),
      db.tx(),
    );
    await participants.advanceReadCursor(CONV, ME, CURSOR_ID, CURSOR_SEQ, db.tx());

    expect(cursor()).toEqual({ id: "m-new", seq: 50 });
  });

  it("moves forward to a further position", async () => {
    await participants.upsertFromSync(
      row({ last_read_message_id: CURSOR_ID, last_read_seq: CURSOR_SEQ }),
      db.tx(),
    );
    await participants.upsertFromSync(
      row({ last_read_message_id: "m-new", last_read_seq: 50 }),
      db.tx(),
    );
    expect(cursor()).toEqual({ id: "m-new", seq: 50 });
  });

  it("compares positions as numbers", async () => {
    // 9 < 10 numerically, but "9" > "10" as text.
    await participants.upsertFromSync(
      row({ last_read_message_id: "m-9", last_read_seq: 9 }),
      db.tx(),
    );
    await participants.upsertFromSync(
      row({ last_read_message_id: "m-10", last_read_seq: 10 }),
      db.tx(),
    );
    expect(cursor()).toEqual({ id: "m-10", seq: 10 });
  });

  it("ignores an event that names no cursor", async () => {
    await participants.upsertFromSync(
      row({ last_read_message_id: CURSOR_ID, last_read_seq: CURSOR_SEQ }),
      db.tx(),
    );
    await participants.upsertFromSync(row({}), db.tx());
    expect(cursor()).toEqual({ id: CURSOR_ID, seq: CURSOR_SEQ });
  });
});

describe("an unknown position", () => {
  // The state a row from before 0068 is left in when its message is not here.
  async function unplaced(): Promise<void> {
    await participants.upsertFromSync(row({ last_read_message_id: CURSOR_ID }), db.tx());
    expect(cursor()).toEqual({ id: CURSOR_ID, seq: null });
  }

  it("counts nothing rather than everything", async () => {
    await deliver(incoming("m-after-1", 41));
    await unplaced();
    expect(await messages.getTotalUnreadCount(ME)).toBe(0);
    expect(await participants.findUnreadBoundary(CONV, ME)).toEqual({
      cursor_id: CURSOR_ID,
      cursor_seq: null,
    });
  });

  it("is learned when the same cursor arrives with its position", async () => {
    await deliver(incoming("m-after-1", 41));
    await unplaced();
    await participants.upsertFromSync(
      row({ last_read_message_id: CURSOR_ID, last_read_seq: CURSOR_SEQ }),
      db.tx(),
    );
    expect(cursor()).toEqual({ id: CURSOR_ID, seq: CURSOR_SEQ });
    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });

  it("is learned from a cursor event for the same message", async () => {
    await unplaced();
    await participants.advanceReadCursor(CONV, ME, CURSOR_ID, CURSOR_SEQ, db.tx());
    expect(cursor()).toEqual({ id: CURSOR_ID, seq: CURSOR_SEQ });
  });

  it("gives way to a different cursor whose position is known", async () => {
    await unplaced();
    await participants.upsertFromSync(
      row({ last_read_message_id: "m-other", last_read_seq: 30 }),
      db.tx(),
    );
    expect(cursor()).toEqual({ id: "m-other", seq: 30 });
  });

  it("is not replaced by another unknown one", async () => {
    await unplaced();
    await participants.upsertFromSync(row({ last_read_message_id: "m-other" }), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-other", null, db.tx());
    expect(cursor()).toEqual({ id: CURSOR_ID, seq: null });
  });
});

describe("a cursor this device moves itself", () => {
  it("takes the position of the message it read", async () => {
    await deliver(incoming("m-read", 41));
    await deliver(incoming("m-later", 42));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-read", null, db.tx());

    expect(cursor()).toEqual({ id: "m-read", seq: 41 });
    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });

  it("is placed on a synced row that carries only the id", async () => {
    await deliver(incoming("m-read", 41));
    await participants.upsertFromSync(row({ last_read_message_id: "m-read" }), db.tx());
    expect(cursor()).toEqual({ id: "m-read", seq: 41 });
  });
});

describe("the cursor message is deleted", () => {
  it("keeps counting from where the cursor stood", async () => {
    // The purge of a vanished user used to re-point every cursor on one of
    // their messages, because the count looked the message up. The position
    // outlives the message, and is the true watermark.
    await db.execute(
      `INSERT INTO users (user_id, username, created_at, updated_at) VALUES (?, 'them', 't', 't')`,
      [THEM],
    );
    await deliver(incoming("m-third-early", 40, { sender_id: "user-third" }));
    await deliver(incoming("m-theirs", 41));
    await deliver(incoming("m-third-later", 42, { sender_id: "user-third" }));
    await participants.upsertFromSync(row({}), db.tx());
    await participants.advanceReadCursor(CONV, ME, "m-theirs", null, db.tx());

    await purgeUserLocally(THEM, "2026-09-24T12:00:00.000Z", db.tx(), null);

    expect(cursor().seq).toBe(41);
    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });
});

describe("the join floor is a position too (migration 0070)", () => {
  it("counts a message placed after joining, whatever its date says", async () => {
    // Joined at position 40 (and, by the clock). A sender who
    // backdates a message to before that used to make it uncountable for
    // everyone who joined later; it stands where the server put it.
    await participants.upsertFromSync(
      row({ joined_at: "2026-09-20T00:00:00.000Z", join_seq: 40 }),
      db.tx(),
    );
    await deliver(incoming("m-backdated", 41, { sent_at: "2020-01-01T00:00:00.000Z" }));
    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });

  it("does not count what was said before this member was admitted", async () => {
    // A public group's history reaches a new member; none of it is news to them.
    await participants.upsertFromSync(row({ join_seq: 40 }), db.tx());
    await deliver(incoming("m-history", 12, { sent_at: "2026-09-30T00:00:00.000Z" }));
    await deliver(incoming("m-after", 41));
    expect(await messages.getTotalUnreadCount(ME)).toBe(1);
  });

  it("never moves back, and a payload that does not carry it changes nothing", async () => {
    await participants.upsertFromSync(row({ join_seq: 40 }), db.tx());
    await participants.upsertFromSync(row({ join_seq: 12 }), db.tx());
    await participants.upsertFromSync(row({ join_seq: null }), db.tx());
    const r = db.raw
      .prepare(`SELECT join_seq FROM conversation_participants WHERE user_id = ?`)
      .get(ME) as { join_seq: number };
    expect(r.join_seq).toBe(40);
  });
});
