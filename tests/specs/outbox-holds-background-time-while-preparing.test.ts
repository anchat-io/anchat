/**
 * Work that will queue outbox rows when it settles (a join request's grants, set going by the
 * server's answer) holds background time while the app is not on screen, and the rows it
 * queued are sent in that same time.
 *
 * The answer can arrive after Home. The drain at leaving found nothing due and gave its time
 * back; iOS then suspended the app before the grants were prepared, so nothing was queued and
 * nothing was sent until the app was opened again.
 *
 * The guard is real; the flusher is a fake whose drains end when the spec says, the work is a
 * promise the spec settles, and the clock is the spec's.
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

const mockBackground = {
  held: new Set<string>(),
  names: [] as string[],
  begins: 0,
  /** Whether the OS gives time to the next ask; false: none left (`E_BG_DENIED`). */
  grants: true,
};

jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async (name: string) => {
    mockBackground.begins += 1;
    mockBackground.names.push(name);
    if (!mockBackground.grants) throw new Error("E_BG_DENIED");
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

/** Work the spec settles: `queueRows` is the grants' rows being written as it ends. */
function work(flusher: FakeFlusher) {
  let settle!: () => void;
  let fail!: (err: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  return {
    promise,
    /** The rows are queued, then the work settles. */
    queueRowsAndSettle: () => {
      flusher.queue();
      settle();
    },
    settle: () => settle(),
    fail: (err: Error) => fail(err),
  };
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
  /** End the latest drain after `ms` of the spec's clock. */
  const finish = async (result: DrainResult, ms = 1000) => {
    now += ms;
    flusher.rounds[flusher.rounds.length - 1].finish(result);
    await settle();
  };
  /** The app leaves and its drain at leaving finds nothing due. */
  const leave = async () => {
    mockAppState.set("background");
    await settle();
    await finish(DRAINED);
  };
  return { flusher, guard, finish, leave };
}

beforeEach(() => {
  now = 1_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  mockAppState.currentState = "active";
  mockAppState.listeners.clear();
  mockBackground.held.clear();
  mockBackground.names = [];
  mockBackground.begins = 0;
  mockBackground.grants = true;
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("work that queues rows, prepared while the app is not on screen", () => {
  it("holds background time until the work has queued its rows, sends them in it, then releases", async () => {
    const { flusher, guard, finish, leave } = setUp();
    await leave();
    expect(mockBackground.held.size).toBe(0);

    // The answer arrives behind: the preparation holds time of its own.
    // MUTATION: no hold — iOS suspends the app mid-preparation, nothing is queued.
    const grant = work(flusher);
    guard.holdWhilePreparing("join-grant", grant.promise);
    await settle();
    expect(mockBackground.held.size).toBe(1);
    expect(mockBackground.names[1]).toBe("outbox-preparing");
    expect(flusher.rounds).toHaveLength(1);

    // Prepared: its rows are drained in the same time, not in a round asking again.
    now += 3000;
    grant.queueRowsAndSettle();
    await settle();
    expect(flusher.rounds).toHaveLength(2);
    expect(flusher.rounds[1].timeoutMs).toBe(22_000);
    expect(mockBackground.held.size).toBe(1);
    expect(mockBackground.begins).toBe(2);
    expect(flusher.checkConnection).toHaveBeenCalledTimes(1);

    await finish(DRAINED);
    expect(mockBackground.held.size).toBe(0);
    expect(flusher.rounds).toHaveLength(2);
    expect(logger.info).toHaveBeenCalledWith(
      "outbox.held_while_preparing",
      expect.objectContaining({ work: ["join-grant"], settled: true, queued: true }),
    );
  });

  it("gives the time back at once when the work settles with nothing to queue, or fails", async () => {
    const { flusher, guard, leave } = setUp();
    await leave();

    const nothing = work(flusher);
    guard.holdWhilePreparing("join-grant", nothing.promise);
    await settle();
    expect(mockBackground.held.size).toBe(1);
    nothing.settle();
    await settle();
    expect(mockBackground.held.size).toBe(0);
    expect(flusher.rounds).toHaveLength(1);

    const failing = work(flusher);
    guard.holdWhilePreparing("join-grant", failing.promise);
    await settle();
    expect(mockBackground.held.size).toBe(1);
    failing.fail(new Error("roster unreadable"));
    await settle();
    expect(mockBackground.held.size).toBe(0);
    expect(flusher.rounds).toHaveLength(1);
  });

  it("holds nothing while the app is on screen", async () => {
    const { flusher, guard } = setUp();
    const grant = work(flusher);
    guard.holdWhilePreparing("join-grant", grant.promise);
    await settle();
    grant.queueRowsAndSettle();
    await settle();
    // In front, the flusher's own kick sends the rows.
    expect(mockBackground.begins).toBe(0);
    expect(flusher.rounds).toHaveLength(0);
  });

  it("holds for the rest of the work when the app leaves before it settles", async () => {
    const { flusher, guard, finish } = setUp();
    const grant = work(flusher);
    guard.holdWhilePreparing("join-grant", grant.promise);
    await settle();
    expect(mockBackground.begins).toBe(0);

    // The drain at leaving finds nothing due; the work still runs: a round holds for it.
    // MUTATION: only work handed behind is held — the time is let go mid-preparation.
    mockAppState.set("background");
    await settle();
    await finish(DRAINED);
    expect(mockBackground.held.size).toBe(1);
    expect(mockBackground.names).toEqual(["outbox-drain", "outbox-preparing"]);

    grant.queueRowsAndSettle();
    await settle();
    expect(flusher.rounds).toHaveLength(2);
    await finish(DRAINED);
    expect(mockBackground.held.size).toBe(0);
  });

  it("covers work that settles during the drain at leaving with that drain's chained round", async () => {
    const { flusher, guard, finish } = setUp();
    const grant = work(flusher);
    guard.holdWhilePreparing("join-grant", grant.promise);
    mockAppState.set("background");
    await settle();
    grant.queueRowsAndSettle();
    await settle();
    await finish(DRAINED);
    // One round more for the rows, none for work already settled.
    expect(flusher.rounds).toHaveLength(2);
    expect(mockBackground.names).toEqual(["outbox-drain", "outbox-drain"]);
    await finish(DRAINED);
    expect(mockBackground.held.size).toBe(0);
  });

  it("refused background time: nothing is held, and the rows wait as before", async () => {
    const { flusher, guard, leave } = setUp();
    await leave();
    mockBackground.grants = false;

    const grant = work(flusher);
    guard.holdWhilePreparing("join-grant", grant.promise);
    await settle();
    expect(mockBackground.held.size).toBe(0);
    // Refused once, not asked again and again for the same work.
    expect(mockBackground.begins).toBe(2);

    // Its rows, queued later, ask for time as any row queued behind does.
    grant.queueRowsAndSettle();
    await settle();
    expect(mockBackground.begins).toBe(3);
    expect(flusher.rounds).toHaveLength(1);

    // Back in front, the flusher is kicked as before.
    mockAppState.set("active");
    expect(flusher.kick).toHaveBeenCalledTimes(1);
  });
});

describe("the hold's bounds", () => {
  it("holds no longer than the budget left, and starts no round after work that outlasted it", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "Date", "nextTick", "queueMicrotask"] });
    const { flusher, guard, finish, leave } = setUp();
    // 45 s of the budget spent: 1 s leaving, two rounds for rows queued behind.
    await leave();
    flusher.queue();
    await settle();
    await finish(DRAINED, 22_000);
    flusher.queue();
    await settle();
    await finish(DRAINED, 22_000);
    expect(mockBackground.held.size).toBe(0);

    const stuck = work(flusher);
    guard.holdWhilePreparing("join-grant", stuck.promise);
    await settle();
    expect(mockBackground.held.size).toBe(1);

    // What is left of the budget, not a full window.
    // MUTATION: a full window — the hold runs past the budget.
    jest.advanceTimersByTime(14_999);
    await settle();
    expect(mockBackground.held.size).toBe(1);
    now += 15_000;
    jest.advanceTimersByTime(1);
    await settle();
    expect(mockBackground.held.size).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(
      "outbox.held_while_preparing",
      expect.objectContaining({ settled: false }),
    );
    // MUTATION: chained on — work that never settles asks round after round.
    expect(mockBackground.begins).toBe(4);

    // Spent: further work handed behind asks for no time.
    guard.holdWhilePreparing("join-grant", work(flusher).promise);
    await settle();
    expect(mockBackground.begins).toBe(4);
    expect(logger.info).toHaveBeenCalledWith("outbox.background_budget_spent", {
      held_ms: 60_000,
    });
  });

  it("work that outlasts a round's window is not held for again in a round after it", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "Date", "nextTick", "queueMicrotask"] });
    const { flusher, guard, leave } = setUp();
    await leave();
    const stuck = work(flusher);
    guard.holdWhilePreparing("join-grant", stuck.promise);
    await settle();
    expect(mockBackground.held.size).toBe(1);

    now += 25_000;
    jest.advanceTimersByTime(25_000);
    await settle();
    // MUTATION: chained on — work that never settles holds round after round to the budget.
    expect(mockBackground.held.size).toBe(0);
    expect(mockBackground.begins).toBe(2);

    // Its rows, if it ever queues them, ask for time as any row queued behind does.
    stuck.queueRowsAndSettle();
    await settle();
    expect(mockBackground.begins).toBe(3);
  });

  it("one round holds for every piece of work at once, never one hold each", async () => {
    const { flusher, guard, leave, finish } = setUp();
    await leave();
    const a = work(flusher);
    const b = work(flusher);
    guard.holdWhilePreparing("join-grant", a.promise);
    guard.holdWhilePreparing("join-grant", b.promise);
    await settle();
    expect(mockBackground.held.size).toBe(1);

    a.queueRowsAndSettle();
    await settle();
    expect(mockBackground.held.size).toBe(1);
    expect(flusher.rounds).toHaveLength(1);
    b.queueRowsAndSettle();
    await settle();
    expect(flusher.rounds).toHaveLength(2);
    await finish(DRAINED);
    expect(mockBackground.held.size).toBe(0);
    expect(mockBackground.begins).toBe(2);
  });
});
