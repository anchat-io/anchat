/**
 * Missed calls seen on one device are seen on every device of the account (the Calls tab opened on one phone, the other kept its missed-call notice and red dot).
 * Only the ids of the missed calls the sender just marked seen travel; the call
 * history itself stays on each device.
 *
 * RULE: every assertion traces to a sentence in the header of `missedCallsSeen.ts`, of
 * `callsSeenElsewhere.ts` (local 0339), of `quietWakeOf` (interfaces.ts), of
 * `markMissedCallsSeen` (CallHistoryService.ts) or of `recordCallLocal` (localHistory.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { GroupCallRepository } from "@/data/repositories/GroupCallRepository";
import {
  CALLS_SEEN_ELSEWHERE_KEEP_MS,
  purgeCallsSeenElsewhere,
} from "@/data/repositories/callsSeenElsewhere";
import { watchMissedCallsSeenWhilePresent } from "@/features/calls/missedCallsSeenWhilePresent";
import { recordCallLocal } from "@/core/use-cases/calls";
import {
  applyMissedCallsSeen,
  MISSED_CALLS_SEEN_ELSEWHERE,
  queueMissedCallsSeen,
} from "@/calling/missedCallsSeen";
import { contactRowPlanner } from "@/infrastructure/delivery/contactDelivery";
import {
  quietWakeOf,
  tellOf,
  type OpenedControlFields,
} from "@/infrastructure/delivery/interfaces";
import { DEPOSIT_TELL } from "@/data/crypto/v2/deposit";
import {
  DM_EVENT_SENDERS,
  dmControlCapacity,
  dmControlLabel,
  encodeDmControl,
  readDmEvent,
} from "@/data/crypto/v2/dmEvent";
import { callsSeenIdsPerControl } from "@/data/crypto/v2/dmControlBounds";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
// The repositories judge expiry by the wall clock, so the spec lives at the real now.
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

let f: LocalDbFixture;
let heard: unknown[];
let changed: number;

beforeEach(async () => {
  f = await makeLocalDb();
  heard = [];
  changed = 0;
  f.emitter.declareCommand(MISSED_CALLS_SEEN_ELSEWHERE);
  f.emitter.on(MISSED_CALLS_SEEN_ELSEWHERE, p => void heard.push(p));
  f.emitter.on("call_history_changed", () => void changed++);
});
afterEach(async () => {
  jest.useRealTimers();
  await f.close();
});

function missed(callId: string, opts: { initiator?: string; seen?: string } = {}) {
  f.raw
    .prepare(
      `INSERT INTO call_history (call_id, conversation_id, call_type, initiator_user_id, participants,
                                 started_at, ended_at, duration_seconds, status, seen_at)
       VALUES (?, 'dm', 'AUDIO', ?, ?, ?, ?, 0, 'MISSED', ?)`,
    )
    .run(
      callId,
      opts.initiator ?? BOB,
      JSON.stringify([BOB, ME]),
      iso(NOW - 90_000),
      iso(NOW - 60_000),
      opts.seen ?? null,
    );
}

function groupMissed(callId: string) {
  f.raw
    .prepare(
      `INSERT INTO group_calls (call_id, media, conversation_id, started_at, ended_at, end_reason, version)
       VALUES (?, 'AUDIO', 'g', ?, NULL, NULL, 0)`,
    )
    .run(callId, iso(NOW - 90_000));
  f.raw
    .prepare(
      `INSERT INTO group_call_parties (call_id, user_id, seat_id, added_by, ever_joined, left_at, left_reason)
       VALUES (?, ?, 's', ?, 0, ?, 'MISSED')`,
    )
    .run(callId, ME, BOB, iso(NOW - 60_000));
}

const seenAt = (callId: string) =>
  (
    f.raw.prepare(`SELECT seen_at FROM call_history WHERE call_id = ?`).get(callId) as
      { seen_at: string | null } | undefined
  )?.seen_at;

const opened = (sender: string, body: Record<string, unknown> | null): OpenedControlFields =>
  ({
    type: "calls.seen",
    eventId: "0".repeat(32),
    body,
    sender: { userId: sender, deviceId: "sibling" },
    depositedMin: 0,
    mailboxSeq: 1,
    depositKind: 1,
  }) as unknown as OpenedControlFields;

const deps = (now = NOW) => ({
  selfUserId: ME,
  callHistoryRepo: new CallHistoryRepository(f.db as never),
  groupCallRepo: new GroupCallRepository(f.db as never),
  now: () => now,
});

const apply = (sender: string, body: Record<string, unknown> | null, now = NOW) =>
  f.db.runInTransaction(tx => applyMissedCallsSeen(opened(sender, body), tx, deps(now)));

describe("the receiving device", () => {
  it("marks exactly the ids sent, 1:1 and group, and names them for their notices", async () => {
    missed("c1");
    missed("c2");
    groupMissed("g1");
    groupMissed("g2");
    await expect(apply(ME, { call_ids: ["c1", "g1", "unknown-here"] })).resolves.toBe("applied");
    expect(seenAt("c1")).toBe(iso(NOW));
    // MUTATION: every unseen miss marked — c2, which the sibling never showed, is cleared here.
    expect(seenAt("c2")).toBeNull();
    expect(
      f.raw
        .prepare(`SELECT call_id, missed_seen_at FROM group_call_parties ORDER BY call_id`)
        .all(),
    ).toEqual([
      { call_id: "g1", missed_seen_at: iso(NOW) },
      { call_id: "g2", missed_seen_at: null },
    ]);
    // After the commit: the badge re-reads, and the notices of exactly the marked calls go.
    expect(changed).toBe(1);
    expect(heard).toEqual([{ callIds: ["c1", "g1"] }]);
  });

  it("the same ids again mark and emit nothing", async () => {
    missed("c1");
    await apply(ME, { call_ids: ["c1"] });
    heard.length = 0;
    changed = 0;
    // MUTATION: a row already seen re-marked — its seen_at moves, and the badge re-reads.
    await expect(apply(ME, { call_ids: ["c1"] }, NOW + 5_000)).resolves.toBe("nothing-unseen");
    expect(seenAt("c1")).toBe(iso(NOW));
    expect(heard).toEqual([]);
    expect(changed).toBe(0);
  });

  it("leaves a call this account placed as it was", async () => {
    missed("placed", { initiator: ME });
    await expect(apply(ME, { call_ids: ["placed"] })).resolves.toBe("nothing-unseen");
    expect(seenAt("placed")).toBeNull();
  });

  it("only from this account, and only a list of ids", async () => {
    missed("c1");
    // MUTATION: any sender — a contact's deposit clears this account's missed calls.
    await expect(apply(BOB, { call_ids: ["c1"] })).resolves.toBe("not-own");
    for (const body of [
      null,
      {},
      { call_ids: [] },
      { call_ids: "c1" },
      { call_ids: [1] },
      { call_ids: [""] },
      { call_ids: ["c1", "c1"] },
      { call_ids: ["x".repeat(65)] },
      { call_ids: Array.from({ length: 201 }, (_, i) => `c${i}`) },
    ]) {
      await expect(apply(ME, body)).resolves.toBe("malformed");
    }
    expect(seenAt("c1")).toBeNull();
    expect(heard).toEqual([]);
  });
});

describe("a ring recorded after the ids arrived", () => {
  const record = (callId: string) =>
    recordCallLocal(
      {
        callId,
        conversationId: "dm",
        callType: "AUDIO",
        initiatorUserId: BOB,
        participants: [BOB, ME],
        startedAt: iso(NOW - 90_000),
        endedAt: iso(NOW - 60_000),
        durationSeconds: 0,
        status: "MISSED",
        seenAt: null,
      },
      {
        db: f.db,
        callHistoryRepo: new CallHistoryRepository(f.db as never),
        conversationRepo: { findDirectBetween: async () => null } as never,
      },
    );

  it("is written seen and owes no notice; a call no sibling named still does", async () => {
    await apply(ME, { call_ids: ["late"] });
    // MUTATION: the ids not kept — the late ring is written unseen and its notice posted.
    await expect(record("late")).resolves.toEqual({ noticeOwed: false });
    expect(seenAt("late")).not.toBeNull();
    await expect(record("other")).resolves.toEqual({ noticeOwed: true });
    expect(seenAt("other")).toBeNull();
  });

  it("an ACTIVE row ending MISSED is ended seen", async () => {
    await apply(ME, { call_ids: ["live"] });
    f.raw
      .prepare(
        `INSERT INTO call_history (call_id, conversation_id, call_type, initiator_user_id, participants,
                                   started_at, status)
         VALUES ('live', 'dm', 'AUDIO', ?, ?, ?, 'ACTIVE')`,
      )
      .run(BOB, JSON.stringify([BOB, ME]), iso(NOW - 90_000));
    await expect(record("live")).resolves.toEqual({ noticeOwed: false });
    expect(seenAt("live")).not.toBeNull();
  });

  const SEAT_1 = "1".padEnd(32, "0");
  const SEAT_2 = "2".padEnd(32, "0");
  const groupView = (version: number, seatId: string, state: "ringing" | "gone") => ({
    callId: "g-late",
    media: "AUDIO" as const,
    conversationId: "g",
    startedAt: iso(NOW),
    version,
    ended: false,
    endReason: null,
    parties: [
      {
        userId: ME,
        seatId,
        addedBy: BOB,
        state,
        leftReason: state === "gone" ? ("MISSED" as const) : null,
      },
      {
        userId: BOB,
        seatId: "b".padEnd(32, "0"),
        addedBy: null,
        state,
        leftReason: state === "gone" ? ("MISSED" as const) : null,
      },
    ],
  });
  const applyGroup = (view: ReturnType<typeof groupView>, at: number) => {
    const repo = new GroupCallRepository(f.db as never);
    return f.db.runInTransaction(tx => repo.applyView(view, iso(at), tx, ME));
  };
  const partySeen = (userId: string) =>
    (
      f.raw
        .prepare(
          `SELECT missed_seen_at FROM group_call_parties WHERE call_id = 'g-late' AND user_id = ?`,
        )
        .get(userId) as { missed_seen_at: string | null }
    ).missed_seen_at;

  it("a group party missed later is written seen, and no other party's row is touched", async () => {
    await apply(ME, { call_ids: ["g-late"] });
    await applyGroup(groupView(1, SEAT_1, "gone"), NOW + 1_000);
    // MUTATION: the group writes not consulting the ids — the dot comes back with a late ring.
    expect(partySeen(ME)).not.toBeNull();
    // MUTATION: no `user_id = ?` — another party's row is stamped by this account's ids.
    expect(partySeen(BOB)).toBeNull();
  });

  it("rung again on a new seat and missed again: a new miss, not born seen", async () => {
    await applyGroup(groupView(1, SEAT_1, "ringing"), NOW);
    await apply(ME, { call_ids: ["g-late"] });
    await applyGroup(groupView(2, SEAT_1, "gone"), NOW + 1_000);
    expect(partySeen(ME)).not.toBeNull();
    // Added again: a new seat, rung, and missed.
    await applyGroup(groupView(3, SEAT_2, "ringing"), NOW + 2_000);
    await applyGroup(groupView(4, SEAT_2, "gone"), NOW + 3_000);
    // MUTATION: the sibling's ids kept across the new seat — this miss is born seen.
    expect(partySeen(ME)).toBeNull();
    expect(f.raw.prepare(`SELECT call_id FROM calls_seen_elsewhere`).all()).toEqual([]);
  });

  it("the ids expire after 7 days and are purged", async () => {
    await apply(ME, { call_ids: ["old"] }, NOW - CALLS_SEEN_ELSEWHERE_KEEP_MS - 1);
    await apply(ME, { call_ids: ["new"] });
    // MUTATION: never purged — the table grows with every missed call the account ever saw.
    expect(f.raw.prepare(`SELECT call_id FROM calls_seen_elsewhere`).all()).toEqual([
      { call_id: "new" },
    ]);
  });
});

describe("what is left of the ids", () => {
  it("expired ones go at boot", async () => {
    await apply(ME, { call_ids: ["old"] }, NOW - CALLS_SEEN_ELSEWHERE_KEEP_MS - 1);
    await apply(ME, { call_ids: ["kept"] }, NOW - 1_000);
    // The boot purge the call overlay runs (GlobalCallOverlay), over its repository helper.
    await f.db.runInTransaction(tx => purgeCallsSeenElsewhere(tx, NOW));
    // MUTATION: no boot purge — an account that hears nothing more keeps them for ever.
    expect(f.raw.prepare(`SELECT call_id FROM calls_seen_elsewhere`).all()).toEqual([
      { call_id: "kept" },
    ]);
    expect(read("src/calling/components/GlobalCallOverlay.tsx")).toContain(
      "purgeExpiredCallsSeenElsewhere()",
    );
  });

  it("Delete All Calls clears them", async () => {
    await apply(ME, { call_ids: ["c1", "c2"] });
    const repo = new CallHistoryRepository(f.db as never);
    await f.db.runInTransaction(tx => repo.deleteAllLocal(ME, tx));
    // MUTATION: kept — a cleared history still holds which calls were missed.
    expect(f.raw.prepare(`SELECT call_id FROM calls_seen_elsewhere`).all()).toEqual([]);
  });
});

describe("the sending device", () => {
  const rows = () =>
    (
      f.raw
        .prepare(`SELECT * FROM outbox WHERE op = 'dm.control' ORDER BY rowid`)
        .all() as unknown as OutboxRow[]
    ).map(r => ({ row: r, p: JSON.parse(r.payload) }));

  it("queues the ids alone, cut to what one control holds, for the other devices only", async () => {
    const per = callsSeenIdsPerControl(dmControlCapacity("calls.seen"));
    const ids = Array.from({ length: per + 1 }, (_, i) => `${i}`.padStart(36, "0"));
    const outbox = new OutboxRepository(f.db as never, ME);
    await f.db.runInTransaction(tx =>
      queueMissedCallsSeen(tx, outbox, { selfUserId: ME, callIds: ids }),
    );
    const queued = rows();
    // MUTATION: one control for all — past its capacity it is refused at the plan, for good.
    expect(queued.map(q => q.p.body.call_ids)).toEqual([ids.slice(0, per), ids.slice(per)]);
    for (const { p } of queued) {
      // Only ids — no time, peer, duration, status or call list.
      expect(Object.keys(p.body)).toEqual(["call_ids"]);
      expect(p).toMatchObject({ type: "calls.seen", peer_user_id: ME, own_copy: false });
    }
    const planned = await contactRowPlanner({
      selfUserId: ME,
      codec: {
        encode: (type: string, payload: { event_id: string } & Record<string, unknown>) =>
          encodeDmControl(type as "calls.seen", payload),
      },
    } as never).plan(queued[0].row, undefined as never);
    // MUTATION: peers [ME] — the account's own mailbox deposited as if it were a contact's.
    expect(planned.peers).toEqual([]);
    expect(planned.ownCopy).toBe(true);
    // A full control seals: the cut is the real capacity.
    expect(readDmEvent(planned.event.body, 1)).toMatchObject({
      type: "calls.seen",
      fields: { call_ids: ids.slice(0, per) },
    });
  });

  it("sends exactly the ids the mark flipped, only when it flipped one, in the mark's transaction", () => {
    const service = read("src/calling/services/CallHistoryService.ts");
    const body = service.slice(
      service.indexOf("export async function markMissedCallsSeen"),
      service.indexOf("export async function getCallHistory"),
    );
    // MUTATION: sent on every focus — an own-device deposit and a quiet wake per tab visit, and
    // the re-mark a sibling's apply sets off on an open tab would answer it back.
    expect(body).toMatch(
      /if \(flipped\.length === 0\) return;[\s\S]*queueMissedCallsSeen\(tx, infra\.outboxRepo, \{ selfUserId: userId, callIds: flipped \}\)/,
    );
  });
});

describe("the channel", () => {
  it("is an own-device control that tells nothing and asks a quiet wake", () => {
    expect(DM_EVENT_SENDERS["calls.seen"]).toBe("own-devices");
    expect(tellOf({ type: "calls.seen" } as never, false)).toBe(DEPOSIT_TELL.NOTHING);
    // MUTATION: no quiet wake — a sibling asleep keeps its notice until it is next opened;
    // quiet for a peer — another account's phone is woken.
    expect(quietWakeOf({ type: "calls.seen" }, true)).toBe(true);
    expect(quietWakeOf({ type: "calls.seen" }, false)).toBe(false);
  });

  it("has a label of its own, which an older build refuses as unknown and drops", () => {
    expect(dmControlLabel("calls.seen")).toBe("anchat-dm-calls.seen-v1");
  });

  it("the composition root applies it and takes those calls' notices down", () => {
    const root = read("src/infrastructure/CompositionRoot.ts");
    expect(root).toContain("registerCallsSeenDelivery(deliveryRegistrar");
    expect(root).toContain("emitter.declareCommand(MISSED_CALLS_SEEN_ELSEWHERE)");
    // MUTATION: every missed-call notice taken down — a call missed here and never seen on the
    // sibling loses its notice.
    expect(root).toMatch(/dismissMissedCallNotices\(new Set\(callIds/);
  });

  it("the writers of a late ring post a notice only when one is owed", () => {
    for (const [file, guard] of [
      ["src/calling/services/CallHistoryService.ts", "recorded.noticeOwed"],
      ["src/calling/managers/CallManager.ts", "if (recorded.noticeOwed)"],
      ["src/calling/delivery/headlessRing.ts", "if (recorded.noticeOwed)"],
    ] as const) {
      expect(read(file)).toContain(guard);
    }
  });
});

describe("the Calls tab marks only while the person can see it", () => {
  function harness(start: { appState: string; covered: boolean }) {
    const state = { ...start };
    let onAppState: ((next: string) => void) | null = null;
    let onCover: (() => void) | null = null;
    let onHistory: (() => void) | null = null;
    let marks = 0;
    const stop = watchMissedCallsSeenWhilePresent({
      appState: () => state.appState,
      covered: () => state.covered,
      subscribeAppState: cb => ((onAppState = cb), () => (onAppState = null)),
      subscribeCover: cb => ((onCover = cb), () => (onCover = null)),
      subscribeHistoryChanged: cb => ((onHistory = cb), () => (onHistory = null)),
      mark: () => void marks++,
    });
    return {
      state,
      marks: () => marks,
      appState: (next: string) => ((state.appState = next), onAppState?.(next)),
      cover: (next: boolean) => ((state.covered = next), onCover?.()),
      historyChanged: () => onHistory?.(),
      stop,
      listening: () => [onAppState, onCover, onHistory].every(l => l !== null),
    };
  }

  it("focused and present: marks at once, and on a miss landing on the open tab", () => {
    const h = harness({ appState: "active", covered: false });
    expect(h.marks()).toBe(1);
    h.historyChanged();
    expect(h.marks()).toBe(2);
  });

  it("in the background or behind the lock: a miss marks nothing (so nothing is sent)", () => {
    const h = harness({ appState: "active", covered: false });
    h.appState("background");
    // MUTATION: marked on focus alone — a pocketed phone clears the miss on every device.
    h.historyChanged();
    expect(h.marks()).toBe(1);
    h.appState("active");
    h.cover(true);
    const before = h.marks();
    h.historyChanged();
    expect(h.marks()).toBe(before);
  });

  it("focused while away or locked: no mark until the person is back, then one", () => {
    const away = harness({ appState: "background", covered: false });
    expect(away.marks()).toBe(0);
    // MUTATION: not marked on return — the dot stays on the tab the person is looking at.
    away.appState("active");
    expect(away.marks()).toBe(1);
    const locked = harness({ appState: "active", covered: true });
    expect(locked.marks()).toBe(0);
    locked.cover(false);
    expect(locked.marks()).toBe(1);
  });

  it("the watch ends with the focus", () => {
    const h = harness({ appState: "active", covered: false });
    expect(h.listening()).toBe(true);
    h.stop();
    expect(h.listening()).toBe(false);
  });

  it("the Calls screen marks through it, never on focus alone", () => {
    const screen = read("src/features/calls/screens/CallsScreen.tsx");
    expect(screen).toContain("watchMissedCallsSeenWhilePresent({");
    expect(screen).toContain("appState: currentLockAppState");
    expect(screen).toContain("covered: isAppCovered");
    expect(screen.match(/markMissedCallsSeen\(userId\)/g)).toHaveLength(1);
  });
});
