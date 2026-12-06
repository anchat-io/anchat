/**
 * Where a 1:1 call's frames come in (`CallInbox`).
 *
 *   - a stored call frame waits for the call manager (a cold start's pull runs before it exists)
 *     and is handed over at the attach; one past the hold is dropped by name;
 *   - the same envelope stored and relayed (the answer) is handed on once;
 *   - a relayed frame is dropped UNOPENED unless this device has a ringing or live call;
 *   - a relay for another of the account's mailboxes is not this device's;
 *   - a relay is read from the wire as the server sends it: `oh.PublishWake`'s WakeUp inside the
 *     `{kind:"event", topic, data}` envelope, through the client's own `unwrapEventFrame`, the frame
 *     under `ids`;
 *   - held frames are handed over in the order they came.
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

import { CallInbox, UNATTACHED_HOLD_MS, type InboundCallFrame } from "@/calling/delivery/CallInbox";
import {
  DEPOSIT_KIND,
  DEPOSIT_TELL,
  openDeposit,
  type OpenedDeposit,
} from "@/data/crypto/v2/deposit";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { unwrapEventFrame } from "@/infrastructure/sync/WsRpcClient";

const MAILBOX = "a".repeat(32);

/**
 * The bytes the server publishes for `mailbox.relay` (serverless/mailbox-relay: `oh.PublishWake(
 * MailboxWakeTopic(owner), "relay", 0, {mailbox_id, blob})` → `WrapWake` → `{kind, topic, data:
 * WakeUp{topic, seq, type, ids, server_timestamp}}`), read back as the client's socket does, and
 * handed on as `CompositionRoot`'s wake route hands it: the wire event's `data`.
 */
function relayWake(mailboxId: string, blob: Uint8Array): unknown {
  const topic = "user/bob/mailbox";
  const wire = JSON.stringify({
    kind: "event",
    topic,
    data: {
      topic,
      seq: 0,
      type: "relay",
      ids: { mailbox_id: mailboxId, blob: toBase64(blob) },
      server_timestamp: 1_700_000_000_000,
    },
  });
  const event = unwrapEventFrame(JSON.parse(wire) as Record<string, unknown>);
  expect(event.type).toBe("relay");
  return event.data;
}

const opened = (body: number[], kind: number = DEPOSIT_KIND.CALL_RATCHET): OpenedDeposit => ({
  kind,
  senderUserId: "alice",
  senderDeviceId: "alice-phone",
  body: Uint8Array.from(body),
  tell: DEPOSIT_TELL.NOTHING,
});

function sink(hasCall = true) {
  const got: InboundCallFrame[] = [];
  return {
    got,
    hasCall: () => hasCall,
    receive: async (f: InboundCallFrame) => {
      got.push(f);
    },
  };
}

function inbox(now = { ms: 0 }) {
  return new CallInbox({
    deliveryKeys: async () => ({}) as never,
    ownMailboxId: async () => MAILBOX,
    now: () => now.ms,
  });
}

beforeEach(() => {
  mockOpened.value = null;
  (openDeposit as jest.Mock).mockClear();
});

describe("the call inbox", () => {
  it("hands a stored frame on, a ring as a handshake", async () => {
    const box = inbox();
    const s = sink();
    box.attach(s);
    await box.deposited(opened([1], DEPOSIT_KIND.CALL_HANDSHAKE), { depositedMin: 9 });
    expect(s.got).toEqual([
      {
        senderUserId: "alice",
        senderDeviceId: "alice-phone",
        envelope: Uint8Array.from([1]),
        handshake: true,
        via: "stored",
        depositedMin: 9,
      },
    ]);
  });

  it("holds a stored frame for the call manager, and drops one held past the bound", async () => {
    const now = { ms: 0 };
    const box = inbox(now);
    await box.deposited(opened([1]), { depositedMin: 0 });
    now.ms = UNATTACHED_HOLD_MS + 1;
    await box.deposited(opened([2]), { depositedMin: 0 });
    const s = sink();
    // MUTATION: nothing held — a ring pulled before the manager exists is lost (the mailbox
    // already acknowledged it).
    box.attach(s);
    await new Promise(r => setImmediate(r));
    expect(s.got.map(f => f.envelope[0])).toEqual([2]);
  });

  it("hands the same envelope on once, however many roads it came by", async () => {
    const box = inbox();
    const s = sink();
    box.attach(s);
    await box.deposited(opened([7]), { depositedMin: 0 });
    mockOpened.value = opened([7]);
    await box.relayed(relayWake(MAILBOX, Uint8Array.from([1, 2])));
    // MUTATION: no digest — the second copy is opened on a stepped session and fails, by name.
    expect(s.got).toHaveLength(1);
  });

  it("drops a relayed frame unopened when no call rings or runs here", async () => {
    const box = inbox();
    box.attach(sink(false));
    mockOpened.value = opened([3]);
    await box.relayed(relayWake(MAILBOX, Uint8Array.from([1])));
    // MUTATION: opened anyway — a door holder makes this device judge frames for nothing.
    expect(openDeposit).not.toHaveBeenCalled();
  });

  it("opens a relayed frame for a call here, and leaves another mailbox's alone", async () => {
    const box = inbox();
    const s = sink(true);
    box.attach(s);
    mockOpened.value = opened([4]);
    await box.relayed(relayWake("b".repeat(32), Uint8Array.from([1])));
    expect(s.got).toEqual([]);
    await box.relayed(relayWake(MAILBOX, Uint8Array.from([1])));
    expect(s.got.map(f => [f.via, f.envelope[0]])).toEqual([["relayed", 4]]);
  });

  it("reads the frame under the WakeUp's ids, never at its top level", async () => {
    const box = inbox();
    const s = sink(true);
    box.attach(s);
    mockOpened.value = opened([5]);
    // The flat shape the first build read: no server publishes it.
    await box.relayed({ mailbox_id: MAILBOX, blob: toBase64(Uint8Array.from([1])) });
    expect(s.got).toEqual([]);
    // MUTATION: reading `data.mailbox_id` — every relayed frame is `relay_malformed`.
    await box.relayed(relayWake(MAILBOX, Uint8Array.from([1])));
    expect(s.got.map(f => f.envelope[0])).toEqual([5]);
  });

  it("hands held frames over in the order they came, each after the one before", async () => {
    const box = inbox();
    await box.deposited(opened([1], DEPOSIT_KIND.CALL_HANDSHAKE), { depositedMin: 0 });
    await box.deposited(opened([2]), { depositedMin: 0 });
    const order: string[] = [];
    let releaseRing: () => void = () => {};
    const ringJudged = new Promise<void>(r => (releaseRing = r));
    box.attach({
      hasCall: () => true,
      receive: async (f: InboundCallFrame) => {
        order.push(`start:${f.envelope[0]}`);
        // The ring takes a while to judge (its handshake opens a session).
        if (f.envelope[0] === 1) await ringJudged;
        order.push(`end:${f.envelope[0]}`);
      },
    });
    await new Promise(r => setImmediate(r));
    // MUTATION: `void this.hand` per held frame — the cancel is judged before its ring.
    expect(order).toEqual(["start:1"]);
    releaseRing();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"]);
  });

  it("is never handed another kind of deposit", async () => {
    const box = inbox();
    await expect(
      box.deposited(opened([1], DEPOSIT_KIND.RATCHET), { depositedMin: 0 }),
    ).rejects.toThrow(/no call kind/);
  });
});
