/**
 * When this device evaluates its retries, and what it starts for what waits — the scheduling around `evaluateRetries`.
 */
import { RetryEvaluator } from "@/infrastructure/sync/RetryEvaluator";
import type {
  EvaluateRetriesInput,
  EvaluateRetriesResult,
} from "@/core/use-cases/messages/evaluateRetries";

const none = (): EvaluateRetriesResult => ({
  asked: 0,
  waiting: 0,
  withoutPresence: 0,
  needs: { rosters: [], reopens: [], conversations: [], catchUp: false },
  nextAtMs: null,
});

function harness(answer: (input: EvaluateRetriesInput) => Promise<EvaluateRetriesResult>) {
  const calls: Array<EvaluateRetriesInput["userAction"]> = [];
  const started = {
    rosters: [] as string[],
    reopens: [] as string[],
    keys: [] as string[],
    catchUps: 0,
    flushes: 0,
  };
  let now = 1_000_000;
  const evaluator = new RetryEvaluator({
    evaluate: async input => {
      calls.push(input.userAction);
      return answer(input);
    },
    requestRoster: id => void started.rosters.push(id),
    requestReopen: id => void started.reopens.push(id),
    requestKeys: id => void started.keys.push(id),
    requestCatchUp: () => void started.catchUps++,
    flush: () => void started.flushes++,
    now: () => now,
  });
  return { evaluator, calls, started, advance: (ms: number) => (now += ms) };
}

const flushPromises = () => new Promise(r => jest.requireActual("timers").setImmediate(r));

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("the retry evaluator", () => {
  it("merges kicks, and runs once more for a kick that came while it ran", async () => {
    let release: () => void = () => undefined;
    let first = true;
    const h = harness(
      () =>
        new Promise(resolve => {
          if (!first) return resolve(none());
          first = false;
          release = () => resolve(none());
        }),
    );
    h.evaluator.kick();
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    expect(h.calls).toHaveLength(1);
    // A fact noted while it runs.
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    // MUTATION: two at once — two evaluations queue the same versions twice.
    expect(h.calls).toHaveLength(1);
    release();
    await flushPromises();
    await flushPromises();
    // MUTATION: the kick dropped — a fact noted mid-run is never evaluated.
    expect(h.calls).toHaveLength(2);
  });

  it("evaluates at once for an opened conversation, as a user action for it alone", async () => {
    const h = harness(async () => none());
    h.evaluator.conversationOpened("dm");
    await flushPromises();
    expect(h.calls).toEqual([{ conversationId: "dm" }]);
  });

  it("starts what waits on something only a request starts", async () => {
    const h = harness(async () => ({
      ...none(),
      asked: 1,
      waiting: 2,
      needs: { rosters: ["bob"], reopens: ["eve"], conversations: ["g"], catchUp: false },
    }));
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    expect(h.started).toMatchObject({
      rosters: ["bob"],
      reopens: ["eve"],
      keys: ["g"],
      flushes: 1,
    });
  });

  it("starts a catch-up at most once a minute, and comes back when the minute is up", async () => {
    const h = harness(async () => ({
      ...none(),
      waiting: 1,
      needs: { rosters: [], reopens: [], conversations: [], catchUp: true },
    }));
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    expect(h.started.catchUps).toBe(1);
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    // MUTATION: no throttle — a full sync of every topic on every kick.
    expect(h.started.catchUps).toBe(1);
    const before = h.calls.length;
    h.advance(60_000);
    jest.advanceTimersByTime(60_000);
    await flushPromises();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    // MUTATION: no recheck — a catch-up that did not finish notes nothing,
    // and the version waits for an unrelated event.
    expect(h.calls.length).toBeGreaterThan(before);
    expect(h.started.catchUps).toBe(2);
  });

  it("comes back by itself when a hold passes or a request falls unanswered", async () => {
    let at: number | null = 1_000_000 + 3_600_000;
    const h = harness(async () => ({ ...none(), nextAtMs: at }));
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    expect(h.calls).toHaveLength(1);
    at = null;
    h.advance(3_600_000);
    jest.advanceTimersByTime(3_600_000);
    await flushPromises();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    // MUTATION: the deadline not armed — a held row is asked again only when
    // some unrelated fact happens to be noted.
    expect(h.calls).toHaveLength(2);
  });

  it("never comes back at once for a time already past", async () => {
    const h = harness(async () => ({ ...none(), nextAtMs: 1_000_000 - 5 }));
    h.evaluator.kick();
    jest.advanceTimersByTime(2_000);
    await flushPromises();
    jest.advanceTimersByTime(10_000);
    await flushPromises();
    // MUTATION: a past time armed — a zero-delay timer, an evaluation loop.
    expect(h.calls).toHaveLength(1);
  });

  it("starts nothing once stopped", async () => {
    let release: (r: EvaluateRetriesResult) => void = () => undefined;
    const h = harness(() => new Promise(resolve => (release = resolve)));
    h.evaluator.conversationOpened("dm");
    await flushPromises();
    h.evaluator.stop();
    release({
      ...none(),
      asked: 1,
      needs: { rosters: ["bob"], reopens: [], conversations: [], catchUp: true },
    });
    await flushPromises();
    // MUTATION: no check after the evaluation — a closing stack is asked to
    // refresh, pull and sync.
    expect(h.started).toMatchObject({ rosters: [], catchUps: 0, flushes: 0 });
    h.evaluator.kick();
    jest.advanceTimersByTime(10_000);
    await flushPromises();
    expect(h.calls).toHaveLength(1);
  });
});
