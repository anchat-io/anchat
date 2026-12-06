/**
 * The departure drain is woken at the time a resting debt falls due, not read
 * on every settle: an iPhone logged a seed load and
 * `departures_drained {"waiting":"not-yet"}` dozens of times a minute.
 */
const mockInfo = jest.fn();
jest.mock("@/infrastructure/logger", () => ({
  logger: {
    info: (...a: unknown[]) => mockInfo(...a),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import type { DrainGroupDeparturesResult } from "@/core/use-cases/groupState/drainGroupDepartures";
import {
  DEPARTURE_WAKE_MAX_MS,
  GroupDepartureDrainRunner,
} from "@/infrastructure/sync/groupDepartureDrainRunner";

const T0 = Date.parse("2026-11-08T10:00:00.000Z");

const resting = (nextCheckAt: string | null): DrainGroupDeparturesResult => ({
  proposed: [],
  paid: [],
  waiting: nextCheckAt ? [{ conversationId: "g1", outcome: "not-yet" }] : [],
  nextCheckAt,
});

function harness(results: Array<DrainGroupDeparturesResult | null>) {
  // Past the script, a pass finds nothing owed: an extra pass is counted, not thrown.
  const pass = jest.fn(async () => (results.length > 0 ? results.shift()! : resting(null)));
  const jobs: Array<Promise<void>> = [];
  const runner = new GroupDepartureDrainRunner({
    pass,
    onDrained: jest.fn(),
    startJob: (_label, work) => {
      jobs.push(work());
    },
    nowMs: () => Date.now(),
  });
  return { runner, pass, jobs };
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(T0);
  mockInfo.mockReset();
});
afterEach(() => {
  jest.useRealTimers();
});

describe("GroupDepartureDrainRunner", () => {
  it("wakes the drain when the resting debt falls due, and not before", async () => {
    const due = new Date(T0 + 5 * 60_000).toISOString();
    const h = harness([resting(due), resting(null)]);
    await h.runner.run();
    expect(h.pass).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(5 * 60_000 - 1);
    expect(h.pass).toHaveBeenCalledTimes(1);
    // MUTATION: no timer armed from `nextCheckAt` — the debt waits for the next
    // settle, however long that is.
    jest.advanceTimersByTime(1);
    expect(h.pass).toHaveBeenCalledTimes(2);
    await Promise.all(h.jobs);
  });

  it("keeps one timer: each pass replaces it, and a pass with nothing timed clears it", async () => {
    const h = harness([
      resting(new Date(T0 + 60_000).toISOString()),
      resting(new Date(T0 + 120_000).toISOString()),
      resting(null),
    ]);
    await h.runner.run();
    await h.runner.run();
    await h.runner.run();
    // MUTATION: arm without clearing the previous timer — the old wakes still fire.
    jest.advanceTimersByTime(10 * 60_000);
    expect(h.pass).toHaveBeenCalledTimes(3);
  });

  it("never sets the wake further than its bound", async () => {
    const h = harness([resting(new Date(T0 + 30 * 24 * 3_600_000).toISOString()), resting(null)]);
    await h.runner.run();
    jest.advanceTimersByTime(DEPARTURE_WAKE_MAX_MS);
    expect(h.pass).toHaveBeenCalledTimes(2);
    await Promise.all(h.jobs);
  });

  it("stopped with the stack: the wake does not fire", async () => {
    const h = harness([resting(new Date(T0 + 60_000).toISOString())]);
    await h.runner.run();
    h.runner.stop();
    jest.advanceTimersByTime(10 * 60_000);
    expect(h.pass).toHaveBeenCalledTimes(1);
  });

  it("single-flight: a settle and the wake asking at once run one pass", async () => {
    const h = harness([resting(null)]);
    await Promise.all([h.runner.run(), h.runner.run()]);
    expect(h.pass).toHaveBeenCalledTimes(1);
  });

  it("says nothing for a pass where every debt only rests, and speaks for anything else", async () => {
    const h = harness([
      resting(new Date(T0 + 60_000).toISOString()),
      {
        proposed: [],
        paid: [],
        waiting: [{ conversationId: "g1", outcome: "another-signer" }],
        nextCheckAt: null,
      },
    ]);
    await h.runner.run();
    // MUTATION: log every pass — the "not-yet" line dozens of times a minute.
    expect(mockInfo).not.toHaveBeenCalledWith("groupState.departures_drained", expect.anything());
    await h.runner.run();
    expect(mockInfo).toHaveBeenCalledWith("groupState.departures_drained", {
      proposed: 0,
      paid: "",
      waiting: "another-signer",
    });
  });
});
