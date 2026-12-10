/**
 * An opening is not a to-do list (`historyReopenWork.ts`): it runs the jobs a refusal armed, and
 * only those, one after another, each awaited, with no timer anywhere. An opening with nothing
 * owed starts no job and reads nothing; the drain runs only when something was sealed to the
 * inbox since the last one completed.
 *
 * The REAL job registry, the REAL vault (over a key in memory) and its REAL wiring
 * (`wireHistoryVault`) with a drain that counts its calls.
 */
import { randomBytes } from "node:crypto";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import {
  HistoryVault,
  forgetHistoryVault,
  mintInboxKey,
  registerHistoryVault,
} from "@/data/crypto/v2/historyVault";
import { wireHistoryVault } from "@/infrastructure/db/historyDrain";
import {
  armReopenJob,
  armedReopenJobs,
  clearReopenWork,
  registerReopenJob,
  runArmedReopenJobs,
} from "@/infrastructure/db/historyReopenWork";

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

/** A job that settles when the spec says so, and counts its starts. */
function heldJob(): { run: () => Promise<void>; starts: () => number; settle: () => void } {
  let starts = 0;
  const settlers: (() => void)[] = [];
  return {
    run: () => {
      starts += 1;
      return new Promise<void>(resolve => settlers.push(resolve));
    },
    starts: () => starts,
    settle: () => settlers.shift()?.(),
  };
}

const open = () => true;

beforeAll(() => {
  runRngHealthCheck();
  // No timer is ever advanced in this file: a job gated on one would never run.
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
});
afterAll(() => jest.useRealTimers());
beforeEach(() => {
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
});
afterEach(() => {
  clearReopenWork();
  jest.clearAllTimers();
});

describe("an armed job", () => {
  it("runs once: the refusal arms it, the opening runs it, the next opening does not", async () => {
    const job = jest.fn();
    registerReopenJob("owed", { run: job, stillOpen: open });
    await runArmedReopenJobs();
    // MUTATION: a job wired to the opening itself — it runs with nothing owed.
    expect(job).not.toHaveBeenCalled();
    armReopenJob("owed");
    await runArmedReopenJobs();
    expect(job).toHaveBeenCalledTimes(1);
    await runArmedReopenJobs();
    // MUTATION: never disarmed — it runs at every opening.
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("a refusal during its run arms it again for the next opening", async () => {
    const job = jest.fn(() => armReopenJob("again"));
    registerReopenJob("again", { run: job, stillOpen: open });
    armReopenJob("again");
    await runArmedReopenJobs();
    expect(armedReopenJobs()).toEqual(["again"]);
    await runArmedReopenJobs();
    expect(job).toHaveBeenCalledTimes(2);
  });

  it("its vault closed when its turn comes: it stays armed", async () => {
    let isOpen = false;
    const job = jest.fn();
    registerReopenJob("closed", { run: job, stillOpen: () => isOpen, armed: true });
    await runArmedReopenJobs();
    expect(job).not.toHaveBeenCalled();
    isOpen = true;
    await runArmedReopenJobs();
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("armed before it was registered: registered armed", async () => {
    armReopenJob("early");
    const job = jest.fn();
    registerReopenJob("early", { run: job, stillOpen: () => false });
    expect(armedReopenJobs()).toEqual(["early"]);
  });

  it("registered armed with its vault open: run at once, as an opening would", async () => {
    const job = jest.fn();
    registerReopenJob("at-start", { run: job, stillOpen: open, armed: true });
    await flush();
    expect(job).toHaveBeenCalledTimes(1);
  });
});

describe("jobs in order, no timers", () => {
  it("one at a time, each awaited to its settle, with fake timers never advanced", async () => {
    const a = heldJob();
    const b = heldJob();
    registerReopenJob("a", { run: a.run, stillOpen: open });
    registerReopenJob("b", { run: b.run, stillOpen: open });
    armReopenJob("b");
    armReopenJob("a");
    const ran = runArmedReopenJobs();
    await flush();
    // In their order, not the arming's; the second waits for the first.
    expect(a.starts()).toBe(1);
    expect(b.starts()).toBe(0);
    a.settle();
    await flush();
    // MUTATION: a timer reintroduced as a gate — nothing more starts without a tick.
    expect(b.starts()).toBe(1);
    b.settle();
    await ran;
    expect(jest.getTimerCount()).toBe(0);
  });

  it("an opening heard while they run runs the armed ones again after", async () => {
    const a = heldJob();
    registerReopenJob("a", { run: a.run, stillOpen: open, armed: true });
    await flush();
    armReopenJob("a");
    const again = runArmedReopenJobs();
    a.settle();
    await flush();
    expect(a.starts()).toBe(2);
    a.settle();
    await again;
  });

  it("a job that fails is said, and the next one still runs", async () => {
    const after = jest.fn();
    registerReopenJob("fails", {
      run: () => Promise.reject(new Error("boom")),
      stillOpen: open,
    });
    registerReopenJob("after", { run: after, stillOpen: open });
    armReopenJob("fails");
    armReopenJob("after");
    await runArmedReopenJobs();
    expect(after).toHaveBeenCalledTimes(1);
    expect(jest.mocked(logger.error)).toHaveBeenCalledWith(
      "atrest.reopen_job_failed",
      expect.objectContaining({ label: "fails" }),
    );
  });
});

describe("an opening of the vault", () => {
  const ROOT = "0000000000000000";
  let unwire: (() => void) | null = null;
  afterEach(() => {
    unwire?.();
    unwire = null;
    forgetHistoryVault(ROOT);
  });

  async function wired() {
    // A source that hands over a copy at each read, as the device-key module does: the vault
    // zeroes what it holds at every close.
    const key = new Uint8Array(randomBytes(32));
    const inbox = mintInboxKey(key);
    const vault = new HistoryVault(ROOT, inbox.publicKey, inbox.secretSealed, {
      read: async () => key.slice(),
      store: async () => undefined,
      delete: async () => undefined,
    });
    expect(await vault.unlock()).toBe("open");
    registerHistoryVault(vault);
    const drain = jest.fn(async () => ({
      outcome: "drained" as const,
      values: 0,
      batches: 0,
      refused: 0,
    }));
    unwire = wireHistoryVault(vault, {
      holdMediaKey: () => undefined,
      mediaLocked: () => undefined,
      drain,
      keyRefused: () => undefined,
    });
    await flush();
    return { vault, drain };
  }

  it("with nothing owed: no job, no drain, nothing said", async () => {
    const { vault, drain } = await wired();
    // The process's first drain: an earlier one may have left inbox values.
    expect(drain).toHaveBeenCalledTimes(1);
    const job = jest.fn();
    registerReopenJob("upkeep", { run: job, stillOpen: () => vault.isOpen() });
    jest.mocked(logger.info).mockClear();
    vault.lock();
    expect(await vault.unlock()).toBe("open");
    await flush();
    // MUTATION: the drain run at every opening — its read at every return.
    expect(drain).toHaveBeenCalledTimes(1);
    expect(job).not.toHaveBeenCalled();
    expect(jest.mocked(logger.info).mock.calls.filter(([e]) => e === "atrest.reopen_work")).toEqual(
      [],
    );
  });

  it("drained only when something was sealed closed, then once", async () => {
    const { vault, drain } = await wired();
    vault.lock();
    // A value arrives while the vault is closed: sealed to the inbox.
    vault.seal(new TextEncoder().encode("arrived locked"));
    expect(await vault.unlock()).toBe("open");
    await flush();
    // MUTATION: the inbox seal not counted — the value stays in the inbox form.
    expect(drain).toHaveBeenCalledTimes(2);
    vault.lock();
    expect(await vault.unlock()).toBe("open");
    await flush();
    expect(drain).toHaveBeenCalledTimes(2);
  });

  it("a drain the lock stopped is owed again", async () => {
    const { vault, drain } = await wired();
    vault.lock();
    vault.seal(new TextEncoder().encode("arrived locked"));
    drain.mockResolvedValueOnce({ outcome: "locked" as never, values: 0, batches: 0, refused: 0 });
    expect(await vault.unlock()).toBe("open");
    await flush();
    expect(vault.inboxOwed()).toBe(true);
    vault.lock();
    expect(await vault.unlock()).toBe("open");
    await flush();
    expect(drain).toHaveBeenCalledTimes(3);
    expect(vault.inboxOwed()).toBe(false);
  });
});

describe("each refusal arms its own job (sources)", () => {
  const src = (p: string) =>
    require("node:fs").readFileSync(`${__dirname}/../../src/${p}`, "utf8") as string;
  const arms = (file: string, job: string, after: RegExp) => {
    const text = src(file);
    const at = text.search(after);
    expect(at).toBeGreaterThan(-1);
    // MUTATION: the arming dropped — the debt waits for its long floor, or for nothing.
    expect(text.slice(at, at + 600)).toContain(`armReopenJob(REOPEN_JOBS.${job})`);
  };

  it("a delivery or an outbox row that met the closed vault", () => {
    arms(
      "infrastructure/delivery/DepositScheduler.ts",
      "historyWaits",
      /if \(err instanceof HistoryLockedError\) \{\s*armReopenJob/,
    );
    arms(
      "infrastructure/sync/OutboxFlusher.ts",
      "historyWaits",
      /if \(wait\.reason === HISTORY_LOCKED_REASON\)/,
    );
  });

  it("a kept event parked for the lock, or met it on a retry lane", () => {
    const pipeline = "infrastructure/delivery/depositPipeline.ts";
    arms(pipeline, "keptDeliveries", /lane: "retry", rows: opened\.length/);
    arms(pipeline, "keptDeliveries", /lane: "parked", rows: rows\.length/);
    arms(pipeline, "keptDeliveries", /if \(reason === "history-locked"\)/);
  });

  it("the group log and the account signature's signers", () => {
    const glog = "infrastructure/grouplog/GroupLogRuntime.ts";
    arms(glog, "groupLog", /"glog\.sibling_follows_locked"/);
    arms(glog, "groupLog", /"glog\.read_for_key_locked"/);
    arms(glog, "groupLog", /"glog\.rejoin_request_waits_unlock"/);
    const root = "infrastructure/CompositionRoot.ts";
    arms(root, "rosterRebuilds", /"roster\.rebuild_waits_unlock"/);
    arms(root, "groupDepartures", /"groupState\.departure_drain_waits_unlock"/);
    arms(root, "groupRekeys", /"groupState\.rekey_drain_waits_unlock"/);
    arms(root, "sessionEnds", /"device_session\.end_waits_unlock"/);
    arms(root, "thumbnails", /thumbnailsAwaitingUnlock\.add\(attachmentId\);/);
    expect(src(root)).toMatch(/owed: \(\) => armReopenJob\(REOPEN_JOBS\.owedOwnCopies\)/);
  });

  it("nothing is wired to the opening itself", () => {
    const root = src("infrastructure/CompositionRoot.ts");
    expect(root).not.toMatch(/afterHistoryReopen/);
    expect(root).not.toMatch(/emitter\.on\(HISTORY_UNLOCKED,/);
  });
});
