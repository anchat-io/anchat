/**
 * A call whose deadline passed while the app was suspended is INTERRUPTED, not a TIMEOUT.
 *
 * On an iPhone back from the background, a dev build drew a red box for
 * `glog.reach_awaiting_copy_failed`: "RPC group-log-slot-index timed out after
 * 117754ms (budget 35000ms)". The server took nothing like that: the call started, iOS
 * suspended the app, and at the return the overdue deadline fired at once. A deadline
 * that fires far past its due time was held back by the device (`suspension.ts`): the
 * call is INTERRUPTED — transient, sent again once, said at info, never held against
 * the server. A deadline that fires on time while the app runs is the server's TIMEOUT
 * and keeps its level.
 */
jest.mock("@/infrastructure/auth", () => ({
  getJwtSessionManager: () => ({ requestRefresh: async () => undefined }),
}));

import { authRpcInvoke, AuthRpcError } from "@/auth/authRpc";
import { WsRpcClient } from "@/infrastructure/sync/WsRpcClient";
import { CircuitBreaker } from "@/infrastructure/sync/CircuitBreaker";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { RpcError, isTransientRpcCode } from "@/infrastructure/sync/types";
import {
  INTERRUPTED,
  SUSPENSION_GAP_MS,
  deadlineHeldBySuspension,
  isInterruption,
} from "@/infrastructure/sync/suspension";
import {
  STEP_INTERRUPTED_EVENT,
  logStepFailure,
  rerunOnceIfInterrupted,
} from "@/infrastructure/sync/failureLog";
import { glogErrorOf } from "@/infrastructure/grouplog/rpcWireShapes";
import { GlogTransportError } from "@/infrastructure/grouplog/transport";
import { logger } from "@/infrastructure/logger";
import { isTransportDown } from "@/core/use-cases/attachments/queuedUploadJob";
import { classifyFailure } from "@/ui/UserAvatar/avatarFetchOutcome";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";

const STEP = "glog.reach_awaiting_copy_failed";
const SLOT_INDEX = "group-log-slot-index";

let errorLog: jest.SpyInstance;
let warnLog: jest.SpyInstance;
let infoLog: jest.SpyInstance;
const named = (spy: jest.SpyInstance, msg: string) => spy.mock.calls.filter(c => c[0] === msg);

beforeEach(() => {
  errorLog = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  warnLog = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  infoLog = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("the deadline that fired late", () => {
  it("is held by a suspension only when it fired the gap or more past its due time", () => {
    const t0 = 1_000_000;
    // The device's case: 117754ms on a 35000ms budget.
    expect(deadlineHeldBySuspension(t0, 35_000, t0 + 117_754)).toBe(true);
    expect(deadlineHeldBySuspension(t0, 35_000, t0 + 35_000 + SUSPENSION_GAP_MS)).toBe(true);
    // On time, or late only by what a busy thread puts on a timer: the server's timeout.
    // MUTATION: any elapsed time past the budget counts — every real timeout reads as one.
    expect(deadlineHeldBySuspension(t0, 35_000, t0 + 35_002)).toBe(false);
    expect(deadlineHeldBySuspension(t0, 35_000, t0 + 35_000 + SUSPENSION_GAP_MS - 1)).toBe(false);
  });

  it("INTERRUPTED is transient", () => {
    expect(isTransientRpcCode(INTERRUPTED)).toBe(true);
  });
});

describe("authRpc (the group log's public functions)", () => {
  /** `fetch` that hangs until aborted; the wall clock jumps `suspendedMs` while it hangs. */
  function hangingFetch(suspendedMs: number) {
    const realNow = Date.now.bind(Date);
    let offset = 0;
    jest.spyOn(Date, "now").mockImplementation(() => realNow() + offset);
    (global as unknown as { fetch: unknown }).fetch = (
      _url: string,
      init: { signal: AbortSignal },
    ) =>
      new Promise<Response>((_resolve, reject) => {
        // Suspended right after the request went out: no JS runs, the wall clock goes on.
        offset = suspendedMs;
        init.signal.addEventListener("abort", () => {
          const err = new Error("aborted") as Error & { name: string };
          err.name = "AbortError";
          reject(err);
        });
      });
  }

  it("a deadline that passed during a suspension rejects INTERRUPTED, retryable", async () => {
    hangingFetch(90_000);
    const err: AuthRpcError = await authRpcInvoke(
      SLOT_INDEX,
      {},
      { timeoutMs: 40, withoutSession: true },
    ).catch(e => e);
    expect(err).toBeInstanceOf(AuthRpcError);
    // MUTATION: left a TIMEOUT — the return from the background reads as a server timeout.
    expect(err.code).toBe(INTERRUPTED);
    expect(err.retryable).toBe(true);
    expect(err.message).toContain("interrupted, the app was suspended");
  });

  it("a deadline that passed while the app ran stays a TIMEOUT", async () => {
    hangingFetch(0);
    const err: AuthRpcError = await authRpcInvoke(
      SLOT_INDEX,
      {},
      { timeoutMs: 40, withoutSession: true },
    ).catch(e => e);
    expect(err.code).toBe("TIMEOUT");
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain("interrupted");
  });
});

describe("WsRpcClient", () => {
  class FakeSocket {
    static all: FakeSocket[] = [];
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(_url: string) {
      FakeSocket.all.push(this);
      setTimeout(() => {
        if (this.readyState === 0) this.readyState = 1;
        this.onopen?.();
      }, 0);
    }
    send() {}
    close() {
      this.readyState = 3;
    }
  }

  let client: WsRpcClient | null = null;
  afterEach(async () => {
    await client?.stop();
    client = null;
    FakeSocket.all = [];
  });

  /** A call written to the socket, then `suspendedMs` of wall clock with no timer firing. */
  async function callAcrossSuspension(suspendedMs: number) {
    jest.useFakeTimers();
    client = new WsRpcClient({
      url: "wss://gateway.test/ws",
      getAuthToken: async () => "jwt",
      WebSocketImpl: FakeSocket as never,
      deviceId: async () => "ios-1",
    });
    await client.start();
    await jest.advanceTimersByTimeAsync(0);
    const out: { error: RpcError | null } = { error: null };
    client.invoke("group.index-put", {}, { timeoutMs: 5_000 }).catch(e => {
      out.error = e as RpcError;
    });
    await jest.advanceTimersByTimeAsync(0);
    // Suspended: the wall clock moves, no timer fires.
    if (suspendedMs > 0) jest.setSystemTime(Date.now() + suspendedMs);
    return out;
  }

  async function callThatTimesOut(suspendedMs: number): Promise<RpcError> {
    const out = await callAcrossSuspension(suspendedMs);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(out.error).toBeInstanceOf(RpcError);
    return out.error!;
  }

  /** The return: the socket the call was written to closes before the overdue timer fires. */
  async function callWhoseSocketClosed(suspendedMs: number): Promise<RpcError> {
    const out = await callAcrossSuspension(suspendedMs);
    FakeSocket.all[0].readyState = 3;
    FakeSocket.all[0].onclose?.({ code: 1006, reason: "" });
    await jest.advanceTimersByTimeAsync(0);
    expect(out.error).toBeInstanceOf(RpcError);
    return out.error!;
  }

  it("a round trip whose timer fired after a suspension rejects INTERRUPTED", async () => {
    const err = await callThatTimesOut(90_000);
    expect(err.code).toBe(INTERRUPTED);
    expect(err.retryable).toBe(true);
  });

  it("a round trip that timed out while the app ran stays a TIMEOUT", async () => {
    const err = await callThatTimesOut(0);
    expect(err.code).toBe("TIMEOUT");
  });

  it("a socket that closed at the return, past the call's budget, rejects it INTERRUPTED", async () => {
    const err = await callWhoseSocketClosed(90_000);
    // MUTATION: always NOT_CONNECTED — the close winning the race spends an outbox attempt.
    expect(err.code).toBe(INTERRUPTED);
    expect(err.retryable).toBe(true);
    expect(err.details).toEqual({ answerLost: true });
  });

  it("a socket that closed within the call's budget loses its answer, as before", async () => {
    const err = await callWhoseSocketClosed(0);
    expect(err.code).toBe("NOT_CONNECTED");
    expect(err.details).toEqual({ answerLost: true });
  });
});

describe("the circuit breaker", () => {
  const OP = "group.index-put";

  it("an interruption never trips it", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3 });
    for (let i = 0; i < 5; i++) breaker.recordFailure(OP, INTERRUPTED);
    expect(breaker.isOpen(OP)).toBe(false);
  });

  it("an interruption leaves the streak of real failures as it was", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3 });
    breaker.recordFailure(OP, "TIMEOUT");
    breaker.recordFailure(OP, "TIMEOUT");
    breaker.recordFailure(OP, INTERRUPTED);
    // MUTATION: read as a business code — the streak resets and the third timeout opens nothing.
    breaker.recordFailure(OP, "TIMEOUT");
    expect(breaker.isOpen(OP)).toBe(true);
  });

  it("an interruption does not close a half-open circuit", () => {
    let now = 0;
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1_000, now: () => now });
    for (let i = 0; i < 3; i++) breaker.recordFailure(OP, "TIMEOUT");
    expect(breaker.isOpen(OP)).toBe(true);
    now = 1_000; // half-open: one probe may pass
    breaker.recordFailure(OP, INTERRUPTED);
    // The probe that failed for real opens it again at once: nothing succeeded in between.
    breaker.recordFailure(OP, "TIMEOUT");
    expect(breaker.isOpen(OP)).toBe(true);
  });
});

describe("the group log's transport failure", () => {
  it("carries the interruption, and a timeout stays one", () => {
    const interrupted = glogErrorOf(
      SLOT_INDEX,
      new AuthRpcError(INTERRUPTED, "interrupted", true),
    ) as GlogTransportError;
    expect(interrupted).toBeInstanceOf(GlogTransportError);
    expect(interrupted.interrupted).toBe(true);
    expect(isInterruption(interrupted)).toBe(true);

    const timedOut = glogErrorOf(
      SLOT_INDEX,
      new AuthRpcError("TIMEOUT", "timed out", true),
    ) as GlogTransportError;
    expect(timedOut).toBeInstanceOf(GlogTransportError);
    expect(timedOut.interrupted).toBe(false);
    expect(isInterruption(timedOut)).toBe(false);
  });
});

describe("what reads as an interruption", () => {
  it("only the RPC errors and the group log's transport failure made from one", () => {
    expect(isInterruption(new RpcError({ code: INTERRUPTED, message: "i" }))).toBe(true);
    expect(isInterruption(new AuthRpcError(INTERRUPTED, "i", true))).toBe(true);
    // MUTATION: any object with the code — another layer's error is read as ours.
    expect(isInterruption({ code: INTERRUPTED })).toBe(false);
    expect(isInterruption(Object.assign(new Error("i"), { code: INTERRUPTED }))).toBe(false);
    expect(isInterruption(new RpcError({ code: "TIMEOUT", message: "t" }))).toBe(false);
  });

  it("an upload's claim and an avatar read take it as a timeout", () => {
    const err = new RpcError({ code: INTERRUPTED, message: "i", retryable: true });
    expect(isTransportDown(err)).toBe(true);
    expect(classifyFailure(err, "connected")).toBe(
      classifyFailure(new RpcError({ code: "TIMEOUT", message: "t" }), "connected"),
    );
  });
});

describe("logStepFailure", () => {
  it("says an interrupted step at info, never as an error", () => {
    const err = glogErrorOf(SLOT_INDEX, new AuthRpcError(INTERRUPTED, "interrupted", true));
    logStepFailure(STEP, err);
    // MUTATION: the interruption check removed — the device's red box comes back.
    expect(errorLog).not.toHaveBeenCalled();
    expect(warnLog).not.toHaveBeenCalled();
    expect(named(infoLog, STEP_INTERRUPTED_EVENT)).toEqual([
      [STEP_INTERRUPTED_EVENT, { step: STEP, code: INTERRUPTED }],
    ]);

    logStepFailure(STEP, new RpcError({ code: INTERRUPTED, message: "i", retryable: true }));
    expect(errorLog).not.toHaveBeenCalled();
    expect(warnLog).not.toHaveBeenCalled();
    expect(named(infoLog, STEP_INTERRUPTED_EVENT)).toHaveLength(2);
  });

  it("keeps a genuine timeout at the level it had", () => {
    // The group log's transport failure of a real timeout: an ERROR, as before.
    const glog = glogErrorOf(SLOT_INDEX, new AuthRpcError("TIMEOUT", "timed out", true));
    logStepFailure(STEP, glog);
    expect(named(errorLog, STEP)).toHaveLength(1);
    // An RpcError TIMEOUT: a WARN with its code, as before.
    logStepFailure(STEP, new RpcError({ code: "TIMEOUT", message: "t", retryable: true }));
    expect(named(warnLog, STEP)).toEqual([[STEP, expect.objectContaining({ code: "TIMEOUT" })]]);
    expect(named(infoLog, STEP_INTERRUPTED_EVENT)).toHaveLength(0);
  });
});

describe("rerunOnceIfInterrupted", () => {
  const interruption = () => new GlogTransportError(`${SLOT_INDEX}: INTERRUPTED: i`, true);

  it("runs an interrupted step once more, and returns what it answers", async () => {
    let runs = 0;
    const out = await rerunOnceIfInterrupted("glog.reach_awaiting_copy", async () => {
      runs++;
      if (runs === 1) throw interruption();
      return "reached";
    });
    expect(out).toBe("reached");
    expect(runs).toBe(2);
  });

  it("runs it once more only: a second interruption is the step's failure", async () => {
    let runs = 0;
    const err = await rerunOnceIfInterrupted("glog.reach_awaiting_copy", async () => {
      runs++;
      throw interruption();
    }).catch(e => e);
    // MUTATION: retried while interrupted — a loop.
    expect(runs).toBe(2);
    expect(isInterruption(err)).toBe(true);
  });

  it("never runs a step again for a genuine timeout", async () => {
    let runs = 0;
    const err = await rerunOnceIfInterrupted("glog.reach_awaiting_copy", async () => {
      runs++;
      throw new GlogTransportError(`${SLOT_INDEX}: TIMEOUT: t`);
    }).catch(e => e);
    expect(runs).toBe(1);
    expect(err).toBeInstanceOf(GlogTransportError);
  });
});

describe("the outbox", () => {
  let f: LocalDbFixture;
  let outbox: OutboxRepository;
  let flusher: OutboxFlusher | null = null;
  beforeEach(async () => {
    f = await makeLocalDb();
    outbox = new OutboxRepository(f.db as never, "me");
  });
  afterEach(async () => {
    await flusher?.stop();
    flusher = null;
    await f.close();
  });

  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  /**
   * Waits for `check` up to `ms` of wall time. A row interrupted four times takes four passes
   * through the database; a one-second count of sleeps ran out before them on a loaded run.
   */
  async function until(check: () => boolean, ms = 3_000) {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline) await sleep(5);
  }
  type Row = {
    status: string;
    attempts: number;
    next_attempt_at: string | null;
    failed_reason: string | null;
  };
  const rowOf = (id: string) =>
    f.raw
      .prepare(
        `SELECT status, attempts, next_attempt_at, failed_reason FROM outbox WHERE outbox_id = ?`,
      )
      .get(id) as Row;

  const interrupted = () =>
    new RpcError({ code: INTERRUPTED, message: "interrupted", retryable: true });

  /**
   * The flusher over one row whose first `failing` calls fail `fail`, each counted as
   * `sentPerCall` calls sent (`sentCallCount`); the row as the next call saw it.
   */
  async function run(fail: () => Error, failing = 1, sentPerCall = 1) {
    const { outbox_id } = await f.db.runInTransaction(tx =>
      outbox.enqueue(tx, {
        op: "reaction.add",
        idempotency_key: "k-1",
        payload: { x: 1, message_id: "m-1", conversation_id: "c-1" },
      }),
    );
    const t = {
      id: outbox_id,
      calls: 0,
      sent: 0,
      atRetry: null as Row | null,
      failedAt: 0,
      retriedAt: 0,
    };
    const rpc = {
      getConnectionState: () => "connected",
      onStateChange: () => () => {},
      subscribe: () => () => {},
      invoke: async () => {
        t.calls++;
        t.sent += sentPerCall;
        if (t.calls <= failing) {
          t.failedAt = Date.now();
          throw fail();
        }
        t.retriedAt = Date.now();
        t.atRetry = rowOf(outbox_id);
        return { ok: true, server_seq: 1 };
      },
    };
    const { deps } = makeDeps(makeOutbox([]), async () => ({}));
    flusher = OutboxFlusher.create({ ...deps, outbox, rpc, sentCallCount: () => t.sent } as never, {
      maxAttempts: 8,
      kickDebounceMs: 1,
    });
    await flusher.start();
    return t;
  }

  it("an interrupted row spends no attempt and goes again at once", async () => {
    const t = await run(interrupted);
    // Due at once: the next pass sends it with no timer elapsing and no kick.
    await until(() => rowOf(t.id).status === "SYNCED");
    expect(rowOf(t.id).status).toBe("SYNCED");
    expect(t.calls).toBe(2);
    // MUTATION: left to the retry schedule — an attempt spent and a backoff for a suspension.
    expect(t.atRetry!.attempts).toBe(0);
    expect(t.atRetry!.failed_reason).toBe(INTERRUPTED);
    // Due no later than the moment it went again, and set no earlier than the failure.
    const due = Date.parse(t.atRetry!.next_attempt_at!);
    expect(due).toBeLessThanOrEqual(t.retriedAt);
    expect(due).toBeGreaterThanOrEqual(t.failedAt - 1);
    expect(named(warnLog, "outbox.failed")).toHaveLength(0);
    expect(named(infoLog, "outbox.interrupted")).toHaveLength(1);
  });

  it("past three free interruptions a row spends attempts, so it can still park", async () => {
    const t = await run(interrupted, 4);
    await until(() => rowOf(t.id).attempts === 1);
    const r = rowOf(t.id);
    // MUTATION: no cap — a row interrupted at every wake is sent again for ever, never parked.
    expect(t.calls).toBe(4);
    expect(r.status).toBe("PENDING");
    expect(r.attempts).toBe(1);
    expect(r.failed_reason).toBe(INTERRUPTED);
    expect(Date.parse(r.next_attempt_at!)).toBeGreaterThan(t.failedAt);
    expect(named(infoLog, "outbox.interrupted")).toHaveLength(3);
    expect(named(warnLog, "outbox.failed")).toHaveLength(1);
  });

  it("an interrupted attempt whose earlier calls reached the server spends an attempt", async () => {
    const t = await run(interrupted, 1, 2);
    await until(() => rowOf(t.id).attempts === 1);
    const r = rowOf(t.id);
    // MUTATION: `sentCalls` ignored — an attempt the server took part in is free.
    expect(t.calls).toBe(1);
    expect(r.attempts).toBe(1);
    expect(Date.parse(r.next_attempt_at!)).toBeGreaterThan(t.failedAt);
    expect(named(infoLog, "outbox.interrupted")).toHaveLength(0);
  });

  it("a timed-out row spends an attempt and backs off, as before", async () => {
    const t = await run(() => new RpcError({ code: "TIMEOUT", message: "t", retryable: true }));
    await until(() => rowOf(t.id).attempts === 1);
    const r = rowOf(t.id);
    expect(r.status).toBe("PENDING");
    expect(r.attempts).toBe(1);
    expect(r.failed_reason).toBe("TIMEOUT");
    expect(Date.parse(r.next_attempt_at!)).toBeGreaterThan(t.failedAt);
    expect(t.calls).toBe(1);
    expect(named(warnLog, "outbox.failed")).toHaveLength(1);
  });
});
