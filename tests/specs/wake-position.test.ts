/**
 * The app reads an account wake's item at its position on its own topic
 * (`wakePosition.ts`), by the same table the server projects with (`oh.FeedItemOf`), and the
 * Android task hands the wake back to the composer whatever it could read (`wakePositionTask.ts`).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CATCH_UP_POSTED_MAX,
  mergedWake,
  positionTopicOf,
  resolveWakePosition,
  stackWakeReader,
  wakeItemOf,
  wakePositionOf,
  type OwnTopicEvent,
  type WakePositionReader,
} from "@/infrastructure/notify/wakePosition";
import { runHeadlessWakePosition, type WakePositionDeps } from "@/headless/wakePositionTask";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const ROOT = join(__dirname, "..", "..");
const read = (...p: string[]) => readFileSync(join(ROOT, ...p), "utf8");

const ev = (seq: number, type: string, data: Record<string, unknown>): OwnTopicEvent => ({
  seq,
  type,
  data,
});
const noParent = async () => null;

describe("a wake's position", () => {
  it("only the types whose item is at a position, and only a seq", () => {
    expect(wakePositionOf({ type: "message.new", p: 4 })).toEqual({ type: "message.new", p: 4 });
    // MUTATION: a join request read at a position — its seq would be the admins' shared one.
    expect(wakePositionOf({ type: "join_request", p: 4 })).toBeNull();
    expect(wakePositionOf({ type: "message.new" })).toBeNull();
    expect(wakePositionOf({ type: "message.new", p: 0 })).toBeNull();
    expect(wakePositionOf({ type: "message.new", p: "4" })).toBeNull();
    expect(positionTopicOf("security_alert")).toBe("account");
    expect(positionTopicOf("badge.sync")).toBe("feed");
  });
});

describe("the projection, the server's table", () => {
  it("a room's message is its group with the room; a group's is itself", async () => {
    const parent = async (id: string) => (id === "room" ? "group" : null);
    expect(
      await wakeItemOf(
        "feed",
        ev(4, "message.notice", { conversation_id: "room", message_id: "m" }),
        parent,
      ),
    ).toEqual({
      kind: "item",
      type: "message.notice",
      keys: { conversationId: "group", roomConversationId: "room", messageId: "m" },
    });
    expect(
      await wakeItemOf(
        "feed",
        ev(4, "message.notice", { conversation_id: "g", message_id: "m" }),
        parent,
      ),
    ).toMatchObject({ keys: { conversationId: "g", messageId: "m" } });
  });

  it("an invitation, a Space, a read, a device; anything else is other, nothing is absent", async () => {
    expect(
      await wakeItemOf("feed", ev(1, "conversation.created", { conversation_id: "g" }), noParent),
    ).toMatchObject({ kind: "item", keys: { conversationId: "g" } });
    expect(
      await wakeItemOf(
        "feed",
        ev(1, "space.started", { conversation_id: "g", space_id: "s" }),
        noParent,
      ),
    ).toMatchObject({ kind: "item", keys: { conversationId: "g", spaceId: "s" } });
    expect(
      await wakeItemOf(
        "feed",
        ev(1, "receipt.cursor.advanced", { conversation_id: "room" }),
        async () => "group",
      ),
    ).toMatchObject({ kind: "item", keys: { conversationId: "room" } });
    expect(
      await wakeItemOf("account", ev(1, "device.join_requested", { device_id: "d" }), noParent),
    ).toMatchObject({ kind: "item", keys: { deviceId: "d" } });
    // MUTATION: another kind passed with its ids.
    expect(
      await wakeItemOf("feed", ev(1, "profile.updated", { conversation_id: "c" }), noParent),
    ).toEqual({ kind: "other", type: "profile.updated" });
    expect(await wakeItemOf("feed", null, noParent)).toEqual({ kind: "absent" });
  });

  it("merges the ids beside what the wake carried; absent and other merge nothing", () => {
    const wake = { v: 1, type: "message.new", t: "x", p: 4 };
    expect(
      mergedWake(wake, { kind: "item", type: "message.notice", keys: { conversationId: "g" } }),
    ).toEqual({ ...wake, conversationId: "g" });
    expect(mergedWake(wake, { kind: "absent" })).toEqual(wake);
  });
});

describe("the reader on a stack", () => {
  function stack(events: OwnTopicEvent[], authorized = true) {
    const asked: unknown[] = [];
    return {
      asked,
      reader: stackWakeReader({
        rpc: {
          invoke: async <TIn, TOut>(op: string, payload: TIn) => {
            asked.push({ op, payload });
            return { events, authorized } as unknown as TOut;
          },
        },
        db: { getFresh: async () => null },
        deviceId: async () => "dev-1",
      }),
    };
  }

  it("asks sync.deltas for the one event at the position of the account's own topic", async () => {
    const s = stack([ev(9, "message.notice", { conversation_id: "g", message_id: "m" })]);
    const item = await resolveWakePosition("me", { type: "message.new", p: 9 }, s.reader);
    expect(s.asked).toEqual([
      {
        op: "sync.deltas",
        payload: { topic: "user/me/feed", since_seq: 8, limit: 1, device_id: "dev-1" },
      },
    ]);
    expect(item).toMatchObject({ kind: "item", keys: { conversationId: "g", messageId: "m" } });
    const alert = stack([ev(3, "device.join_requested", { device_id: "d" })]);
    await resolveWakePosition("me", { type: "security_alert", p: 3 }, alert.reader);
    expect((alert.asked[0] as { payload: { topic: string } }).payload.topic).toBe(
      "user/me/account",
    );
  });

  it("a page whose first event is past the position is absent; a refusal throws", async () => {
    // MUTATION: the next event taken for the one asked — another item opened.
    expect(
      await resolveWakePosition(
        "me",
        { type: "message.new", p: 9 },
        stack([ev(12, "message.notice", { conversation_id: "g", message_id: "m" })]).reader,
      ),
    ).toEqual({ kind: "absent" });
    await expect(
      resolveWakePosition("me", { type: "message.new", p: 9 }, stack([], false).reader),
    ).rejects.toThrow("refused");
  });
});

describe("the Android task", () => {
  function deps(read: WakePositionReader | string, told: number | null = null) {
    const posted: Array<{ userId: string; wake: Record<string, unknown> }> = [];
    const feeds: Array<{ userId: string; wakes: Record<string, unknown>[]; max: number }> = [];
    const toldAt: { value: number | null } = { value: told };
    const dropped: number[] = [];
    const d: WakePositionDeps = {
      withStack: async (_u, _b, work) =>
        typeof read === "string"
          ? { ran: false, absent: read }
          : { ran: true, value: await work(read) },
      post: async (userId, wake) => {
        posted.push({ userId, wake });
      },
      postFeed: async (userId, wakes, max) => {
        feeds.push({ userId, wakes, max });
        return { posted: Math.min(wakes.length, max), summarized: 0, held: 0 };
      },
      toldThrough: async () => toldAt.value,
      advanceToldThrough: async (_u, seq) => {
        toldAt.value = Math.max(toldAt.value ?? 0, seq);
      },
      isOwnLinkJoin: () => false,
      dropOwnLinkAlert: async (_u, p) => {
        dropped.push(p);
      },
      now: () => 0,
      budgetMs: 45_000,
    };
    return { d, posted, feeds, toldAt, dropped };
  }
  /** A reader over the account's feed `events`, `off` the conversations turned off. */
  const feedReader = (events: OwnTopicEvent[], off: string[] = []): WakePositionReader => ({
    eventAt: async (_t, seq) => events.find(e => e.seq === seq) ?? null,
    eventsBetween: async (_t, after, through) =>
      events.filter(e => e.seq > after && e.seq <= through),
    parentOf: async () => null,
    notificationsOff: async (_u, c) => off.includes(c),
    isRead: async () => false,
  });
  const reader = (event: OwnTopicEvent | null): WakePositionReader =>
    feedReader(event ? [event] : []);
  const wakeAt = (p: number, type = "message.new") =>
    JSON.stringify({ kind: "wake", v: 1, type, t: "x", p, silent: false });
  const wake = wakeAt(5);
  const notice = (seq: number, conv: string, sender = "them") =>
    ev(seq, "message.notice", { conversation_id: conv, message_id: `m${seq}`, sender_id: sender });

  it("posts the wake with the item's ids merged in, and moves the told position to it", async () => {
    const { d, feeds, toldAt } = deps(reader(notice(5, "g")));
    const r = await runHeadlessWakePosition({ userId: "me", wake }, d);
    expect(r.outcome).toBe("resolved");
    expect(feeds).toEqual([
      {
        userId: "me",
        wakes: [{ ...JSON.parse(wake), conversationId: "g", messageId: "m5" }],
        max: 5,
      },
    ]);
    expect(toldAt.value).toBe(5);
  });

  it("the security alert about the device this phone's link approves is not posted; another is", async () => {
    // The wake names no device: the device read at the position is what matches.
    const asked: string[] = [];
    const alert = (device: string) => {
      const x = deps(feedReader([ev(5, "device.join_requested", { device_id: device })]));
      x.d.isOwnLinkJoin = id => {
        asked.push(id);
        return id === "linking";
      };
      return x;
    };
    const own = alert("linking");
    const r = await runHeadlessWakePosition(
      { userId: "me", wake: wakeAt(5, "security_alert") },
      own.d,
    );
    expect(r.outcome).toBe("own_link_join");
    expect(own.posted).toEqual([]);
    // MUTATION: the native side not told — its deadline posts the own link's alert a minute later.
    expect(own.dropped).toEqual([5]);

    const other = alert("someone-else");
    await runHeadlessWakePosition({ userId: "me", wake: wakeAt(5, "security_alert") }, other.d);
    expect(other.posted.map(p => p.wake.deviceId)).toEqual(["someone-else"]);
    expect(other.dropped).toEqual([]);
    expect(asked).toEqual(["linking", "someone-else"]);
  });

  it("a security alert whose device was not read is posted, whatever the wake carries (fail-safe)", async () => {
    // A wake carrying its own `deviceId` (none does) is never believed: only
    // the id read at the position is matched.
    const carried = (p: number) =>
      JSON.stringify({
        kind: "wake",
        v: 1,
        type: "security_alert",
        t: "x",
        p,
        deviceId: "linking",
      });
    const cases: Array<[string, WakePositionReader | string, string]> = [
      ["nothing at the position", feedReader([]), "absent"],
      ["an event naming no device", feedReader([ev(5, "recovery.used", {})]), "other"],
      ["no stack", "no_stored_session", "no_stack"],
      [
        "a read that failed",
        { ...feedReader([]), eventAt: async () => Promise.reject(new Error("offline")) },
        "unread",
      ],
    ];
    for (const [why, r, outcome] of cases) {
      const x = deps(r);
      x.d.isOwnLinkJoin = id => id === "linking";
      const out = await runHeadlessWakePosition({ userId: "me", wake: carried(5) }, x.d);
      // MUTATION: matched on the wake's own `deviceId` — an alert not read is dropped.
      expect([why, out.outcome, x.posted.length, x.dropped]).toEqual([why, outcome, 1, []]);
    }
    // No position: posted as it came, never read, never matched.
    const x = deps(feedReader([ev(5, "device.join_requested", { device_id: "linking" })]));
    x.d.isOwnLinkJoin = () => true;
    const noP = JSON.stringify({ kind: "wake", v: 1, type: "security_alert", t: "x" });
    expect((await runHeadlessWakePosition({ userId: "me", wake: noP }, x.d)).outcome).toBe(
      "no_position",
    );
    expect([x.posted.length, x.dropped]).toEqual([1, []]);
  });

  it("a read that does not settle in the budget: the security alert is posted", async () => {
    let now = 0;
    const x = deps({ ...feedReader([]), eventAt: () => new Promise(() => undefined) });
    x.d.isOwnLinkJoin = () => true;
    x.d.now = () => now;
    x.d.budgetMs = 20;
    jest.useFakeTimers();
    try {
      const run = runHeadlessWakePosition({ userId: "me", wake: wakeAt(5, "security_alert") }, x.d);
      now = 25;
      await jest.advanceTimersByTimeAsync(25);
      // MUTATION: the wait unbounded — the alert waits on a read that never answers.
      expect((await run).outcome).toBe("unread");
    } finally {
      jest.useRealTimers();
    }
    expect([x.posted.length, x.dropped]).toEqual([1, []]);
  });

  it("the own link's alert the native side was not told of: failed, left owed for its deadline", async () => {
    const x = deps(feedReader([ev(5, "device.join_requested", { device_id: "linking" })]));
    x.d.isOwnLinkJoin = () => true;
    x.d.dropOwnLinkAlert = async () => Promise.reject(new Error("no module"));
    const r = await runHeadlessWakePosition(
      { userId: "me", wake: wakeAt(5, "security_alert") },
      x.d,
    );
    // MUTATION: said as own_link_join — the log claims a settle the native side never got.
    expect([r.outcome, x.posted]).toEqual(["failed", []]);
  });

  it("another type goes through the single post, as before", async () => {
    const { d, posted, feeds } = deps(
      reader(ev(5, "conversation.created", { conversation_id: "g" })),
    );
    await runHeadlessWakePosition({ userId: "me", wake: wakeAt(5, "group_invitation") }, d);
    expect(feeds).toEqual([]);
    expect(posted).toEqual([
      { userId: "me", wake: { ...JSON.parse(wakeAt(5, "group_invitation")), conversationId: "g" } },
    ]);
  });

  it("posts the wake as it came when nothing could be read, said by name — never drops it", async () => {
    for (const [r, outcome, moved] of [
      [reader(null), "absent", 5],
      ["no_stored_session", "no_stack", null],
      [
        {
          ...feedReader([]),
          eventsBetween: async () => Promise.reject(new Error("offline")),
        },
        "unread",
        null,
      ],
    ] as const) {
      const { d, feeds, toldAt } = deps(r);
      // MUTATION: nothing posted for an unread wake — the message is never told.
      expect((await runHeadlessWakePosition({ userId: "me", wake }, d)).outcome).toBe(outcome);
      expect(feeds.map(f => f.wakes)).toEqual([[JSON.parse(wake)]]);
      // MUTATION: the told position moved past a feed that was not read — its gap never told.
      expect(toldAt.value).toBe(moved);
    }
  });
});

describe("the feed caught up from the last position told", () => {
  function setup(
    events: OwnTopicEvent[],
    told: number | null,
    off: string[] = [],
    /** The account's read position per conversation, as this device holds it. */
    readThrough: Record<string, number> = {},
  ) {
    const feeds: Record<string, unknown>[][] = [];
    const toldAt: { value: number | null } = { value: told };
    const reader: WakePositionReader = {
      eventAt: async (_t, seq) => events.find(e => e.seq === seq) ?? null,
      eventsBetween: async (_t, after, through) =>
        events.filter(e => e.seq > after && e.seq <= through),
      parentOf: async id => (id === "room" ? "grp" : null),
      notificationsOff: async (_u, c) => off.includes(c),
      isRead: async (_u, c, _m, seq) =>
        seq !== null && readThrough[c] !== undefined && seq <= readThrough[c],
    };
    const d: WakePositionDeps = {
      withStack: async (_u, _b, work) => ({ ran: true, value: await work(reader) }),
      post: async () => {
        throw new Error("a message.new goes through postFeed");
      },
      postFeed: async (_u, wakes) => {
        feeds.push(wakes);
        return { posted: wakes.length, summarized: 0, held: 0 };
      },
      toldThrough: async () => toldAt.value,
      advanceToldThrough: async (_u, seq) => {
        toldAt.value = seq;
      },
      isOwnLinkJoin: () => false,
      dropOwnLinkAlert: async () => undefined,
      now: () => 0,
      budgetMs: 45_000,
    };
    return { d, feeds, toldAt };
  }
  const notice = (seq: number, conv: string, sender = "them", createdSeq: number | null = null) =>
    ev(seq, "message.notice", {
      conversation_id: conv,
      message_id: `m${seq}`,
      sender_id: sender,
      ...(createdSeq !== null ? { created_seq: createdSeq } : {}),
    });
  const wake = (p: number) =>
    JSON.stringify({ kind: "wake", v: 1, type: "message.new", t: "x", p, silent: false });

  it("a collapsed wake tells every chat's message since the last told, oldest first, the newest loud", async () => {
    const events = [
      notice(4, "a"),
      ev(5, "receipt.cursor.advanced", { conversation_id: "a" }),
      notice(6, "b"),
      notice(7, "room"),
      notice(8, "c"),
    ];
    const { d, feeds, toldAt } = setup(events, 3);
    const r = await runHeadlessWakePosition({ userId: "me", wake: wake(8) }, d);
    expect(r.outcome).toBe("resolved");
    // MUTATION: the wake's item alone — the other chats' messages are never told.
    expect(feeds[0].map(w => [w.p, w.conversationId, w.roomConversationId, w.silent])).toEqual([
      [4, "a", undefined, true],
      [6, "b", undefined, true],
      [7, "grp", "room", true],
      [8, "c", undefined, false],
    ]);
    expect(toldAt.value).toBe(8);
    // A redelivery of a told wake posts nothing again.
    const again = await runHeadlessWakePosition({ userId: "me", wake: wake(6) }, d);
    expect(again.outcome).toBe("told_before");
    expect(feeds).toHaveLength(1);
  });

  it("leaves out what the server would not have woken for, by name", async () => {
    const events = [notice(2, "a", "me"), notice(3, "quiet"), notice(4, "b")];
    const { d, feeds } = setup(events, 1, ["quiet"]);
    const r = await runHeadlessWakePosition({ userId: "me", wake: wake(4) }, d);
    expect(feeds[0].map(w => w.p)).toEqual([4]);
    expect(r.caughtUp).toMatchObject({ own: 1, off: 1, read: 0, other: 0, clipped: false });
  });

  // A DM read on another device was taken down here, and the next wake posted
  // it again, quietly, from the feed between the last told position and its own.
  it("a gap message read on another device is not posted again; an unread one still is", async () => {
    // "a" read through its position 40 (another device's read, applied here as the account's).
    const events = [notice(2, "a", "them", 40), notice(3, "a", "them", 41), notice(4, "b")];
    const { d, feeds } = setup(events, 1, [], { a: 40 });
    const r = await runHeadlessWakePosition({ userId: "me", wake: wake(4) }, d);
    // MUTATION: the read not asked — m2, read elsewhere and dismissed, is posted again.
    expect(feeds[0].map(w => [w.p, w.silent])).toEqual([
      [3, true],
      [4, false],
    ]);
    expect(r.caughtUp).toMatchObject({ read: 1, own: 0, off: 0 });
  });

  it("the wake's own item already read is not posted; the newest told sounds in its place", async () => {
    const events = [notice(2, "b", "them", 5), notice(3, "a", "them", 40)];
    const { d, feeds, toldAt } = setup(events, 1, [], { a: 40 });
    const r = await runHeadlessWakePosition({ userId: "me", wake: wake(3) }, d);
    // MUTATION: the wake's own item posted though read — the wake of a message read elsewhere stays.
    // MUTATION: left quiet — the burst's one sound is lost with the item read.
    expect(feeds[0].map(w => [w.p, w.conversationId, w.silent])).toEqual([[2, "b", false]]);
    expect(r.caughtUp).toMatchObject({ read: 1, given: 1 });
    // Read is told: the position moves past it, so a redelivery posts nothing either.
    expect(toldAt.value).toBe(3);

    // Alone and read: nothing to post at all.
    const alone = setup([notice(3, "a", "them", 40)], 2, [], { a: 40 });
    await runHeadlessWakePosition({ userId: "me", wake: wake(3) }, alone.d);
    expect(alone.feeds).toEqual([[]]);
  });

  it("a read state this device does not know posts as before", async () => {
    // No read position for "a"; a notice with no position of its own.
    const events = [notice(2, "a", "them", 40), notice(3, "b"), notice(4, "c", "them", 9)];
    const { d, feeds } = setup(events, 1, [], { b: 100 });
    const r = await runHeadlessWakePosition({ userId: "me", wake: wake(4) }, d);
    // MUTATION: an unknown position read as read — nothing of a new chat is ever notified.
    expect(feeds[0].map(w => w.p)).toEqual([2, 3, 4]);
    expect(r.caughtUp).toMatchObject({ read: 0 });
  });

  it("no position told yet: the wake's own alone; a gap past the window is clipped", async () => {
    const first = setup([notice(4, "a"), notice(5, "b")], null);
    await runHeadlessWakePosition({ userId: "me", wake: wake(5) }, first.d);
    expect(first.feeds[0].map(w => w.p)).toEqual([5]);

    const far = 500;
    const events = [notice(10, "old"), notice(far - 1, "a"), notice(far, "b")];
    const clipped = setup(events, 10);
    const r = await runHeadlessWakePosition({ userId: "me", wake: wake(far) }, clipped.d);
    // MUTATION: the whole gap read — a phone back from a week asleep reads thousands of events.
    expect(clipped.feeds[0].map(w => w.p)).toEqual([far - 1, far]);
    expect(r.caughtUp?.clipped).toBe(true);
  });

  it("two wakes of one account catch up one at a time, never telling a message twice", async () => {
    const events = [notice(2, "a"), notice(3, "b"), notice(4, "c")];
    const { d, feeds } = setup(events, 1);
    await Promise.all([
      runHeadlessWakePosition({ userId: "me", wake: wake(3) }, d),
      runHeadlessWakePosition({ userId: "me", wake: wake(4) }, d),
    ]);
    // MUTATION: no turn per account — both read from 1 and post 2 and 3 twice.
    expect(feeds.map(f => f.map(w => w.p))).toEqual([[2, 3], [4]]);
  });

  it("the reader reads the gap in ONE bounded page, and the switches from the local rows", async () => {
    const asked: unknown[] = [];
    const r = stackWakeReader({
      rpc: {
        invoke: async <TIn, TOut>(op: string, payload: TIn) => {
          asked.push({ op, payload });
          return { events: [notice(9, "a"), notice(11, "b")] } as unknown as TOut;
        },
      },
      db: {
        getFresh: async <T>(sql: string, args?: readonly unknown[]) => {
          asked.push({ sql: /notifications_enabled = 0/.test(sql), args });
          return { off: 1 } as unknown as T;
        },
      },
      deviceId: async () => "dev-1",
    });
    expect((await r.eventsBetween("user/me/feed", 8, 10)).map(e => e.seq)).toEqual([9]);
    await expect(r.eventsBetween("user/me/feed", 0, 201)).rejects.toThrow("201 positions");
    expect(await r.notificationsOff("me", "a")).toBe(true);
    expect(asked).toEqual([
      {
        op: "sync.deltas",
        payload: { topic: "user/me/feed", since_seq: 8, limit: 2, device_id: "dev-1" },
      },
      { sql: true, args: ["me", "a", "me"] },
    ]);
  });
});

describe("the reader's read test, on the local rows", () => {
  let f: LocalDbFixture;
  beforeEach(async () => {
    f = await makeLocalDb();
    f.raw
      .prepare(
        `INSERT INTO conversation_participants (participant_id, conversation_id, user_id, acceptance_status, joined_at)
         VALUES ('p-me', 'g', 'me', 'ACCEPTED', 't')`,
      )
      .run();
    f.raw
      .prepare(
        `INSERT INTO messages (message_id, conversation_id, sender_id, encrypted_content, sent_at, created_seq)
         VALUES ('held', 'g', 'them', 'x', 't', 30)`,
      )
      .run();
  });
  afterEach(async () => {
    await f.close();
  });
  const reader = () =>
    stackWakeReader({
      rpc: { invoke: async () => Promise.reject(new Error("no network in this test")) },
      db: f.db,
      deviceId: async () => "dev-1",
    });
  const position = (seq: number | null, cursor: string | null = null) =>
    f.raw
      .prepare(
        `UPDATE conversation_participants SET last_read_seq = ?, last_read_message_id = ? WHERE participant_id = 'p-me'`,
      )
      .run(seq, cursor);

  it("at or below the account's read position is read; past it, or unknown, is not", async () => {
    const r = reader();
    position(40);
    expect(await r.isRead("me", "g", "m1", 40)).toBe(true);
    // MUTATION: `<` for `<=` — the message the other device read through is posted again.
    expect(await r.isRead("me", "g", "m1", 39)).toBe(true);
    expect(await r.isRead("me", "g", "m1", 41)).toBe(false);
    // The notice with no position of its own: the held row answers; none held, unknown.
    expect(await r.isRead("me", "g", "held", null)).toBe(true);
    expect(await r.isRead("me", "g", "nowhere", null)).toBe(false);
    // Another account's row, another chat: unknown.
    expect(await r.isRead("you", "g", "m1", 1)).toBe(false);
    expect(await r.isRead("me", "other", "m1", 1)).toBe(false);
    // No position (never read, or a cursor message nobody could place): unknown, told.
    position(null, "gone");
    // MUTATION: the unread rule negated — an unknowable boundary reads as read, nothing is told.
    expect(await r.isRead("me", "g", "m1", 1)).toBe(false);
  });
});

describe("the native half of the catch-up", () => {
  const composer = read(
    "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/WakeComposer.kt",
  );
  const store = read(
    "modules/anchat-notify/android/src/main/java/expo/modules/anchatnotify/NotificationDirectoryStore.kt",
  );
  const fn = composer.slice(
    composer.indexOf("fun postFeedWakes("),
    composer.indexOf("fun summaryText("),
  );

  it("judges each as a server wake, posts the newest `max` keyed by position, sums up the rest", () => {
    expect(fn).toContain("decide(ctx, env, type, directory, appName, fromOpenedRow = false)");
    // MUTATION: every caught-up message posted one by one — hundreds after a day asleep.
    expect(fn).toContain("val summarized = maxOf(0, shown.size - max)");
    expect(fn).toContain("shown.drop(summarized)");
    // MUTATION: a rolling id — a wake posted generic and then caught up named shows twice.
    expect(fn).toContain('val key = "feed:$recipient:${env.optLong(PositionWake.KEY_POSITION)}"');
    // The summary names nobody, under either setting.
    expect(fn).toMatch(
      /MessageNotifications\.post\(\s*ctx, recipient, appName, summaryText\(summarized\), "", "", "",/,
    );
  });

  it("the told position is a sealed record of the phone, erased with its account", () => {
    const ntfy = "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy";
    const feed = read(`${ntfy}/FeedTold.kt`);
    const records = read(`${ntfy}/PhoneRecords.kt`);
    // Sealed, the account inside the seal: no file is named for it.
    expect(records).toMatch(/slot\(app, FEED_TOLD, null, true\)/);
    expect(feed).toContain('"""{"v":1,"account":"$accountId","seq":$seq}"""');
    // MUTATION: the position outlives an erased account.
    expect(records).toMatch(
      /val feed = feedTold\(app\)[\s\S]{0,200}goes\(FeedTold\.accountOf\(feedText\)\)\) \{\s*attempt \{ feed\.erase\(\) \}/,
    );
    // Never back.
    expect(feed).toContain("if (held != null && held >= seq) return null");
    // The directory's store keeps no position of its own any more.
    expect(store).not.toMatch(/feedToldThrough|FEED_SUFFIX/);
  });
});

describe("the iPhone's extension reads the position before it composes", () => {
  const nse = read("native/ios-nse/NotificationService.swift");
  const peek = read("native/ios-nse/MailboxPeek.swift");

  it("resolves, then composes, then delivers; and composes at once a wake with no position", () => {
    const at = nse.indexOf("if let position = Self.position(of: content.userInfo)");
    expect(at).toBeGreaterThan(-1);
    const branch = nse.slice(at, nse.indexOf("return\n", at));
    // A `message.new` catches the feed up first (its read merges the wake's own item); any other
    // type reads its one position.
    const catchUp = branch.slice(0, branch.indexOf("} else {"));
    const single = branch.slice(branch.indexOf("} else {"));
    // MUTATION: composed before the read — the directory names nothing and the mute is never judged.
    expect(catchUp.indexOf("await catchUpFeed(")).toBeGreaterThan(-1);
    expect(catchUp.indexOf("await catchUpFeed(")).toBeLessThan(
      catchUp.indexOf("composeServerWake("),
    );
    expect(single.indexOf("await resolvePosition(")).toBeGreaterThan(-1);
    expect(single.indexOf("await resolvePosition(")).toBeLessThan(
      single.indexOf("composeServerWake("),
    );
    expect(single.indexOf("composeServerWake(")).toBeLessThan(single.indexOf("deliver()"));
  });

  it("catches the feed up as Android does: from the told position, by range, moved only when done", () => {
    const fn = nse.slice(
      nse.indexOf("private func catchUpFeed("),
      nse.indexOf("private func advance("),
    );
    // Only a message.new catches up (Android's rule).
    expect(nse).toContain("if position.type == FeedCatchUp.messageType {");
    // MUTATION: a told wake shown again — a redelivered or overtaken wake rings twice.
    expect(fn).toContain("if let told, told >= p { return .toldBefore }");
    // Nothing between: the single read; a gap: the range read from the told position to the wake's.
    expect(fn).toMatch(/guard let told, told < p - 1 else \{[\s\S]*readPosition\(/);
    expect(fn).toContain("afterSeq: told, throughSeq: p");
    // MUTATION: moved after a failed read or a cut-short post — the gap is never told.
    expect(fn).toContain("if posted.complete { advance(account, to: p, onNote: note) }");
    expect(fn.indexOf("catch_up.unread")).toBeLessThan(fn.lastIndexOf("advance(account"));
    // One account's catch-ups one at a time; the budget is checked before posting.
    expect(fn).toContain("await Self.turns.run(account)");
    expect(nse).toContain("guard Date().timeIntervalSince(started) < Self.postBy else {");
    // The plan is Android's: 5 shown with the wake's own, the rest one summary.
    expect(peek).toContain("static let postedMax = 5");
    expect(CATCH_UP_POSTED_MAX).toBe(5);
    expect(peek).toContain('static let label = "anchat-feed-peek-range-v1"');
    expect(peek).toContain("static let maxPositions: Int64 = 200");
  });

  it("signs its own label and reads the topic of the type", () => {
    expect(peek).toContain('static let label = "anchat-feed-peek-v1"');
    expect(peek).toContain('type == "security_alert" ? "account" : "feed"');
  });
});
