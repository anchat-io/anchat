/**
 * Marking a chat read holds the write lane only for the decision and its writes.
 *
 * Every statement on the write connection is several native calls, each of which
 * resumes on the JS thread, so a turn on the lane is held as long as its statements
 * times the wait for that thread. The read's transaction used to look the message's
 * position up inside it (once in the cursor UPDATE, once for the receipt), and a
 * read that moved nothing (a second request before the first committed) still ran
 * the INSERT and read the existing outbox row back. Now the position is read with
 * the newest message before the transaction, and a cursor that did not move queues
 * nothing.
 *
 * On the real LocalDb over SQLite, with every call the database makes recorded.
 */
import { DatabaseSync } from "node:sqlite";
import { LocalDb } from "@/infrastructure/db/LocalDb";
import { ChangeEmitter } from "@/infrastructure/db/changeEmitter";
import { markAsRead } from "@/core/use-cases/messages/markAsRead";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import {
  ConversationParticipantRepository,
  type ParticipantRow,
} from "@/data/repositories/ParticipantRoomRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { nodeSqliteAdapter } from "../helpers/localDb";

const ME = "user-me";
const PEER = "user-peer";
const OTHER = "user-other";
const DM = "conv-dm";
const PRIVATE = "conv-private";
const PUBLIC = "conv-public";

type Call = { method: "run" | "get" | "getAll" | "exec"; sql: string };

let raw: DatabaseSync;
let db: LocalDb;
let calls: Call[];

beforeEach(async () => {
  raw = new DatabaseSync(":memory:");
  calls = [];
  const base = nodeSqliteAdapter(raw, []);
  const adapter = {
    ...base,
    runAsync: (sql: string, ...args: unknown[]) => {
      calls.push({ method: "run", sql });
      return base.runAsync(sql, ...args);
    },
    getFirstAsync: (sql: string, ...args: unknown[]) => {
      calls.push({ method: "get", sql });
      return base.getFirstAsync(sql, ...args);
    },
    getAllAsync: (sql: string, ...args: unknown[]) => {
      calls.push({ method: "getAll", sql });
      return base.getAllAsync(sql, ...args);
    },
    execAsync: (sql: string) => {
      calls.push({ method: "exec", sql });
      return base.execAsync(sql);
    },
  };
  db = new LocalDb(new ChangeEmitter(), { openFn: async () => adapter as never });
  await db.initialize();
  for (const [id, type, model] of [
    [DM, "DIRECT", "sender-keys"],
    [PRIVATE, "GROUP", "sender-keys"],
    [PUBLIC, "GROUP", "archive"],
  ] as const) {
    raw
      .prepare(
        `INSERT INTO conversations (conversation_id, conversation_type, status, created_by, created_at, updated_at, crypto_model)
         VALUES (?, ?, 'ACTIVE', ?, 't', 't', ?)`,
      )
      .run(id, type, ME, model);
    for (const user of id === DM ? [ME, PEER] : [ME, PEER, OTHER]) {
      raw
        .prepare(
          `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, joined_at, acceptance_status, role)
           VALUES (?, ?, ?, 't', 'ACCEPTED', 'MEMBER')`,
        )
        .run(`p-${id}-${user}`, id, user);
    }
  }
  calls.length = 0;
});
afterEach(async () => {
  await db.close();
});

function message(conversationId: string, id: string, seq: number, sender = PEER): void {
  raw
    .prepare(
      `INSERT INTO messages (message_id, conversation_id, sender_id, content_type, encrypted_content, client_status, created_seq, sent_at)
       VALUES (?, ?, ?, 'TEXT', 'x', 'SENT', ?, 't')`,
    )
    .run(id, conversationId, sender, seq);
}

function setCursor(conversationId: string, id: string | null, seq: number): void {
  raw
    .prepare(
      `UPDATE conversation_participants SET last_read_message_id = ?, last_read_seq = ?
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .run(id, seq, conversationId, ME);
}

function cursorOf(conversationId: string): { id: string | null; seq: number | null } {
  return raw
    .prepare(
      `SELECT last_read_message_id AS id, last_read_seq AS seq FROM conversation_participants
        WHERE conversation_id = ? AND user_id = ?`,
    )
    .get(conversationId, ME) as { id: string | null; seq: number | null };
}

function outbox(conversationId: string): Array<{ op: string; payload: Record<string, unknown> }> {
  return (
    raw
      .prepare(`SELECT op, payload FROM outbox WHERE conversation_id = ? ORDER BY rowid`)
      .all(conversationId) as Array<{ op: string; payload: string }>
  ).map(r => ({ op: r.op, payload: JSON.parse(r.payload) }));
}

/** The statements of each transaction, BEGIN and COMMIT left out, in order. */
function transactions(): Call[][] {
  const out: Call[][] = [];
  let open: Call[] | null = null;
  for (const c of calls) {
    if (c.sql === "BEGIN") open = [];
    else if (c.sql === "COMMIT" && open) {
      out.push(open);
      open = null;
    } else if (open) open.push(c);
  }
  return out;
}

const head = (c: Call) => c.sql.trim().replace(/\s+/g, " ").slice(0, 40);

function deps(over: { staleFind?: ParticipantRow | null } = {}) {
  const messageRepo = new MessageRepository(db as never);
  const participantRepo = new ConversationParticipantRepository(db as never);
  if (over.staleFind !== undefined) {
    // The read connection, behind the write connection: it shows the row as it was.
    const stale = over.staleFind;
    participantRepo.find = async () => stale;
  }
  return {
    db,
    messageRepo,
    participantRepo,
    outbox: new OutboxRepository(db as never, ME),
  };
}

function participantRow(conversationId: string): ParticipantRow {
  return raw
    .prepare(`SELECT * FROM conversation_participants WHERE conversation_id = ? AND user_id = ?`)
    .get(conversationId, ME) as unknown as ParticipantRow;
}

describe("a DM read", () => {
  it("is one transaction of two statements, the cursor and the receipt", async () => {
    message(DM, "m-1", 30);
    const out = await markAsRead({ conversationId: DM, userId: ME }, deps());
    expect(out).toEqual({ markedCount: 1 });
    const txs = transactions();
    expect(txs).toHaveLength(1);
    // MUTATION (the position looked up inside the transaction): a third statement,
    // `SELECT created_seq FROM messages`.
    expect(txs[0].map(head)).toEqual([
      expect.stringMatching(/^WITH incoming\(pos\) AS/),
      expect.stringMatching(/^INSERT OR IGNORE INTO outbox/),
    ]);
    // No read of `messages` inside it.
    expect(txs[0].some(c => c.method !== "run")).toBe(false);
    expect(cursorOf(DM)).toEqual({ id: "m-1", seq: 30 });
    expect(outbox(DM).map(r => [r.op, r.payload.read_through])).toEqual([["dm.receipt", 30]]);
  });

  it("reads no whole message", async () => {
    message(DM, "m-1", 30);
    const d = deps();
    const findById = jest.spyOn(d.messageRepo, "findById");
    await markAsRead({ conversationId: DM, userId: ME }, d);
    expect(findById).not.toHaveBeenCalled();
  });

  it("uses a given target as given: no read of the newest message", async () => {
    message(DM, "m-1", 30);
    message(DM, "m-2", 31);
    const d = deps();
    const newest = jest.spyOn(d.messageRepo, "getNewestIncoming");
    await markAsRead({ conversationId: DM, userId: ME }, d, { message_id: "m-1", created_seq: 30 });
    expect(newest).not.toHaveBeenCalled();
    expect(calls.some(c => /^\s*SELECT[\s\S]*\bFROM messages\b/.test(c.sql))).toBe(false);
    expect(cursorOf(DM)).toEqual({ id: "m-1", seq: 30 });
    expect(outbox(DM).map(r => r.payload.read_through)).toEqual([30]);
  });

  it("two reads at once queue one receipt; the second is the UPDATE alone and marks nothing", async () => {
    message(DM, "m-1", 30);
    const results = await Promise.all([
      markAsRead({ conversationId: DM, userId: ME }, deps()),
      markAsRead({ conversationId: DM, userId: ME }, deps()),
    ]);
    expect(results.map(r => r.markedCount).sort()).toEqual([0, 1]);
    const txs = transactions();
    expect(txs).toHaveLength(2);
    expect(txs[1].map(head)).toEqual([expect.stringMatching(/^WITH incoming\(pos\) AS/)]);
    // MUTATION (a read that moved nothing still queues): the INSERT runs again and the
    // existing row is read back.
    expect(outbox(DM)).toHaveLength(1);
  });

  it("an older read whose transaction runs after a newer one queues nothing", async () => {
    message(DM, "m-1", 30);
    message(DM, "m-2", 31);
    const before = participantRow(DM);
    await markAsRead({ conversationId: DM, userId: ME }, deps(), {
      message_id: "m-2",
      created_seq: 31,
    });
    const out = await markAsRead({ conversationId: DM, userId: ME }, deps({ staleFind: before }), {
      message_id: "m-1",
      created_seq: 30,
    });
    expect(out).toEqual({ markedCount: 0 });
    // MUTATION (a read that moved nothing still queues): an older receipt behind the newer one.
    expect(outbox(DM).map(r => r.payload.read_through)).toEqual([31]);
    expect(cursorOf(DM)).toEqual({ id: "m-2", seq: 31 });
  });

  it("a position another device moved past the newest message queues no receipt, whatever the pre-read shows", async () => {
    message(DM, "m-1", 30);
    const before = participantRow(DM);
    // Another of this account's devices read through 40; this device holds no message there.
    setCursor(DM, null, 40);
    const out = await markAsRead({ conversationId: DM, userId: ME }, deps({ staleFind: before }));
    // MUTATION (a read that moved nothing still queues): a receipt for an older position.
    expect(out).toEqual({ markedCount: 0 });
    expect(outbox(DM)).toEqual([]);
    expect(cursorOf(DM)).toEqual({ id: null, seq: 40 });
  });

  it("a chat the position already read through takes no turn on the lane", async () => {
    message(DM, "m-1", 30);
    setCursor(DM, null, 40);
    const out = await markAsRead({ conversationId: DM, userId: ME }, deps());
    expect(out).toEqual({ markedCount: 0 });
    // MUTATION (the position check dropped): a transaction that moves nothing.
    expect(calls.filter(c => c.sql === "BEGIN")).toHaveLength(0);
  });

  it("a position equal to the newest message, naming no message, takes no turn and queues nothing", async () => {
    // Another of this account's devices read through 30, and its receipt opened here before
    // the message at 30 landed.
    message(DM, "m-1", 30);
    setCursor(DM, null, 30);
    const out = await markAsRead({ conversationId: DM, userId: ME }, deps());
    // MUTATION (the position check dropped): the guard names the message, and a dm.receipt
    // for a position already read goes.
    expect(out).toEqual({ markedCount: 0 });
    expect(calls.filter(c => c.sql === "BEGIN")).toHaveLength(0);
    expect(outbox(DM)).toEqual([]);
    expect(cursorOf(DM)).toEqual({ id: null, seq: 30 });
  });

  it("a message erased between the pre-read and the transaction is not read through", async () => {
    message(DM, "m-1", 30);
    const target = await new MessageRepository(db as never).getNewestIncoming(DM, ME);
    raw.prepare(`DELETE FROM messages WHERE message_id = 'm-1'`).run();
    const out = await markAsRead({ conversationId: DM, userId: ME }, deps(), target ?? undefined);
    // MUTATION (the held-message condition dropped): the cursor moves and a receipt is queued.
    expect(out).toEqual({ markedCount: 0 });
    expect(cursorOf(DM)).toEqual({ id: null, seq: null });
    expect(outbox(DM)).toEqual([]);
  });

  it("a conversation wiped between the pre-read and the transaction: no move, no receipt", async () => {
    message(DM, "m-1", 30);
    const d = wipedAfterPreRead(DM);
    const out = await markAsRead({ conversationId: DM, userId: ME }, d);
    // MUTATION (the held-message condition dropped): a dm.receipt queued behind the wipe.
    expect(out).toEqual({ markedCount: 0 });
    expect(cursorOf(DM)).toEqual({ id: null, seq: null });
    expect(outbox(DM)).toEqual([]);
    // Still one statement: the condition is the UPDATE's own.
    expect(transactions().map(t => t.map(head))).toEqual([
      [expect.stringMatching(/^WITH incoming\(pos\) AS/)],
    ]);
  });
});

/** Deps whose pre-read is followed, before the transaction, by the conversation's messages going. */
function wipedAfterPreRead(conversationId: string) {
  const d = deps();
  const read = d.messageRepo.getNewestIncoming.bind(d.messageRepo);
  d.messageRepo.getNewestIncoming = async (c: string, u: string) => {
    const target = await read(c, u);
    raw.prepare(`DELETE FROM messages WHERE conversation_id = ?`).run(conversationId);
    return target;
  };
  return d;
}

describe("a private group read", () => {
  it("names the span from the cursor the transaction found", async () => {
    message(PRIVATE, "g-5", 5, OTHER);
    message(PRIVATE, "g-20", 20, PEER);
    setCursor(PRIVATE, "g-5", 10);
    // The pre-read lags and shows no cursor yet.
    const out = await markAsRead(
      { conversationId: PRIVATE, userId: ME },
      deps({
        staleFind: { ...participantRow(PRIVATE), last_read_message_id: null, last_read_seq: null },
      }),
    );
    expect(out).toEqual({ markedCount: 1 });
    const rows = outbox(PRIVATE);
    expect(rows.map(r => r.op)).toEqual(["grp.receipt"]);
    // MUTATION (the span from the pre-read's cursor): OTHER, whose message was read already, too.
    expect(rows[0].payload.authors).toEqual([PEER]);
    expect(rows[0].payload.read_through).toBe(20);
  });

  it("a conversation wiped between the pre-read and the transaction: no move, no receipt", async () => {
    message(PRIVATE, "g-20", 20, PEER);
    const out = await markAsRead(
      { conversationId: PRIVATE, userId: ME },
      wipedAfterPreRead(PRIVATE),
    );
    // MUTATION (the held-message condition dropped): the cursor moves to a message that is gone.
    expect(out).toEqual({ markedCount: 0 });
    expect(cursorOf(PRIVATE)).toEqual({ id: null, seq: null });
    expect(outbox(PRIVATE)).toEqual([]);
  });

  it("a read that moves nothing runs no authors query", async () => {
    message(PRIVATE, "g-20", 20, PEER);
    const before = participantRow(PRIVATE);
    setCursor(PRIVATE, "g-20", 20);
    const out = await markAsRead(
      { conversationId: PRIVATE, userId: ME },
      deps({ staleFind: before }),
    );
    expect(out).toEqual({ markedCount: 0 });
    expect(calls.some(c => /SELECT DISTINCT sender_id/.test(c.sql))).toBe(false);
    expect(outbox(PRIVATE)).toEqual([]);
  });
});

describe("a public group read", () => {
  it("queues one cursor update, and none when nothing moved", async () => {
    message(PUBLIC, "p-1", 7, PEER);
    const before = participantRow(PUBLIC);
    expect(await markAsRead({ conversationId: PUBLIC, userId: ME }, deps())).toEqual({
      markedCount: 1,
    });
    expect(
      await markAsRead({ conversationId: PUBLIC, userId: ME }, deps({ staleFind: before })),
    ).toEqual({ markedCount: 0 });
    expect(outbox(PUBLIC).map(r => [r.op, r.payload.last_read_message_id])).toEqual([
      ["receipt.cursor.update", "p-1"],
    ]);
  });

  it("a conversation wiped between the pre-read and the transaction: no move, no receipt", async () => {
    message(PUBLIC, "p-1", 7, PEER);
    const out = await markAsRead({ conversationId: PUBLIC, userId: ME }, wipedAfterPreRead(PUBLIC));
    // MUTATION (the held-message condition dropped): a cursor update queued behind the wipe.
    expect(out).toEqual({ markedCount: 0 });
    expect(cursorOf(PUBLIC)).toEqual({ id: null, seq: null });
    expect(outbox(PUBLIC)).toEqual([]);
  });
});

describe("the held-message condition", () => {
  it("is a message of THIS conversation: one held under another moves nothing", async () => {
    message(PUBLIC, "m-elsewhere", 30, PEER);
    const participants = new ConversationParticipantRepository(db as never);
    const moved = await db.runInTransaction(tx =>
      participants.advanceReadCursorToHeld(
        DM,
        ME,
        { message_id: "m-elsewhere", created_seq: 30 },
        tx,
      ),
    );
    // MUTATION (the EXISTS on the message id alone): true, and the DM's cursor names a
    // message of another conversation.
    expect(moved).toBe(false);
    expect(cursorOf(DM)).toEqual({ id: null, seq: null });
  });
});
