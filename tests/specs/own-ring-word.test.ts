/**
 * A ring answered or declined on one device of the account is so on all of them (Declined on the Pixel, the iPhone kept a missed call with its notice;
 * answered on the iPhone, the Pixel did — its own `call.taken` never left the answering phone,
 * `NoDoorForCallError`).
 *
 * RULE: every assertion traces to a sentence in the header of `ownRingWord.ts`, of `quietWakeOf`
 * (interfaces.ts), of `declineUnseenMissed` / `retractAnsweredElsewhere` / `insertLocal`
 * (PendingTxCallHistoryRepositories.ts) or of `rememberOwnRingWord` (callsSeenElsewhere.ts). The call
 * manager's side is `call-ring-end-reason.test.ts`; the sender's, `call-over-doors.test.ts`.
 */
const mockStack: { current: unknown } = { current: null };
jest.mock("@/infrastructure/CompositionRoot", () => ({
  tryGetLocalFirstInfra: () => mockStack.current,
}));
// The OS's background time, held on the word's delivery (`sayOwnRingWord`).
const mockBackground: string[] = [];
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async (name: string) => {
    mockBackground.push(`begin:${name}`);
    return "bg-1";
  },
  endBackgroundTime: (id: string) => void mockBackground.push(`end:${id}`),
}));

import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { CallHistoryRepository } from "@/data/repositories/PendingTxCallHistoryRepositories";
import { recordCallLocal } from "@/core/use-cases/calls";
import {
  applyOwnRingWord,
  OWN_RING_WORD,
  ownRingWordOf,
  sayOwnRingWord,
  tellOwnDevicesRingWord,
} from "@/calling/ownRingWord";
import { contactRowPlanner } from "@/infrastructure/delivery/contactDelivery";
import {
  quietWakeOf,
  tellOf,
  type OpenedControlFields,
} from "@/infrastructure/delivery/interfaces";
import { DEPOSIT_TELL } from "@/data/crypto/v2/deposit";
import {
  DM_EVENT_SENDERS,
  dmControlLabel,
  encodeDmControl,
  readDmEvent,
} from "@/data/crypto/v2/dmEvent";
import type { OutboxRow } from "@/infrastructure/sync/types";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CALL = "0b6f3c1e-1d2a-4c55-9a77-2f3b9d0e8a11";
const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

let f: LocalDbFixture;
let heard: unknown[];

beforeEach(async () => {
  f = await makeLocalDb();
  heard = [];
  f.emitter.declareCommand(OWN_RING_WORD);
  f.emitter.on(OWN_RING_WORD, p => void heard.push(p));
  mockStack.current = null;
  mockBackground.length = 0;
});
afterEach(async () => {
  await f.close();
});

function missed(callId: string, opts: { seen?: string } = {}) {
  f.raw
    .prepare(
      `INSERT INTO call_history (call_id, conversation_id, call_type, initiator_user_id, participants,
                                 started_at, ended_at, duration_seconds, status, seen_at)
       VALUES (?, 'dm', 'AUDIO', ?, ?, ?, ?, 0, 'MISSED', ?)`,
    )
    .run(
      callId,
      BOB,
      JSON.stringify([BOB, ME]),
      iso(NOW - 90_000),
      iso(NOW - 60_000),
      opts.seen ?? null,
    );
}

function declined(callId: string, seen: string) {
  missed(callId, { seen });
  f.raw.prepare(`UPDATE call_history SET status = 'DECLINED' WHERE call_id = ?`).run(callId);
}

const rowOf = (callId: string) =>
  f.raw.prepare(`SELECT status, seen_at FROM call_history WHERE call_id = ?`).get(callId) as
    { status: string; seen_at: string | null } | undefined;

const opened = (sender: string, body: Record<string, unknown> | null): OpenedControlFields =>
  ({
    type: "call.ring-word",
    eventId: "0".repeat(32),
    body,
    sender: { userId: sender, deviceId: "sibling" },
    depositedMin: 0,
    mailboxSeq: 1,
    depositKind: 1,
  }) as unknown as OpenedControlFields;

const apply = (sender: string, body: Record<string, unknown> | null) =>
  f.db.runInTransaction(tx =>
    applyOwnRingWord(opened(sender, body), tx, {
      selfUserId: ME,
      callHistoryRepo: new CallHistoryRepository(f.db as never),
      now: () => NOW,
    }),
  );

const recordLate = (callId: string) =>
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

describe("the receiving device", () => {
  it("declined: a missed row already kept is kept as the decline it was, seen, and the word is named", async () => {
    missed(CALL);
    await expect(apply(ME, { call_id: CALL, word: "declined" })).resolves.toBe("applied");
    // MUTATION: deleted, or left MISSED unseen — the decline is lost, or badged as a missed call.
    expect(rowOf(CALL)).toEqual({ status: "DECLINED", seen_at: iso(NOW) });
    expect(heard).toEqual([{ callId: CALL, word: "declined" }]);
  });

  it("answered: a missed row already kept is taken back, as for any call answered elsewhere", async () => {
    missed(CALL);
    await expect(apply(ME, { call_id: CALL, word: "answered" })).resolves.toBe("applied");
    // MUTATION: kept — a call answered on the other phone stays missed here.
    expect(rowOf(CALL)).toBeUndefined();
    expect(heard).toEqual([{ callId: CALL, word: "answered" }]);
  });

  it("a row the person already saw stays as it is", async () => {
    missed(CALL, { seen: iso(NOW - 1_000) });
    await apply(ME, { call_id: CALL, word: "declined" });
    expect(rowOf(CALL)).toEqual({ status: "MISSED", seen_at: iso(NOW - 1_000) });
  });

  it("a ring recorded after a decline word (a headless pull, a ring opened late) is the decline it was, seen, with no notice", async () => {
    await apply(ME, { call_id: CALL, word: "declined" });
    // MUTATION: not kept — a word ahead of the ring leaves a missed-call notice for it.
    await expect(recordLate(CALL)).resolves.toEqual({ noticeOwed: false });
    // MUTATION: the word ignored — the late row is a seen MISSED call, not the decline it was.
    expect(rowOf(CALL)).toEqual({ status: "DECLINED", seen_at: expect.any(String) });
    await expect(recordLate("other")).resolves.toEqual({ noticeOwed: true });
    expect(rowOf("other")).toEqual({ status: "MISSED", seen_at: null });
  });

  it("a ring recorded after an answer word leaves no row, as for any call answered elsewhere", async () => {
    await apply(ME, { call_id: CALL, word: "answered" });
    // MUTATION: the word ignored — a call answered on the other phone is listed here as missed.
    await expect(recordLate(CALL)).resolves.toEqual({ noticeOwed: false });
    expect(rowOf(CALL)).toBeUndefined();
  });

  it("declined on one device, then answered on a third: the answer wins, the decline goes", async () => {
    missed(CALL);
    await apply(ME, { call_id: CALL, word: "declined" });
    expect(rowOf(CALL)?.status).toBe("DECLINED");
    await apply(ME, { call_id: CALL, word: "answered" });
    // MUTATION: MISSED alone — declined on one phone, answered on another, the call stays declined.
    expect(rowOf(CALL)).toBeUndefined();
    expect(heard).toEqual([
      { callId: CALL, word: "declined" },
      { callId: CALL, word: "answered" },
    ]);
  });

  it("a decline that lands after the answer does not undo it", async () => {
    await apply(ME, { call_id: CALL, word: "answered" });
    await apply(ME, { call_id: CALL, word: "declined" });
    // MUTATION: the later word kept — a decline listed for a call the account took.
    await recordLate(CALL);
    expect(rowOf(CALL)).toBeUndefined();
    expect(heard).toEqual([
      { callId: CALL, word: "answered" },
      { callId: CALL, word: "answered" },
    ]);
  });

  it("an answer word leaves this device's OWN decline as it is", async () => {
    // This device declined the ring itself; no sibling word declined it.
    declined(CALL, iso(NOW - 1_000));
    await apply(ME, { call_id: CALL, word: "answered" });
    // MUTATION: any DECLINED row taken — this phone's own decline vanishes from its list.
    expect(rowOf(CALL)).toEqual({ status: "DECLINED", seen_at: iso(NOW - 1_000) });
  });

  it("a ring nobody answered or declined (no word: a sibling's own ring timeout) stays missed, with its notice", async () => {
    // The sibling whose timer fired first says nothing (`call-over-doors.test.ts`).
    await expect(recordLate(CALL)).resolves.toEqual({ noticeOwed: true });
    expect(rowOf(CALL)).toEqual({ status: "MISSED", seen_at: null });
  });

  it("only from this account, and only an id with a known word", async () => {
    missed(CALL);
    // MUTATION: any sender — a contact's deposit takes this account's missed calls away.
    await expect(apply(BOB, { call_id: CALL, word: "answered" })).resolves.toBe("not-own");
    for (const body of [
      null,
      {},
      { call_id: CALL },
      { call_id: CALL, word: "cancelled" },
      { call_id: "", word: "declined" },
      { call_id: 7, word: "declined" },
      { call_id: "x".repeat(65), word: "declined" },
    ]) {
      await expect(apply(ME, body)).resolves.toBe("malformed");
    }
    expect(rowOf(CALL)).toEqual({ status: "MISSED", seen_at: null });
    expect(heard).toEqual([]);
  });

  it("reads back the command it raises, and nothing else", () => {
    expect(ownRingWordOf({ callId: CALL, word: "declined" })).toEqual({
      callId: CALL,
      word: "declined",
    });
    expect(ownRingWordOf({ callId: CALL, word: "missed" })).toBeNull();
    expect(ownRingWordOf(undefined)).toBeNull();
  });
});

describe("the sending device", () => {
  const rows = () =>
    (
      f.raw
        .prepare(`SELECT * FROM outbox WHERE op = 'dm.control' ORDER BY rowid`)
        .all() as unknown as OutboxRow[]
    ).map(r => ({ row: r, p: JSON.parse(r.payload) }));

  function stackOf(account: string) {
    return {
      selfUserId: () => account,
      db: f.db,
      outboxRepo: new OutboxRepository(f.db as never, account),
    };
  }

  it("queues the call's id and the word alone, for the other devices only", async () => {
    mockStack.current = stackOf(ME);
    await tellOwnDevicesRingWord(ME, CALL, "declined");

    const queued = rows();
    expect(queued).toHaveLength(1);
    // MUTATION: the call's caller or time sent too — a sibling learns more than the ring's end.
    expect(queued[0].p.body).toEqual({ call_id: CALL, word: "declined" });
    expect(queued[0].p).toMatchObject({
      type: "call.ring-word",
      peer_user_id: ME,
      own_copy: false,
    });
    const planned = await contactRowPlanner({
      selfUserId: ME,
      codec: {
        encode: (type: string, payload: { event_id: string } & Record<string, unknown>) =>
          encodeDmControl(type as "call.ring-word", payload),
      },
    } as never).plan(queued[0].row, undefined as never);
    // MUTATION: peers [ME] — the account's own mailbox deposited as if it were a contact's.
    expect(planned.peers).toEqual([]);
    expect(planned.ownCopy).toBe(true);
    expect(readDmEvent(planned.event.body, 1)).toMatchObject({
      type: "call.ring-word",
      fields: { call_id: CALL, word: "declined" },
    });
  });

  it("holds the OS's background time from before the word is queued until it has left", async () => {
    let sent!: () => void;
    const drains: number[] = [];
    mockStack.current = {
      ...stackOf(ME),
      outboxFlusher: {
        drainDue: (ms: number) => {
          drains.push(ms);
          mockBackground.push("drain");
          return new Promise<void>(r => (sent = r));
        },
      },
    };
    await sayOwnRingWord(ME, CALL, "declined");
    // Resolved once queued, while the delivery still holds the time.
    expect(rows()).toHaveLength(1);
    await new Promise(r => setImmediate(r));
    // MUTATION: no background time held — a CallKit decline is suspended with its word unsent.
    expect(mockBackground).toEqual(["begin:own-ring-word", "drain"]);
    expect(drains).toEqual([20_000]);
    sent();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(mockBackground).toEqual(["begin:own-ring-word", "drain", "end:bg-1"]);
  });

  it("never in the name of another account's stack", async () => {
    // An account switch: the stack running now is not the one whose call it was.
    mockStack.current = stackOf(BOB);
    // MUTATION: any stack — the word of one account lands on the devices of the next.
    await tellOwnDevicesRingWord(ME, CALL, "answered");
    mockStack.current = null;
    await tellOwnDevicesRingWord(ME, CALL, "answered");
    expect(rows()).toEqual([]);
  });
});

describe("the channel", () => {
  it("is an own-device control that tells nothing and asks a quiet wake", () => {
    expect(DM_EVENT_SENDERS["call.ring-word"]).toBe("own-devices");
    expect(tellOf({ type: "call.ring-word" } as never, true)).toBe(DEPOSIT_TELL.NOTHING);
    // MUTATION: no quiet wake — a sibling asleep keeps its missed call and notice.
    expect(quietWakeOf({ type: "call.ring-word" }, true)).toBe(true);
    expect(quietWakeOf({ type: "call.ring-word" }, false)).toBe(false);
  });

  it("has a label of its own, which an older build refuses as unknown and drops", () => {
    expect(dmControlLabel("call.ring-word")).toBe("anchat-dm-call.ring-word-v1");
  });
});
