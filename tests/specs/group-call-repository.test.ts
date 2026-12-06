/**
 * This device's own record of the group calls it was in or was rung for (call
 * history is local, migration 0250): written from the roster and the seat states,
 * in version order, read back as this account's history — less what this device
 * deleted. Nothing in it came from the server's call, which names nobody.
 *
 * The REAL GroupCallRepository over the REAL LocalDb and its migrations
 * (node:sqlite).
 *
 * MUTATIONS (each fails the named case, on a Jest-mapped copy):
 *   - applyView ignores the version                         → "an older view changes nothing"
 *   - ever_joined overwritten by a later view               → "a party seen in the call stays someone who was in it"
 *   - joined_at moved by a later view                       → "a party seen in the call stays someone who was in it"
 *   - delete-all taking calls the account was no party of   → "a call deleted from this device's history is gone, and delete-all takes only the account's"
 *   - a group miss left out of the badge's count             → "a ring this device missed raises the badge until the Calls list is opened"
 *   - the seen mark kept across a new seat (rung again)      → "a ring this device missed raises the badge until the Calls list is opened"
 *   - a decline, or a party that was in the call, counted    → "a decline, or a call it was in, raises nothing"
 *   - the badge's count or its clearing leaves group calls out → "the badge counts 1:1 and group misses, and opening the Calls list clears both"
 */
const mockInfra: { current: unknown } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    if (!mockInfra.current) throw new Error("no infra");
    return mockInfra.current;
  },
}));

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { countUnseenMissedCalls, markMissedCallsSeen } from "@/calling/services/CallHistoryService";
import {
  GroupCallRepository,
  type LocalCallView,
  type LocalPartyView,
} from "@/data/repositories/GroupCallRepository";

const SEAT = (u: string, n = 0) => `${u}${n}`.padEnd(32, "0");
const party = (userId: string, over: Partial<LocalPartyView> = {}): LocalPartyView => ({
  userId,
  seatId: SEAT(userId),
  addedBy: null,
  state: "joined",
  leftReason: null,
  ...over,
});
const view = (
  version: number,
  parties: LocalPartyView[],
  over: Partial<LocalCallView> = {},
): LocalCallView => ({
  callId: "g1",
  media: "AUDIO",
  conversationId: "dm-ab",
  startedAt: "2026-11-07T10:00:00.000Z",
  version,
  ended: false,
  endReason: null,
  parties,
  ...over,
});

let f: LocalDbFixture;
let repo: GroupCallRepository;
beforeEach(async () => {
  f = await makeLocalDb();
  repo = new GroupCallRepository(f.db as never);
});
afterEach(async () => {
  await f.close();
});

const apply = (v: LocalCallView, at = "2026-11-07T10:05:00.000Z") =>
  f.db.runInTransaction(tx => repo.applyView(v, at, tx));

it("keeps the call and every party as the newest view says, the times this device saw", async () => {
  await apply(view(1, [party("a"), party("b"), party("c", { state: "ringing" })]));
  await apply(
    view(2, [party("a"), party("b"), party("c", { state: "gone", leftReason: "MISSED" })], {
      ended: true,
      endReason: "EMPTY",
    }),
    "2026-11-07T10:06:00.000Z",
  );
  expect(await repo.listForUser("a", 10)).toEqual([
    {
      call_id: "g1",
      media: "AUDIO",
      conversation_id: "dm-ab",
      started_at: "2026-11-07T10:00:00.000Z",
      ended_at: "2026-11-07T10:06:00.000Z",
      added_by: null,
      joined_at: "2026-11-07T10:05:00.000Z",
      ever_joined: 1,
      left_at: null,
      left_reason: null,
    },
  ]);
  const parties = await repo.partiesOf(["g1"]);
  expect(parties.find(p => p.user_id === "c")).toEqual({
    call_id: "g1",
    user_id: "c",
    ever_joined: 0,
  });
});

it("an older view changes nothing", async () => {
  await apply(view(3, [party("a"), party("b")]));
  await apply(view(2, [party("a"), party("b", { state: "gone", leftReason: "LEFT" })]));
  const [b] = (await repo.partiesOf(["g1"])).filter(p => p.user_id === "b");
  expect(b.ever_joined).toBe(1);
  expect((await repo.listForUser("b", 10))[0].left_at).toBeNull();
});

it("a party seen in the call stays someone who was in it", async () => {
  await apply(view(1, [party("a"), party("b")]));
  await apply(
    view(2, [party("a"), party("b", { state: "gone", leftReason: "SILENT" })]),
    "2026-11-07T10:09:00.000Z",
  );
  const [row] = await repo.listForUser("b", 10);
  expect(row).toMatchObject({
    ever_joined: 1,
    joined_at: "2026-11-07T10:05:00.000Z",
    left_at: "2026-11-07T10:09:00.000Z",
    left_reason: "SILENT",
  });
});

it("this device's own part ends as it saw it, once", async () => {
  await apply(view(0, [party("d", { state: "ringing", addedBy: "a" }), party("a")]));
  await f.db.runInTransaction(tx =>
    repo.endOwnPart("g1", "d", "DECLINED", "2026-11-07T10:05:10.000Z", tx),
  );
  await f.db.runInTransaction(tx =>
    repo.endOwnPart("g1", "d", "MISSED", "2026-11-07T10:05:30.000Z", tx),
  );
  expect((await repo.listForUser("d", 10))[0]).toMatchObject({
    added_by: "a",
    left_reason: "DECLINED",
    left_at: "2026-11-07T10:05:10.000Z",
  });
});

it("a call deleted from this device's history is gone, and delete-all takes only the account's", async () => {
  await apply(view(1, [party("a"), party("b")]));
  await f.db.runInTransaction(tx => repo.deleteLocal("g1", tx));
  expect(await repo.listForUser("a", 10)).toEqual([]);
  await apply(view(1, [party("a"), party("b")], { callId: "g2" }));
  await apply(view(1, [party("c")], { callId: "g3" }));
  await f.db.runInTransaction(tx => repo.deleteAllLocal("a", tx));
  expect(await repo.listForUser("a", 10)).toEqual([]);
  expect(await repo.listForUser("c", 10)).toHaveLength(1);
});

describe("the Calls tab's missed badge", () => {
  const rung = (over: Partial<LocalPartyView> = {}) =>
    party("d", { state: "ringing", addedBy: "a", ...over });
  const mark = () =>
    f.db.runInTransaction(tx => repo.markMissedSeen("d", "2026-11-08T10:00:00.000Z", tx));

  it("a ring this device missed raises the badge until the Calls list is opened", async () => {
    await apply(view(0, [party("a"), party("b"), rung()]));
    expect(await repo.countUnseenMissed("d")).toBe(0);
    await apply(view(0, [party("a"), party("b"), rung({ state: "gone", leftReason: "MISSED" })]));
    expect(await repo.countUnseenMissed("d")).toBe(1);
    expect(await mark()).toEqual(["g1"]);
    expect(await repo.countUnseenMissed("d")).toBe(0);
    // A later view that does not move the departure keeps it seen.
    await apply(view(0, [party("a"), party("b"), rung({ state: "gone", leftReason: "MISSED" })]));
    expect(await repo.countUnseenMissed("d")).toBe(0);
    // Rung again (a new seat), and missed again: a new miss.
    await apply(view(0, [party("a"), party("b"), rung({ seatId: SEAT("d", 1) })]));
    await apply(
      view(0, [
        party("a"),
        party("b"),
        rung({ seatId: SEAT("d", 1), state: "gone", leftReason: "MISSED" }),
      ]),
    );
    expect(await repo.countUnseenMissed("d")).toBe(1);
  });

  it("a decline, or a call it was in, raises nothing", async () => {
    await apply(view(0, [party("a"), party("b"), rung({ state: "gone", leftReason: "DECLINED" })]));
    expect(await repo.countUnseenMissed("d")).toBe(0);
    await apply(view(1, [party("a"), party("b"), rung({ seatId: SEAT("d", 2), state: "joined" })]));
    await apply(
      view(2, [
        party("a"),
        party("b"),
        rung({ seatId: SEAT("d", 2), state: "gone", leftReason: "MISSED" }),
      ]),
    );
    expect(await repo.countUnseenMissed("d")).toBe(0);
    expect(await repo.countUnseenMissed("a")).toBe(0);
  });

  it("a view applied tells the history and the badge", async () => {
    const heard: string[] = [];
    f.emitter.on("call_history_changed", () => heard.push("call_history_changed"));
    await apply(view(1, [party("a"), party("b"), rung()]));
    expect(heard).toEqual(["call_history_changed"]);
  });
});

it("the badge counts 1:1 and group misses, and opening the Calls list clears both", async () => {
  mockInfra.current = {
    db: f.db,
    callHistoryRepo: new CallHistoryRepository(f.db as never),
    groupCallRepo: repo,
    outboxRepo: new OutboxRepository(f.db as never, "d"),
  };
  const told = () =>
    (
      f.raw.prepare(`SELECT payload FROM outbox WHERE op = 'dm.control'`).all() as Array<{
        payload: string;
      }>
    ).map(r => JSON.parse(r.payload) as { type: string; peer_user_id: string });
  try {
    await apply(
      view(0, [
        party("a"),
        party("b"),
        party("d", { addedBy: "a", state: "gone", leftReason: "MISSED" }),
      ]),
    );
    f.raw
      .prepare(
        `INSERT INTO call_history (call_id, conversation_id, initiator_user_id, participants, call_type, status, started_at)
         VALUES ('c9', 'dm-ad', 'a', '["a","d"]', 'AUDIO', 'MISSED', '2026-11-08T08:00:00.000Z')`,
      )
      .run();
    expect(await countUnseenMissedCalls("d")).toBe(2);
    await markMissedCallsSeen("d");
    expect(await countUnseenMissedCalls("d")).toBe(0);
    // The account's other devices are told once (`calls.seen`, missedCallsSeen.ts)...
    expect(told()).toEqual([expect.objectContaining({ type: "calls.seen", peer_user_id: "d" })]);
    // ...and a mark that changes nothing tells nobody.
    // MUTATION: sent on every focus — a deposit and a quiet wake per visit of the Calls tab.
    await markMissedCallsSeen("d");
    expect(told()).toHaveLength(1);
  } finally {
    mockInfra.current = null;
  }
});
