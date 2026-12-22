/**
 * A snapshot seeds each sync cursor once, at the lowest tip any page's own
 * reads saw, after the last page.
 *
 * The cursors used to come from one leader read of every account topic on page
 * 0, while the state was read from followers, partly on later pages: a follower
 * behind the leader served rows from before events the cursor had already
 * passed, and the device never pulled them. Every page now reports, per topic
 * whose state it read, the lowest tip its reads saw (`topic_tips`), and the
 * topics a failed read covered (`topic_tips_unread`).
 *
 * The pure fold (`backfillTips.ts`), then the REAL runner (`runBackfill`,
 * `runInitialBackfill`) over real SQLite and the real `SyncStateRepository`,
 * the server's pages scripted.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({ getLocalFirstInfra: () => ({}) }));
const mockPages: { next: Array<Record<string, unknown>> } = { next: [] };
jest.mock("@/auth/authRpc", () => ({
  authRpcInvoke: async () => {
    const page = mockPages.next.shift();
    if (!page) throw new Error("no page scripted");
    return page;
  },
}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({
  historyDeviceId: async () => "device-1",
}));

import AsyncStorage from "@react-native-async-storage/async-storage";
import { makeTestDb, type TestDb } from "../helpers/sqlite";
import { addPageTips, emptyBackfillTips, seedsOf } from "@/infrastructure/sync/backfillTips";
import { runBackfill, runInitialBackfill } from "@/infrastructure/sync/backfillSnapshot";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";

describe("the fold of the pages' reports", () => {
  it("keeps the lowest tip any page reported for each topic", () => {
    let acc = emptyBackfillTips();
    acc = addPageTips(acc, { topic_tips: { feed: 40, "conversation/a": 9 } });
    acc = addPageTips(acc, { topic_tips: { feed: 31, "conversation/b": 5 } });
    acc = addPageTips(acc, { topic_tips: { feed: 35 } });
    // MUTATION: the last (or the highest) report kept — 35, or 40.
    expect(seedsOf(acc)).toEqual([
      { topic: "conversation/a", seq: 9 },
      { topic: "conversation/b", seq: 5 },
      { topic: "feed", seq: 31 },
    ]);
  });

  it("seeds nothing for a topic a failed read covered on any page, whatever others read", () => {
    let acc = emptyBackfillTips();
    acc = addPageTips(acc, { topic_tips: { feed: 40, calls: 7 } });
    acc = addPageTips(acc, { topic_tips: { feed: 20 }, topic_tips_unread: ["calls"] });
    // MUTATION: the unread list ignored — calls seeded past a read that failed.
    expect(seedsOf(acc)).toEqual([{ topic: "feed", seq: 20 }]);
  });

  it("seeds nothing a page did not report", () => {
    expect(seedsOf(addPageTips(emptyBackfillTips(), {}))).toEqual([]);
  });

  it("refuses a tip that is not a seq", () => {
    expect(() => addPageTips(emptyBackfillTips(), { topic_tips: { feed: -1 } })).toThrow(
      "not a seq",
    );
  });
});

let db: TestDb;
let subscribed: string[];
let seededSignals: number;

function infra() {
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
      syncStateRepo: new SyncStateRepository(db as never),
      syncEngine: { subscribeTopic: (t: string) => void subscribed.push(t) },
      emitter: {
        emit: () => undefined,
        emitImmediate: (topic: string) => {
          if (topic === "initial_backfill_seeded") seededSignals++;
        },
        runCoalesced: async (fn: () => Promise<void>) => fn(),
      },
      isThisDeviceMember: () => false,
      enqueueSenderKeyPull: () => undefined,
    } as Record<string, unknown>,
    { get: (t, key: string) => (key in t ? t[key] : anything()) },
  ) as never;
}

const cursors = () =>
  Object.fromEntries(
    db.raw
      .prepare(`SELECT topic, last_seq FROM local_sync_state ORDER BY topic`)
      .all()
      .map(r => [(r as { topic: string }).topic, (r as { last_seq: number }).last_seq]),
  );

/** A page of one conversation, with what its reads saw. */
const page = (
  cursor: number | null,
  cid: string,
  tips: Record<string, number>,
  unread: string[] = [],
) => ({
  cursor,
  conversations: [{ conversation_id: cid, conversation_type: "DIRECT", server_seq: 1 }],
  topic_tips: tips,
  topic_tips_unread: unread,
});

beforeAll(() => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

beforeEach(async () => {
  db = makeTestDb();
  subscribed = [];
  seededSignals = 0;
  await AsyncStorage.clear();
});
afterEach(() => db.close());

describe("the runner seeds once, after the last page", () => {
  it("each topic at the lowest tip any page reported, and only then subscribes", async () => {
    mockPages.next = [
      page(1, "a", { "user/me/feed": 40, "user/me/calls": 7, "conversation/a": 9 }),
      // A later page read on a follower further behind: the feed at 31.
      page(null, "b", { "user/me/feed": 31, "conversation/b": 5 }),
    ];
    await runBackfill(infra(), "me");
    // MUTATION: a page's report seeded as it lands (the first page's 40 kept by
    // the MAX guard) — the feed cursor past what page 2's rows reflect.
    expect(cursors()).toEqual({
      "conversation/a": 9,
      "conversation/b": 5,
      "user/me/calls": 7,
      "user/me/feed": 31,
    });
    expect(subscribed.sort()).toEqual(["conversation/a", "conversation/b"]);
    expect(seededSignals).toBe(1);
  });

  it("a topic no page reported is not seeded: sync.deltas pulls it from 0", async () => {
    mockPages.next = [page(null, "a", { "user/me/feed": 12 })];
    await runBackfill(infra(), "me");
    // The conversation's topic is registered (at 0) so a boot subscribes it;
    // its cursor is not seeded — no page read its state.
    expect(cursors()).toEqual({ "conversation/a": 0, "user/me/feed": 12 });
    expect(cursors()["user/me/profile"]).toBeUndefined();
  });

  it("a topic a failed read covered is seeded on no page", async () => {
    mockPages.next = [
      page(1, "a", { "user/me/feed": 40, "conversation/a": 9 }),
      page(null, "b", { "conversation/b": 5 }, ["user/me/feed"]),
    ];
    await runBackfill(infra(), "me");
    // MUTATION: the unread report ignored — the feed seeded at 40.
    expect(cursors()["user/me/feed"]).toBeUndefined();
    expect(cursors()["conversation/a"]).toBe(9);
  });

  it("a run that resumes after an interruption seeds at the lowest of EVERY page", async () => {
    mockPages.next = [page(1, "a", { "user/me/feed": 20, "conversation/a": 9 })];
    let pages = 0;
    // Interrupted after its first page (an account switch).
    await runInitialBackfill(infra(), "me", () => pages++ < 2);
    expect(cursors()["user/me/feed"]).toBeUndefined(); // nothing seeded mid-run
    mockPages.next = [page(null, "b", { "user/me/feed": 60, "conversation/b": 5 })];
    await runInitialBackfill(infra(), "me");
    // MUTATION: the first page's report not kept with the resume cursor — the
    // feed seeded at 60, past what page 1's rows reflect.
    expect(cursors()["user/me/feed"]).toBe(20);
    expect(cursors()["conversation/a"]).toBe(9);
    expect(cursors()["conversation/b"]).toBe(5);
  });

  it("two callers at once run ONE backfill and both settle after its seed", async () => {
    mockPages.next = [page(null, "a", { "user/me/feed": 40, "conversation/a": 9 })];
    const seenAtSettle: Array<number | undefined> = [];
    const caller = () =>
      runInitialBackfill(infra(), "me").then(
        () => void seenAtSettle.push(cursors()["user/me/feed"]),
      );
    await Promise.all([caller(), caller()]);
    // MUTATION: the second caller returning at once instead of joining — it
    // settles before the seed (undefined), and a delta pass behind it pulls from 0.
    expect(seenAtSettle).toEqual([40, 40]);
    expect(seededSignals).toBe(1);
  });
});

describe("a gap reported while a snapshot runs", () => {
  it("is answered by that run, once it has seeded the cursors", async () => {
    let answer: (page: Record<string, unknown>) => void = () => undefined;
    mockPages.next = [new Promise<Record<string, unknown>>(resolve => (answer = resolve)) as never];
    const first = runBackfill(infra(), "me");
    // A second topic's gap, met while the first run waits for its page.
    let secondSawCursor: number | undefined;
    const second = runBackfill(infra(), "me").then(() => {
      secondSawCursor = cursors()["user/me/account"];
    });
    answer(page(null, "a", { "user/me/account": 4 }));
    await Promise.all([first, second]);
    // MUTATION: the second report answered at once — it reads the cursor before
    // the run seeded it, and the topic is never read again in the session.
    expect(secondSawCursor).toBe(4);
  });

  it("tells the run's failure to the caller that started it, never to one that joined it", async () => {
    let fail: (err: Error) => void = () => undefined;
    mockPages.next = [
      new Promise<Record<string, unknown>>((_, reject) => (fail = reject)) as never,
    ];
    const first = runBackfill(infra(), "me");
    const second = runBackfill(infra(), "me");
    fail(new Error("refused"));
    await expect(first).rejects.toThrow("refused");
    // MUTATION: the joiner answered with the failure — one failed run said once
    // per topic that joined it.
    await expect(second).resolves.toBeUndefined();
  });
});
