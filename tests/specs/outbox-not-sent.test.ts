/**
 * A request that never left the device spends no attempt, and goes the moment
 * the connection is back (round b).
 *
 * On a phone (Pixel, airplane mode): `message.create` was invoked eight
 * times, each failing `NOT_CONNECTED ... not sent`; the row ended FAILED
 * (MAX_ATTEMPTS_EXCEEDED, terminal=0) while its message still showed a clock,
 * and the reconnect sent nothing — only the next app start did.
 *
 * The REAL flusher and the REAL repository over SQLite; only the transport is
 * scripted.
 */
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";
import { makeDeps, makeOutbox } from "../helpers/outbox";
import { OutboxRepository } from "@/data/repositories/OutboxRepository";
import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { logger } from "@/infrastructure/logger";
import { ResilientRpcClient } from "@/infrastructure/sync/ResilientRpcClient";
import { CircuitBreaker } from "@/infrastructure/sync/CircuitBreaker";
import { ARCHIVE_HANDOVER_OP, HANDOVER_KEY } from "@/core/use-cases/archive/handOverArchiveKey";
import {
  REQUEST_NOT_SENT_REASON,
  RpcError,
  RequestNeverSentError,
  type ConnectionState,
} from "@/infrastructure/sync/types";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function until(check: () => boolean, ms = 1_000) {
  for (let i = 0; i < ms / 5 && !check(); i++) await sleep(5);
}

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

// The flusher's failure line goes through the logger, not console.
const failureWarnings = () =>
  (logger.warn as jest.Mock).mock.calls.filter(c => c[0] === "outbox.failed");
beforeEach(() => {
  jest.spyOn(logger, "warn").mockImplementation(() => {});
});

type Row = {
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  failed_reason: string | null;
  terminal: number;
};
const rowOf = (id: string) =>
  f.raw
    .prepare(
      `SELECT status, attempts, next_attempt_at, failed_reason, terminal FROM outbox WHERE outbox_id = ?`,
    )
    .get(id) as Row;

// A reaction names its message: the outbox keys it by it.
async function enqueue(
  op: string,
  payload: Record<string, unknown> = { x: 1, message_id: "m-1", conversation_id: "c-1" },
): Promise<string> {
  const { outbox_id } = await f.db.runInTransaction(tx =>
    outbox.enqueue(tx, { op, idempotency_key: `k-${op}`, payload }),
  );
  return outbox_id;
}

/** The wait for a retry is over: what the timer would do, without waiting for it. */
const timerElapsed = (id: string) =>
  f.raw.prepare(`UPDATE outbox SET next_attempt_at = NULL WHERE outbox_id = ?`).run(id);

/** A transport scripted per call, with a connection state a test can flip. */
function transport(script: (call: number, op: string) => Promise<unknown>) {
  const handlers = new Set<(s: ConnectionState) => void>();
  let state: ConnectionState = "disconnected";
  const t = {
    calls: 0,
    ok: 0,
    getConnectionState: () => state,
    onStateChange: (h: (s: ConnectionState) => void) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    subscribe: () => () => {},
    invoke: async (op: string) => {
      t.calls++;
      const out = await script(t.calls, op);
      t.ok++;
      return out;
    },
    /** The socket comes back: what the flusher's own listener reacts to. */
    reconnect() {
      state = "connected";
      handlers.forEach(h => h(state));
    },
  };
  return t;
}

function startFlusher(
  rpc: { invoke: unknown },
  maxAttempts = 8,
  extra: Record<string, unknown> = {},
) {
  const { deps } = makeDeps(makeOutbox([]), async () => ({}));
  flusher = OutboxFlusher.create({ ...deps, outbox, rpc, ...extra } as never, {
    maxAttempts,
    kickDebounceMs: 1,
  });
  return flusher.start();
}

const notSent = () =>
  new RequestNeverSentError("RPC 'x' not sent — no connection after 20000ms", true, "offline");
const lostAnswer = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "lost its answer",
    retryable: true,
    details: { answerLost: true },
  });

describe.each(["message.create", "reaction.add"])("%s", op => {
  it("stays PENDING with its attempts untouched across more refusals than maxAttempts, then is sent once on reconnect", async () => {
    const id = await enqueue(op);
    const rpc = transport(async call => {
      if (call <= 11) throw notSent();
      return { ok: true, server_seq: 1 };
    });
    await startFlusher(rpc, 8);

    // Eleven refusals: more than the eight the budget allows.
    for (let n = 1; n <= 11; n++) {
      // This cycle's own defer write: back to PENDING with a wait set.
      await until(
        () =>
          rpc.calls >= n && rowOf(id).status === "PENDING" && rowOf(id).next_attempt_at !== null,
      );
      expect(rpc.calls).toBe(n);
      expect(rowOf(id).failed_reason).toBe(REQUEST_NOT_SENT_REASON);
      // MUTATION: the defer removed — the generic path spends an attempt and
      // parks the row FAILED by the eighth.
      const r = rowOf(id);
      expect(r.status).toBe("PENDING");
      expect(r.attempts).toBe(0);
      expect(r.terminal).toBe(0);
      expect(r.next_attempt_at).not.toBeNull();
      if (n < 11) {
        timerElapsed(id);
        flusher!.kick();
        await until(() => rpc.calls > n);
      }
    }
    // Said once, as the deferral: no per-cycle failure warning for a request
    // that never left the device.
    expect(failureWarnings()).toHaveLength(0);
    // Waiting for the connection: nothing goes while it is down.
    const callsWhileDown = rpc.calls;
    await sleep(60);
    expect(rpc.calls).toBe(callsWhileDown);

    // The reconnect releases it at once, with no timer elapsing.
    rpc.reconnect();
    await until(() => rowOf(id).status === "SYNCED");
    expect(rowOf(id).status).toBe("SYNCED");
    expect(rpc.ok).toBe(1);
    expect(rpc.calls).toBe(12);
  });
});

describe("a request that WAS sent keeps spending attempts", () => {
  it.each([
    [
      "TIMEOUT after the call was written",
      () => new RpcError({ code: "TIMEOUT", message: "t", retryable: true }),
    ],
    ["NOT_CONNECTED because the socket closed on a sent call", lostAnswer],
    [
      "a SERVER error frame that claims it was never sent (details cannot make it so)",
      () =>
        new RpcError({
          code: "NOT_CONNECTED",
          message: "forged",
          retryable: true,
          details: { neverSent: true, earlierCallsLeft: false },
        }),
    ],
    [
      "an unmarked NOT_CONNECTED (nothing proves it never left)",
      () => new RpcError({ code: "NOT_CONNECTED", message: "unmarked", retryable: true }),
    ],
  ] as const)("%s", async (_name, make) => {
    const id = await enqueue("message.create");
    const rpc = transport(async () => {
      throw make();
    });
    const maxAttempts = 3;
    await startFlusher(rpc, maxAttempts);

    // The last attempt marks the row FAILED without counting it, so only the
    // ones before it are waited for by their count.
    for (let n = 1; n < maxAttempts; n++) {
      await until(() => rowOf(id).attempts === n);
      // MUTATION: deferred like a never-sent call — attempts stay 0.
      expect(rowOf(id).attempts).toBe(n);
      expect(rowOf(id).status).toBe("PENDING");
      timerElapsed(id);
      flusher!.kick();
    }
    await until(() => rowOf(id).status === "FAILED");
    const r = rowOf(id);
    expect(r.status).toBe("FAILED");
    expect(r.failed_reason).toMatch(/^MAX_ATTEMPTS_EXCEEDED/);
    expect(rpc.calls).toBe(maxAttempts);
    // A failure that was tried is still said, every time.
    expect(failureWarnings()).toHaveLength(maxAttempts);
  });
});

describe("the reconnect release", () => {
  it("releases a never-sent row that already holds 3 or more attempts, and still leaves a chronic row to its schedule", async () => {
    const id = await enqueue("message.create");
    const chronic = await enqueue("reaction.add");
    // Both have been tried and failed for real before the phone went offline.
    const later = new Date(Date.now() + 600_000).toISOString();
    f.raw
      .prepare(
        `UPDATE outbox SET attempts = 5, next_attempt_at = ?, failed_reason = 'TIMEOUT' WHERE outbox_id = ?`,
      )
      .run(later, chronic);
    f.raw.prepare(`UPDATE outbox SET attempts = 5 WHERE outbox_id = ?`).run(id);

    const rpc = transport(async call => {
      if (call === 1) throw notSent();
      return { ok: true, server_seq: 1 };
    });
    await startFlusher(rpc);
    await until(() => rowOf(id).failed_reason === REQUEST_NOT_SENT_REASON);
    // Deferred, and the attempts it had are neither spent nor reset.
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 5 });

    rpc.reconnect();
    await until(() => rowOf(id).status === "SYNCED");
    // MUTATION: the release keyed on attempts alone — this row, past 3, waits out its timer.
    expect(rowOf(id).status).toBe("SYNCED");
    // The chronic row is not hammered by the reconnect: its schedule stands.
    expect(rowOf(chronic)).toMatchObject({
      status: "PENDING",
      attempts: 5,
      next_attempt_at: later,
    });
  });

  it("does not release a row that waits for something else, whatever its attempts", async () => {
    const waiting = await enqueue("message.create");
    const later = new Date(Date.now() + 600_000).toISOString();
    await outbox.deferRetry(waiting, later, "DEVICE_PENDING");
    f.raw.prepare(`UPDATE outbox SET attempts = 4 WHERE outbox_id = ?`).run(waiting);
    expect(await outbox.clearBackoffForCurrentUser()).toEqual({ updated: 0 });
    expect(rowOf(waiting).next_attempt_at).toBe(later);
  });
});

describe("an attempt that sent anything else spends an attempt", () => {
  it("counts a call of anything settling meanwhile: the bias is toward spending, never toward a free retry", async () => {
    const id = await enqueue("reaction.add");
    const traffic = { n: 0 };
    const rpc = transport(async call => {
      // Unrelated traffic (presence, a sync) settles while this attempt runs.
      if (call === 1) traffic.n++;
      throw notSent();
    });
    await startFlusher(rpc, 8, { sentCallCount: () => traffic.n });
    await until(() => rowOf(id).attempts === 1);
    // MUTATION: the count ignored — a free retry beside traffic that did leave.
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(rowOf(id).failed_reason).not.toBe(REQUEST_NOT_SENT_REASON);
  });

  /** The flusher's own wiring: a REAL counter over a scripted transport. */
  function wired(offline: (op: string, call: number) => boolean) {
    const inner = transport(async (call, op) => {
      if (offline(op, call)) throw notSent();
      return { ok: true };
    });
    const resilient = new ResilientRpcClient(inner as never);
    return { inner, resilient };
  }
  const handOver = () =>
    enqueue(ARCHIVE_HANDOVER_OP, { conversation_id: "c-1", [HANDOVER_KEY]: { user_ids: ["u-1"] } });

  it("a pre-send step's second call finds no connection after its first was sent: the attempt is spent, and bounded", async () => {
    const id = await handOver();
    const { resilient } = wired(op => op === "roster.fetch");
    await startFlusher(resilient as never, 2, {
      sentCallCount: () => resilient.sentCallCount(),
      // prekeys.fetch claims a one-time prekey; roster.fetch then finds no connection.
      prepareArchiveHandOver: async () => {
        await resilient.invoke("prekeys.fetch", {});
        await resilient.invoke("roster.fetch", {});
        return { kind: "moot", reason: "left" };
      },
    });
    await until(() => rowOf(id).attempts === 1);
    // MUTATION: the comparison left to the seal alone — this step is deferred free.
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 1 });
    expect(rowOf(id).failed_reason).not.toBe(REQUEST_NOT_SENT_REASON);
    timerElapsed(id);
    flusher!.kick();
    await until(() => rowOf(id).status === "FAILED");
    expect(rowOf(id).failed_reason).toMatch(/^MAX_ATTEMPTS_EXCEEDED/);
  });

  it("the row's own final send finding no connection, after a pre-send call was sent, is a tried attempt", async () => {
    const id = await handOver();
    const { resilient } = wired(op => op === ARCHIVE_HANDOVER_OP);
    await startFlusher(resilient as never, 8, {
      sentCallCount: () => resilient.sentCallCount(),
      prepareArchiveHandOver: async () => {
        await resilient.invoke("prekeys.fetch", {});
        return { kind: "send", wire: { conversation_id: "c-1", key_id: "k", entries: [] } };
      },
    });
    await until(() => rowOf(id).attempts === 1);
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 1 });
  });

  it("offline from the first call of a pre-send step: nothing was sent, no attempt", async () => {
    const id = await handOver();
    const { resilient } = wired(() => true);
    await startFlusher(resilient as never, 2, {
      sentCallCount: () => resilient.sentCallCount(),
      prepareArchiveHandOver: async () => {
        await resilient.invoke("prekeys.fetch", {});
        return { kind: "moot", reason: "left" };
      },
    });
    await until(() => rowOf(id).failed_reason === REQUEST_NOT_SENT_REASON);
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 0 });
  });
});

describe("the reconnect releases what THIS process saw wait for the connection", () => {
  it("does not release a row whose failed_reason was written by a SERVER answer saying 'NOT_SENT'", async () => {
    const id = await enqueue("message.create");
    f.raw.prepare(`UPDATE outbox SET attempts = 5 WHERE outbox_id = ?`).run(id);
    const rpc = transport(async () => {
      // A server answer: its code becomes the row's failed_reason.
      throw new RpcError({ code: "NOT_SENT" as never, message: "server", retryable: true });
    });
    await startFlusher(rpc);
    await until(() => rowOf(id).attempts === 6);
    const before = rowOf(id);
    expect(before.failed_reason).toBe(REQUEST_NOT_SENT_REASON);

    rpc.reconnect();
    await sleep(80);
    // MUTATION: the release keyed on failed_reason — the server decides which rows a reconnect fires.
    expect(rpc.calls).toBe(1);
    expect(rowOf(id)).toMatchObject({
      status: "PENDING",
      attempts: 6,
      next_attempt_at: before.next_attempt_at,
    });
  });

  it("releases a genuinely never-sent row holding 3 or more attempts", async () => {
    const id = await enqueue("message.create");
    f.raw.prepare(`UPDATE outbox SET attempts = 5 WHERE outbox_id = ?`).run(id);
    const rpc = transport(async call => {
      if (call === 1) throw notSent();
      return { ok: true };
    });
    await startFlusher(rpc);
    await until(() => rowOf(id).failed_reason === REQUEST_NOT_SENT_REASON);
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 5 });

    rpc.reconnect();
    await until(() => rowOf(id).status === "SYNCED");
    expect(rowOf(id).status).toBe("SYNCED");
  });

  it("forgets a row once it is tried again: a later chronic failure is not released by the reconnect", async () => {
    const id = await enqueue("message.create");
    f.raw.prepare(`UPDATE outbox SET attempts = 5 WHERE outbox_id = ?`).run(id);
    const rpc = transport(async call => {
      if (call === 1) throw notSent();
      throw new RpcError({ code: "TIMEOUT", message: "slow", retryable: true });
    });
    await startFlusher(rpc);
    await until(() => rowOf(id).failed_reason === REQUEST_NOT_SENT_REASON);
    timerElapsed(id);
    flusher!.kick();
    await until(() => rowOf(id).attempts === 6);
    const before = rowOf(id);

    rpc.reconnect();
    await sleep(80);
    // MUTATION: ids kept after the claim — this chronic row is fired by every reconnect.
    expect(rpc.calls).toBe(2);
    expect(rowOf(id).next_attempt_at).toBe(before.next_attempt_at);
  });

  it("clearBackoffForCurrentUser leaves a 'NOT_SENT' row past 3 attempts alone; clearBackoffForRows releases exactly the named", async () => {
    const a = await enqueue("message.create");
    const b = await enqueue("reaction.add");
    const later = new Date(Date.now() + 600_000).toISOString();
    for (const id of [a, b]) {
      await outbox.deferRetry(id, later, REQUEST_NOT_SENT_REASON);
      f.raw.prepare(`UPDATE outbox SET attempts = 5 WHERE outbox_id = ?`).run(id);
    }
    expect(await outbox.clearBackoffForCurrentUser()).toEqual({ updated: 0 });
    expect(await outbox.clearBackoffForRows([])).toEqual({ updated: 0 });
    expect(await outbox.clearBackoffForRows([a])).toEqual({ updated: 1 });
    expect(rowOf(a).next_attempt_at).toBeNull();
    expect(rowOf(b).next_attempt_at).toBe(later);
  });
});

describe("an open circuit is 'never sent' only while nothing else of the attempt was", () => {
  const handOver = () =>
    enqueue(ARCHIVE_HANDOVER_OP, { conversation_id: "c-1", [HANDOVER_KEY]: { user_ids: ["u-1"] } });

  /** A real counter and a real breaker, with roster.fetch already tripped open. */
  async function withOpenRosterCircuit() {
    const inner = transport(async (_call, op) => {
      if (op === "roster.fetch")
        throw new RpcError({ code: "TIMEOUT", message: "slow", retryable: true });
      return { ok: true };
    });
    const resilient = new ResilientRpcClient(
      inner as never,
      new CircuitBreaker({ failureThreshold: 1 }),
    );
    await resilient.invoke("roster.fetch", {}).catch(() => undefined);
    return resilient;
  }

  it("a fetch was sent, then a later op's circuit is open: the attempt is spent, and bounded", async () => {
    const id = await handOver();
    const resilient = await withOpenRosterCircuit();
    await startFlusher(resilient as never, 2, {
      sentCallCount: () => resilient.sentCallCount(),
      prepareArchiveHandOver: async () => {
        await resilient.invoke("prekeys.fetch", {});
        await resilient.invoke("roster.fetch", {});
        return { kind: "moot", reason: "left" };
      },
    });
    await until(() => rowOf(id).attempts === 1);
    // MUTATION: the circuit branch decided before the count — a free 10 s wait per claimed prekey.
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 1 });
    timerElapsed(id);
    flusher!.kick();
    await until(() => rowOf(id).status === "FAILED");
    expect(rowOf(id).failed_reason).toMatch(/^MAX_ATTEMPTS_EXCEEDED/);
  });

  it("nothing was sent: a refused circuit still waits free for 10 s", async () => {
    const id = await handOver();
    const resilient = await withOpenRosterCircuit();
    await startFlusher(resilient as never, 2, {
      sentCallCount: () => resilient.sentCallCount(),
      prepareArchiveHandOver: async () => {
        await resilient.invoke("roster.fetch", {});
        return { kind: "moot", reason: "left" };
      },
    });
    await until(() => rowOf(id).failed_reason === "SERVICE_UNAVAILABLE");
    const r = rowOf(id);
    expect(r).toMatchObject({ status: "PENDING", attempts: 0 });
    const wait = Date.parse(r.next_attempt_at!) - Date.now();
    expect(wait).toBeGreaterThan(5_000);
    expect(wait).toBeLessThanOrEqual(10_000);
  });

  it("a SERVER answer carrying details.circuitOpen is not a refused circuit: it spends an attempt", async () => {
    const id = await enqueue("message.create");
    const rpc = transport(async () => {
      throw new RpcError({
        code: "SERVICE_UNAVAILABLE",
        message: "server",
        retryable: true,
        details: { circuitOpen: true },
      });
    });
    await startFlusher(rpc);
    await until(() => rowOf(id).attempts === 1);
    expect(rowOf(id)).toMatchObject({ status: "PENDING", attempts: 1 });
  });
});
