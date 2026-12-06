/**
 * Conversation-wide unread reactions, against REAL SQLite.
 *
 * The in-chat unread-reaction indicator used to be derived by filtering the
 * loaded message window twice — once when fetching reactions for the visible
 * ids, once when intersecting with the visible ids of the user's own messages.
 * Both halves stopped at the scroll position, so a reaction on an older message
 * produced NO indicator: the one control whose entire job is to point at a
 * reaction you cannot see was blind to exactly that case.
 *
 * It is a repository query now, so the rules it has to get right are SQL rules,
 * and this file is where they are pinned: whose messages, whose reactions, the
 * cursor comparison, and the ordering the caller depends on.
 */
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const THEM = "user-them";
const CONV = "conv-1";
const OTHER_CONV = "conv-2";

let db: TestDb;
let repo: MessageReactionRepository;

async function addMessage(
  messageId: string,
  senderId: string,
  opts: { conversationId?: string; deletedAt?: string | null } = {},
): Promise<void> {
  await db.execute(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, deleted_at)
     VALUES (?, ?, ?, 'x', '2026-08-26T10:00:00.000Z', ?)`,
    [messageId, opts.conversationId ?? CONV, senderId, opts.deletedAt ?? null],
  );
}

async function addReaction(
  reactionId: string,
  messageId: string,
  userId: string,
  createdAt: string,
): Promise<void> {
  await db.execute(
    `INSERT INTO message_reactions (reaction_id, message_id, user_id, emoji, created_at, client_status)
     VALUES (?, ?, ?, '❤️', ?, 'SYNCED')`,
    [reactionId, messageId, userId, createdAt],
  );
}

beforeEach(() => {
  db = makeTestDb();
  repo = new MessageReactionRepository(db);
});
afterEach(() => db.close());

describe("listUnreadOnMyMessages", () => {
  it("finds a reaction on a message far outside any loaded window", async () => {
    // The whole point. The caller passes no message ids at all — the query is
    // conversation-wide, so how far back the message sits is irrelevant.
    await addMessage("m-old", ME);
    await addReaction("r1", "m-old", THEM, "2026-08-26T10:05:00.000Z");

    const rows = await repo.listUnreadOnMyMessages(CONV, ME, null);
    expect(rows.map(r => r.reaction_id)).toEqual(["r1"]);
  });

  describe("whose reaction, on whose message", () => {
    it("ignores my own reaction on my own message", async () => {
      await addMessage("m1", ME);
      await addReaction("mine", "m1", ME, "2026-08-26T10:05:00.000Z");

      expect(await repo.listUnreadOnMyMessages(CONV, ME, null)).toEqual([]);
    });

    it("ignores a reaction on someone else's message", async () => {
      // Someone reacting to a third party's message is not news for me.
      await addMessage("m-theirs", THEM);
      await addReaction("r", "m-theirs", "user-third", "2026-08-26T10:05:00.000Z");

      expect(await repo.listUnreadOnMyMessages(CONV, ME, null)).toEqual([]);
    });

    it("ignores a reaction in a different conversation", async () => {
      await addMessage("m-elsewhere", ME, { conversationId: OTHER_CONV });
      await addReaction("r", "m-elsewhere", THEM, "2026-08-26T10:05:00.000Z");

      expect(await repo.listUnreadOnMyMessages(CONV, ME, null)).toEqual([]);
    });

    it("ignores a reaction on a message I deleted", async () => {
      // There is nothing to jump to.
      await addMessage("m-gone", ME, { deletedAt: "2026-08-26T10:06:00.000Z" });
      await addReaction("r", "m-gone", THEM, "2026-08-26T10:05:00.000Z");

      expect(await repo.listUnreadOnMyMessages(CONV, ME, null)).toEqual([]);
    });
  });

  describe("the read cursor", () => {
    it("keeps only reactions strictly newer than it", async () => {
      // One message each: the schema is UNIQUE(message_id, user_id) — one
      // reaction per user per message, since changing emoji replaces the row
      // rather than appending to a log.
      await addMessage("m1", ME);
      await addMessage("m2", ME);
      await addMessage("m3", ME);
      await addReaction("before", "m1", THEM, "2026-08-26T10:00:00.000Z");
      await addReaction("at", "m2", THEM, "2026-08-26T10:05:00.000Z");
      await addReaction("after", "m3", THEM, "2026-08-26T10:09:00.000Z");

      const rows = await repo.listUnreadOnMyMessages(CONV, ME, "2026-08-26T10:05:00.000Z");
      // Strictly newer: the reaction AT the cursor has been seen.
      expect(rows.map(r => r.reaction_id)).toEqual(["after"]);
    });

    it("treats a null cursor as never read", async () => {
      await addMessage("m1", ME);
      await addReaction("r", "m1", THEM, "2026-08-26T10:05:00.000Z");

      expect(await repo.listUnreadOnMyMessages(CONV, ME, null)).toHaveLength(1);
    });

    it("compares a space-separated timestamp against a T-separated cursor", async () => {
      // Rows can be stored either way. " " sorts BELOW "T" in a plain string
      // comparison, so an unnormalised compare puts a space-separated row on
      // the wrong side of the cursor — every reaction of that day would read as
      // unseen, or none would.
      await addMessage("m1", ME);
      await addMessage("m2", ME);
      await addReaction("older", "m1", THEM, "2026-08-26 10:00:00.000Z");
      await addReaction("newer", "m2", THEM, "2026-08-26 10:09:00.000Z");

      const rows = await repo.listUnreadOnMyMessages(CONV, ME, "2026-08-26T10:05:00.000Z");
      expect(rows.map(r => r.reaction_id)).toEqual(["newer"]);
    });
  });

  it("returns oldest first, because the caller jumps to the earliest unread", async () => {
    await addMessage("m1", ME);
    await addMessage("m2", ME);
    await addReaction("second", "m2", THEM, "2026-08-26T10:09:00.000Z");
    await addReaction("first", "m1", THEM, "2026-08-26T10:01:00.000Z");

    const rows = await repo.listUnreadOnMyMessages(CONV, ME, null);
    expect(rows.map(r => r.reaction_id)).toEqual(["first", "second"]);
  });
});
