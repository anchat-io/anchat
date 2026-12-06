/**
 * An edit's place in the server's order lands on the row when the server
 * answers it.
 *
 * Without it the row kept the create's `server_seq`, so the echo of an EARLIER
 * edit outranked the copy this device already held, and on the author's device
 * its unopenable ciphertext was written over the readable copy.
 *
 * The edit's state is its own: `edit_state`, beside the version
 * the server holds (`held_*`), never the message's `client_status`.
 */
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { makeRow, makeOutbox, makeDeps } from "../helpers/outbox";

const CONV = "conv-1";
const ME = "me";

describe("markEditSynced", () => {
  let db: TestDb;
  let messages: MessageRepository;
  beforeEach(async () => {
    db = makeTestDb();
    messages = new MessageRepository(db as never);
    await db.execute(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', ?, 't', 't')`,
      [CONV, ME],
    );
    await messages.insertLocal(
      {
        message_id: "m-1",
        conversation_id: CONV,
        sender_id: ME,
        encrypted_content: "anc3:v0",
        content_type: "TEXT",
        encryption_version: 5,
        sent_at: "2026-10-20T10:00:00.000Z",
        version_id: "0".repeat(32),
      },
      db.tx() as never,
    );
    await messages.markSent("m-1", 2, 2, 0, db.tx() as never);
  });
  afterEach(() => db.close());

  const row = () =>
    db.raw
      .prepare(
        `SELECT server_seq, edit_state, held_version_id, held_content FROM messages WHERE message_id = 'm-1'`,
      )
      .get() as {
      server_seq: number;
      edit_state: string | null;
      held_version_id: string | null;
      held_content: string | null;
    };
  const E1 = "e1".padEnd(32, "0");
  const E2 = "e2".padEnd(32, "0");
  const AT1 = "2026-10-20T10:01:00.000Z";

  it("raises the row's seq, settles only the edit it shows, and holds an older one acked as the server's", async () => {
    await messages.editLocal(
      "m-1",
      "anc3:e1",
      "2026-10-20T10:01:00.000Z",
      "e1".padEnd(32, "0"),
      db.tx() as never,
    );
    await messages.editLocal(
      "m-1",
      "anc3:e2",
      "2026-10-20T10:02:00.000Z",
      "e2".padEnd(32, "0"),
      db.tx() as never,
    );

    // Before any answer the server holds the create's version.
    expect(row()).toEqual({
      server_seq: 2,
      edit_state: "PENDING",
      held_version_id: "0".repeat(32),
      held_content: "anc3:v0",
    });

    // E1 answered: the row is past its seq, E2 is still waiting, and E1 is what
    // the server now holds — from the copy this device kept of it.
    await messages.markEditSynced("m-1", E1, 11, "own:e1", AT1, db.tx() as never);
    // MUTATION: settled on any edit's ack — E2 drawn as landed while it waits;
    // or the held version not moved — a refusal of E2 would put back v0.
    expect(row()).toEqual({
      server_seq: 11,
      edit_state: "PENDING",
      held_version_id: E1,
      held_content: "own:e1",
    });

    await messages.markEditSynced("m-1", E2, 12, "own:e2", AT1, db.tx() as never);
    expect(row()).toEqual({
      server_seq: 12,
      edit_state: null,
      held_version_id: null,
      held_content: null,
    });

    // A late ack never lowers it.
    await messages.markEditSynced("m-1", E1, 11, "own:e1", AT1, db.tx() as never);
    // MUTATION: `server_seq = ?` — a late ack moves the row back.
    expect(row().server_seq).toBe(12);
  });
});

describe("markSent, after an edit made before the create was answered", () => {
  it("settles the create, and leaves the edit PENDING for its own ack", async () => {
    const db = makeTestDb();
    const messages = new MessageRepository(db as never);
    await db.execute(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', ?, 't', 't')`,
      [CONV, ME],
    );
    await messages.insertLocal(
      {
        message_id: "m-2",
        conversation_id: CONV,
        sender_id: ME,
        encrypted_content: "anc3:v0",
        content_type: "TEXT",
        encryption_version: 5,
        sent_at: "2026-10-20T10:00:00.000Z",
        version_id: "0".repeat(32),
      },
      db.tx() as never,
    );
    await messages.editLocal(
      "m-2",
      "anc3:e1",
      "2026-10-20T10:01:00.000Z",
      "e1".padEnd(32, "0"),
      db.tx() as never,
    );
    await messages.editLocal(
      "m-2",
      "anc3:e2",
      "2026-10-20T10:02:00.000Z",
      "e2".padEnd(32, "0"),
      db.tx() as never,
    );
    await messages.markSent("m-2", 2, 2, 0, db.tx() as never);
    const status = () =>
      db.raw
        .prepare(
          `SELECT client_status AS c, edit_state AS e FROM messages WHERE message_id = 'm-2'`,
        )
        .get() as { c: string; e: string | null };
    // The message is delivered; the edit is not. MUTATION: the
    // edit settled by the create's ack, or the create kept PENDING by the edit.
    expect(status()).toEqual({ c: "SENT", e: "PENDING" });
    await messages.markEditSynced(
      "m-2",
      "e2".padEnd(32, "0"),
      12,
      "own:e2",
      "2026-10-20T10:02:00.000Z",
      db.tx() as never,
    );
    expect(status()).toEqual({ c: "SENT", e: null });
    db.close();
  });
});

describe("the flusher, on an edit's ack", () => {
  it("writes the edit's seq onto its row, with the copy of its version this device kept", async () => {
    const calls: Array<[string, string, number, string | null, string]> = [];
    const outbox = makeOutbox([
      makeRow({
        op: "message.edit",
        conversation_id: CONV,
        payload: JSON.stringify({
          message_id: "m-1",
          edited_at: "2026-10-20T10:02:00.000Z",
          edit_nonce: "e2".padEnd(32, "0"),
          encrypted_content: "cipher",
          own_copy: "own:e2",
        }),
      }),
    ]);
    const sentPayloads: Array<Record<string, unknown>> = [];
    const { deps } = makeDeps(outbox, async (_op: string, p: Record<string, unknown>) => {
      sentPayloads.push(p);
      return { server_seq: 12 };
    });
    (deps as { messageRepo: Record<string, unknown> }).messageRepo.markEditSynced = async (
      id: string,
      version: string,
      seq: number,
      own: string | null,
      at: string,
    ) => {
      calls.push([id, version, seq, own, at]);
    };
    const flusher = OutboxFlusher.create(deps as never, { maxAttempts: 8, kickDebounceMs: 1 });
    await flusher.start();
    await new Promise(r => setTimeout(r, 30));
    await flusher.stop();
    // MUTATION: the ack unread — the row keeps the create's seq. And by its
    // version, not its time.
    expect(calls).toEqual([
      ["m-1", "e2".padEnd(32, "0"), 12, "own:e2", "2026-10-20T10:02:00.000Z"],
    ]);
    // The own copy stays on this device. MUTATION: `wireOfQueued` not applied.
    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0].own_copy).toBeUndefined();
  });
});

describe("markEditSynced, for two edits made in the same millisecond", () => {
  it("settles only the edit its ack names", async () => {
    const db = makeTestDb();
    const messages = new MessageRepository(db as never);
    await db.execute(
      `INSERT INTO conversations (conversation_id, conversation_type, created_by, created_at, updated_at)
       VALUES (?, 'GROUP', ?, 't', 't')`,
      [CONV, ME],
    );
    await messages.insertLocal(
      {
        message_id: "m-3",
        conversation_id: CONV,
        sender_id: ME,
        encrypted_content: "anc3:v0",
        content_type: "TEXT",
        encryption_version: 5,
        sent_at: "2026-10-20T10:00:00.000Z",
        version_id: "0".repeat(32),
      },
      db.tx() as never,
    );
    const at = "2026-10-20T10:01:00.000Z";
    await messages.editLocal("m-3", "anc3:e1", at, "1".repeat(32), db.tx() as never);
    await messages.editLocal("m-3", "anc3:e2", at, "2".repeat(32), db.tx() as never);
    await messages.markEditSynced("m-3", "1".repeat(32), 11, "own:1", at, db.tx() as never);
    // MUTATION: matched by `edited_at` — the first edit's ack settles the
    // second, which shares its time.
    expect(
      (
        db.raw.prepare(`SELECT edit_state FROM messages WHERE message_id = 'm-3'`).get() as {
          edit_state: string | null;
        }
      ).edit_state,
    ).toBe("PENDING");
    db.close();
  });
});
