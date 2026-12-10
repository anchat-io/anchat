/**
 * The work a history vault's opening asks for that the screen does not show waits for the
 * screen's own reads, and then runs one job at a time (`historyReopenWork.ts`): the opening
 * no longer queues every job's turns on the write lane at once, ahead of the rows on screen.
 */
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { logger } from "@/infrastructure/logger";
import {
  afterHistoryReopen,
  clearReopenWork,
  REOPEN_JOB_SLICE_MS,
  REOPEN_SETTLE_MS,
  reopenTimersHeld,
  reopenWorkQueued,
} from "@/infrastructure/db/historyReopenWork";

const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};
const tick = async (ms: number) => {
  jest.advanceTimersByTime(ms);
  await flush();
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
  jest.useFakeTimers({ doNotFake: ["nextTick", "queueMicrotask", "setImmediate"] });
});
afterAll(() => {
  jest.useRealTimers();
});
beforeEach(() => {
  for (const level of ["info", "warn", "error"] as const) jest.mocked(logger[level]).mockClear();
});
afterEach(() => {
  clearReopenWork();
  jest.clearAllTimers();
});

describe("the opening's own work", () => {
  it("waits for the screen's reads: nothing starts before REOPEN_SETTLE_MS", async () => {
    const job = jest.fn();
    afterHistoryReopen("job", open, job);
    // MUTATION: run at the opening — its turns queue ahead of the rows on screen.
    expect(job).not.toHaveBeenCalled();
    await tick(REOPEN_SETTLE_MS - 1);
    expect(job).not.toHaveBeenCalled();
    await tick(1);
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("runs one job at a time: the next starts when the one before has settled", async () => {
    const a = heldJob();
    const b = heldJob();
    afterHistoryReopen("a", open, a.run);
    afterHistoryReopen("b", open, b.run);
    await tick(REOPEN_SETTLE_MS);
    expect(a.starts()).toBe(1);
    expect(b.starts()).toBe(0);
    a.settle();
    await flush();
    // A timer turn between two jobs: the screen can draw.
    expect(b.starts()).toBe(0);
    await tick(0);
    expect(b.starts()).toBe(1);
  });

  it("a job waiting on the network lets the next one start after REOPEN_JOB_SLICE_MS", async () => {
    const slow = heldJob();
    const next = jest.fn();
    afterHistoryReopen("slow", open, slow.run);
    afterHistoryReopen("next", open, next);
    await tick(REOPEN_SETTLE_MS);
    await tick(REOPEN_JOB_SLICE_MS - 1);
    expect(next).not.toHaveBeenCalled();
    await tick(1);
    await tick(0);
    expect(next).toHaveBeenCalledTimes(1);
    expect(slow.starts()).toBe(1);
  });

  it("what the person waits on goes ahead of the account's upkeep", async () => {
    const order: string[] = [];
    afterHistoryReopen("upkeep", open, () => order.push("upkeep"));
    afterHistoryReopen("drain", open, () => order.push("drain"), "first");
    afterHistoryReopen("deliveries", open, () => order.push("deliveries"), "first");
    await tick(REOPEN_SETTLE_MS);
    for (let i = 0; i < 3; i += 1) await tick(0);
    expect(order).toEqual(["drain", "deliveries", "upkeep"]);
  });

  it("a job whose vault closed before its turn does not run (the next opening asks again)", async () => {
    let vaultOpen = true;
    const job = jest.fn();
    afterHistoryReopen("job", () => vaultOpen, job);
    vaultOpen = false;
    await tick(REOPEN_SETTLE_MS);
    expect(job).not.toHaveBeenCalled();
    expect(reopenWorkQueued()).toBe(0);
  });

  it("the same job asked again before it ran is one job", async () => {
    const job = jest.fn();
    afterHistoryReopen("job", open, job);
    afterHistoryReopen("job", open, job);
    expect(reopenWorkQueued()).toBe(1);
    await tick(REOPEN_SETTLE_MS);
    await tick(0);
    expect(job).toHaveBeenCalledTimes(1);
  });

  it("a job that fails is said by name, and the rest still run", async () => {
    const after = jest.fn();
    afterHistoryReopen("fails", open, () => {
      throw new Error("boom");
    });
    afterHistoryReopen("after", open, after);
    await tick(REOPEN_SETTLE_MS);
    await tick(0);
    expect(after).toHaveBeenCalledTimes(1);
    const failed = jest
      .mocked(logger.error)
      .mock.calls.filter(([e]) => e === "atrest.reopen_job_failed");
    expect(failed).toHaveLength(1);
    expect(failed[0][1]).toMatchObject({ label: "fails" });
  });

  it("says what ran, how long each waited, and leaves no timer behind", async () => {
    afterHistoryReopen("one", open, () => undefined);
    await tick(REOPEN_SETTLE_MS);
    await tick(0);
    const said = jest.mocked(logger.info).mock.calls.filter(([e]) => e === "atrest.reopen_work");
    expect(said).toHaveLength(1);
    expect(said[0][1]).toMatchObject({ jobs: [["one", REOPEN_SETTLE_MS, 0]], skipped: 0 });
    expect(reopenTimersHeld()).toBe(0);
  });
});
