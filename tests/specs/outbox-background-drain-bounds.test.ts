/**
 * The drains a row queued behind starts are bounded: by what they can send, by
 * a budget of background time until the app comes back, and by the foreground.
 *
 * The OS may never refuse background time (the APK's push service keeps the
 * process in the foreground state), so the guard bounds itself: a write queued
 * during a drain chains one more round, a round that reached its deadline with
 * rows still due chains none, and all rounds together hold at most the budget.
 *
 * The guard is real; the flusher is a fake whose drains end when the spec says,
 * and the clock is the spec's.
 */
const mockAppState = {
  currentState: "active" as string,
  listeners: new Set<(next: string) => void>(),
  addEventListener(_type: string, fn: (next: string) => void) {
    this.listeners.add(fn);
    return { remove: () => this.listeners.delete(fn) };
  },
  set(next: string) {
    this.currentState = next;
    for (const fn of [...this.listeners]) fn(next);
  },
};

jest.mock("react-native", () => ({
  ...jest.requireActual("react-native"),
  get AppState() {
    return mockAppState;
  },
}));

const mockBackground = { held: new Set<string>(), begins: 0 };

jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => {
    mockBackground.begins += 1;
    const id = `bg-${mockBackground.begins}`;
    mockBackground.held.add(id);
    return id;
  },
  endBackgroundTime: (id: string) => void mockBackground.held.delete(id),
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { logger } from "@/infrastructure/logger";

type DrainResult = { drained: boolean; due: number; waiting: number };
const DRAINED: DrainResult = { drained: true, due: 0, waiting: 0 };
const DEADLINE_WITH_ROWS_DUE: DrainResult = { drained: false, due: 1, waiting: 1 };

class FakeFlusher {
  readonly listeners = new Set<() => void>();
  readonly rounds: { timeoutMs: number; finish: (r: DrainResult) => void }[] = [];
  readonly kick = jest.fn();
  readonly checkConnection = jest.fn();
  onQueued(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  drainDue(timeoutMs: number): Promise<DrainResult> {
    return new Promise(finish => this.rounds.push({ timeoutMs, finish }));
  }
  /** A write queued: `outbox_changed`. */
  queue(): void {
    for (const fn of [...this.listeners]) fn();
  }
}

const settle = () => new Promise(r => setImmediate(r));
let now = 0;

function setUp() {
  const flusher = new FakeFlusher();
  const guard = new OutboxLifecycleGuard(flusher as never, {
    backgroundTimeoutMs: 25_000,
    backgroundBudgetMs: 60_000,
  });
  guard.start();
  /** End the latest round after `ms` of the spec's clock. */
  const finish = async (result: DrainResult, ms = 1000) => {
    now += ms;
    flusher.rounds[flusher.rounds.length - 1].finish(result);
    await settle();
  };
  return { flusher, guard, finish };
}

beforeEach(() => {
  now = 1_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  mockAppState.currentState = "active";
  mockAppState.listeners.clear();
  mockBackground.held.clear();
  mockBackground.begins = 0;
  jest.clearAllMocks();
});

afterEach(() => jest.restoreAllMocks());

describe("drains in background time", () => {
  it("chains one more round for writes queued during a drain, then stops", async () => {
    const { flusher, finish } = setUp();
    mockAppState.set("background");
    await settle();
    expect(flusher.rounds).toHaveLength(1);

    // Two writes while the drain at leaving runs: one round more, not two.
    flusher.queue();
    flusher.queue();
    await finish(DRAINED);
    expect(flusher.rounds).toHaveLength(2);
    await finish(DRAINED);
    expect(flusher.rounds).toHaveLength(2);
    expect(mockBackground.held.size).toBe(0);

    // A later write starts its own.
    flusher.queue();
    await settle();
    expect(flusher.rounds).toHaveLength(3);
  });

  it("chains none after a round that reached its deadline with rows still due", async () => {
    const { flusher, finish } = setUp();
    mockAppState.set("background");
    await settle();
    flusher.queue();
    // MUTATION: chained anyway — with the socket down, round after round
    // watches the same unsendable row for its full window.
    await finish(DEADLINE_WITH_ROWS_DUE, 25_000);
    expect(flusher.rounds).toHaveLength(1);
    expect(mockBackground.held.size).toBe(0);
  });

  it("holds no more than the budget until the app comes back", async () => {
    const { flusher, finish } = setUp();
    mockAppState.set("background");
    await settle();
    expect(flusher.rounds[0].timeoutMs).toBe(25_000);

    flusher.queue();
    await finish(DRAINED, 25_000);
    expect(flusher.rounds[1].timeoutMs).toBe(25_000);
    flusher.queue();
    await finish(DRAINED, 25_000);
    // What is left of the budget, not a full window.
    expect(flusher.rounds[2].timeoutMs).toBe(10_000);
    flusher.queue();
    await finish(DRAINED, 10_000);

    // Spent: the chained round and any later write ask for no time.
    // MUTATION: no budget — writes arriving every few seconds hold the process forever.
    expect(flusher.rounds).toHaveLength(3);
    flusher.queue();
    await settle();
    expect(flusher.rounds).toHaveLength(3);
    expect(mockBackground.begins).toBe(3);
    expect(logger.info).toHaveBeenCalledWith("outbox.background_budget_spent", {
      held_ms: 60_000,
    });

    // Back in front, the budget starts over for the next time the app leaves.
    mockAppState.set("active");
    mockAppState.set("background");
    await settle();
    expect(flusher.rounds).toHaveLength(4);
    expect(flusher.rounds[3].timeoutMs).toBe(25_000);
  });

  it("chains nothing once the app is back in front", async () => {
    const { flusher, finish } = setUp();
    mockAppState.set("background");
    await settle();
    flusher.queue();
    mockAppState.set("active");
    expect(flusher.kick).toHaveBeenCalledTimes(1);
    await finish(DRAINED);
    expect(flusher.rounds).toHaveLength(1);
    // In front, a write is the flusher's own kick's: no background time.
    flusher.queue();
    await settle();
    expect(flusher.rounds).toHaveLength(1);
    expect(mockBackground.begins).toBe(1);
  });
});
