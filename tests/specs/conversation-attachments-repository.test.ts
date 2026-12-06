/**
 * `AttachmentRepository.listByConversation`,
 * the read behind a profile's Media / Files tabs, against the REAL local schema.
 *
 * What it owes, each from a rule the codebase already keeps:
 *   - the bubbles' shown rule (`shownAttachmentRows`): a row the network
 *     released is listed only while this device holds its file;
 *   - nothing for a conversation erased from this device
 *     (`isConversationClosed`);
 *   - nothing of a deleted message (a deleted message keeps only its tombstone);
 *   - newest first, unplaced own sends first, paged by position, each statement
 *     served by an index (no sort of the conversation);
 *   - a page reads on, bounded, past a run of released rows: never an empty page
 *     while shown rows are held below it.
 */
const mockFiles = new Set<string>();
const mockLookups = { inFlight: 0, maxInFlight: 0, count: 0 };
jest.mock("expo-file-system/legacy", () => ({
  getInfoAsync: async (uri: string) => {
    mockLookups.count += 1;
    mockLookups.inFlight += 1;
    mockLookups.maxInFlight = Math.max(mockLookups.maxInFlight, mockLookups.inFlight);
    await new Promise(resolve => setTimeout(resolve, 1));
    mockLookups.inFlight -= 1;
    return { exists: mockFiles.has(uri), size: 5 };
  },
  deleteAsync: async () => undefined,
}));

import {
  AttachmentRepository,
  type AttachmentType,
  type ConversationAttachmentCursor,
} from "@/data/repositories/AttachmentRepository";
import {
  MAX_READS_PER_PAGE,
  PLACED_ATTACHMENTS_SQL,
  UNPLACED_ATTACHMENTS_SQL,
} from "@/data/repositories/conversationAttachments";
import { shownAttachmentRows } from "@/shared/localAttachmentCopy";
import { makeTestDb, type TestDb } from "../helpers/sqlite";

let db: TestDb;
let repo: AttachmentRepository;
beforeEach(() => {
  db = makeTestDb();
  repo = new AttachmentRepository(db);
  mockFiles.clear();
  Object.assign(mockLookups, { inFlight: 0, maxInFlight: 0, count: 0 });
});
afterEach(() => db.close());

const T = "2026-11-01T00:00:00.000Z";

function conversation(id: string, type: "DIRECT" | "GROUP" = "GROUP"): void {
  db.raw
    .prepare(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, ?, 'me', ?, ?)`,
    )
    .run(id, type, T, T);
}

function message(
  id: string,
  conv: string,
  opts: { seq?: number | null; sentAt?: string; deleted?: boolean } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content,
                             content_type, sent_at, deleted_at, created_seq)
       VALUES (?, ?, 'peer', 'anc3:x', 'IMAGE', ?, ?, ?)`,
    )
    .run(id, conv, opts.sentAt ?? T, opts.deleted ? T : null, opts.seq ?? null);
}

function attachment(
  id: string,
  messageId: string,
  type: AttachmentType,
  opts: { unpinnedAt?: number; localPath?: string } = {},
): void {
  db.raw
    .prepare(
      `INSERT INTO message_attachments (attachment_id, message_id, attachment_type, file_name,
                                        encrypted_file_url, encryption_key, uploaded_at,
                                        client_upload_status, client_local_path, unpinned_at)
       VALUES (?, ?, ?, ?, ?, 'anc3:k', ?, 'UPLOADED', ?, ?)`,
    )
    .run(
      id,
      messageId,
      type,
      `${id}.bin`,
      `file-${id}`,
      T,
      opts.localPath ?? null,
      opts.unpinnedAt ?? null,
    );
}

const ids = (rows: { attachment_id: string }[]) => rows.map(r => r.attachment_id);

describe("which rows", () => {
  beforeEach(() => {
    conversation("c1");
    conversation("c2");
    message("m1", "c1", { seq: 1 });
    message("m2", "c1", { seq: 2 });
    message("m3", "c1", { seq: 3 });
    message("other", "c2", { seq: 1 });
    attachment("img", "m1", "IMAGE");
    attachment("vid", "m2", "VIDEO");
    attachment("doc", "m3", "FILE");
    attachment("memo", "m3", "AUDIO");
    attachment("elsewhere", "other", "IMAGE");
  });

  it("only the kinds asked, only this conversation's, with the message's sender and time", async () => {
    const media = await repo.listByConversation("c1", ["IMAGE", "VIDEO"], { limit: 10 });
    expect(ids(media.rows)).toEqual(["vid", "img"]);
    expect(media.rows[0]).toMatchObject({ sender_id: "peer", sent_at: T, created_seq: 2 });
    const files = await repo.listByConversation("c1", ["FILE"], { limit: 10 });
    expect(ids(files.rows)).toEqual(["doc"]);
    expect(await repo.listByConversation("c1", [], { limit: 10 })).toEqual({
      rows: [],
      next: null,
    });
  });

  it("a deleted message's rows are not listed", async () => {
    // MUTATION: drop `m.deleted_at IS NULL` — the deleted message's video is listed.
    db.raw.prepare(`UPDATE messages SET deleted_at = ? WHERE message_id = 'm2'`).run(T);
    const media = await repo.listByConversation("c1", ["IMAGE", "VIDEO"], { limit: 10 });
    expect(ids(media.rows)).toEqual(["img"]);
  });

  it("a released row is listed only while this device holds its file", async () => {
    db.raw
      .prepare(`UPDATE message_attachments SET unpinned_at = 1760000000000 WHERE attachment_id = ?`)
      .run("img");
    db.raw
      .prepare(
        `UPDATE message_attachments SET unpinned_at = 1760000000000, client_local_path = ?
         WHERE attachment_id = ?`,
      )
      .run("file:///own/vid.mp4", "vid");
    // MUTATION: list every row — the released image without a file here is offered and
    // its open can no longer succeed.
    const before = await repo.listByConversation("c1", ["IMAGE", "VIDEO"], { limit: 10 });
    expect(ids(before.rows)).toEqual([]);

    // The sender's own original is on the device: the released video is shown.
    mockFiles.add("file:///own/vid.mp4");
    const after = await repo.listByConversation("c1", ["IMAGE", "VIDEO"], { limit: 10 });
    expect(ids(after.rows)).toEqual(["vid"]);
  });

  it("an erased conversation lists nothing", async () => {
    // A DM with a wipe on record is closed (`isConversationClosed`).
    conversation("dm", "DIRECT");
    message("dm1", "dm", { seq: 1 });
    attachment("dmimg", "dm1", "IMAGE");
    expect(ids((await repo.listByConversation("dm", ["IMAGE"], { limit: 10 })).rows)).toEqual([
      "dmimg",
    ]);
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, member_seq, armed_at)
         VALUES ('dm', 'me', 'peer_vanished', NULL, ?)`,
      )
      .run(T);
    // MUTATION: no `isConversationClosed` — the tombstone's rows (should the erase not
    // have run yet) are offered on the profile.
    expect(await repo.listByConversation("dm", ["IMAGE"], { limit: 10 })).toEqual({
      rows: [],
      next: null,
    });
  });
});

describe("order and paging", () => {
  beforeEach(() => {
    conversation("c1");
    for (let seq = 1; seq <= 5; seq++) {
      message(`m${seq}`, "c1", { seq });
      attachment(`a${seq}`, `m${seq}`, "IMAGE");
    }
    // Two own sends not placed yet: newest of all, by time.
    message("u1", "c1", { seq: null, sentAt: "2026-11-02T00:00:00.000Z" });
    message("u2", "c1", { seq: null, sentAt: "2026-11-03T00:00:00.000Z" });
    attachment("ua", "u1", "IMAGE");
    attachment("ub", "u2", "IMAGE");
    // Two attachments of one message: the attachment id breaks the tie.
    attachment("a5b", "m5", "IMAGE");
  });

  it("unplaced first by time, then by position, newest first", async () => {
    const all = await repo.listByConversation("c1", ["IMAGE"], { limit: 50 });
    expect(ids(all.rows)).toEqual(["ub", "ua", "a5b", "a5", "a4", "a3", "a2", "a1"]);
    // Fewer than asked: nothing older is held.
    expect(all.next).toBeNull();
  });

  it("pages walk the same order with no gap and no repeat", async () => {
    const seen: string[] = [];
    let before: ConversationAttachmentCursor | null = null;
    let pages = 0;
    do {
      const page = await repo.listByConversation("c1", ["IMAGE"], { before, limit: 3 });
      seen.push(...ids(page.rows));
      before = page.next;
      pages++;
    } while (before && pages < 10);
    // MUTATION: a cursor on the position alone — the second row of m5 is skipped, or
    // repeated; one on created_seq alone loses the unplaced sends.
    expect(seen).toEqual(["ub", "ua", "a5b", "a5", "a4", "a3", "a2", "a1"]);
    expect(pages).toBe(3);
  });

  it("a run of released rows at the top: the page reads on and still fills", async () => {
    db.raw
      .prepare(
        `UPDATE message_attachments SET unpinned_at = 1 WHERE attachment_id IN ('ub', 'ua', 'a5b')`,
      )
      .run();
    // MUTATION: one underlying read per page — this page is [] with a cursor, and the
    // tab draws "nothing shared" over a5..a1.
    const first = await repo.listByConversation("c1", ["IMAGE"], { limit: 3 });
    expect(ids(first.rows)).toEqual(["a5", "a4", "a3"]);
    const second = await repo.listByConversation("c1", ["IMAGE"], {
      before: first.next,
      limit: 3,
    });
    expect(ids(second.rows)).toEqual(["a2", "a1"]);
    expect(second.next).toBeNull();
  });

  it("the reading on is bounded; the cursor then goes on from the last row read", async () => {
    // Six released rows above a5..a1, a page of one: five reads find nothing.
    db.raw
      .prepare(
        `UPDATE message_attachments SET unpinned_at = 1
          WHERE attachment_id IN ('ub', 'ua', 'a5b', 'a5', 'a4', 'a3')`,
      )
      .run();
    const first = await repo.listByConversation("c1", ["IMAGE"], { limit: 1 });
    expect(MAX_READS_PER_PAGE).toBe(5);
    expect(first.rows).toEqual([]);
    expect(first.next).toEqual(expect.objectContaining({ attachmentId: "a4" }));
    const second = await repo.listByConversation("c1", ["IMAGE"], {
      before: first.next,
      limit: 1,
    });
    expect(ids(second.rows)).toEqual(["a2"]);
  });

  it("a page that over-fills on its last read ends at the last row it hands on", async () => {
    db.raw
      .prepare(`UPDATE message_attachments SET unpinned_at = 1 WHERE attachment_id = 'ub'`)
      .run();
    // Read 1: ub (hidden), ua, a5b -> 2 shown; read 2: a5, a4, a3 -> 5 shown, trimmed to 3.
    const first = await repo.listByConversation("c1", ["IMAGE"], { limit: 3 });
    expect(ids(first.rows)).toEqual(["ua", "a5b", "a5"]);
    const second = await repo.listByConversation("c1", ["IMAGE"], {
      before: first.next,
      limit: 3,
    });
    // MUTATION: the cursor from the last row READ — a4 and a3 are skipped.
    expect(ids(second.rows)).toEqual(["a4", "a3", "a2"]);
  });
});

describe("one message's rows (the hook's patch)", () => {
  it("its shown rows of the kinds asked; nothing once deleted, of another chat, or erased", async () => {
    conversation("c1", "DIRECT");
    conversation("c2");
    message("m1", "c1", { seq: 1 });
    message("x1", "c2", { seq: 1 });
    attachment("b", "m1", "IMAGE");
    attachment("a", "m1", "VIDEO");
    attachment("f", "m1", "FILE");
    attachment("gone", "m1", "IMAGE", { unpinnedAt: 1 });
    expect(ids(await repo.listByMessageInConversation("c1", "m1", ["IMAGE", "VIDEO"]))).toEqual([
      "b",
      "a",
    ]);
    expect(await repo.listByMessageInConversation("c2", "m1", ["IMAGE"])).toEqual([]);
    db.raw.prepare(`UPDATE messages SET deleted_at = ? WHERE message_id = 'm1'`).run(T);
    expect(await repo.listByMessageInConversation("c1", "m1", ["IMAGE"])).toEqual([]);
    db.raw.prepare(`UPDATE messages SET deleted_at = NULL WHERE message_id = 'm1'`).run();
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at)
         VALUES ('c1', 'me', 'peer_vanished', ?)`,
      )
      .run(T);
    expect(await repo.listByMessageInConversation("c1", "m1", ["IMAGE"])).toEqual([]);
  });
});

describe("cost", () => {
  it("each statement walks an index in its order: no sort of the conversation", () => {
    for (const [sql, index] of [
      [PLACED_ATTACHMENTS_SQL, "idx_messages_conversation_created_seq"],
      [UNPLACED_ATTACHMENTS_SQL, "idx_messages_conv"],
    ] as const) {
      const plan = (
        db.raw
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .all(...Array(sql.split("?").length - 1).fill(null)) as { detail: string }[]
      ).map(r => r.detail);
      expect(plan.some(d => d.startsWith("SEARCH m USING INDEX") && d.includes(index))).toBe(true);
      // MUTATION: ORDER BY COALESCE(created_seq, …) — "USE TEMP B-TREE FOR ORDER BY", the
      // whole conversation sorted on every read. Only the tie terms may be sorted.
      expect(plan.filter(d => d === "USE TEMP B-TREE FOR ORDER BY")).toEqual([]);
    }
  });

  it("released rows' files are looked up in parallel batches, order kept", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      message_id: `m${i}`,
      attachment_type: "IMAGE" as const,
      file_name: null,
      encrypted_file_url: `f${i}`,
      file_hash: null,
      file_size: null,
      client_local_path: `file:///own/${i}`,
      unpinned_at: i % 2 === 0 ? 1 : null,
    }));
    mockFiles.add("file:///own/4");
    mockFiles.add("file:///own/10");
    const shown = await shownAttachmentRows(rows);
    // Held rows cost no lookup; released ones are looked up at once, not one by one.
    expect(mockLookups.count).toBe(10);
    // MUTATION: the old serial loop — at most one in flight.
    expect(mockLookups.maxInFlight).toBeGreaterThan(1);
    expect(mockLookups.maxInFlight).toBeLessThanOrEqual(8);
    expect(shown.map(r => r.message_id)).toEqual(
      rows.filter((r, i) => r.unpinned_at === null || i === 4 || i === 10).map(r => r.message_id),
    );
  });
});
