/**
 * A wake names a position on its recipient's own topic, never a shared id.
 *
 * The server finds each recipient's own position of the event a wake is about
 * (oh.FeedPositionsSQL: the newest matching event among the last
 * oh.FeedPositionWindow of the recipient's topic, one statement for a chunk),
 * and a device maps a position back to the ids through ONE projection
 * (oh.FeedPeekItemSQL + oh.FeedItemOf; the app's `wakeItemOf` maps the same
 * table). Both statements are written to tests/vectors/account-wake-topics.json
 * by serverless/oramahost/pushdevices_vectors_test.go and EXECUTED here against
 * the server schema. The position read's signed bytes (tests/vectors/feed-peek.json)
 * are checked against the app's `canonicalBytes`.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serverSchemaSql } from "../helpers/serverSchema";
import { canonicalBytes } from "@/data/crypto/v2/canonical";

const ROOT = join(__dirname, "..", "..");
const V = JSON.parse(
  readFileSync(join(ROOT, "tests", "vectors", "account-wake-topics.json"), "utf8"),
) as {
  feed_positions_sql: string;
  feed_position_window: number;
  feed_peek_item_sql: string;
  feed_peek_range_sql: string;
  feed_peek_range_max: number;
  wakes: { type: string; legs: { provider: string; data: Record<string, unknown> }[] }[];
};
const PEEK = JSON.parse(readFileSync(join(ROOT, "tests", "vectors", "feed-peek.json"), "utf8")) as {
  cases: {
    name: string;
    mailbox_id: string;
    topic: string;
    feed_seq: number;
    at_min: number;
    signed_bytes_hex: string;
  }[];
  range_cases: {
    name: string;
    mailbox_id: string;
    topic: string;
    after_seq: number;
    through_seq: number;
    limit: number;
    at_min: number;
    signed_bytes_hex: string;
  }[];
};

let db: DatabaseSync;
const seqOf = new Map<string, number>();

/** Appends an event to a topic at its next seq, as the commit's copies are appended. */
function append(topic: string, type: string, data: Record<string, unknown>): number {
  const seq = (seqOf.get(topic) ?? 0) + 1;
  seqOf.set(topic, seq);
  db.prepare(
    `INSERT INTO events (topic, seq, type, data, server_timestamp) VALUES (?, ?, ?, ?, 1)`,
  ).run(topic, seq, type, JSON.stringify(data));
  db.prepare(
    `INSERT INTO event_seq (topic, next_seq) VALUES (?, ?)
     ON CONFLICT(topic) DO UPDATE SET next_seq = excluded.next_seq`,
  ).run(topic, seq);
  return seq;
}

/** oh.FeedPositionsOp's arguments, in its order. */
function positions(
  users: string[],
  ref: { topic: "feed" | "account"; type: string; field: string; value: string },
): Record<string, number> {
  const suffix = `/${ref.topic}`;
  const rows = db
    .prepare(V.feed_positions_sql)
    .all(
      suffix,
      suffix,
      V.feed_position_window,
      ref.type,
      ref.type,
      ref.field,
      ref.value,
      JSON.stringify(users),
    ) as { user_id: string; seq: number }[];
  return Object.fromEntries(rows.map(r => [r.user_id, Number(r.seq)]));
}

function item(topic: string, seq: number) {
  return db.prepare(V.feed_peek_item_sql).all(topic, seq) as Record<string, unknown>[];
}

const notice = (conv: string, msg: string) => ({
  message_id: msg,
  conversation_id: conv,
  sender_id: "alice",
  version_id: "v",
  sent_at: "t",
  crypto_model: "archive",
});

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(serverSchemaSql());
  seqOf.clear();
});
afterEach(() => db.close());

describe("each recipient's own position of the event", () => {
  test("two members of one group get positions of their own feeds, read in one statement", () => {
    // Bob's feed is busier than Carol's: the one message lands at different seqs.
    for (let i = 0; i < 5; i++) append("user/bob/feed", "profile.updated", { user_id: "x" });
    const atBob = append("user/bob/feed", "message.notice", notice("g", "m1"));
    const atCarol = append("user/carol/feed", "message.notice", notice("g", "m1"));
    const ref = {
      topic: "feed" as const,
      type: "message.notice",
      field: "$.message_id",
      value: "m1",
    };
    // MUTATION: the conversation's own seq, or one member's, given to every member.
    expect(positions(["bob", "carol", "dave"], ref)).toEqual({
      bob: atBob,
      carol: atCarol,
      dave: 0,
    });
    expect(atBob).not.toBe(atCarol);
  });

  test("the newest matching event, of the type asked, on the topic asked", () => {
    append("user/bob/feed", "receipt.cursor.advanced", { conversation_id: "g" });
    append("user/bob/feed", "message.notice", notice("g", "m9"));
    const newest = append("user/bob/feed", "receipt.cursor.advanced", { conversation_id: "g" });
    append("user/bob/account", "receipt.cursor.advanced", { conversation_id: "g" });
    expect(
      positions(["bob"], {
        topic: "feed",
        type: "receipt.cursor.advanced",
        field: "$.conversation_id",
        value: "g",
      }),
    ).toEqual({ bob: newest });
    // The security alert's: any type on the account topic naming the device.
    append("user/bob/account", "device.approved", { device_id: "old" });
    const joined = append("user/bob/account", "device.join_requested", { device_id: "ios-new" });
    expect(
      positions(["bob"], { topic: "account", type: "", field: "$.device_id", value: "ios-new" }),
    ).toEqual({ bob: joined });
  });

  test("the search is bounded to the topic's newest window: an older event is no position", () => {
    const old = append("user/bob/feed", "message.notice", notice("g", "old"));
    for (let i = 0; i < V.feed_position_window; i++) {
      append("user/bob/feed", "profile.updated", { user_id: "x" });
    }
    expect(old).toBe(1);
    // MUTATION: the window dropped — a miss reads the whole topic.
    expect(
      positions(["bob"], {
        topic: "feed",
        type: "message.notice",
        field: "$.message_id",
        value: "old",
      }),
    ).toEqual({ bob: 0 });
  });
});

describe("the one projection a device maps a position with", () => {
  test("a room's notice answers its parent group beside the room", () => {
    db.prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES ('r1', 'room', 'group', 'n', 'u', 't')`,
    ).run();
    const at = append("user/bob/feed", "message.notice", notice("room", "m1"));
    expect(item("user/bob/feed", at)).toEqual([
      expect.objectContaining({
        type: "message.notice",
        conversation_id: "room",
        message_id: "m1",
        parent_group_id: "group",
      }),
    ]);
    // Nothing at a seq the topic does not hold: no row (the function answers `absent`).
    expect(item("user/bob/feed", at + 1)).toEqual([]);
    expect(item("user/carol/feed", at)).toEqual([]);
  });
});

/** oh.FeedPeekRangeSQL's arguments, in its order (mailbox-peek `readRange`). */
function range(owner: string, topic: string, after: number, through: number) {
  return db
    .prepare(V.feed_peek_range_sql)
    .all(owner, owner, owner, topic, after, through) as Record<string, unknown>[];
}

describe("the range read the iPhone catches up with", () => {
  test("every event of the window, oldest first, with a message's own and off gates", () => {
    db.prepare(
      `INSERT INTO group_rooms (room_id, conversation_id, parent_group_id, name, created_by, created_at)
       VALUES ('r1', 'room', 'group', 'n', 'u', 't')`,
    ).run();
    db.prepare(
      `INSERT INTO conversation_participants (conversation_id, user_id, joined_at, notifications_enabled)
       VALUES ('quiet', 'bob', 't', 0)`,
    ).run();
    append("user/bob/feed", "message.notice", notice("g", "before"));
    const a = append("user/bob/feed", "message.notice", notice("room", "m1"));
    const own = append("user/bob/feed", "message.notice", {
      ...notice("g", "m2"),
      sender_id: "bob",
    });
    const off = append("user/bob/feed", "message.notice", notice("quiet", "m3"));
    append("user/carol/feed", "message.notice", notice("g", "carol's"));
    const rows = range("bob", "user/bob/feed", 1, off);
    // MUTATION: the floor inclusive, or another account's feed read.
    expect(rows.map(r => Number(r.seq))).toEqual([a, own, off]);
    expect(rows[0]).toEqual(
      expect.objectContaining({
        conversation_id: "room",
        parent_group_id: "group",
        own: 0,
        notifications_off: 0,
      }),
    );
    // MUTATION: the sender compared with anyone but the owner — every message reads as its own.
    expect(rows[1]).toEqual(
      expect.objectContaining({ message_id: "m2", own: 1, notifications_off: 0 }),
    );
    // MUTATION: the conversation's switch not read — a conversation turned off is caught up.
    expect(rows[2]).toEqual(
      expect.objectContaining({ message_id: "m3", own: 0, notifications_off: 1 }),
    );
    expect(Object.keys(rows[0])).not.toContain("sender_id");
  });

  test("the Settings switch turns every message off", () => {
    db.prepare(
      `INSERT INTO user_settings (user_id, notifications_enabled) VALUES ('bob', 0)`,
    ).run();
    const at = append("user/bob/feed", "message.notice", notice("g", "m1"));
    expect(range("bob", "user/bob/feed", 0, at)).toEqual([
      expect.objectContaining({ notifications_off: 1 }),
    ]);
  });

  test("the window is the Android catch-up's", () => {
    expect(V.feed_peek_range_max).toBe(200);
  });
});

describe("no wake carries a value two recipients would share", () => {
  test.each(V.wakes.map(w => [w.type, w] as const))("%s", (type, wake) => {
    for (const leg of wake.legs) {
      // MUTATION: an id put back on any leg.
      for (const key of Object.keys(leg.data)) {
        // The one id left: a low pool's device, its OWN id, in the wake sent to it alone
        // (no other recipient's wake carries it; its keeper checks the wake is its own by it).
        if (type === "prekeys_low" && key === "deviceId") continue;
        expect(key).not.toMatch(
          /Id$|^serverSeq$|^conversation|^message|^space|^device|^participant/,
        );
      }
    }
  });
});

describe("the position read's signed bytes", () => {
  test.each(PEEK.cases.map(c => [c.name, c] as const))("%s", (_name, c) => {
    const bytes = canonicalBytes([
      "anchat-feed-peek-v1",
      c.mailbox_id,
      c.topic,
      c.feed_seq,
      c.at_min,
    ]);
    expect(Buffer.from(bytes).toString("hex")).toBe(c.signed_bytes_hex);
  });
});

describe("the range read's signed bytes", () => {
  test.each(PEEK.range_cases.map(c => [c.name, c] as const))("%s", (_name, c) => {
    const bytes = canonicalBytes([
      "anchat-feed-peek-range-v1",
      c.mailbox_id,
      c.topic,
      c.after_seq,
      c.through_seq,
      c.limit,
      c.at_min,
    ]);
    expect(Buffer.from(bytes).toString("hex")).toBe(c.signed_bytes_hex);
  });
});
