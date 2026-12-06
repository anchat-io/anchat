/**
 * One-time prekey replenishment is decided on the SERVER's count.
 *
 * The server spends a key at the fetch, not at the handshake, so a fetch that no
 * first message follows empties the server's pool while the device still holds
 * every private half it drew. Counting those halves said "full" for as long as
 * the phone lived. These specs hold the end state: the server's count decides,
 * an absent count is `null` and never full (nor zero), what is queued but not yet
 * acknowledged is added to it, and the log names the local and the server count
 * apart.
 */
import {
  replenishOneTimePrekeys,
  resetReplenishChains,
  readServerPoolCounts,
} from "@/core/use-cases/deviceIdentity/replenishOneTimePrekeys";
import {
  DevicePrekeySecretRepository,
  ONE_TIME_PREKEY_CONSUMED,
} from "@/data/repositories/DevicePrekeySecretRepository";
import { needsReplenish } from "@/data/crypto/v2/prekeyGeneration";
import { SignedPrekeyMarkRepository } from "@/data/repositories/SignedPrekeyMarkRepository";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { JUDGEMENT } from "../helpers/signedPrekeys";
import { makeTestDb } from "../helpers/sqlite";
import { storedKeysOf, testAccount, testDevice } from "../helpers/rosterChain";

beforeAll(() => runRngHealthCheck());
beforeEach(() => resetReplenishChains());
afterEach(() => jest.restoreAllMocks());

const alice = testAccount("11111111-1111-4111-8111-111111111111", 0x61);
const self = testDevice(alice, "ios-SELF", 0xb1);
const WRAP = new Uint8Array(32).fill(0x2c);
const DAY = "2026-10-31T00:00:00.000Z";

type Answer = unknown | (() => never);

async function world(initial: Answer = { device_id: self.deviceId, msg: 100, call: 30 }) {
  const db = makeTestDb();
  const prekeySecrets = new DevicePrekeySecretRepository(db, JUDGEMENT);
  const outbox = new OutboxRepository(db, alice.userId);
  await prekeySecrets.insertMany([storedKeysOf(alice, self, WRAP).identity], db.tx() as never);
  const state = { answer: initial, asked: [] as Array<Record<string, unknown>> };
  const rpc = {
    invoke: async (op: string, payload: Record<string, unknown> = {}) => {
      if (op !== "prekeys.count") throw new Error(`unexpected op ${op}`);
      state.asked.push(payload);
      if (typeof state.answer === "function") return (state.answer as () => never)();
      return state.answer;
    },
  };
  const deps = {
    db: { runInTransaction: <T>(fn: (tx: never) => Promise<T>) => fn(db.tx() as never) },
    prekeySecrets,
    signedPrekeyMarks: new SignedPrekeyMarkRepository(db),
    outbox,
    wrapKey: WRAP,
    rpc,
  };
  const run = () =>
    replenishOneTimePrekeys(
      { userId: alice.userId, deviceId: self.deviceId, createdAt: DAY },
      deps as never,
    );
  const serverSays = (msg: number, call: number) => {
    state.answer = { device_id: self.deviceId, msg, call };
  };
  /** The server took everything queued: the rows are acknowledged. */
  const acknowledgeAll = () => db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
  const queued = (pool: "msg" | "call") =>
    (
      db.raw.prepare(`SELECT payload FROM outbox WHERE op = 'prekeys.publish'`).all() as Array<{
        payload: string;
      }>
    )
      .flatMap(r => (JSON.parse(r.payload).one_time_prekeys ?? []) as Array<{ pool: string }>)
      .filter(o => o.pool === pool).length;
  return { db, deps, state, run, serverSays, acknowledgeAll, queued, prekeySecrets };
}

describe("the server's count decides", () => {
  // Pools are symmetric in the code; the call pool is drawn here because a
  // batch of 30 keys costs a third of a batch of 100 (ML-KEM keygen is slow).
  it("publishes when this phone holds every secret and the server's pool is drained", async () => {
    const w = await world({ device_id: self.deviceId, msg: 100, call: 0 });
    await w.run(); // a new device's call pool: 30 drawn and published
    expect(await w.prekeySecrets.countOneTimePrekeys(self.deviceId, "call")).toBe(30);
    w.acknowledgeAll();
    const before = w.queued("call");

    // Peers fetched 28 of the call keys, no first message followed: this phone
    // still counts 30 local secrets.
    w.serverSays(100, 2);
    const result = await w.run();

    // MUTATION: deciding on countOneTimePrekeys (the local figure) draws nothing here.
    expect(result.server).toBe("counted");
    expect(result.pools.find(p => p.pool === "call")).toMatchObject({
      server: 2,
      local: 30,
      batches: [28],
    });
    expect(result.pools.find(p => p.pool === "msg")?.batches).toEqual([]);
    expect(w.queued("call")).toBe(before + 28);
    w.db.close();
  });

  it("draws nothing when the server's pool is full, whatever this phone holds", async () => {
    const w = await world({ device_id: self.deviceId, msg: 100, call: 30 });
    const result = await w.run();

    // Zero local secrets, a full server pool: nothing to do. MUTATION: the old
    // local count would draw 100 and 30 here.
    expect(result.pools.map(p => p.batches)).toEqual([[], []]);
    expect(w.queued("msg") + w.queued("call")).toBe(0);
    expect(result.pools.map(p => p.local)).toEqual([0, 0]);
    w.db.close();
  });

  it("tops up one pool without touching the other", async () => {
    const w = await world({ device_id: self.deviceId, msg: 100, call: 3 });
    const result = await w.run();
    expect(result.pools.find(p => p.pool === "msg")?.batches).toEqual([]);
    expect(result.pools.find(p => p.pool === "call")?.batches).toEqual([27]);
    w.db.close();
  });

  it("draws at one below the low-water mark and not at it", async () => {
    // The msg pool's mark is 20 and the call pool's 10.
    expect([needsReplenish("msg", 20), needsReplenish("msg", 19)]).toEqual([false, true]);

    const at = await world({ device_id: self.deviceId, msg: 100, call: 10 });
    expect((await at.run()).pools.flatMap(p => p.batches)).toEqual([]);
    at.db.close();

    const below = await world({ device_id: self.deviceId, msg: 100, call: 9 });
    expect((await below.run()).pools.find(p => p.pool === "call")?.batches).toEqual([21]);
    below.db.close();
  });

  it("asks the server about its own device, and only that", async () => {
    const w = await world();
    await w.run();
    expect(w.state.asked).toEqual([{ device_id: self.deviceId }]);
    w.db.close();
  });
});

describe("what is queued but not acknowledged is on its way, not missing", () => {
  it("counts it with the server's figure until it is acknowledged or refused for good", async () => {
    const w = await world({ device_id: self.deviceId, msg: 100, call: 0 }); // drained call pool
    await w.run();
    const queuedBefore = w.queued("call");
    expect(queuedBefore).toBe(30);

    // A connect right after the boot pass: the server has seen none of it yet.
    // MUTATION: ignoring the queue draws a second full batch.
    w.serverSays(100, 0);
    const second = await w.run();
    expect(second.pools.map(p => p.inFlight)).toEqual([0, 30]);
    expect(second.pools.flatMap(p => p.batches)).toEqual([]);
    expect(w.queued("call")).toBe(queuedBefore);

    // Parked for want of attempts: sent again at the next boot, so still on its way.
    w.db.raw.prepare(`UPDATE outbox SET status = 'FAILED', terminal = 0`).run();
    expect((await w.run()).pools.map(p => p.inFlight)).toEqual([0, 30]);

    // Acknowledged: the server's own figure holds it from here.
    w.db.raw.prepare(`UPDATE outbox SET status = 'SYNCED'`).run();
    w.serverSays(100, 30);
    const acked = await w.run();
    expect(acked.pools.map(p => p.inFlight)).toEqual([0, 0]);
    expect(acked.pools.flatMap(p => p.batches)).toEqual([]);

    // Refused for good: it is not coming, so it is not counted.
    w.db.raw.prepare(`UPDATE outbox SET status = 'FAILED', terminal = 1`).run();
    w.serverSays(100, 25);
    const refused = await w.run();
    expect(refused.pools.map(p => p.inFlight)).toEqual([0, 0]);
    w.db.close();
  });
});

describe("an absent count is not a full pool", () => {
  const unknown = async (answer: Answer) => {
    const w = await world(answer);
    const result = await w.run();
    // Nothing drawn and nothing queued, with every local secret absent: the old
    // rule read this as an empty pool and drew; "full" would draw nothing too, so
    // the null itself is asserted, apart from the outcome.
    expect(result.server).toBe("unknown");
    expect(result.detail).toEqual(expect.any(String));
    expect(result.pools.map(p => p.server)).toEqual([null, null]);
    expect(result.pools.flatMap(p => p.batches)).toEqual([]);
    expect(w.queued("msg") + w.queued("call")).toBe(0);
    w.db.close();
  };

  it("when the server cannot be asked", async () => {
    await unknown(() => {
      throw new RpcError({ code: "NOT_CONNECTED", message: "offline", retryable: true });
    });
  });

  it("when the answer names another device", () =>
    unknown({ device_id: "someone-else", msg: 0, call: 0 }));
  it("when a pool is missing from the answer", () =>
    unknown({ device_id: self.deviceId, msg: 50 }));
  it("when a pool is not a whole number", () =>
    unknown({ device_id: self.deviceId, msg: "50", call: 3 }));
  it("when a pool is negative", () => unknown({ device_id: self.deviceId, msg: -1, call: 3 }));
  it("when a pool is fractional", () => unknown({ device_id: self.deviceId, msg: 1.5, call: 3 }));
  it("when there is no body", () => unknown(null));

  it("is told apart from a drained pool, which is a real zero and draws", async () => {
    const w = await world({ device_id: self.deviceId, msg: 100, call: 0 });
    const result = await w.run();
    expect(result.server).toBe("counted");
    expect(result.pools.map(p => p.server)).toEqual([100, 0]);
    expect(result.pools.find(p => p.pool === "call")?.batches).toEqual([30]);
    w.db.close();
  });

  it("readServerPoolCounts reports the figures it was given", async () => {
    const rpc = { invoke: async () => ({ device_id: "d", msg: 7, call: 0 }) };
    expect(await readServerPoolCounts(rpc as never, "d")).toEqual({
      kind: "counted",
      msg: 7,
      call: 0,
    });
  });
});

describe("the log names the two counts apart", () => {
  it("says server, local and queued per pool in one line", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const w = await world({ device_id: self.deviceId, msg: 100, call: 30 });
    await w.run();

    const lines = info.mock.calls.filter(c => c[0] === "opk.replenish_checked").map(c => c[1]);
    expect(lines).toEqual([
      expect.objectContaining({ pool: "msg", server: 100, local: 0, inFlight: 0, drew: 0 }),
      expect.objectContaining({ pool: "call", server: 30, local: 0, inFlight: 0, drew: 0 }),
    ]);
    w.db.close();
  });

  it("logs server null, not 0, when it could not ask, and says why", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const warn = jest.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    const w = await world(() => {
      throw new RpcError({ code: "TIMEOUT", message: "boom" });
    });
    await w.run();

    const lines = info.mock.calls.filter(c => c[0] === "opk.replenish_checked").map(c => c[1]);
    expect(lines.map(l => (l as { server: unknown }).server)).toEqual([null, null]);
    expect(warn.mock.calls.map(c => c[0])).toContain("opk.server_count_unknown");
    w.db.close();
  });

  it("a count never asked for (offline) is a state at info; a plain failure an error with its error object", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const warn = jest.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
    const error = jest.spyOn(logger, "error").mockImplementation((() => undefined) as never);
    const never = new RequestNeverSentError("not sent — no connection", true, "offline");
    const offline = await world(() => {
      throw never;
    });
    await offline.run();
    expect(info.mock.calls).toContainEqual([
      "step.not_sent",
      expect.objectContaining({ step: "opk.server_count_unknown", why: "offline" }),
    ]);
    expect(warn.mock.calls.map(c => c[0])).not.toContain("opk.server_count_unknown");
    offline.db.close();

    const boom = new Error("boom");
    const failing = await world(() => {
      throw boom;
    });
    await failing.run();
    // The error object itself, never its message flattened into a string.
    expect(error.mock.calls).toContainEqual([
      "opk.server_count_unknown",
      boom,
      expect.objectContaining({ deviceId: self.deviceId }),
    ]);
    failing.db.close();
  });
});

describe("one pass at a time per device", () => {
  it("answers a call made during a pass with a pass that reads what the first queued", async () => {
    // The server's figure does not move in this test, so only the queue can tell
    // the second pass the first one's batch exists.
    // MUTATION: unserialised, both read an empty queue and both draw 25.
    const low = await world({ device_id: self.deviceId, msg: 100, call: 5 });
    const [first, second] = await Promise.all([low.run(), low.run()]);
    expect(first.pools.find(p => p.pool === "call")?.batches).toEqual([25]);
    expect(second.pools.find(p => p.pool === "call")?.batches).toEqual([]);
    expect(low.queued("call")).toBe(25);
    low.db.close();
  });

  it("goes on after a pass that threw", async () => {
    const w = await world();
    w.deps.outbox.unsettledOneTimePrekeys = async () => {
      throw new Error("first pass fails");
    };
    await expect(w.run()).rejects.toThrow("first pass fails");
    delete (w.deps.outbox as { unsettledOneTimePrekeys?: unknown }).unsettledOneTimePrekeys;
    expect((await w.run()).server).toBe("counted");
    w.db.close();
  });
});

describe("a handshake that destroys a private half announces it", () => {
  it("emits after the commit, once per key that went, and not for one already spent", async () => {
    const w = await world({ device_id: self.deviceId, msg: 100, call: 0 });
    await w.run();
    const keyId = (
      w.db.raw
        .prepare(`SELECT key_id FROM device_prekey_secrets WHERE kind = 'opk' LIMIT 1`)
        .get() as { key_id: string }
    ).key_id;
    const emittedBefore = (w.db as unknown as { emitted: Array<{ topic: string }> }).emitted.length;

    expect(
      await w.prekeySecrets.deleteOneTimePrekey(self.deviceId, keyId, w.db.tx() as never),
    ).toBe(1);
    expect(
      await w.prekeySecrets.deleteOneTimePrekey(self.deviceId, keyId, w.db.tx() as never),
    ).toBe(0);

    const emitted = (w.db as unknown as { emitted: Array<{ topic: string }> }).emitted
      .slice(emittedBefore)
      .filter(e => e.topic === ONE_TIME_PREKEY_CONSUMED);
    // MUTATION: emitting on a delete that removed nothing wakes the keeper for a replay.
    expect(emitted).toHaveLength(1);
    w.db.close();
  });
});
