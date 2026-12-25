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
 *   - a ring declined on the notification (Android) is found by the deposit id its seal named,
 *     opened, verified as that ring, and answered with the decline: the account's word, the
 *     `call.reject` (accepted by the caller's real `CallSignaling`), a DECLINED row, the ledger
 *     settled; never kept, never missed, never told. No other deposit is opened for it, and with
 *     no pending decline the judge is what it was.
 */
// The caller's real CallSignaling (the decline's real-crypto case) is handed its infra.
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
  },
  tryGetLocalFirstInfra: () => null,
}));
jest.mock("@/calling/ownRingWord", () => ({ sayOwnRingWord: async () => undefined }));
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
import * as SecureStore from "expo-secure-store";
import { CallSignaling } from "@/calling/managers/CallSignaling";
import { CallType } from "@/calling/types/CallTypes";
import { answerDeclinedRing, type DeclinedRing } from "@/calling/delivery/declinedRingAnswer";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { __resetSendHighwaterCache } from "@/data/crypto/v2/sendHighwater";
import { ALICE, ALICE_DEVICE, BOB, party } from "../helpers/v2Party";
import { deviceCrypto } from "../helpers/callDeviceCrypto";
import { CallDoorsNet, until } from "../helpers/callDoorsNet";
import type { PendingRingDecline } from "@/calling/native/callDeclineLedger";

const NOW = 1_800_000_000_000;
const NOW_MIN = Math.floor(NOW / 60_000);
const PAST_MIN = NOW_MIN - 10;
const CALL_ID = "0b6f3c1e-1d2a-4c55-9a77-2f3b9d0e8a11";
const RING_DEPOSIT = "5e".repeat(16);
const REAL_CALL = "53179d38-91f7-4714-8242-b02ceb97b3e6";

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
    pending?: PendingRingDecline[];
    sender?: string;
    answerFails?: boolean;
  } = {},
) {
  const kept: Array<{ frame: InboundCallFrame; firstSeenMs: number }> = [];
  const missed: unknown[] = [];
  const notices: unknown[] = [];
  const opens: unknown[] = [];
  const steps: string[] = [];
  const declined: unknown[] = [];
  const answered: DeclinedRing[] = [];
  const deps: HeadlessRingDeps = {
    callCrypto: {
      selfDeviceId: async () => "bob-phone",
      open: (async (...args: unknown[]) => {
        opens.push(args);
        return {
          ok: true,
          data: opts.data ?? ring(),
          senderDeviceId: opts.sender ?? "alice-phone",
        };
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
    pendingDeclines: async () => opts.pending ?? [],
    answerDeclined: async r => {
      if (opts.answerFails) throw new Error("door closed");
      steps.push("reject");
      answered.push(r);
    },
    sayDeclined: async callId => void steps.push(`word:${callId}`),
    recordDeclined: async d => {
      steps.push("declined_row");
      declined.push(d);
    },
    settleDecline: async callId => void steps.push(`settle:${callId}`),
    now: () => NOW,
  };
  return {
    judge: new HeadlessCallJudge(deps),
    missed,
    notices,
    opens,
    kept,
    steps,
    declined,
    answered,
  };
}

/** A ring declined on the notification, as the ledger names it. */
const declinedRing = (over: Partial<PendingRingDecline> = {}): PendingRingDecline => ({
  callId: CALL_ID,
  ringDepositId: RING_DEPOSIT,
  ring: { kind: "direct" },
  account: "bob",
  ...over,
});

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
    deposit_id: seq.toString(16).padStart(32, "0"),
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
      pendingDeclines: async () => [],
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
    deposit_id: null,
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
    await inbox.deposited(mockOpened.value as OpenedDeposit, {
      depositedMin: NOW_MIN,
      depositId: RING_DEPOSIT,
    });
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

describe("a ring declined on the notification", () => {
  const live = (over: Partial<InboundCallFrame> = {}) =>
    frame({ depositedMin: NOW_MIN, depositId: RING_DEPOSIT, ...over });

  it("is found by its deposit id, opened, and answered: DECLINED row, word, reject, settled", async () => {
    const h = harness({ pending: [declinedRing()] });
    expect(await h.judge.judge(live())).toBe("settled");
    // MUTATION: judged by the rule — kept for the app, and the caller rings on.
    expect(h.kept).toEqual([]);
    expect(h.opens).toHaveLength(1);
    // The row first, as the app writes it when a declined ring opens; the word before the
    // caller's frame; the ledger settled last.
    // MUTATION: the row after the send — a send that throws leaves no history of the decline.
    expect(h.steps).toEqual(["declined_row", `word:${CALL_ID}`, "reject", `settle:${CALL_ID}`]);
    expect(h.answered).toMatchObject([
      { callId: CALL_ID, callerUserId: "alice", callerDeviceId: "alice-phone" },
    ]);
    // MUTATION: recorded missed — a call the person declined shows as missed, with a notice.
    expect(h.missed).toEqual([]);
    expect(h.notices).toEqual([]);
    expect(h.declined).toEqual([
      {
        callId: CALL_ID,
        conversationId: "dm-alice-bob",
        media: "VIDEO",
        callerUserId: "alice",
        startedAtMs: NOW - 600_000,
      },
    ]);
  });

  it("opens no deposit but the one the ring's seal named, and only a handshake", async () => {
    for (const f of [live({ depositId: "77".repeat(16) }), live({ depositId: undefined })]) {
      const h = harness({ pending: [declinedRing()] });
      // MUTATION: matched by the caller's device and time — another ring of the caller is opened
      //   (its prekey spent) and taken for the declined one.
      expect(await h.judge.judge(f)).toBe("held_for_app");
      expect(h.opens).toHaveLength(0);
      expect(h.steps).toEqual([]);
    }
    const h = harness({ pending: [declinedRing()] });
    expect(await h.judge.judge(live({ handshake: false }))).toBe("settled");
    expect(h.opens).toHaveLength(0);
  });

  it("answers the caller and device the opened handshake proved, never the ledger's word", async () => {
    const h = harness({ pending: [declinedRing()], sender: "alice-tablet" });
    expect(await h.judge.judge(live())).toBe("settled");
    // MUTATION: the device from anywhere but the handshake — the reject is sealed for a device
    //   that holds no session of the ring, and the caller rings on.
    expect(h.answered).toMatchObject([{ callerUserId: "alice", callerDeviceId: "alice-tablet" }]);
  });

  it("is verified after opening: another call under its id, or no ring, is never answered, and spent", async () => {
    for (const h of [
      harness({ pending: [declinedRing()], data: ring({ call_id: "another-call" }) }),
      harness({ pending: [declinedRing()], data: ring({ type: "call.cancel", body: {} }) }),
    ]) {
      expect(await h.judge.judge(live())).toBe("settled");
      // MUTATION: not verified — a deposit under the declined ring's id is answered as that ring.
      expect(h.answered).toEqual([]);
      expect(h.missed).toEqual([]);
      // Opened: nothing can open it again, so the decline goes with it.
      // MUTATION: kept — an entry no deposit can ever answer is replayed at every start.
      expect(h.steps).toEqual([`settle:${CALL_ID}`]);
    }
  });

  it("sends nothing for a ring the app would drop, and settles the decline", async () => {
    for (const h of [
      harness({ pending: [declinedRing()], blocked: true }),
      harness({ pending: [declinedRing()], contact: null }),
      harness({ pending: [declinedRing()], callsOff: true }),
    ]) {
      expect(await h.judge.judge(live())).toBe("settled");
      // MUTATION: the gates skipped — a blocked caller learns of the decline.
      expect(h.answered).toEqual([]);
      expect(h.steps).toEqual([`settle:${CALL_ID}`]);
    }
  });

  it("a reject that could not go is said by name; the DECLINED row stands and the decline is spent", async () => {
    const h = harness({ pending: [declinedRing()], answerFails: true });
    expect(await h.judge.judge(live())).toBe("settled");
    expect(h.steps).toEqual(["declined_row", `word:${CALL_ID}`, `settle:${CALL_ID}`]);
    expect(h.declined).toHaveLength(1);
    expect(h.missed).toEqual([]);
  });

  it("past its window it is still the decline it was: DECLINED, never missed", async () => {
    const h = harness({ pending: [declinedRing()] });
    await h.judge.settlePast(frame({ depositId: RING_DEPOSIT }));
    // MUTATION: settled as past first — the ring the person declined is a missed call here.
    expect(h.missed).toEqual([]);
    expect(h.declined).toHaveLength(1);
  });

  it("a group ring's deposit is never opened for its decline: the rule keeps it for the app", async () => {
    const h = harness({ pending: [declinedRing({ ring: { kind: "mesh", ringId: "seat-1" } })] });
    expect(await h.judge.judge(live())).toBe("held_for_app");
    // MUTATION: matched as any decline — the group ring is opened here, and lost for the app.
    expect(h.opens).toHaveLength(0);
    expect(h.answered).toEqual([]);
  });

  it("answers a kept ring that was declined first, removes it, and leaves the others kept", async () => {
    const h = harness({ pending: [declinedRing()] });
    const row = (digest: string, depositId: string, byte: number) => ({
      envelope_digest: digest,
      sender_user_id: "alice",
      sender_device_id: "alice-phone",
      envelope: Buffer.from([byte]).toString("base64"),
      deposited_min: NOW_MIN,
      first_seen_ms: NOW,
      deposit_id: depositId,
    });
    const rows = [row("other", "77".repeat(16), 1), row("declined", RING_DEPOSIT, 2)];
    const removed: string[] = [];
    const answered = await h.judge.answerKeptDeclines({
      list: async () => rows,
      remove: async d => void removed.push(d),
    });
    // MUTATION: the kept rings not read — a ring a deposit wake kept before the decline rings
    //   again when the app opens.
    expect(answered).toBe(1);
    expect(removed).toEqual(["declined"]);
    expect(h.opens).toHaveLength(1);
  });

  it("with no pending decline the judge is what it was", async () => {
    const h = harness({ pending: [] });
    expect(await h.judge.judge(live())).toBe("held_for_app");
    expect(await h.judge.answerKeptDeclines({ list: async () => [], remove: async () => {} })).toBe(
      0,
    );
    expect(h.opens).toHaveLength(0);
  });
});

describe("a declined ring answered on the real call crypto", () => {
  // The caller's real CallSignaling rings the callee's phone, whose app is not running: the ring's
  // envelope stays a deposit. The headless judge opens it with the phone's real call crypto and
  // answers it through the real door path (`answerDeclinedRing`).
  jest.setTimeout(20_000);
  beforeAll(() => runRngHealthCheck());

  it("the caller's CallSignaling takes the reject as the callee's decline, once", async () => {
    (SecureStore as unknown as { __store: Map<string, string> }).__store.clear();
    __resetSendHighwaterCache();
    const alice = party(ALICE, ALICE_DEVICE, 0x10);
    const phone = party(BOB, "bob-phone", 0x40);
    const roster = new Map([
      [ALICE, [alice]],
      [BOB, [phone]],
    ]);
    const net = new CallDoorsNet();
    net.devicesOf.set(ALICE, [alice.deviceId]);
    net.devicesOf.set(BOB, [phone.deviceId]);
    const aliceCrypto = await deviceCrypto(alice, roster, []);
    const phoneCrypto = await deviceCrypto(phone, roster, []);
    const caller = new CallSignaling(ALICE, () => net.infraFor(alice, aliceCrypto));
    net.sinks.set(alice.deviceId, { userId: ALICE, sig: caller });
    const rejects: unknown[] = [];
    caller.on("reject", (p: unknown) => void rejects.push(p));
    try {
      caller.setPeer(REAL_CALL, BOB);
      await caller.sendInviteToUser(BOB, {
        callId: REAL_CALL,
        conversationId: "dm-ab",
        callerId: ALICE,
        callType: CallType.AUDIO,
        isGroupCall: false,
        sdpOffer: "offer-sdp",
        timestamp: Date.now(),
      });
      const rung = net.carried.find(c => c.to === phone.deviceId && c.handshake)!;
      expect(rung).toBeDefined();

      const steps: string[] = [];
      const declined: unknown[] = [];
      const judge = new HeadlessCallJudge({
        callCrypto: phoneCrypto,
        selfUserId: BOB,
        activeContactConversation: async () => "dm-ab",
        blocked: async () => false,
        callsOff: async () => false,
        callerName: async () => null,
        recordMissed: async () => {
          throw new Error("a declined ring is no missed call");
        },
        noticeMissed: () => {
          throw new Error("a declined ring is never told");
        },
        holdForApp: async () => {
          throw new Error("a declined ring is never kept");
        },
        pendingDeclines: async () => [
          {
            callId: REAL_CALL,
            ringDepositId: RING_DEPOSIT,
            ring: { kind: "direct" },
            account: BOB,
          },
        ],
        answerDeclined: r =>
          answerDeclinedRing(
            {
              callCrypto: phoneCrypto,
              callDoors: net.infraFor(phone, phoneCrypto).callDoors as never,
            },
            r,
          ),
        sayDeclined: async () => void steps.push("word"),
        recordDeclined: async d => void declined.push(d),
        settleDecline: async () => void steps.push("settle"),
      });
      expect(
        await judge.judge({
          senderUserId: ALICE,
          senderDeviceId: alice.deviceId,
          envelope: rung.envelope,
          handshake: true,
          via: "stored",
          depositedMin: Math.floor(Date.now() / 60_000),
          depositId: RING_DEPOSIT,
        }),
      ).toBe("settled");
      await until(() => rejects.length === 1, "the caller hears the decline");
      // MUTATION: sealed on a fresh store, or with another counter — the caller cannot open it
      //   on the ring's session, and rings on.
      expect(rejects[0]).toMatchObject({ callId: REAL_CALL });
      const reject = net.carried.find(c => c.from === phone.deviceId)!;
      // Stored through the caller's door, on the ring's session (no second handshake).
      expect(reject.route).toEqual({ kind: "stored" });
      expect(reject.handshake).toBe(false);
      expect(steps).toEqual(["word", "settle"]);
      expect(declined).toHaveLength(1);

      // Replayed (a decline sent twice), the caller drops it as a replay.
      await net.deliverAgain(reject);
      await new Promise(r => setTimeout(r, 20));
      // MUTATION: the counter not judged — a replayed reject ends the caller's next call.
      expect(rejects).toHaveLength(1);
    } finally {
      caller.cleanup();
    }
  });
});
