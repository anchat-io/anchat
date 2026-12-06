/**
 * Nothing a stack started runs on its closed
 * database.
 *
 * After a removed device's wipe the log said
 * `senderTrust.refresh_failed {"error":"[LocalDb] not initialized"}` and
 * `[bootstrap] backfill-seed wait failed (non-fatal): [LocalDb] not
 * initialized`. Both are work scheduled by the old stack that woke up after
 * `shutdown()` had closed its LocalDb. The rule they broke: a stack owns what it
 * starts, and `shutdown()` ends or waits for every piece before it closes the
 * database.
 *
 * These run against the REAL LocalDb (in-memory SQLite behind the real class),
 * so "closed" means what it means on a device: the next statement throws.
 * They drive `quiesceStack` and `closeStack`, the functions CompositionRoot's
 * `quiesce` and `shutdown` are made of; the last tests hold CompositionRoot to
 * calling them, since the stack itself cannot be built in a Node test.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  InfraLifetime,
  closeStack,
  quiesceStack,
  settleWithin,
} from "@/infrastructure/infraLifetime";
import { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import { RetryEvaluator } from "@/infrastructure/sync/RetryEvaluator";
import { logger } from "@/infrastructure/logger";
import { makeLocalDb, type LocalDbFixture } from "../helpers/localDb";

const flush = () => new Promise<void>(r => jest.requireActual("timers").setImmediate(r));
/** Enough turns for a close that nothing waits for to have completed. */
const manyTurns = async () => {
  for (let turn = 0; turn < 10; turn++) await flush();
};

let f: LocalDbFixture;
let info: jest.SpyInstance;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;

beforeEach(async () => {
  // The database's adapter waits on setImmediate; the clocks under test are timers.
  jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
  f = await makeLocalDb();
  info = jest.spyOn(logger, "info").mockImplementation(() => {});
  warn = jest.spyOn(logger, "warn").mockImplementation(() => {});
  error = jest.spyOn(logger, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.useRealTimers();
});

/** What a statement on the database does: answer, or throw the closed-database error. */
const touchDb = () => f.db.getAll("SELECT 1 AS one");

/**
 * The production quiesce and close (`quiesceStack`, `closeStack`) over this
 * spec's pieces. What a stack adds to them — its own stops — arrives as
 * `background`, already started.
 */
async function closeAndSettle(lifetime: InfraLifetime, background: Array<Promise<unknown>>) {
  await closeStack({
    quiesced: quiesceStack({
      begin: () => lifetime.close(),
      start: Object.fromEntries(background.map((work, i) => [`background ${i}`, () => work])),
      wait: { "lifetime jobs": () => lifetime.idle() },
      undo: {},
    }),
    disposers: {},
    flusher: async () => undefined,
    sync: async () => undefined,
    db: () => f.db.close(),
  });
}

describe("a job scheduled before shutdown does not touch the closed database", () => {
  it("the boot wait for the backfill ends at close instead of waking 12s later", async () => {
    // The shape of `sync.initial`: wait for the connection, then read the cursor.
    const lifetime = new InfraLifetime();
    const failures: unknown[] = [];
    let readAfterWait = 0;
    lifetime.run(
      "sync.initial",
      async () => {
        await lifetime.wait(() => () => undefined, 12_000);
        if (lifetime.closing) return;
        readAfterWait++;
        await touchDb();
      },
      err => failures.push(err),
    );
    await closeAndSettle(lifetime, []);
    // The deadline the old code slept on passes. MUTATION: `close()` not ending
    // the wait — the job wakes here, after the close, and reads a closed database.
    jest.advanceTimersByTime(60_000);
    await flush();
    expect(readAfterWait).toBe(0);
    expect(failures).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });

  it("a job still reading when shutdown starts finishes before the database closes", async () => {
    const lifetime = new InfraLifetime();
    const failures: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let finished = false;
    lifetime.run(
      "reconcile",
      async () => {
        await gate; // the network answer
        await touchDb();
        finished = true;
      },
      err => failures.push(err),
    );
    const closing = closeAndSettle(lifetime, []);
    // The answer comes after shutdown has begun, with time to close the database
    // had nothing been waiting for it.
    await manyTurns();
    release();
    await closing;
    // A late read, had the close not waited for it, has failed by now.
    await manyTurns();
    // MUTATION: `idle()` not awaited before `db.close()` — the read runs on a closed database.
    expect(finished).toBe(true);
    expect(failures).toEqual([]);
  });

  it("a timer pending at close never fires", async () => {
    const lifetime = new InfraLifetime();
    let fired = 0;
    lifetime.after(1_000, () => fired++);
    await closeAndSettle(lifetime, []);
    jest.advanceTimersByTime(5_000);
    expect(fired).toBe(0);
  });

  it("nothing starts after close, and that is said", async () => {
    const lifetime = new InfraLifetime();
    lifetime.close();
    let ran = false;
    lifetime.run(
      "late",
      async () => {
        ran = true;
      },
      () => undefined,
    );
    await lifetime.idle();
    expect(ran).toBe(false);
    expect(info).toHaveBeenCalledWith("infra.job_not_started", { label: "late" });
  });

  it("a job that fails because the stack is closing is info, and one that fails otherwise is the caller's", async () => {
    const lifetime = new InfraLifetime();
    const failures: unknown[] = [];
    lifetime.run(
      "before",
      async () => {
        throw new Error("real failure");
      },
      err => failures.push(err),
    );
    await lifetime.idle();
    expect(failures).toHaveLength(1);

    let reject!: (err: Error) => void;
    const rpc = new Promise<void>((_resolve, rej) => (reject = rej));
    lifetime.run(
      "during",
      () => rpc,
      err => failures.push(err),
    );
    lifetime.close();
    reject(new Error("WsRpcClient stopped"));
    await lifetime.idle();
    // MUTATION: the closing's failure handed to the caller — a warning per job at every logout.
    expect(failures).toHaveLength(1);
    expect(info).toHaveBeenCalledWith("infra.job_ended_by_shutdown", {
      label: "during",
      error: "WsRpcClient stopped",
    });
  });

  it("a real error while closing is still the caller's, not hidden as a stop", async () => {
    const lifetime = new InfraLifetime();
    const failures: unknown[] = [];
    let reject!: (err: Error) => void;
    const work = new Promise<void>((_resolve, rej) => (reject = rej));
    lifetime.run(
      "during",
      () => work,
      err => failures.push(err),
    );
    lifetime.close();
    reject(new Error("disk full"));
    await lifetime.idle();
    // MUTATION: every failure while closing downgraded to info.
    expect(failures).toHaveLength(1);
    expect(info).not.toHaveBeenCalledWith("infra.job_ended_by_shutdown", expect.anything());
  });

  it("idle gives up on a job that never ends, and names it", async () => {
    const lifetime = new InfraLifetime();
    lifetime.run(
      "stuck",
      () => new Promise<void>(() => undefined),
      () => undefined,
    );
    lifetime.close();
    const idle = lifetime.idle(5_000);
    jest.advanceTimersByTime(5_000);
    await idle;
    expect(error).toHaveBeenCalledWith("infra.shutdown_jobs_outlived", undefined, {
      jobs: ["stuck"],
      budgetMs: 5_000,
    });
  });
});

describe("the sender-trust refresh", () => {
  it("stop() waits for the refresh in flight, so its read lands before the close", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let readFailed: unknown = null;
    let read = false;
    const refresher = new SenderTrustRefresher({
      refresh: async () => {
        await gate; // the roster comes back over the network
        try {
          await touchDb();
          read = true;
        } catch (err) {
          readFailed = err;
          throw err;
        }
        return { readRoster: true };
      },
      reopen: async () => undefined,
    });
    refresher.request("peer");
    jest.advanceTimersByTime(1);
    await flush();
    const lifetime = new InfraLifetime();
    const closing = closeAndSettle(lifetime, [refresher.stop()]);
    await manyTurns();
    release();
    await closing;
    // A late read, had the close not waited for it, has failed by now.
    await manyTurns();
    // MUTATION: stop() returning at once — `senderTrust.refresh_failed {"[LocalDb] not initialized"}`.
    expect(readFailed).toBeNull();
    expect(read).toBe(true);
    expect(warn).not.toHaveBeenCalledWith("senderTrust.refresh_failed", expect.anything());
  });

  it("a refresh whose RPC was stopped under it is ended by the stop, not a failure", async () => {
    let reject!: (err: Error) => void;
    const wire = new Promise<void>((_resolve, rej) => (reject = rej));
    const refresher = new SenderTrustRefresher({
      refresh: () => wire.then(() => ({ readRoster: true as const })),
      reopen: async () => undefined,
    });
    refresher.request("peer");
    jest.advanceTimersByTime(1);
    await flush();
    const ended = refresher.stop();
    reject(new Error("WsRpcClient stopped"));
    await ended;
    // MUTATION: the stopped refresh a warning — `senderTrust.refresh_failed {"WsRpcClient stopped"}`.
    expect(warn).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("senderTrust.refresh_ended_by_stop", {
      userId: "peer",
      error: "WsRpcClient stopped",
    });
    // And it is not queued to try again: nothing is left to run it.
    jest.advanceTimersByTime(120_000);
    await flush();
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("a real error while stopping is not a stop", () => {
  it("a refresh that fails with anything but a stop-family error is a failure, not a stop, even after stop()", async () => {
    let reject!: (err: Error) => void;
    const wire = new Promise<void>((_resolve, rej) => (reject = rej));
    const refresher = new SenderTrustRefresher({
      refresh: () => wire.then(() => ({ readRoster: true as const })),
      reopen: async () => undefined,
    });
    refresher.request("peer");
    jest.advanceTimersByTime(1);
    await flush();
    const ended = refresher.stop();
    const failure = new Error("roster signature invalid");
    reject(failure);
    await ended;
    // MUTATION: `stopped` alone decides — a real error during a close is info.
    // Said by logStepFailure: an error that is not the network's
    // is an ERROR carrying the error itself.
    expect(error).toHaveBeenCalledWith("senderTrust.refresh_failed", failure, { userId: "peer" });
  });
});

describe("the retry evaluation", () => {
  it("stop() waits for the evaluation in flight, so its read lands before the close", async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let readFailed: unknown = null;
    const evaluator = new RetryEvaluator({
      evaluate: async () => {
        await gate;
        try {
          await touchDb();
        } catch (err) {
          readFailed = err;
          throw err;
        }
        return {
          asked: 0,
          waiting: 0,
          withoutPresence: 0,
          nextAtMs: null,
          needs: { rosters: [], reopens: [], conversations: [], catchUp: false },
        };
      },
      requestRoster: () => undefined,
      requestReopen: () => undefined,
      requestKeys: () => undefined,
      requestCatchUp: () => undefined,
      flush: () => undefined,
    });
    evaluator.conversationOpened("c-1");
    await flush();
    const closing = closeAndSettle(new InfraLifetime(), [evaluator.stop()]);
    await manyTurns();
    release();
    await closing;
    // A late read, had the close not waited for it, has failed by now.
    await manyTurns();
    // MUTATION: stop() returning at once — the read runs on a closed database.
    expect(readFailed).toBeNull();
    expect(error).not.toHaveBeenCalled();
  });
});

describe("every wait of a teardown is bounded, and none ends it early", () => {
  it("a stop that never settles does not hang the teardown past the budget, and is named", async () => {
    const waiting = settleWithin(5_000, {
      "sync engine": new Promise<void>(() => undefined),
      "outbox flusher": Promise.resolve(),
    });
    jest.advanceTimersByTime(5_000);
    // MUTATION: no budget on the piece — the teardown never returns.
    await waiting;
    expect(error).toHaveBeenCalledWith("infra.teardown_outlived", undefined, {
      steps: ["sync engine"],
      budgetMs: 5_000,
    });
  });

  it("a stop that rejects is reported, and the database still closes", async () => {
    const lifetime = new InfraLifetime();
    const retryEvaluator = Promise.reject(new Error("deps threw outside the try"));
    await closeAndSettle(lifetime, [retryEvaluator]);
    // MUTATION: Promise.all over the stops — the rejection ends the shutdown
    // before outbox/sync stop and before db.close().
    expect(error).toHaveBeenCalledWith("infra.teardown_step_failed", expect.any(Error), {
      step: "background 0",
    });
    await expect(touchDb()).rejects.toThrow();
  });

  it("a job whose failure handler throws is reported and does not stop idle() waiting for the others", async () => {
    const lifetime = new InfraLifetime();
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    let finished = false;
    lifetime.run(
      "throws",
      async () => {
        throw new Error("first");
      },
      () => {
        throw new Error("handler threw");
      },
    );
    lifetime.run(
      "slow",
      async () => {
        await gate;
        finished = true;
      },
      () => undefined,
    );
    const idle = lifetime.idle();
    await manyTurns();
    release();
    // MUTATION: the handler's throw let out of the job — an unhandled rejection
    // that ends the wait for the others.
    await idle;
    expect(finished).toBe(true);
    expect(error).toHaveBeenCalledWith("infra.job_failure_handler_threw", expect.any(Error), {
      label: "throws",
    });
  });
});

describe("quiesceStack's own order", () => {
  it("begins first, starts every stop before waiting for any, and undoes last", async () => {
    const seen: string[] = [];
    let release!: () => void;
    const stopped = new Promise<void>(resolve => (release = resolve));
    const done = quiesceStack({
      begin: () => void seen.push("begin"),
      start: {
        senderTrust: () => {
          seen.push("senderTrust.start");
          return stopped.then(() => void seen.push("senderTrust.end"));
        },
        rpc: async () => void seen.push("rpc.start"),
      },
      wait: { jobs: async () => void seen.push("jobs") },
      undo: { live: () => void seen.push("undo") },
    });
    await manyTurns();
    // The slow stop is still being waited for: nothing was undone under it.
    // MUTATION: undo before the wait — a reconnect handler gone while a pass runs.
    expect(seen).toEqual(["begin", "senderTrust.start", "rpc.start", "jobs"]);
    release();
    await done;
    expect(seen).toEqual([
      "begin",
      "senderTrust.start",
      "rpc.start",
      "jobs",
      "senderTrust.end",
      "undo",
    ]);
  });
});

describe("closeStack closes the database whatever the steps before it do", () => {
  const stack = (over: Partial<Parameters<typeof closeStack>[0]> = {}) => {
    const seen: string[] = [];
    return {
      seen,
      parts: {
        quiesced: Promise.resolve(),
        disposers: { a: () => void seen.push("disposer.a"), b: () => void seen.push("disposer.b") },
        flusher: async () => void seen.push("flusher"),
        sync: async () => void seen.push("sync"),
        db: async () => void seen.push("db"),
        ...over,
      },
    };
  };

  it("a disposer that throws leaves the others run and the database closed", async () => {
    const t = stack({
      disposers: {
        a: () => {
          throw new Error("unwire threw");
        },
        b: () => void t.seen.push("disposer.b"),
      },
    });
    // MUTATION: the disposers outside attemptEach — the throw leaves closeStack
    // before the database closes.
    await closeStack(t.parts);
    expect(t.seen).toEqual(["disposer.b", "flusher", "sync", "db"]);
    expect(error).toHaveBeenCalledWith("infra.teardown_step_failed", expect.any(Error), {
      step: "a",
    });
  });

  it("a flusher stop that throws synchronously, and one that rejects, still reach the database", async () => {
    const t = stack({
      flusher: () => {
        throw new Error("flusher threw");
      },
      sync: async () => {
        throw new Error("sync rejected");
      },
    });
    await closeStack(t.parts);
    expect(t.seen).toEqual(["disposer.a", "disposer.b", "db"]);
  });

  it("a stop that never settles is named after the budget and the database still closes", async () => {
    const t = stack({ sync: () => new Promise<void>(() => undefined) });
    const closing = closeStack(t.parts);
    await manyTurns();
    jest.advanceTimersByTime(10_000);
    await closing;
    expect(t.seen.at(-1)).toBe("db");
    expect(error).toHaveBeenCalledWith("infra.teardown_outlived", undefined, {
      steps: ["sync engine"],
      budgetMs: 10_000,
    });
  });

  it("the disposers run before the quiesce is awaited, the closes after it", async () => {
    let release!: () => void;
    const t = stack({ quiesced: new Promise<void>(resolve => (release = resolve)) });
    const closing = closeStack(t.parts);
    await manyTurns();
    expect(t.seen).toEqual(["disposer.a", "disposer.b"]);
    release();
    await closing;
    expect(t.seen).toEqual(["disposer.a", "disposer.b", "flusher", "sync", "db"]);
  });
});

/** The initial sync is a tracked job whose waits end at close — not a bare `void (async …)`. */
function initialSyncIsATrackedJob(root: string): boolean {
  const start = root.indexOf("const initialSync = async");
  const run = root.indexOf('lifetime.run("sync.initial"', start);
  const body = root.slice(start, run);
  return start > -1 && run > start && body.includes("lifetime.wait(") && !/void \(async/.test(body);
}

describe("the initial sync is owned by the stack", () => {
  const rootSource = readFileSync(
    join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
    "utf8",
  );

  it('runs as lifetime.run("sync.initial", …) over lifetime.wait(…)', () => {
    expect(rootSource).toContain('lifetime.run("sync.initial"');
    expect(initialSyncIsATrackedJob(rootSource)).toBe(true);
  });

  it("the guard fails on the old shape: a bare void (async …) with timers of its own", () => {
    const old = rootSource
      .replace('lifetime.run("sync.initial", initialSync', "void initialSync(")
      .replace("const initialSync = async (): Promise<void> => {", "void (async () => {")
      .replaceAll("lifetime.wait(", "new Promise(");
    expect(initialSyncIsATrackedJob(old)).toBe(false);
  });
});

describe("CompositionRoot's quiesce and shutdown follow that order", () => {
  const root = readFileSync(
    join(__dirname, "..", "..", "src", "infrastructure", "CompositionRoot.ts"),
    "utf8",
  );
  const quiesceStart = root.indexOf("const quiesce = ");
  const shutdownStart = root.indexOf("const shutdown = async");
  const end = root.indexOf("const infra: LocalFirstInfra = {");
  const quiesce = root.slice(quiesceStart, shutdownStart);
  const shutdown = root.slice(shutdownStart, end);
  const at = (text: string, needle: string) => {
    const i = text.indexOf(needle);
    expect(i).toBeGreaterThan(-1);
    return i;
  };

  it("quiesce hands quiesceStack the lifetime close, every stop, every wait and the undo", () => {
    const call = quiesce.slice(at(quiesce, "quiesceStack({"));
    for (const piece of [
      "self = null",
      "lifetime.close()",
      "senderTrust: () => senderTrust.stop()",
      "retryEvaluator: () => retryEvaluator.stop()",
      "rpc: () => rpc.stop()",
      '"live start": () =>',
      "liveStart.current()?.then(",
      '"lifetime jobs": () => lifetime.idle(',
      '"wipe drain": () => wipeDrainInFlight',
      '"settle pass": () => settleInFlight',
      "undo: { live: undoLive }",
    ]) {
      expect(call).toContain(piece);
    }
  });

  it("shutdown is closeStack over the quiesce, every disposer and the three closes", () => {
    expect(shutdown).toContain("closeStack({");
    expect(shutdown).toContain("quiesced: quiesce()");
    expect(shutdown).toContain("flusher: () => outboxFlusher.stop()");
    expect(shutdown).toContain("sync: () => syncEngine.stop()");
    expect(shutdown).toContain("db: () => db.close()");
  });

  it("every unwire the stack makes is a disposer of shutdown", () => {
    const unwires = [...root.matchAll(/const (unwire\w+) = /g)].map(m => m[1]);
    expect(unwires.length).toBeGreaterThan(10);
    // MUTATION: an unwire left out of the list — a listener outlives the stack.
    // An unwire folded into the history vault's own disposer (`unwireHistory`, which
    // shutdown calls) is disposed with it.
    const historyDisposer = /unwireHistory = \(\) => \{([^}]*)\}/.exec(root)?.[1] ?? "";
    expect(root).toMatch(/\n\s*unwireHistory\(\);/);
    for (const name of unwires) {
      if (historyDisposer.includes(`${name}()`)) continue;
      expect(shutdown).toContain(`: ${name},`);
    }
  });

  it("the infra offers quiesce to the erase paths", () => {
    expect(root).toMatch(/goLive,\s+quiesce,\s+shutdown,/);
  });
});
