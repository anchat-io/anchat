/**
 * A conversation event changes only what it mentions.
 *
 * The owner of a private group hid the member list, set a background and
 * turned on screenshot protection; a member invited afterwards got none of
 * them. The snapshot lacked two of the columns, and the device stored "not
 * said" as "off". Absent and zero are two facts.
 */
import { ConversationRepository } from "@/data/repositories/ConversationRepository";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let repo: ConversationRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new ConversationRepository(db as never);
});
afterEach(() => db.close());

function row() {
  return db.raw
    .prepare(
      `SELECT name, member_list_hidden, background_id, screenshot_block_enabled
         FROM conversations WHERE conversation_id = 'g-1'`,
    )
    .get() as {
    name: string | null;
    member_list_hidden: number;
    background_id: string | null;
    screenshot_block_enabled: number;
  };
}

async function upsert(fields: Record<string, unknown>, seq: number) {
  await repo.upsertFromSync(
    { conversation_id: "g-1", conversation_type: "GROUP", server_seq: seq, ...fields } as never,
    db.tx() as never,
  );
}

it("keeps a setting an event does not mention", async () => {
  await upsert(
    { name: "Group", member_list_hidden: 1, background_id: "aurora", screenshot_block_enabled: 1 },
    1,
  );
  // A later event that says nothing about those three.
  await upsert({ name: "Renamed" }, 2);
  expect(row()).toEqual({
    name: "Renamed",
    member_list_hidden: 1,
    background_id: "aurora",
    screenshot_block_enabled: 1,
  });
});

it("applies a setting an event does mention — null included", async () => {
  await upsert({ background_id: "aurora", member_list_hidden: 1 }, 1);
  await upsert({ background_id: null, member_list_hidden: 0 }, 2);
  expect(row().background_id).toBeNull();
  expect(row().member_list_hidden).toBe(0);
});

it("takes every setting a full snapshot carries", async () => {
  await upsert({ name: "Group" }, 1);
  await upsert(
    { name: "Group", member_list_hidden: 1, background_id: "aurora", screenshot_block_enabled: 1 },
    5,
  );
  expect(row()).toEqual({
    name: "Group",
    member_list_hidden: 1,
    background_id: "aurora",
    screenshot_block_enabled: 1,
  });
});

it("never brings back a conversation this device deleted", async () => {
  // The delete wrote no seq, so a later-arriving
  // conversation.updated with a higher one — `deleted_at: null` said outright —
  // put a deleted group back on the list.
  await upsert({ name: "Group", status: "ACTIVE", deleted_at: null }, 3);
  await repo.markDeletedLocal("g-1", "2026-09-25T10:00:00.000Z", db.tx() as never);
  await upsert({ name: "Group", status: "ACTIVE", deleted_at: null }, 9);
  const r = db.raw
    .prepare(`SELECT status, deleted_at FROM conversations WHERE conversation_id = 'g-1'`)
    .get() as { status: string; deleted_at: string | null };
  expect(r).toEqual({ status: "DELETED", deleted_at: "2026-09-25T10:00:00.000Z" });
});
