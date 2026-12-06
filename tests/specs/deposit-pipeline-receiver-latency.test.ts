/**
 * The receiver's half of a first message's time (a re-linked
 * iPhone's first message to a private group took 12-15 s on the Pixel) — on real SQLite.
 *
 * - A parked opened event (a sender key that named a log rev this device had not read) is
 *   applied on its own lane when the head moves, never behind the retry pass's held reads; a row
 *   both lanes hold is applied once (`stands`).
 * - A page never reads a sender's door itself: a sender whose held keys are not fresh is filed
 *   held (`roster-stale`), and its roster read is started at that hold, after the commit, without
 *   the page waiting (on a cold wake the read waited ~6 s for the retry pass's
 *   turn). Its landing releases the row to be read at once; a pass meanwhile asks no second read.
 * - What a page and a retry pass cost is measured and said.
 */
import { readFileSync } from "fs";
import { join } from "path";

import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { deliveryKeyFromSecrets } from "@/data/crypto/v2/deliveryKey";
import { DEPOSIT_KIND, DEPOSIT_TELL, sealDeposit } from "@/data/crypto/v2/deposit";
import { ENVELOPE_RATCHET } from "@/data/crypto/v2/directEnvelope";
import { toBase64 } from "@/data/crypto/utils/encoding";
import { DepositWaitingRepository } from "@/data/repositories/DepositWaitingRepository";
import { DmEventsSeenRepository } from "@/data/repositories/DmEventsSeenRepository";
import { DepositPipeline, type HeldRead } from "@/infrastructure/delivery/depositPipeline";
import {
  registerDmEvent,
  resetDeliveryRegistry,
  type OpenOutcome,
} from "@/infrastructure/delivery/interfaces";
import { logger } from "@/infrastructure/logger";
import { RpcError } from "@/infrastructure/sync/types";
import { DoorSocketError } from "@/infrastructure/delivery/DoorSocketPool";
import { FakeMailboxServer, type ServedDeposit } from "../helpers/fakeMailboxServer";

const MAILBOX = "0123456789abcdef0123456789abcdef";
const BOB = "22222222-2222-4222-8222-222222222222";
const BOB_DEVICE = "b".repeat(64);
const GROUP = "g-1";
const fill = (n: number, b: number) => new Uint8Array(n).fill(b);
const keys = deliveryKeyFromSecrets(1, fill(32, 0x41), fill(64, 0x42));
const NOW_MIN = Math.floor(Date.now() / 60_000);

const blob = toBase64(
  sealDeposit({
    suite: 1,
    mailboxId: MAILBOX,
    recipient: { x25519Pub: keys.x25519Pub, mlkemPub: keys.mlkemPub, deliveryKeysHash: keys.hash },
    kind: DEPOSIT_KIND.RATCHET,
    senderUserId: BOB,
    senderDeviceId: BOB_DEVICE,
    body: new Uint8Array([ENVELOPE_RATCHET, 7]),
    tell: DEPOSIT_TELL.NOTHING,
  }),
);
const served = (seq: number): ServedDeposit =>
  ({ seq, blob, deposited_min: NOW_MIN, door_kind: "contact" }) as ServedDeposit;

let f: LocalDbFixture;
let server: FakeMailboxServer;
let applied: number[];
let headMoved: boolean;
let info: jest.SpyInstance;
/** What the opener answers per seq; anything else opens as a `message.new`. */
let outcomes: Map<number, OpenOutcome>;
let fresh: boolean;
let doorHeld: boolean;
let refreshes: number;
/** Holds `refreshViaHeldDoor` until released, when set: a read in flight. */
let refreshGate: Promise<void> | null;
/** The held reads: answered by the fake server unless `hang` holds them. */
let hang: (() => Promise<HeldRead>) | null;
let openGate: { wait: Promise<void>; opens: number } | null;

const event = (mailboxSeq: number, depositedMin: number, depositKind: number): OpenOutcome => ({
  kind: "event",
  event: {
    type: "message.new",
    eventId: `e${mailboxSeq}`,
    body: {} as never,
    sender: { userId: BOB, deviceId: BOB_DEVICE },
    depositedMin,
    mailboxSeq,
    depositKind,
  },
});

function pipeline(over: { wake?: () => void; waiting?: DepositWaitingRepository } = {}) {
  return new DepositPipeline({
    db: f.db,
    opener: {
      open: async ({ mailboxSeq, depositedMin, deposit }) =>
        outcomes.get(mailboxSeq) ?? event(mailboxSeq, depositedMin, deposit.kind),
      reverify: async () => {
        throw new Error("nothing was kept opened");
      },
    },
    senderUnknown: () => undefined,
    rosters: {
      isFresh: async () => fresh,
      issuedClosedDoor: async () => false,
      refreshViaHeldDoor: async () => {
        refreshes++;
        if (refreshGate) await refreshGate;
        if (doorHeld) fresh = true;
        return doorHeld;
      },
      holdsReadDoor: async () => doorHeld,
      readReplyDoor: async () => ({ userId: BOB }),
    },
    waiting: over.waiting ?? new DepositWaitingRepository(f.db as never),
    seen: new DmEventsSeenRepository(f.db as never),
    // Reversible, as the real seal is: a parked key is kept sealed and opened again.
    ownSeal: {
      seal: async bytes => `own:${Buffer.from(bytes).toString("base64")}`,
      open: async sealed => {
        if (openGate) {
          openGate.opens++;
          await openGate.wait;
        }
        return new Uint8Array(Buffer.from(sealed.slice(4), "base64"));
      },
    },
    deliveryKeys: async () => ({ current: keys, previous: null }),
    readHeld: async (seqs: readonly number[]) =>
      hang ? hang() : (server.handle("mailbox.pull", { seqs: [...seqs] }) as HeldRead),
    currentMailbox: async () => MAILBOX,
    wake: over.wake,
  });
}

function pageOf(p: DepositPipeline, seqs: number[]) {
  const deposits = seqs.map(served);
  server.deposits.push(...deposits);
  return p.processPage(MAILBOX, deposits as never);
}

const rows = () =>
  f.raw
    .prepare(
      `SELECT mailbox_seq AS seq, form, reason, json_extract(payload, '$.why') AS why,
              woken_ms IS NOT NULL AS woken
         FROM deposits_waiting ORDER BY mailbox_seq`,
    )
    .all() as Array<{
    seq: number;
    form: string;
    reason: string;
    why: string | null;
    woken: number;
  }>;
const logged = (name: string) => info.mock.calls.filter(([e]) => e === name).map(([, x]) => x);

beforeAll(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

beforeEach(async () => {
  f = await makeLocalDb();
  server = new FakeMailboxServer(MAILBOX);
  applied = [];
  headMoved = false;
  outcomes = new Map();
  fresh = true;
  doorHeld = false;
  refreshes = 0;
  refreshGate = null;
  hang = null;
  openGate = null;
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  resetDeliveryRegistry();
  // A key bound to a log rev this device has not read parks until the head moves.
  registerDmEvent("message.new", {
    apply: async e => {
      if (!headMoved) return { park: "group-state-ahead" };
      applied.push(e.mailboxSeq);
    },
  });
});
afterEach(async () => {
  resetDeliveryRegistry();
  jest.restoreAllMocks();
  await f.close();
});

describe("the parked lane", () => {
  it("a parked key applies when the head moves while the retry pass waits on a held read that never answers", async () => {
    const p = pipeline();
    // Seq 10 parks (its key named a rev past the tail); seq 11 waits for a key, held, due now.
    outcomes.set(11, {
      kind: "wait",
      reason: "awaiting-key",
      senderUserId: BOB,
      groupId: GROUP,
    } as OpenOutcome);
    expect(await pageOf(p, [10, 11])).toBe(11);
    expect(rows().map(r => [r.seq, r.reason])).toEqual([
      [10, "group-state-ahead"],
      [11, "group-key-pending"],
    ]);
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0 WHERE mailbox_seq = 11`).run();

    // The retry pass reads seq 11 back, and the read never answers.
    let readAsked!: () => void;
    const reading = new Promise<void>(r => (readAsked = r));
    hang = () => {
      readAsked();
      return new Promise<HeldRead>(() => undefined);
    };
    const pass = p.retryWaiting();
    await reading;
    expect(p.retryPassRunning()).toBe(true);

    // The log's head moves: the parked key is due, and its lane applies it now.
    headMoved = true;
    await new DepositWaitingRepository(f.db as never).makeDueForReason(
      "group-state-ahead",
      Date.now(),
    );
    // MUTATION (the head move told to the retry pass): this waits on the read for ever.
    await p.applyParked();
    expect(applied).toEqual([10]);
    expect(rows().map(r => r.seq)).toEqual([11]);
    expect(logged("mailbox.parked_applied")).toContainEqual(
      expect.objectContaining({ rows: 1, retry_pass_running: true }),
    );
    void pass;
  });

  it("two wakes, and the retry pass beside them, apply the row once", async () => {
    const wakes: string[] = [];
    const p = pipeline({ wake: () => void wakes.push("wake") });
    expect(await pageOf(p, [10])).toBe(10);
    headMoved = true;
    f.raw.prepare(`UPDATE deposits_waiting SET next_try_ms = 0`).run();
    // Both lanes take the row and open its seal before either applies it.
    let release!: () => void;
    openGate = { wait: new Promise<void>(r => (release = r)), opens: 0 };
    const lanes = Promise.all([p.applyParked(), p.applyParked(), p.retryWaiting()]);
    for (let i = 0; i < 50 && openGate.opens < 2; i++) await new Promise(r => setImmediate(r));
    // The second applyParked joined the first (single flight); the retry pass holds it too.
    expect(openGate.opens).toBe(2);
    release();
    await lanes;
    expect(applied).toEqual([10]);
    expect(rows()).toEqual([]);
    // MUTATION (no `stands` before the remove): the second lane applies it again, dropped as a
    //   replay.
    expect(logged("mailbox.event_dropped")).toEqual([]);
  });
});

describe("the wiring", () => {
  const wiring = readFileSync(
    join(__dirname, "..", "..", "src", "infrastructure", "delivery", "wireDelivery.ts"),
    "utf8",
  );
  const handler = (topic: string) =>
    wiring.slice(
      wiring.indexOf(`input.emitter.on(${topic}`),
      wiring.indexOf("});", wiring.indexOf(`input.emitter.on(${topic}`)),
    );

  it("the head move and a message landing apply the parked rows on their lane", () => {
    // MUTATION (the head move told to the retry pass): the key waits behind held reads.
    expect(handler("GROUP_LOG_HEAD_MOVED")).toMatch(/parked > 0 \? applyParked\(\)/);
    // The invitee's held deposit is the retry pass's: only a read reaches it.
    expect(handler("GROUP_LOG_HEAD_MOVED")).toMatch(/held > 0 \? retryWaiting\(\)/);
    expect(handler("GROUP_MESSAGE_LANDED")).toMatch(/n > 0 \? applyParked\(\)/);
    expect(wiring).toMatch(/await pipeline\.applyParked\(\);/);
  });

  it("a push's pull can wait for the passes its pages asked for", () => {
    // Both lanes are tracked, so `passesSettled` sees a pass a page's `wake` started.
    // MUTATION (a lane untracked): the push's run reads `posted` before that pass posts.
    expect(wiring).toMatch(/const retryWaiting = tracked\(/);
    expect(wiring).toMatch(/const applyParked = tracked\(/);
    expect(wiring).toMatch(/wake: \(\) =>\s*void retryWaiting\(\)/);
    const root = readFileSync(
      join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
      "utf8",
    );
    expect(root).toContain("passesSettled: () => delivery.passesSettled(),");
  });
});

describe("a page reads no door", () => {
  it("a sender whose held keys are stale is filed held; its read starts at the hold, and its landing releases the row to be read at once", async () => {
    const wakes: string[] = [];
    const p = pipeline({ wake: () => void wakes.push("wake") });
    fresh = false;
    doorHeld = true;
    let land!: () => void;
    refreshGate = new Promise<void>(r => (land = r));
    // The page settles while the read is still in flight: it never waits for a door.
    // MUTATION (the door read in the page): the page waits on the read and this never resolves.
    expect(await pageOf(p, [20])).toBe(20);
    expect(applied).toEqual([]);
    expect(rows()).toEqual([
      { seq: 20, form: "held", reason: "sender-unknown", why: "roster-stale", woken: 1 },
    ]);
    // The read started at the hold, after the commit.
    // MUTATION (not started at the hold): no read until the retry pass's prejudge reaches it.
    expect(refreshes).toBe(1);
    expect(wakes).toEqual(["wake"]);

    // A pass meanwhile asks no second read, and counts no try against the row: it stays due.
    await p.retryWaiting();
    // MUTATION (prejudge reads again): two reads of one sender at once.
    expect(refreshes).toBe(1);
    expect(rows()).toEqual([
      { seq: 20, form: "held", reason: "sender-unknown", why: "roster-stale", woken: 1 },
    ]);
    expect(logged("mailbox.retry_pass")).toContainEqual(
      expect.objectContaining({ prejudge_in_flight: 1, prejudge_door_reads: 0 }),
    );
    expect(
      f.raw.prepare(`SELECT tries FROM deposits_waiting WHERE mailbox_seq = 20`).get(),
    ).toEqual({ tries: 1 });

    // The read lands: the row is released to the read lane and a pass is asked for at once.
    land();
    await p.senderReadsSettled();
    expect(rows()).toEqual([
      { seq: 20, form: "held", reason: "sender-unknown", why: "sender-known", woken: 1 },
    ]);
    expect(wakes).toEqual(["wake", "wake"]);
    headMoved = true;
    await p.retryWaiting();
    // Read back and opened with no further wait, and no second roster read.
    expect(refreshes).toBe(1);
    expect(server.heldReads).toEqual([[20]]);
    expect(applied).toEqual([20]);
    expect(rows()).toEqual([]);
  });

  it("two stale deposits of one sender share the read the first one's hold started", async () => {
    const p = pipeline();
    fresh = false;
    doorHeld = true;
    let land!: () => void;
    refreshGate = new Promise<void>(r => (land = r));
    expect(await pageOf(p, [22, 23])).toBe(23);
    // MUTATION (no single flight at the hold): a read per held deposit.
    expect(refreshes).toBe(1);
    land();
    await p.senderReadsSettled();
    expect(rows().map(r => [r.seq, r.why])).toEqual([
      [22, "sender-known"],
      [23, "sender-known"],
    ]);
  });

  it("a hold's read that does not answer files the sender's waits by that name", async () => {
    const p = pipeline();
    fresh = false;
    doorHeld = true;
    let fail!: (e: Error) => void;
    refreshGate = new Promise<void>((_r, reject) => (fail = reject));
    expect(await pageOf(p, [24])).toBe(24);
    fail(
      new RpcError({ code: "RATE_LIMITED", message: "the door is out of reads", retryable: true }),
    );
    await p.senderReadsSettled();
    expect(rows().map(r => [r.seq, r.why, r.woken])).toEqual([[24, "roster-rate-limited", 0]]);
  });

  it("a hold's failed read leaves a row of the sender that is not due untouched", async () => {
    const p = pipeline();
    fresh = false;
    // A deposit filed before any door: `no-roster`, in its backoff, not woken.
    doorHeld = false;
    expect(await pageOf(p, [60])).toBe(60);
    const before = f.raw
      .prepare(`SELECT tries, next_try_ms, payload FROM deposits_waiting WHERE mailbox_seq = 60`)
      .get();
    // A door now: the next deposit is held stale, and its read fails.
    doorHeld = true;
    let fail!: (e: Error) => void;
    refreshGate = new Promise<void>((_r, reject) => (fail = reject));
    expect(await pageOf(p, [61])).toBe(61);
    fail(new RpcError({ code: "RATE_LIMITED", message: "out of reads", retryable: true }));
    await p.senderReadsSettled();
    // MUTATION (`prejudgedOf` without the lane's due predicate): seq 60 spends a try.
    expect(
      f.raw
        .prepare(`SELECT tries, next_try_ms, payload FROM deposits_waiting WHERE mailbox_seq = 60`)
        .get(),
    ).toEqual(before);
    expect(rows().map(r => [r.seq, r.why])).toEqual([
      [60, "no-roster"],
      [61, "roster-rate-limited"],
    ]);
  });

  it("a pass running while a landed read settles its rows does not judge them a second time", async () => {
    let settle!: () => void;
    const gate = new Promise<void>(r => (settle = r));
    let reached!: () => void;
    const atSettle = new Promise<void>(r => (reached = r));
    const waiting = new DepositWaitingRepository(f.db as never);
    const prejudgedOf = waiting.prejudgedOf.bind(waiting);
    waiting.prejudgedOf = async (...args) => {
      reached();
      await gate;
      return prejudgedOf(...args);
    };
    const p = pipeline({ waiting });
    fresh = false;
    doorHeld = true;
    expect(await pageOf(p, [62])).toBe(62);
    await atSettle;
    // The read landed (the sender is fresh now) and its settle is held: a pass runs meanwhile.
    await p.retryWaiting();
    // MUTATION (the sender released before its rows are settled): the pass judges seq 62 too.
    expect(logged("mailbox.retry_pass").at(-1)).toMatchObject({ prejudge_in_flight: 1 });
    expect(rows().map(r => [r.seq, r.why])).toEqual([[62, "roster-stale"]]);
    settle();
    await p.senderReadsSettled();
    expect(rows().map(r => [r.seq, r.why])).toEqual([[62, "sender-known"]]);
    expect(refreshes).toBe(1);
  });

  it("a read that lands after the stack began stopping touches no row and wakes nothing", async () => {
    const wakes: string[] = [];
    const p = pipeline({ wake: () => void wakes.push("wake") });
    fresh = false;
    doorHeld = true;
    let fail!: (e: Error) => void;
    refreshGate = new Promise<void>((_r, reject) => (fail = reject));
    expect(await pageOf(p, [63, 64])).toBe(64);
    const before = rows();
    expect(wakes).toEqual(["wake", "wake"]);
    p.stop();
    fail(
      new DoorSocketError("unopened", "door.keys: the socket closed", {
        attempts: 1,
        retryAtMs: 0,
      }),
    );
    await p.senderReadsSettled();
    // MUTATION (settled at the stop): both rows spend an `unreadable` try, and a pass is asked of
    //   the stopped stack.
    expect(rows()).toEqual(before);
    expect(wakes).toEqual(["wake", "wake"]);
    expect(logged("mailbox.sender_read_abandoned_at_stop")).toEqual([{}]);
  });

  it("a stale sender with no door to read is judged in the page as before: unknown", async () => {
    const p = pipeline();
    fresh = false;
    doorHeld = false;
    expect(await pageOf(p, [21])).toBe(21);
    expect(refreshes).toBe(0);
    expect(rows()).toEqual([
      { seq: 21, form: "held", reason: "sender-unknown", why: "no-roster", woken: 0 },
    ]);
  });
});

describe("a held deposit read back says what it became", () => {
  it("a wait filed again for a session is said by name, and the pass counts it as waiting", async () => {
    const p = pipeline();
    fresh = false;
    doorHeld = true;
    // An own sibling's ratchet receipt this device holds no session for.
    outcomes.set(40, {
      kind: "wait",
      reason: "awaiting-session",
      senderUserId: BOB,
      detail: "none of 1 sessions recognised it",
    } as OpenOutcome);
    expect(await pageOf(p, [40])).toBe(40);
    await p.retryWaiting();
    expect(server.heldReads).toEqual([[40]]);
    expect(rows()).toEqual([
      { seq: 40, form: "held", reason: "sender-unknown", why: "awaiting-session", woken: 0 },
    ]);
    // MUTATION (said only at the first filing): nothing names the wait the read filed again.
    expect(logged("mailbox.held_retried")).toEqual([
      {
        seq: 40,
        outcome: "waits-again",
        tries: 2,
        why: "awaiting-session",
        detail: "none of 1 sessions recognised it",
      },
    ]);
    // MUTATION (not counted): the pass says `opened: 0` and nothing of the read deposit.
    expect(logged("mailbox.retry_pass")).toContainEqual(
      expect.objectContaining({ opened: 0, held_reads: 1, held_settled: 0, held_waits: 1 }),
    );
  });

  it("an applied one and a refused one are said by their ends, and counted as settled", async () => {
    const p = pipeline();
    fresh = false;
    doorHeld = true;
    headMoved = true;
    outcomes.set(42, { kind: "refused", reason: "open:bad-envelope" } as OpenOutcome);
    // The sender's read lands after the page: both deposits are held, and read back together.
    let land!: () => void;
    refreshGate = new Promise<void>(r => (land = r));
    expect(await pageOf(p, [41, 42])).toBe(42);
    land();
    await p.senderReadsSettled();
    await p.retryWaiting();
    expect(applied).toEqual([41]);
    expect(logged("mailbox.held_retried")).toEqual([
      { seq: 41, outcome: "applied", tries: 2 },
      { seq: 42, outcome: "dropped", tries: 2, why: "open:bad-envelope" },
    ]);
    expect(logged("mailbox.retry_pass")).toContainEqual(
      expect.objectContaining({ held_reads: 1, held_settled: 2, held_waits: 0 }),
    );
  });
});

describe("a retry pass says each phase's time; a phase that did not run is null", () => {
  it("no mailbox registered: the held phases are null, never 0; the session sweep runs once", async () => {
    const base = (
      pipeline() as unknown as { deps: ConstructorParameters<typeof DepositPipeline>[0] }
    ).deps;
    const p = new DepositPipeline({ ...base, currentMailbox: async () => null });
    await p.retryWaiting();
    await p.retryWaiting();
    const passes = logged("mailbox.retry_pass");
    expect(passes).toHaveLength(2);
    const nulls = {
      pinned_ms: null,
      prejudge_ms: null,
      prejudge_door_reads: null,
      prejudge_door_ms: null,
      prejudge_in_flight: null,
      held_open_ms: null,
    };
    // MUTATION (a phase that did not run reported 0): an absent measure reads as a fast phase.
    expect(passes[0]).toMatchObject({
      expire_ms: expect.any(Number),
      session_wake_ms: expect.any(Number),
      opened_ms: expect.any(Number),
      ...nulls,
    });
    // The session sweep is the process's first pass alone.
    expect(passes[1]).toMatchObject({ session_wake_ms: null, ...nulls });
  });

  it("the prejudge lane's door reads are counted and timed", async () => {
    const p = pipeline();
    fresh = false;
    doorHeld = true;
    let land!: () => void;
    refreshGate = new Promise<void>(r => (land = r));
    expect(await pageOf(p, [50])).toBe(50);
    land();
    // The row back in the prejudge lane, as if the hold's read had died with its process: the
    // pass makes the read itself.
    await p.senderReadsSettled();
    f.raw
      .prepare(`UPDATE deposits_waiting SET payload = json_set(payload, '$.why', 'roster-stale')`)
      .run();
    fresh = false;
    await p.retryWaiting();
    expect(logged("mailbox.retry_pass").at(-1)).toMatchObject({
      prejudge_ms: expect.any(Number),
      prejudge_door_reads: 1,
      prejudge_door_ms: expect.any(Number),
      prejudge_in_flight: 0,
      held_open_ms: expect.any(Number),
    });
  });
});

describe("a page's cost", () => {
  it("every step is measured; a page not yet read has no measure", async () => {
    const p = pipeline();
    expect(p.lastPageMeasure()).toBeNull();
    headMoved = true;
    expect(await pageOf(p, [30])).toBe(30);
    expect(p.lastPageMeasure()).toEqual({
      keys_ms: expect.any(Number),
      open_ms: expect.any(Number),
      proof_ms: expect.any(Number),
      sender_ms: expect.any(Number),
      tx_wait_ms: expect.any(Number),
      tx_ms: expect.any(Number),
      retry_pass_running: false,
    });
  });

  it("the transaction's wait and its time are told apart", async () => {
    let t = 0;
    const clock = () => t;
    const p = new DepositPipeline({
      ...((pipeline() as unknown as { deps: ConstructorParameters<typeof DepositPipeline>[0] })
        .deps as ConstructorParameters<typeof DepositPipeline>[0]),
      measureNow: clock,
      db: {
        runInTransaction: async fn => {
          t += 7; // the wait for the write connection's turn
          return f.db.runInTransaction(async tx => {
            const out = await fn(tx);
            t += 3; // the transaction's own time
            return out;
          });
        },
      },
    });
    headMoved = true;
    expect(await pageOf(p, [31])).toBe(31);
    expect(p.lastPageMeasure()).toMatchObject({ tx_wait_ms: 7, tx_ms: 3 });
  });
});
