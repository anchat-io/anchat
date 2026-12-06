/**
 * The remaining repository invariants that are NOT the vanish tombstone.
 *
 * The vanish tombstone is covered systematically in vanish-tombstone.test.ts; LWW and the
 * two hottest repositories in message-repository.test.ts. This file finishes
 * Tier 3: every other repository behaviour a shipped bug named.
 *
 * All of these live inside SQL — a conflict target, an OR IGNORE, a reclaim
 * query. None of them is observable through a fake db.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an
 * invariant the source states.
 */
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { MessagePinRepository } from "@/data/repositories/MessagePinRepository";
import { makeTestDb, count, type TestDb } from "../helpers/sqlite";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const NOW = "2026-01-01T00:00:00.000Z";

// The profile-copy invariants this file once held (a username another row names,
// a search answer or a bundle as one more copy, a copy landing whole) belonged to
// the writers the encrypted profile removed. A peer's profile now lands only through
// ProfileSync (tests/specs/profile-sync-apply.test.ts), which keeps the same
// promises on its own terms: each row follows its own account's versions, a newer
// version lands whole, and an older one writes nothing.

describe("ownership transfer", () => {
  it("moves created_by and wakes both the list and the header", async () => {
    db.raw
      .prepare(
        `INSERT INTO conversations
           (conversation_id, conversation_type, created_by, created_at, updated_at,
            encryption_version, is_public, join_allowed_tiers, screenshot_block_enabled,
            last_seq, client_status, client_unread_count, member_list_hidden)
         VALUES ('c1', 'GROUP', 'old-owner', ?, ?, 3, 0, '[]', 0, 0, 'SYNCED', 0, 0)`,
      )
      .run(NOW, NOW);
    const tx = db.tx();

    await new ConversationRepository(db).updateOwnerLocal("c1", "new-owner", null, tx as never);

    // created_by is the SINGLE owner signal across the app — isOwner,
    // delete-auth, tier gates, group counts. Moving it hands over every owner
    // power at once.
    const row = db.raw
      .prepare(`SELECT created_by FROM conversations WHERE conversation_id='c1'`)
      .get() as {
      created_by: string;
    };
    expect(row.created_by).toBe("new-owner");
    // Two emits: the chat list re-sorts, the open group header re-renders.
    expect(db.emitted.map(e => e.topic)).toEqual([
      "conversations_changed",
      "conversation_meta_changed:c1",
    ]);
  });
});

describe("message pins", () => {
  const pin = (over: Record<string, unknown> = {}) => ({
    pin_id: "p-1",
    conversation_id: "c1",
    message_id: "m1",
    pinned_by: "u1",
    pinned_at: NOW,
    server_seq: 1,
    ...over,
  });

  it("emits one scoped change per mutation", async () => {
    const tx = db.tx();

    await new MessagePinRepository(db).upsertFromSync(pin() as never, tx as never);

    // usePinnedMessages subscribes per-conversation; a room is its own
    // CHANNEL conversation with its own pins, so the topic must be scoped.
    expect(db.emitted).toHaveLength(1);
    expect(db.emitted[0].topic).toBe("pins_changed:c1");
    expect((db.emitted[0].payload as { messageId: string }).messageId).toBe("m1");
  });

  it("allows several pins in one conversation", async () => {
    const repo = new MessagePinRepository(db);

    await repo.upsertFromSync(pin() as never, db.tx() as never);
    await repo.upsertFromSync(pin({ pin_id: "p-2", message_id: "m2" }) as never, db.tx() as never);

    // The banner shows the latest plus a count, so the schema must not collapse
    // pins to one per conversation.
    expect(count(db, "message_pins", "conversation_id = 'c1'")).toBe(2);
  });

  it("is idempotent on re-delivery of the same pin", async () => {
    const repo = new MessagePinRepository(db);

    await repo.upsertFromSync(pin() as never, db.tx() as never);
    await repo.upsertFromSync(pin() as never, db.tx() as never);

    expect(count(db, "message_pins")).toBe(1);
  });
});
