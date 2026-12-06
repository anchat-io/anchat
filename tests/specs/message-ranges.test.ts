/**
 * What a device holds of a conversation, as contiguous ranges.
 *
 * A jump to an old message landed and then the message vanished: the chat read
 * "the newest N" over a SPARSE set of rows and drew it as one list, an
 * eight-week-old bubble against yesterday's, until the gap between them filled
 * and the newest N no longer reached it. The device now records which positions
 * it holds contiguously (`message_ranges`, migration 0176), and the chat renders
 * one range.
 *
 * This file holds the ranges themselves: the algebra (pure), the table on REAL
 * SQLite, and every writer of message rows updating them in its own
 * transaction. The chat window over them is `message-window.test.ts`; that
 * every writer is held to this list is `message-ranges-writers.test.ts`.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));

import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { mergeInto, rangeHolding, liveRange, subtract, touches } from "@/shared/seqRanges";
import {
  MessageRangeRepository,
  claimMessageRange,
  claimHeldPosition,
  conversationOfTopic,
  dropMessageRanges,
  releaseMessageSeqs,
} from "@/data/repositories/messageRanges";
import { MessageRepository } from "@/data/repositories/MessageRepository";
import { pageCoverage } from "@/infrastructure/sync/SyncEngine";
import {
  applyMessageHistoryPage,
  applyBackfillPage,
  finishSnapshotRun,
  newHeldRows,
} from "@/infrastructure/sync/backfillSnapshot";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { SyncEngine } from "@/infrastructure/sync/SyncEngine";
import { makeSyncState, makeDb, makeEmitter, makeRpc } from "../helpers/sync";

let db: TestDb;
beforeEach(() => {
  db = makeTestDb();
});
afterEach(() => db.close());

const rangesOf = (conversationId: string) =>
  db.raw
    .prepare(
      `SELECT from_seq AS "from", to_seq AS "to" FROM message_ranges
        WHERE conversation_id = ? ORDER BY from_seq`,
    )
    .all(conversationId)
    .map(r => ({ ...(r as { from: number; to: number }) }));

const claim = (c: string, from: number, to: number) =>
  db.runInTransaction(tx => claimMessageRange(tx as never, c, from, to));

describe("the algebra", () => {
  it("ranges that overlap or touch are one; one past the end touches, two past does not", () => {
    expect(touches({ from: 1, to: 4 }, { from: 5, to: 9 })).toBe(true);
    expect(touches({ from: 1, to: 4 }, { from: 3, to: 9 })).toBe(true);
    // MUTATION: `+ 1` dropped — two ranges with no position between them stay two.
    expect(touches({ from: 1, to: 4 }, { from: 6, to: 9 })).toBe(false);
  });

  it("a claim absorbs every range it touches, on both sides, and nothing else", () => {
    const held = [
      { from: 0, to: 3 },
      { from: 5, to: 9 },
      { from: 20, to: 30 },
    ];
    expect(mergeInto(held, { from: 4, to: 4 })).toEqual({
      merged: { from: 0, to: 9 },
      absorbed: [held[0], held[1]],
    });
    expect(mergeInto(held, { from: 12, to: 15 })).toEqual({
      merged: { from: 12, to: 15 },
      absorbed: [],
    });
  });

  it("a removed position splits its range around it; a range keeps no position that is gone", () => {
    expect(subtract({ from: 1, to: 10 }, [4, 7])).toEqual([
      { from: 1, to: 3 },
      { from: 5, to: 6 },
      { from: 8, to: 10 },
    ]);
    // At an end: the range shrinks.
    expect(subtract({ from: 1, to: 10 }, [10])).toEqual([{ from: 1, to: 9 }]);
    expect(subtract({ from: 5, to: 5 }, [5])).toEqual([]);
    // Outside it: nothing.
    expect(subtract({ from: 1, to: 10 }, [12])).toEqual([{ from: 1, to: 10 }]);
  });

  it("the live range is the one that reaches the cursor — ends at it, or runs past it", () => {
    const held = [
      { from: 0, to: 40 },
      { from: 60, to: 90 },
    ];
    expect(liveRange(held, 90)).toEqual({ from: 60, to: 90 });
    expect(liveRange(held, 85)).toEqual({ from: 60, to: 90 });
    // Cursor at 59: the range starting at 60 begins right after it.
    expect(liveRange(held, 59)).toEqual({ from: 60, to: 90 });
    // MUTATION: `to >= cursor` dropped — an island below the cursor would be live.
    expect(liveRange(held, 95)).toBeNull();
    expect(rangeHolding(held, 50)).toBeNull();
    expect(rangeHolding(held, 40)).toEqual({ from: 0, to: 40 });
  });

  it("a conversation topic names its conversation; no other topic does", () => {
    expect(conversationOfTopic("conversation/g1")).toBe("g1");
    expect(conversationOfTopic("user/u1/feed")).toBeNull();
    expect(conversationOfTopic("conversation/")).toBeNull();
  });
});

describe("a sync page proves the seqs it covers (pageCoverage)", () => {
  it("from a cursor: (since, latest]", () => {
    expect(pageCoverage(40, 55, 0, 0)).toEqual({ from: 41, to: 55 });
  });

  it("from nothing, with nothing pruned: the topic's start", () => {
    // MUTATION: from 1 — "Start of conversation" never drawn for a new chat.
    expect(pageCoverage(0, 12, 0, 0)).toEqual({ from: 0, to: 12 });
  });

  it("from nothing, with history pruned: what the prune left", () => {
    expect(pageCoverage(0, 80, 30, 0)).toEqual({ from: 31, to: 80 });
  });

  it("from nothing, with the mark unread (an older gateway): nothing proved", () => {
    // MUTATION: treating a missing mark as 0 — pruned history claimed held.
    expect(pageCoverage(0, 80, null, 0)).toBeNull();
    expect(pageCoverage(0, 80, undefined, 0)).toBeNull();
  });

  it("a page that skipped an event this build cannot apply proves nothing", () => {
    // MUTATION: the skip ignored — a message of an unknown type claimed held.
    expect(pageCoverage(40, 55, 0, 1)).toBeNull();
  });

  it("a page that did not move the cursor proves nothing", () => {
    expect(pageCoverage(40, 40, 0, 0)).toBeNull();
  });
});

describe("the table, on real SQLite", () => {
  it("a claim merges with what it touches, and claiming what is held writes nothing", async () => {
    await claim("c1", 1, 10);
    await claim("c1", 20, 30);
    expect(rangesOf("c1")).toEqual([
      { from: 1, to: 10 },
      { from: 20, to: 30 },
    ]);
    await claim("c1", 11, 19); // fills the gap exactly
    expect(rangesOf("c1")).toEqual([{ from: 1, to: 30 }]);
    await claim("c1", 5, 6);
    expect(rangesOf("c1")).toEqual([{ from: 1, to: 30 }]);
    // Another conversation is another axis.
    await claim("c2", 31, 40);
    expect(rangesOf("c1")).toEqual([{ from: 1, to: 30 }]);
  });

  it("a claim is part of its writer's transaction: a rollback takes it back", async () => {
    await expect(
      db.runInTransaction(async tx => {
        await claimMessageRange(tx as never, "c1", 1, 10);
        throw new Error("the page failed");
      }),
    ).rejects.toThrow("the page failed");
    expect(rangesOf("c1")).toEqual([]);
  });

  it("a claim that is not an interval is a bug, said as one", async () => {
    await expect(claim("c1", 10, 5)).rejects.toThrow("not an interval");
    await expect(claim("c1", -1, 5)).rejects.toThrow("not an interval");
  });

  it("an erased conversation claims nothing", async () => {
    db.raw
      .prepare(
        `INSERT INTO conversation_wipes (conversation_id, user_id, reason, armed_at, wiped_at)
         VALUES ('c1', 'me', 'removed', 't0', 't1')`,
      )
      .run();
    await claim("c1", 1, 10);
    // MUTATION: the closed check dropped — a range outlives the erase.
    expect(rangesOf("c1")).toEqual([]);
  });

  it("released positions split their range; others are untouched", async () => {
    await claim("c1", 1, 20);
    await claim("c2", 1, 20);
    await db.runInTransaction(tx =>
      releaseMessageSeqs(tx as never, [
        { conversation_id: "c1", created_seq: 5 },
        { conversation_id: "c1", created_seq: 20 },
        { conversation_id: "c1", created_seq: null },
      ]),
    );
    expect(rangesOf("c1")).toEqual([
      { from: 1, to: 4 },
      { from: 6, to: 19 },
    ]);
    expect(rangesOf("c2")).toEqual([{ from: 1, to: 20 }]);
  });

  it("an erase drops the conversation's ranges whole", async () => {
    await claim("c1", 0, 20);
    await db.runInTransaction(tx => dropMessageRanges(tx as never, "c1"));
    expect(rangesOf("c1")).toEqual([]);
  });

  it("the timeline is the ranges with the sync cursor, in one read", async () => {
    await claim("c1", 0, 9);
    await claim("c1", 30, 40);
    await new SyncStateRepository(db as never).setLastSeq("conversation/c1", 40);
    expect(await new MessageRangeRepository(db as never).timeline("c1")).toEqual({
      ranges: [
        { from: 0, to: 9 },
        { from: 30, to: 40 },
      ],
      cursor: 40,
    });
    // No ranges, no cursor: nothing, and 0.
    expect(await new MessageRangeRepository(db as never).timeline("c9")).toEqual({
      ranges: [],
      cursor: 0,
    });
  });
});

const syncedRow = (id: string, conv: string, createdSeq: number | null, serverSeq = 50) => ({
  message_id: id,
  conversation_id: conv,
  sender_id: "bob",
  encrypted_content: "x",
  content_type: "TEXT",
  encryption_version: 3,
  sent_at: "2026-11-02T10:00:00.000Z",
  server_seq: serverSeq,
  created_seq: createdSeq,
  server_timestamp: 1,
  version_id: null,
});

describe("each writer of a message row records its position, in the row's transaction", () => {
  it("a synced row (the live apply, the snapshot, a history page, the owed queue)", async () => {
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.upsertFromSync(syncedRow("m1", "c1", 7), tx as never));
    // MUTATION: the claim dropped from upsertFromSync — a held row in no range,
    // which no window would ever show.
    expect(rangesOf("c1")).toEqual([{ from: 7, to: 7 }]);
  });

  it("a delivery reusing an id from another conversation claims nothing there", async () => {
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx => repo.upsertFromSync(syncedRow("m1", "c1", 7), tx as never));
    await db.runInTransaction(tx => repo.upsertFromSync(syncedRow("m1", "c2", 8, 60), tx as never));
    // MUTATION: claiming on the delivery rather than on the write.
    expect(rangesOf("c2")).toEqual([]);
  });

  it("a row whose transaction fails leaves no range behind", async () => {
    const repo = new MessageRepository(db as never);
    await expect(
      db.runInTransaction(async tx => {
        await repo.upsertFromSync(syncedRow("m1", "c1", 7), tx as never);
        throw new Error("later in the page");
      }),
    ).rejects.toThrow();
    expect(rangesOf("c1")).toEqual([]);
  });

  it("the ack of this device's own send places it", async () => {
    const repo = new MessageRepository(db as never);
    await db.runInTransaction(tx =>
      repo.insertLocal(
        {
          message_id: "own",
          conversation_id: "c1",
          sender_id: "me",
          encrypted_content: "x",
          content_type: "TEXT",
          encryption_version: 3,
          sent_at: "t",
          version_id: null,
        },
        tx as never,
      ),
    );
    expect(rangesOf("c1")).toEqual([]); // unplaced: no position yet
    await db.runInTransaction(tx => repo.markSent("own", 41, 41, 1, tx as never));
    // MUTATION: the claim dropped from markSent.
    expect(rangesOf("c1")).toEqual([{ from: 41, to: 41 }]);
  });

  it("a message taken back releases the position a delivery had given it", async () => {
    const repo = new MessageRepository(db as never);
    await claim("c1", 1, 10);
    await db.runInTransaction(tx => repo.upsertFromSync(syncedRow("m5", "c1", 5), tx as never));
    await db.runInTransaction(tx => repo.removeUndelivered("m5", tx as never));
    expect(rangesOf("c1")).toEqual([
      { from: 1, to: 4 },
      { from: 6, to: 10 },
    ]);
  });
});

/**
 * Infra for the page writers: the real repositories and database, and a stand-in
 * that answers anything else with nothing (the opens and the side tables are not
 * this spec's question).
 */
function pageInfra() {
  const anything = (): unknown =>
    new Proxy(
      {},
      {
        get: (_t, key) =>
          key === "then" ? undefined : async () => (String(key).startsWith("list") ? [] : null),
      },
    );
  return new Proxy(
    {
      db,
      messageRepo: new MessageRepository(db as never),
      syncStateRepo: new SyncStateRepository(db as never),
      emitter: { emit: () => undefined, emitImmediate: () => undefined },
      enqueueSenderKeyPull: () => undefined,
    } as Record<string, unknown>,
    { get: (t, key: string) => (key in t ? t[key] : anything()) },
  ) as never;
}

describe("a page writer claims the interval the server stated, before its rows", () => {
  it("a history page", async () => {
    await claim("c1", 60, 90); // what the sync holds
    await applyMessageHistoryPage(pageInfra(), "c1", {
      messages: [syncedRow("m55", "c1", 55), syncedRow("m40", "c1", 40)],
      from_seq: 30,
      to_seq: 59,
    });
    // MUTATION: the page's interval not claimed — its rows held as two islands
    // under the sync's range, a boundary drawn under each.
    expect(rangesOf("c1")).toEqual([{ from: 30, to: 90 }]);
  });

  it("a history page with nothing in its interval claims nothing", async () => {
    await applyMessageHistoryPage(pageInfra(), "c1", { messages: [], from_seq: 91, to_seq: 90 });
    expect(rangesOf("c1")).toEqual([]);
  });

  it("a history page that does not say what it covers is refused, its rows unwritten", async () => {
    await expect(
      applyMessageHistoryPage(pageInfra(), "c1", { messages: [syncedRow("m1", "c1", 1)] }),
    ).rejects.toThrow("without the interval it covers");
    expect(db.raw.prepare(`SELECT COUNT(*) AS n FROM messages`).get()).toEqual({ n: 0 });
  });

  it("the snapshot, per conversation, with the cursor it seeds", async () => {
    const held = newHeldRows();
    await applyBackfillPage(
      {
        cursor: null,
        conversations: [{ conversation_id: "c1", conversation_type: "DIRECT", server_seq: 1 }],
        messages: [syncedRow("m9", "c1", 9), syncedRow("m8", "c1", 8)],
        topic_tips: { "conversation/c1": 12 },
        message_ranges: { c1: { from_seq: 0, to_seq: 12 } },
      } as never,
      pageInfra(),
      "me",
      new Date().toISOString(),
      held,
    );
    await finishSnapshotRun(pageInfra() as never, held);
    // MUTATION: the snapshot's range not claimed — m8 and m9 held contiguous
    // with nothing, under a cursor of 12.
    expect(rangesOf("c1")).toEqual([{ from: 0, to: 12 }]);
    const cursor = db.raw
      .prepare(`SELECT last_seq FROM local_sync_state WHERE topic = 'conversation/c1'`)
      .get() as { last_seq: number };
    expect(cursor.last_seq).toBe(12);
  });
});

describe("the live sync claims what each page proves, in the page's transaction", () => {
  function engineWith(page: Record<string, unknown>, since: number) {
    const covered: Array<{ topic: string; from: number; to: number; tx: unknown }> = [];
    const applyTx: unknown[] = [];
    const { emitter } = makeEmitter([]);
    const engine = new SyncEngine({
      rpc: makeRpc(async () => page),
      db: makeDb(emitter),
      syncState: makeSyncState({ "conversation/c1": since }),
      emitter,
      deviceId: async () => "d",
      onCaughtUp: async () => undefined,
      catchUp: async () => undefined,
      onPageCovered: async (topic: string, c: { from: number; to: number }, tx: unknown) =>
        void covered.push({ topic, ...c, tx }),
    } as never);
    engine.registerHandler("message.new", async (_d, tx) => void applyTx.push(tx));
    return { engine, covered, applyTx };
  }
  const event = (seq: number, type = "message.new") => ({
    event_id: `conversation/c1:${seq}`,
    topic: "conversation/c1",
    seq,
    type,
    data: { conversation_id: "c1" },
    server_timestamp: 1,
  });
  beforeAll(() => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "log").mockImplementation(() => {});
  });

  it("(cursor, latest], with the rows it applied", async () => {
    const { engine, covered, applyTx } = engineWith(
      { events: [event(41), event(44)], latest_seq: 45, has_more: false, pruned_through_seq: 0 },
      40,
    );
    await engine.start();
    await engine.syncTopic("conversation/c1");
    await engine.stop();
    expect(covered.map(({ tx: _tx, ...c }) => c)).toEqual([
      { topic: "conversation/c1", from: 41, to: 45 },
    ]);
    // The same transaction as the rows: a page that fails claims nothing.
    // MUTATION: the claim made after the page's commit.
    expect(covered[0].tx).toBe(applyTx[0]);
  });

  it("nothing for a page with an event this build cannot apply", async () => {
    const { engine, covered } = engineWith(
      {
        events: [event(41), event(42, "message.from-the-future")],
        latest_seq: 42,
        has_more: false,
        pruned_through_seq: 0,
      },
      40,
    );
    await engine.start();
    await engine.syncTopic("conversation/c1");
    await engine.stop();
    expect(covered).toEqual([]);
  });

  it("a page that only moves the cursor (rows this device is not served) claims it too", async () => {
    const { engine, covered } = engineWith(
      { events: [], latest_seq: 47, has_more: false, pruned_through_seq: 0 },
      40,
    );
    await engine.start();
    await engine.syncTopic("conversation/c1");
    await engine.stop();
    expect(covered.map(({ tx: _tx, ...c }) => c)).toEqual([
      { topic: "conversation/c1", from: 41, to: 47 },
    ]);
  });
});
