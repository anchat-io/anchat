/**
 * A call's stored frames on the headless mailbox pull's stack.
 *
 * The headless stack has no call manager and is torn down after one pull. Before C-4, its
 * pipeline settled every call deposit into a `CallInbox` that held it in memory for a sink that
 * never came: a missed ring recorded nothing, and a ring still ringing could not be answered.
 * C-4 left a may-be-live call deposit in the mailbox and stopped the page there, which held every
 * deposit behind it, a cancel's or an ICE frame's too.
 *
 *   - only a ring START (a handshake from another account) that may still be live is kept for the
 *     app, unopened, in the database; the page goes on past it;
 *   - every other call frame is dropped and settled, whatever its age;
 *   - "may be live" is the server's minute AND two minutes since this phone first saw it;
 *   - the app's inbox hands a kept ring to its sink at the attach, before anything newer, or
 *     settles it as past once its window has gone;
 *   - a past ring from an active contact this account does not block is a MISSED call here:
 *     the local row and the "Missed call" notice;
 *   - a past ring from a blocked caller or a non-contact, a past frame that is no ring, and an own
 *     sibling's frame record nothing and are settled.
 */
const mockOpened = { value: null as unknown };
jest.mock("@/data/crypto/v2/deposit", () => {
  const actual = jest.requireActual("@/data/crypto/v2/deposit");
  return {
    ...actual,
    openDeposit: jest.fn(() => {
      if (!mockOpened.value) throw new Error("nothing to open");
      return mockOpened.value;
    }),
  };
});

import { CallInbox, type InboundCallFrame } from "@/calling/delivery/CallInbox";
import {
  HELD_RING_MAX_MS,
  HeadlessCallJudge,
  ringMayBeLive,
  type HeadlessRingDeps,
} from "@/calling/delivery/headlessRing";
import { STALE_INVITE_MS } from "@/calling/managers/constants";
import { DEPOSIT_KIND, DEPOSIT_TELL, type OpenedDeposit } from "@/data/crypto/v2/deposit";
import { DepositPipeline, type PulledDeposit } from "@/infrastructure/delivery/depositPipeline";

const NOW = 1_800_000_000_000;
const NOW_MIN = Math.floor(NOW / 60_000);
const PAST_MIN = NOW_MIN - 10;
const CALL_ID = "0b6f3c1e-1d2a-4c55-9a77-2f3b9d0e8a11";

const ring = (overrides: Record<string, unknown> = {}) => ({
  call_id: CALL_ID,
  n: 0,
  type: "call.ring",
  body: { media: "VIDEO", started_at_ms: NOW - 600_000, sdp_offer: "v=0", r_hash: "ab".repeat(32) },
  ...overrides,
});

function harness(
  opts: {
    data?: unknown;
    blocked?: boolean;
    contact?: string | null;
    callsOff?: boolean;
    seenElsewhere?: boolean;
  } = {},
) {
  const kept: Array<{ frame: InboundCallFrame; firstSeenMs: number }> = [];
  const missed: unknown[] = [];
  const notices: unknown[] = [];
  const opens: unknown[] = [];
  const deps: HeadlessRingDeps = {
    callCrypto: {
      selfDeviceId: async () => "bob-phone",
      open: (async (...args: unknown[]) => {
        opens.push(args);
        return { ok: true, data: opts.data ?? ring(), senderDeviceId: "alice-phone" };
      }) as unknown as HeadlessRingDeps["callCrypto"]["open"],
    },
    selfUserId: "bob",
    activeContactConversation: async () =>
      opts.contact === undefined ? "dm-alice-bob" : opts.contact,
    blocked: async () => opts.blocked ?? false,
    callsOff: async () => opts.callsOff ?? false,
    callerName: async () => "Alice",
    recordMissed: async m => {
      missed.push(m);
      return { noticeOwed: !opts.seenElsewhere };
    },
    noticeMissed: async n => {
      notices.push(n);
    },
    holdForApp: async (f, firstSeenMs) => {
      kept.push({ frame: f, firstSeenMs });
    },
    now: () => NOW,
  };
  return { judge: new HeadlessCallJudge(deps), missed, notices, opens, kept };
}

const frame = (over: Partial<InboundCallFrame> = {}): InboundCallFrame => ({
  senderUserId: "alice",
  senderDeviceId: "alice-phone",
  envelope: Uint8Array.from([1]),
  handshake: true,
  via: "stored",
  depositedMin: PAST_MIN,
  ...over,
});

describe("the headless stack's call judge", () => {
  it("knows a deposit that may still ring by its stored minute and this phone's first sighting", () => {
    expect(ringMayBeLive(NOW_MIN, NOW)).toBe(true);
    // The stored minute is floored: a deposit that says one minute ago may be seconds old.
    expect(ringMayBeLive(NOW_MIN - 1, NOW)).toBe(true);
    expect(ringMayBeLive(NOW_MIN - 1 - STALE_INVITE_MS / 60_000 - 1, NOW)).toBe(false);
    // A phone clock behind the server: the stored minute is "in the future", so the server's
    // window alone would hold it live for ever. Two minutes after this phone first saw it, it
    // is past. MUTATION: the server's minute alone.
    expect(ringMayBeLive(NOW_MIN + 30, NOW, NOW - HELD_RING_MAX_MS + 1)).toBe(true);
    expect(ringMayBeLive(NOW_MIN + 30, NOW, NOW - HELD_RING_MAX_MS)).toBe(false);
  });

  it("keeps a ring start that may be live for the app, unopened, and settles the deposit", async () => {
    const h = harness();
    // MUTATION: settled unkept — the app, opened by the ring, finds nothing to answer.
    expect(await h.judge.judge(frame({ depositedMin: NOW_MIN }))).toBe("held_for_app");
    expect(h.kept).toEqual([{ frame: frame({ depositedMin: NOW_MIN }), firstSeenMs: NOW }]);
    expect(h.opens).toHaveLength(0);
    expect(h.missed).toEqual([]);
  });

  it("settles every other call frame while it may be live: no cancel, answer or own frame is kept", async () => {
    for (const f of [
      frame({ depositedMin: NOW_MIN, handshake: false }),
      frame({ depositedMin: NOW_MIN, senderUserId: "bob" }),
    ]) {
      const h = harness();
      // MUTATION: left for the app — a cancel holds up every deposit after it.
      expect(await h.judge.judge(f)).toBe("settled");
      expect(h.kept).toEqual([]);
      expect(h.opens).toHaveLength(0);
    }
  });

  it("records a past ring from an active contact as missed here, with the notice", async () => {
    const h = harness();
    expect(await h.judge.judge(frame())).toBe("settled");
    // MUTATION: nothing recorded — the original defect: no MISSED row, no "Missed call".
    expect(h.missed).toEqual([
      {
        callId: CALL_ID,
        conversationId: "dm-alice-bob",
        media: "VIDEO",
        callerUserId: "alice",
        startedAtMs: NOW - 600_000,
      },
    ]);
    expect(h.notices).toEqual([{ callId: CALL_ID, callerName: "Alice" }]);
  });

  it("records a ring another device of the account already saw, with no notice (calls.seen)", async () => {
    const h = harness({ seenElsewhere: true });
    expect(await h.judge.judge(frame())).toBe("settled");
    expect(h.missed).toHaveLength(1);
    // MUTATION: noticed whatever the record answered — the person is told of a call they saw.
    expect(h.notices).toEqual([]);
  });

  it("records nothing for a blocked caller, a non-contact, calls off, a non-ring, or an own sibling", async () => {
    for (const h of [
      harness({ blocked: true }),
      harness({ contact: null }),
      harness({ callsOff: true }),
    ]) {
      expect(await h.judge.judge(frame())).toBe("settled");
      expect(h.missed).toEqual([]);
    }
    const notRing = harness({ data: ring({ type: "call.cancel", body: {} }) });
    expect(await notRing.judge.judge(frame())).toBe("settled");
    expect(notRing.missed).toEqual([]);
    const ratchet = harness();
    expect(await ratchet.judge.judge(frame({ handshake: false }))).toBe("settled");
    expect(ratchet.opens).toHaveLength(0);
    const own = harness();
    expect(await own.judge.judge(frame({ senderUserId: "bob" }))).toBe("settled");
    expect(own.opens).toHaveLength(0);
  });
});

describe("the headless inbox and the pipeline", () => {
  const opened = (kind: number): OpenedDeposit => ({
    kind,
    senderUserId: "alice",
    senderDeviceId: "alice-phone",
    body: Uint8Array.from([9]),
    tell: DEPOSIT_TELL.NOTHING,
  });

  function pipelineWith(inbox: CallInbox) {
    return new DepositPipeline({
      deliveryKeys: async () => ({}) as never,
      calls: inbox,
    } as unknown as ConstructorParameters<typeof DepositPipeline>[0]);
  }

  const deposit = (seq: number, depositedMin: number): PulledDeposit => ({
    seq,
    blob: "AA==",
    deposited_min: depositedMin,
    door_kind: "contact",
  });

  it("settles the whole page past a ring the headless stack keeps for the app", async () => {
    const inbox = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => "a".repeat(32),
    });
    const h = harness();
    inbox.serveHeadless(h.judge);
    mockOpened.value = opened(DEPOSIT_KIND.CALL_HANDSHAKE);
    const settled = await pipelineWith(inbox).processPage("a".repeat(32), [
      deposit(1, PAST_MIN),
      deposit(2, NOW_MIN),
      deposit(3, NOW_MIN),
    ]);
    // MUTATION: the page stops at seq 2 — every deposit after a live ring waits for the app.
    expect(settled).toBe(3);
    expect(h.kept).toHaveLength(2);
  });

  it("stops the page, unsettled, when the ring cannot be kept", async () => {
    const inbox = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => "a".repeat(32),
    });
    const judge = new HeadlessCallJudge({
      ...({} as HeadlessRingDeps),
      selfUserId: "bob",
      holdForApp: async () => {
        throw new Error("disk full");
      },
      now: () => NOW,
    });
    inbox.serveHeadless(judge);
    mockOpened.value = opened(DEPOSIT_KIND.CALL_HANDSHAKE);
    jest.spyOn(console, "error").mockImplementation(() => {});
    const settled = await pipelineWith(inbox).processPage("a".repeat(32), [
      deposit(1, NOW_MIN),
      deposit(2, NOW_MIN),
    ]);
    // MUTATION: settled although nothing kept it — the ring is lost.
    expect(settled).toBeNull();
  });

  it("takes no call sink once headless, and is never headless with one", () => {
    const inbox = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => null,
    });
    inbox.serveHeadless(harness().judge);
    expect(() => inbox.attach({ hasCall: () => false, receive: async () => {} })).toThrow(
      /headless/,
    );
    const app = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => null,
    });
    app.attach({ hasCall: () => false, receive: async () => {} });
    expect(() => app.serveHeadless(harness().judge)).toThrow(/not headless/);
  });
});

describe("the app's inbox and the rings a headless pull kept", () => {
  type Row = import("@/data/repositories/HeldCallRingRepository").HeldCallRingRow;
  const row = (over: Partial<Row> = {}): Row => ({
    envelope_digest: "d1",
    sender_user_id: "alice",
    sender_device_id: "alice-phone",
    envelope: Buffer.from([7]).toString("base64"),
    deposited_min: NOW_MIN,
    first_seen_ms: NOW - 10_000,
    ...over,
  });
  const store = (rows: Row[]) => {
    const removed: string[] = [];
    return {
      removed,
      list: async () => rows.filter(r => !removed.includes(r.envelope_digest)),
      remove: async (d: string) => {
        removed.push(d);
      },
    };
  };
  const settle = () => new Promise(r => setTimeout(r, 0));

  it("hands a live kept ring to the sink at the attach, before a frame that comes after, and removes it", async () => {
    const kept = store([row()]);
    const inbox = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => "a".repeat(32),
      heldRings: kept,
      now: () => NOW,
    });
    const seen: string[] = [];
    inbox.attach({
      hasCall: () => true,
      receive: async f => {
        seen.push(`${f.handshake ? "ring" : "frame"}:${f.envelope[0]}`);
      },
    });
    mockOpened.value = {
      kind: DEPOSIT_KIND.CALL_RATCHET,
      senderUserId: "alice",
      senderDeviceId: "alice-phone",
      body: Uint8Array.from([8]),
      tell: DEPOSIT_TELL.NOTHING,
    };
    await inbox.deposited(mockOpened.value as OpenedDeposit, { depositedMin: NOW_MIN });
    await settle();
    // MUTATION: the kept rings not read — the ring the headless pull settled never rings.
    expect(seen).toEqual(["ring:7", "frame:8"]);
    expect(kept.removed).toEqual(["d1"]);
  });

  it("settles a kept ring past its window as past, never to the sink", async () => {
    const kept = store([row({ first_seen_ms: NOW - HELD_RING_MAX_MS - 1 })]);
    const inbox = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => null,
      heldRings: kept,
      now: () => NOW,
    });
    const h = harness();
    inbox.servePastRings(h.judge);
    const sunk: unknown[] = [];
    inbox.attach({ hasCall: () => false, receive: async f => void sunk.push(f) });
    await settle();
    await settle();
    // A phone clock behind the server: the stored minute still reads live, the first sighting
    // does not. MUTATION: handed to the sink — it rings minutes after the call.
    expect(sunk).toEqual([]);
    expect(h.missed).toHaveLength(1);
    expect(kept.removed).toEqual(["d1"]);
  });

  it("keeps a past ring it has no judge for", async () => {
    const kept = store([row({ deposited_min: PAST_MIN })]);
    const inbox = new CallInbox({
      deliveryKeys: async () => ({}) as never,
      ownMailboxId: async () => null,
      heldRings: kept,
      now: () => NOW,
    });
    inbox.attach({ hasCall: () => false, receive: async () => {} });
    await settle();
    expect(kept.removed).toEqual([]);
  });
});
