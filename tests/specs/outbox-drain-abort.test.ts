/**
 * A drain of the due rows ends with its caller. The guard's drain for the background was left
 * running at the return to the front: its poll (a read on the write lane, a kick that can start a
 * scan) went on every 100 ms to its own deadline, in exactly the seconds after the unlock. Now the
 * caller lets it go (`drainDue`'s signal): it resolves at once and polls and kicks nothing more.
 *
 * MUTATION caught: the abort not heard (the loop polls on to its deadline), or not given by the
 * guard at the return to the front and at its stop.
 *
 * The REAL flusher over the scripted outbox (a row counted due that never goes), and the REAL
 * guard over a fake flusher and the OS's background time.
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
jest.mock("anchat-background-task", () => ({
  beginBackgroundTime: async () => "bg-1",
  endBackgroundTime: () => undefined,
  backgroundSecondsRemaining: async () => null,
  onBackgroundTimeExpired: () => () => undefined,
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { OutboxFlusher } from "@/infrastructure/sync/OutboxFlusher";
import { OutboxLifecycleGuard } from "@/infrastructure/lifecycle/OutboxLifecycleGuard";
import { makeDeps, makeOutbox } from "../helpers/outbox";

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

describe("drainDue lets go when its caller does", () => {
  it("an abort resolves it at once; no poll or kick after it", async () => {
    const outbox = makeOutbox([]);
    let polls = 0;
    // A row due that nothing sends: the drain would poll it to its deadline.
    const counted = {
      ...outbox,
      countDueOrInflight: async () => {
        polls += 1;
        return 1;
      },
    };
    const { deps } = makeDeps(counted as never, async () => ({}));
    const flusher = OutboxFlusher.create(deps as never, { kickDebounceMs: 1 });
    await flusher.start();
    const kick = jest.spyOn(flusher, "kick");
    const abort = new AbortController();
    const started = Date.now();
    const drained = flusher.drainDue(5_000, abort.signal);
    await sleep(250);
    expect(polls).toBeGreaterThan(0);
    abort.abort();
    const result = await drained;
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.aborted).toBe(true);
    const pollsAtAbort = polls;
    const kicksAtAbort = kick.mock.calls.length;
    await sleep(350);
    // MUTATION: the abort not heard — the poll goes on behind its caller.
    expect(polls).toBe(pollsAtAbort);
    expect(kick.mock.calls.length).toBe(kicksAtAbort);
    await flusher.stop();
  });

  it("one aborted before it starts asks nothing", async () => {
    const outbox = makeOutbox([]);
    const ask = jest.fn(async () => 1);
    const { deps } = makeDeps({ ...outbox, countDueOrInflight: ask } as never, async () => ({}));
    const flusher = OutboxFlusher.create(deps as never, { kickDebounceMs: 1 });
    await flusher.start();
    const abort = new AbortController();
    abort.abort();
    expect((await flusher.drainDue(5_000, abort.signal)).aborted).toBe(true);
    expect(ask).not.toHaveBeenCalled();
    await flusher.stop();
  });
});

describe("the guard lets its drain go", () => {
  let signals: AbortSignal[];
  let guard: OutboxLifecycleGuard;
  const fakeFlusher = () =>
    ({
      onQueued: () => () => undefined,
      kick: () => undefined,
      checkConnection: () => undefined,
      drainDue: (_ms: number, signal?: AbortSignal) => {
        signals.push(signal!);
        return new Promise(resolve =>
          signal!.addEventListener("abort", () =>
            resolve({ drained: false, due: 1, waiting: 0, aborted: true }),
          ),
        );
      },
    }) as unknown as OutboxFlusher;

  beforeEach(() => {
    signals = [];
    mockAppState.currentState = "active";
    mockAppState.listeners.clear();
    guard = new OutboxLifecycleGuard(fakeFlusher());
    guard.start();
  });
  afterEach(() => guard.stop());

  it("at the return to the front", async () => {
    mockAppState.set("background");
    await sleep(10);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    // MUTATION: not aborted at the return — the drain polls on in the seconds after the unlock.
    mockAppState.set("active");
    expect(signals[0].aborted).toBe(true);
  });

  it("at its stop", async () => {
    mockAppState.set("background");
    await sleep(10);
    guard.stop();
    expect(signals[0].aborted).toBe(true);
  });
});
