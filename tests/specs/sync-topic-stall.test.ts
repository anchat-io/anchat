/**
 * A topic's sync is never held for ever by one step.
 *
 * On a phone (Pixel, after a Metro hot reload): the feed stayed at 310
 * while the wires said 311-316, "ahead: true" on every wake, nothing applied,
 * until the app was restarted. `syncTopic` holds `syncInFlight` for the topic;
 * every later wake folds into `syncRerun` behind it; one step that never settles
 * holds all of it.
 *
 * Two halves:
 *   1. THE WHOLE STACK: the real SyncEngine over a real LocalDb whose native
 *      calls can be made to never answer, with fake timers. The step that never
 *      answers is the COMMIT of the page's apply; the lane names it, the sync
 *      fails by name, the topic is released, and the next wake syncs.
 *   2. THE ENGINE'S OWN STEP: the `sync.deltas` request that never settles
 *      (a client that lost its timer) is let go at the request's own deadline.
 *
 * MUTATIONS (each makes the named cases fail):
 *   - `SYNC_DELTAS_STALL_MS` guard removed (no `boundedStep`)   → part 2
 *   - the catch that logs `sync.topic_released_after_stall` removed → "said"
 *   - `getLastSeq` moved back outside the try                    → "a failed first read"
 *   - the lane's watchdog removed (see local-db-stall.test.ts)   → part 1
 */
import {
  SyncEngine,
  SYNC_DELTAS_STALL_MS,
  SyncStepStalledError,
} from "@/infrastructure/sync/SyncEngine";
import { SyncStateRepository } from "@/data/repositories/SyncStateRepository";
import { LANE_TURN_BOUND_MS, LocalDbStalledError } from "@/infrastructure/db/stall";
import { RPC_QUEUE_WAIT_MS, RPC_ROUND_TRIP_MS } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { makeStallableDb, type StallableDb } from "../helpers/stallableDb";
import { makeDb, makeEmitter, makeRpc, makeSyncState } from "../helpers/sync";

const TOPIC = "user/u1/feed";

async function settle(rounds = 60): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

async function pass(ms: number): Promise<void> {
  await jest.advanceTimersByTimeAsync(ms);
  await settle();
}

/** The log calls made under one message, as their fields. */
function logged(spy: jest.SpyInstance, msg: string): Array<Record<string, unknown>> {
  return spy.mock.calls.filter(c => c[0] === msg).map(c => c[c.length - 1]);
}

function wake(rpc: ReturnType<typeof makeRpc>, seq: number) {
  rpc.deliver(TOPIC, {
    kind: "event",
    topic: TOPIC,
    seq,
    type: "probe.added",
    data: { ids: { id: `e${seq}` } },
    server_timestamp: seq,
  } as never);
}

function eventsAfter(since: number, upTo: number) {
  const events = [];
  for (let seq = since + 1; seq <= upTo; seq++) {
    events.push({
      event_id: `ev${seq}`,
      topic: TOPIC,
      seq,
      type: "probe.added",
      data: { id: `e${seq}` },
      server_timestamp: seq,
    });
  }
  return { events, latest_seq: upTo, has_more: false };
}

let errorLog: jest.SpyInstance;
let warnLog: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
  errorLog = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  warnLog = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
  jest.spyOn(console, "log").mockImplementation(() => undefined);
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. The whole stack
// ---------------------------------------------------------------------------

describe("a native call that never answers, under a real SyncEngine and a real LocalDb", () => {
  let f: StallableDb;
  let engine: SyncEngine;
  let rpc: ReturnType<typeof makeRpc>;
  let syncState: SyncStateRepository;
  let serverTip = 0;

  beforeEach(async () => {
    // With the read connection an account-scoped instance has on a device: reads
    // do not take the write connection's turn, and see only what it committed.
    f = await makeStallableDb({ separateReadConnection: true });
    syncState = new SyncStateRepository(f.db as never);
    // The server's log: what is there to read after `since`.
    rpc = makeRpc(async (_topic, since) => eventsAfter(since, serverTip));
    serverTip = 0;
    engine = new SyncEngine({
      rpc,
      db: f.db,
      syncState,
      emitter: f.emitter,
      deviceId: async () => "device-1",
      onCaughtUp: async () => undefined,
      catchUp: async () => undefined,
    } as never);
    engine.registerHandler("probe.added", async (data, tx) => {
      await tx.execute(`INSERT INTO lane_probe (id) VALUES (?)`, [String(data.id)]);
    });
    await engine.start();
    engine.subscribeTopic(TOPIC);
  });

  afterEach(async () => {
    f.stuck.match = null;
    await engine.stop();
    await f.dispose();
  });

  const deltasAsked = () => rpc.invoked.filter(i => i.op === "sync.deltas").length;

  it("fails the sync by name, releases the topic, and the next wake syncs", async () => {
    // Event 1 lands; the COMMIT of its apply is the step that never answers.
    serverTip = 1;
    f.stuck.match = /^COMMIT/;
    wake(rpc, 1);
    await settle();
    expect(deltasAsked()).toBe(1);
    expect(f.stuck.held).toEqual(["COMMIT"]);

    // Two more events are published while it is held: both wakes fold into the
    // sync that is in flight, and neither asks the server anything.
    serverTip = 3;
    wake(rpc, 2);
    wake(rpc, 3);
    await settle();
    expect(deltasAsked()).toBe(1);

    await pass(LANE_TURN_BOUND_MS);

    // MUTATION (no watchdog): nothing is logged, and the next wake below folds
    // into a sync that never ends — the feed stuck at 0 while the wires say 3.
    expect(logged(errorLog, "db.lane_stalled")).toHaveLength(1);
    expect(logged(errorLog, "sync.wire_failed")).toEqual([{ topic: TOPIC, seq: 1 }]);
    // MUTATION (catch removed): the release is not said.
    expect(logged(warnLog, "sync.topic_released_after_stall")).toEqual([
      {
        topic: TOPIC,
        code: "db.lane_stalled",
        step: "holder:transaction",
        folded_wakes_dropped: true,
        applied_before_stall: 1,
      },
    ]);
    // The page's transaction never committed, and the read connection says so.
    expect(await syncState.getLastSeq(TOPIC)).toBe(0);

    // The next wake re-runs the sync from the cursor and reads the whole log.
    f.stuck.match = null;
    serverTip = 4;
    wake(rpc, 4);
    await settle();

    expect(deltasAsked()).toBe(2);
    expect(await syncState.getLastSeq(TOPIC)).toBe(4);
    expect(f.rows()).toEqual(["e1", "e2", "e3", "e4"]);
    expect(f.inTransaction()).toBe(false);
  });

  it("a stalled read of the topic's cursor releases the topic too", async () => {
    const reads = f.read!;
    reads.stuck.match = /local_sync_state/;

    serverTip = 1;
    // Straight into the sync: the wire handler's own cursor read would stall first.
    const sync = engine.syncTopic(TOPIC);
    const outcome = sync.then(
      () => "ok" as const,
      (e: unknown) => e,
    );
    await settle();
    await pass(LANE_TURN_BOUND_MS);

    const err = await outcome;
    expect(err).toBeInstanceOf(LocalDbStalledError);
    expect((err as LocalDbStalledError).code).toBe("db.read_stalled");
    expect(logged(warnLog, "sync.topic_released_after_stall")).toEqual([
      expect.objectContaining({ topic: TOPIC, code: "db.read_stalled", step: "read:get" }),
    ]);

    reads.stuck.match = null;
    const next = await engine.syncTopic(TOPIC);
    expect(next.applied).toBe(1);
    expect(f.rows()).toEqual(["e1"]);
  });
});

// ---------------------------------------------------------------------------
// 2. The engine's own step: the request
// ---------------------------------------------------------------------------

describe("a sync.deltas request that never settles", () => {
  function build(deltas: (topic: string, since: number) => Promise<unknown>) {
    const syncState = makeSyncState();
    const { emitter } = makeEmitter();
    const db = makeDb(emitter);
    const rpc = makeRpc(deltas);
    const engine = new SyncEngine({
      rpc,
      db,
      syncState,
      emitter,
      deviceId: async () => "device-1",
      onCaughtUp: async () => undefined,
      catchUp: async () => undefined,
    } as never);
    return { engine, syncState, rpc };
  }

  it("is bounded by the request's own deadline: what the client itself lets it live", () => {
    // Queue wait for a socket, then the round trip: the longest the client keeps
    // a request before it rejects it. The step has no deadline of its own.
    expect(SYNC_DELTAS_STALL_MS).toBe(RPC_QUEUE_WAIT_MS + RPC_ROUND_TRIP_MS);
  });

  it("releases the topic at that deadline, said by name, and the next wake syncs", async () => {
    let calls = 0;
    const { engine, syncState, rpc } = build(async (_topic, since) => {
      calls++;
      if (calls === 1) return new Promise(() => undefined); // never answers
      return eventsAfter(since, 2);
    });
    engine.registerHandler("probe.added", async () => undefined);
    await engine.start();
    engine.subscribeTopic(TOPIC);

    wake(rpc, 1);
    await settle();
    wake(rpc, 2); // folds into the one in flight
    await settle();
    expect(calls).toBe(1);

    await pass(SYNC_DELTAS_STALL_MS - 1);
    expect(logged(errorLog, "sync.step_stalled")).toEqual([]);
    await pass(1);

    // MUTATION (no boundedStep): nothing is said, and the wake below folds again.
    expect(logged(errorLog, "sync.step_stalled")).toEqual([
      { topic: TOPIC, step: "sync.deltas", bound_ms: SYNC_DELTAS_STALL_MS },
    ]);
    expect(errorLog.mock.calls.find(c => c[0] === "sync.step_stalled")![1]).toBeInstanceOf(
      SyncStepStalledError,
    );
    expect(logged(warnLog, "sync.topic_released_after_stall")).toEqual([
      {
        topic: TOPIC,
        code: "sync.step_stalled",
        step: "sync.deltas",
        folded_wakes_dropped: true,
        applied_before_stall: 0,
      },
    ]);

    wake(rpc, 3);
    await settle();
    expect(calls).toBe(2);
    expect(await syncState.getLastSeq(TOPIC)).toBe(2);
    await engine.stop();
  });

  it("asks with the deadline it is bounded by", async () => {
    const { engine, rpc } = build(async () => ({ events: [], latest_seq: 0, has_more: false }));
    const seen: unknown[] = [];
    const invoke = rpc.invoke;
    rpc.invoke = (async (op: string, payload: Record<string, unknown>, opts?: unknown) => {
      seen.push(opts);
      return invoke(op, payload);
    }) as never;
    await engine.syncTopic(TOPIC);
    expect(seen).toEqual([{ timeoutMs: RPC_ROUND_TRIP_MS }]);
  });

  it("a request that answers late is said, and changes nothing", async () => {
    let answer!: (v: unknown) => void;
    const { engine, syncState } = build(
      () =>
        new Promise(resolve => {
          answer = resolve;
        }),
    );
    const sync = engine.syncTopic(TOPIC).then(
      () => "ok",
      (e: unknown) => e,
    );
    await settle();
    await pass(SYNC_DELTAS_STALL_MS);
    expect(await sync).toBeInstanceOf(SyncStepStalledError);

    answer(eventsAfter(0, 5));
    await settle();

    expect(logged(warnLog, "sync.step_settled_after_stall")).toEqual([
      expect.objectContaining({ topic: TOPIC, step: "sync.deltas", outcome: "settled" }),
    ]);
    // The abandoned answer was not applied.
    expect(await syncState.getLastSeq(TOPIC)).toBe(0);
  });
});

describe("a failure before the first page", () => {
  it("does not keep the topic in flight for the life of the engine", async () => {
    // `getLastSeq` is the first step after the topic is taken. It used to sit
    // outside the try, so one failure there left `syncInFlight` set for good.
    const syncState = makeSyncState();
    const real = syncState.getLastSeq;
    let calls = 0;
    syncState.getLastSeq = async (topic: string) => {
      calls++;
      if (calls === 1) throw new Error("the cursor read failed");
      return real(topic);
    };
    const { emitter } = makeEmitter();
    const rpc = makeRpc(async (_t, since) => eventsAfter(since, 1));
    const engine = new SyncEngine({
      rpc,
      db: makeDb(emitter),
      syncState,
      emitter,
      deviceId: async () => "device-1",
      onCaughtUp: async () => undefined,
      catchUp: async () => undefined,
    } as never);
    engine.registerHandler("probe.added", async () => undefined);

    await expect(engine.syncTopic(TOPIC)).rejects.toThrow("the cursor read failed");

    // MUTATION (getLastSeq outside the try): the second call folds into a sync
    // that is not running, and applies nothing.
    expect((await engine.syncTopic(TOPIC)).applied).toBe(1);
  });
});
