/**
 * Reactions are last-writer-wins on their canonical seq, and a removal is a
 * tombstone, against REAL SQLite.
 *
 * A reaction is one row per (message, user). It reaches a device by the
 * conversation's topic AND, for the message's author, by their own feed — and
 * a device reads those topics independently, so the copies of two writes can
 * land in either order. Every copy carries the conversation topic's seq of the
 * write (`data.server_seq`, stamped in its commit). Applying in arrival order
 * let a late add bring back a reaction the user had removed, or an emoji they
 * had since changed.
 *
 * The rule pinned here: an event no newer than the row's state changes
 * nothing, and a removal leaves a row at its seq that an older add cannot get
 * past. And since a removal now LEAVES a row, every read must still see it as
 * absent — the last block holds each reader, and every SQL in src/ that reads
 * the table.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { MessageReactionRepository } from "@/data/repositories/MessageReactionRepository";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { unreadReactionCountSql } from "@/data/sql/unreadReactions";
import {
  applyReactionAdded,
  applyReactionRemoved,
} from "@/infrastructure/sync/applyHandlers/messages";
import type { SyncEvent } from "@/infrastructure/sync/SyncEngine";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

const ME = "user-me";
const THEM = "user-them";
const CONV = "conv-1";
const MSG = "m1";
/** A reaction id as the server keeps it — a UUID (reaction-add). */
const rid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ownId = (n: number) => `00000000-0000-4000-8001-${String(n).padStart(12, "0")}`;

let db: TestDb;
let repo: MessageReactionRepository;

beforeEach(async () => {
  db = makeTestDb();
  repo = new MessageReactionRepository(db);
  // THEM reacts to MY message: the case where both copies exist (the
  // conversation topic, and my feed).
  await db.execute(
    `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
     VALUES (?, ?, ?, 'x', '2026-10-23T10:00:00.000Z')`,
    [MSG, CONV, ME],
  );
});
afterEach(() => db.close());

const deps = () => ({ reactionRepo: repo }) as never;

/** One delivered copy. `topic` is the carrier; `serverSeq` the canonical seq. */
function event(
  type: "reaction.added" | "reaction.removed",
  serverSeq: number,
  fields: { emoji?: string; reactionId?: string; userId?: string; topic?: string } = {},
): SyncEvent {
  const data: Record<string, unknown> = {
    message_id: MSG,
    conversation_id: CONV,
    user_id: fields.userId ?? THEM,
    emoji: fields.emoji ?? "👍",
    server_seq: serverSeq,
  };
  if (type === "reaction.added") {
    data.reaction_id = fields.reactionId ?? rid(serverSeq);
    data.created_at = `2026-10-23T10:${String(serverSeq).padStart(2, "0")}:00.000Z`;
  }
  // The carrier's own seq is deliberately unrelated to the canonical one: a
  // feed copy is numbered by the feed.
  return {
    event_id: `e-${type}-${serverSeq}`,
    topic: fields.topic ?? `conversation/${CONV}`,
    seq: 9000 + serverSeq,
    type,
    data,
    server_timestamp: 0,
  };
}

async function apply(e: SyncEvent): Promise<void> {
  const handler =
    e.type === "reaction.added" ? applyReactionAdded(deps()) : applyReactionRemoved(deps());
  await db.runInTransaction(tx => handler(e.data, tx as never, e));
}

/** What a reader sees: the live reaction of THEM on the message, or null. */
async function visible(): Promise<{ emoji: string; reaction_id: string } | null> {
  const row = await repo.findByMessageAndUser(MSG, THEM);
  return row ? { emoji: row.emoji, reaction_id: row.reaction_id } : null;
}

function stored(): { removed: number; server_seq: number | null; client_status: string } | null {
  return (
    (db.raw
      .prepare(
        `SELECT removed, server_seq, client_status FROM message_reactions
          WHERE message_id = ? AND user_id = ?`,
      )
      .get(MSG, THEM) as never) ?? null
  );
}

describe("reaction.added / reaction.removed are last-writer-wins on server_seq", () => {
  it("an add older than a removal never brings the reaction back", async () => {
    // Added at 10 and removed at 11; the feed copy of the add lands last.
    await apply(event("reaction.added", 10));
    await apply(event("reaction.removed", 11));
    await apply(event("reaction.added", 10, { topic: `user/${ME}/feed` }));

    // MUTATION: drop the `WHERE ... excluded.server_seq > message_reactions.server_seq`
    // guard in upsertFromSync → the removed reaction comes back.
    expect(await visible()).toBeNull();
    expect(stored()).toEqual({ removed: 1, server_seq: 11, client_status: "SYNCED" });
  });

  it("a removal that lands before the add it removes still wins", async () => {
    // The removal arrives first, with no row to remove: it must leave one.
    await apply(event("reaction.removed", 11));
    await apply(event("reaction.added", 10, { topic: `user/${ME}/feed` }));

    // MUTATION: make deleteFromSync a plain DELETE (no tombstone) → nothing is
    // left to compare against and the late add is stored.
    expect(await visible()).toBeNull();
  });

  it("an older add never replaces a newer emoji", async () => {
    await apply(event("reaction.added", 12, { emoji: "❤️" }));
    await apply(event("reaction.added", 10, { emoji: "👍", topic: `user/${ME}/feed` }));

    // MUTATION: drop the seq guard in upsertFromSync → the emoji goes back to 👍.
    expect(await visible()).toEqual({ emoji: "❤️", reaction_id: rid(12) });
  });

  it("a removal older than the add after it changes nothing", async () => {
    // Removed at 11, reacted again at 12; the removal's copy lands last.
    await apply(event("reaction.added", 10));
    await apply(event("reaction.added", 12, { emoji: "🔥" }));
    await apply(event("reaction.removed", 11, { topic: `user/${ME}/feed` }));

    // MUTATION: drop the seq guard in deleteFromSync → the newer reaction is
    // taken away by the older removal.
    expect(await visible()).toEqual({ emoji: "🔥", reaction_id: rid(12) });
  });

  it("a newer add after a removal brings the reaction back", async () => {
    await apply(event("reaction.added", 10));
    await apply(event("reaction.removed", 11));
    await apply(event("reaction.added", 12, { emoji: "🎉" }));

    // MUTATION: leave `removed` out of upsertFromSync's DO UPDATE → the row
    // takes the new emoji but stays removed.
    expect(await visible()).toEqual({ emoji: "🎉", reaction_id: rid(12) });
    expect(stored()?.removed).toBe(0);
  });

  it("the same event twice is the same as once", async () => {
    await apply(event("reaction.added", 10));
    await apply(event("reaction.removed", 11));
    await apply(event("reaction.removed", 11));
    await apply(event("reaction.added", 12, { emoji: "🎉" }));
    await apply(event("reaction.added", 12, { emoji: "🎉" }));

    expect(await visible()).toEqual({ emoji: "🎉", reaction_id: rid(12) });
    expect(stored()?.server_seq).toBe(12);
  });

  it("stores nothing for a conversation erased from this device", async () => {
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
         VALUES (?, ?, 'left', NULL, 0)`,
      )
      .run(CONV, ME);
    await apply(event("reaction.removed", 11));

    // MUTATION: drop isConversationClosed from deleteFromSync → the tombstone
    // is a row, written for a conversation that must hold none.
    expect(stored()).toBeNull();
  });
});

describe("a synced reaction's id", () => {
  it("an add that takes a removal's derived id is refused, and never fails the sync page", async () => {
    // A removal learned of without the row leaves its derived id.
    await apply(event("reaction.removed", 11));
    const tombstoneId = (
      db.raw.prepare(`SELECT reaction_id FROM message_reactions`).get() as { reaction_id: string }
    ).reaction_id;

    // Another member's add, on another message, under that id.
    await db.execute(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at)
       VALUES ('m2', ?, ?, 'x', '2026-10-23T10:00:00.000Z')`,
      [CONV, ME],
    );
    const forged = event("reaction.added", 12, { reactionId: tombstoneId, userId: "user-other" });
    (forged.data as Record<string, unknown>).message_id = "m2";

    // MUTATION: the id check removed — the insert fails on the id, the page
    // rolls back, and the conversation never syncs again on this device.
    await expect(apply(forged)).resolves.toBeUndefined();
    expect(
      db.raw.prepare(`SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = 'm2'`).get(),
    ).toEqual({ n: 0 });
  });
});

describe("the user's own toggles keep the order the server will give them", () => {
  const userOwn = (seq: number, emoji: string) =>
    event("reaction.added", seq, { userId: THEM, emoji, reactionId: ownId(seq) });

  it("removing a reaction locally keeps it removed when its add is delivered again", async () => {
    await apply(event("reaction.added", 10));
    const row = await repo.findByMessageAndUser(MSG, THEM);
    await db.runInTransaction(tx => repo.deleteLocal(row!.reaction_id, MSG, CONV, tx as never));

    await apply(event("reaction.added", 10, { topic: `user/${ME}/feed` }));

    // MUTATION: make deleteLocal a DELETE again → the add, delivered a second
    // time by the feed, brings back the reaction the user just took off.
    expect(await visible()).toBeNull();
    expect(stored()).toEqual({ removed: 1, server_seq: 10, client_status: "PENDING" });

    // The removal's echo moves the tombstone to its own seq.
    await apply(event("reaction.removed", 11));
    expect(stored()).toEqual({ removed: 1, server_seq: 11, client_status: "SYNCED" });
  });

  it("changing emoji shows the new one at once, and an older add cannot replace it", async () => {
    // What toggleReaction does for a replace: drop the old row, insert the new.
    await apply(event("reaction.added", 10, { emoji: "👍" }));
    const old = await repo.findByMessageAndUser(MSG, THEM);
    await db.runInTransaction(async tx => {
      await repo.deleteLocal(old!.reaction_id, MSG, CONV, tx as never);
      await repo.insertLocal(
        {
          reaction_id: "own-new",
          message_id: MSG,
          user_id: THEM,
          emoji: "❤️",
          created_at: "2026-10-23T11:00:00.000Z",
        },
        CONV,
        tx as never,
      );
    });

    // MUTATION: put `INSERT OR IGNORE` back in insertLocal → the tombstone
    // holds the key and the new emoji is never stored.
    expect(await visible()).toEqual({ emoji: "❤️", reaction_id: "own-new" });

    // The old add, delivered again, is no newer than what the user replaced.
    await apply(event("reaction.added", 10, { emoji: "👍", topic: `user/${ME}/feed` }));
    // MUTATION: reset server_seq to NULL in insertLocal → the pending row has
    // no floor and the replaced 👍 comes back.
    expect(await visible()).toEqual({ emoji: "❤️", reaction_id: "own-new" });

    // The server orders the removal (11) and the add (12); their echoes land.
    await apply(event("reaction.removed", 11));
    await apply(userOwn(12, "❤️"));
    expect(await visible()).toEqual({ emoji: "❤️", reaction_id: ownId(12) });
    expect(stored()).toEqual({ removed: 0, server_seq: 12, client_status: "SYNCED" });
  });
});

describe("a removed reaction is absent from every read", () => {
  beforeEach(async () => {
    await apply(event("reaction.added", 10));
    await apply(event("reaction.removed", 11));
  });

  it("the reaction repository's lists", async () => {
    expect(await repo.findByMessageAndUser(MSG, THEM)).toBeNull();
    expect(await repo.listByMessage(MSG)).toEqual([]);
    expect(await repo.listByMessageIds([MSG])).toEqual([]);
    // MUTATION: drop `r.removed = 0` from listUnreadOnMyMessages → the jump
    // indicator points at a reaction nobody has.
    expect(await repo.listUnreadOnMyMessages(CONV, ME, null)).toEqual([]);
  });

  it("the unread-reaction badge", async () => {
    const row = db.raw
      .prepare(`SELECT ${unreadReactionCountSql(`'${CONV}'`)} AS n`)
      .get(ME, ME, ME) as { n: number };
    // MUTATION: drop `r_u.removed = 0` from unreadReactionCountSql → badge of 1.
    expect(row.n).toBe(0);
  });

  it("the message window and the single-row patch", async () => {
    const messages = new MessageRepository(db as never);
    const window = await messages.listByConversationEnriched(CONV, { lo: 0, hi: null });
    expect(window.map(m => m.message_id)).toEqual([MSG]);
    // MUTATION: drop `removed = 0` from listByConversationEnriched's reaction
    // read → the pill is drawn for a removed reaction.
    expect(window[0].reactions).toEqual([]);
    expect((await messages.findByIdEnriched(MSG))?.reactions).toEqual([]);
  });

  it("every SQL in src/ that reads the table filters removed rows", () => {
    // The behavioural tests above cover the readers a test can call; some live
    // inline in hooks (useSummaries' last_reaction_emoji). This holds them all,
    // including the next one somebody writes: each FROM / JOIN of the table in
    // a SQL literal must filter `removed = 0` on that same alias.
    const SRC = resolve(__dirname, "../../src");
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(name)) files.push(p);
      }
    };
    walk(SRC);

    const KEYWORDS = new Set(["WHERE", "ORDER", "ON", "LIMIT", "GROUP", "JOIN", "LEFT", "INNER"]);
    const missing: string[] = [];
    let readers = 0;
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const literal of text.match(/`[^`]*`/g) ?? []) {
        const re = /(DELETE\s+)?(?:FROM|JOIN)\s+message_reactions\b(?:\s+(?:AS\s+)?(\w+))?/gi;
        for (const m of literal.matchAll(re)) {
          if (m[1]) continue; // DELETE FROM — a wipe, not a read
          readers++;
          const alias = m[2] && !KEYWORDS.has(m[2].toUpperCase()) ? m[2] : null;
          const filter = alias
            ? new RegExp(`\\b${alias}\\.removed\\s*=\\s*0\\b`)
            : /(^|[^.\w])removed\s*=\s*0\b/;
          if (!filter.test(literal)) missing.push(`${file.slice(SRC.length + 1)}: ${m[0]}`);
        }
      }
    }
    // The scan must have seen the readers it exists for, or it proves nothing.
    expect(readers).toBeGreaterThanOrEqual(9);
    // MUTATION: drop `r_e.removed = 0` from useSummaries → listed here.
    expect(missing).toEqual([]);
  });
});
