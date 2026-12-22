/**
 * The order of a start (`ArrivalsFirst`): upkeep asked while a read of the mailbox is expected
 * or running runs when that read ends, in the order asked; with nothing held, on the next
 * macrotask; the holds end by themselves at one bound an episode, counted from the first; a
 * pull's hold ends the expected one without releasing anything between the two; a closed stack
 * drops what is queued.
 */
import { ArrivalsFirst } from "@/infrastructure/delivery/servingOrder";

const BOUND = 30_000;

function gate() {
  const ran: string[] = [];
  let released = 0;
  const arrivals = new ArrivalsFirst({
    after: (ms, fn) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
    boundMs: BOUND,
    released: () => {
      released += 1;
    },
  });
  const ask = (name: string) => arrivals.after(() => void ran.push(name));
  return { arrivals, ran, ask, released: () => released };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

describe("upkeep waits for the arrived messages", () => {
  it("work asked under a hold runs only when it ends, in the order asked", async () => {
    const { arrivals, ran, ask, released } = gate();
    const end = arrivals.hold("pull");
    ask("profile");
    ask("prekeys");
    await jest.advanceTimersByTimeAsync(1_000);
    // MUTATION: the hold not looked at — upkeep runs beside the first pull.
    expect(ran).toEqual([]);
    end();
    // MUTATION: the queue run newest first — the order asked is not kept.
    expect(ran).toEqual(["profile", "prekeys"]);
    expect(released()).toBe(1);
    end();
    expect(released()).toBe(1);
  });

  it("with nothing held, work runs on the next macrotask, never inside the caller", async () => {
    const { ran, ask, arrivals } = gate();
    ask("retries");
    // MUTATION: run at once — a hold taken by a later listener of the same event comes too late.
    expect(ran).toEqual([]);
    // A listener of the same event takes its hold before the decision.
    const end = arrivals.hold("pull");
    await jest.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    end();
    expect(ran).toEqual(["retries"]);

    ask("later");
    await jest.advanceTimersByTimeAsync(0);
    expect(ran).toEqual(["retries", "later"]);
  });

  it("a hold ends by itself at its bound", async () => {
    const { arrivals, ran, ask } = gate();
    arrivals.hold("pull");
    ask("profile");
    await jest.advanceTimersByTimeAsync(BOUND - 1);
    expect(ran).toEqual([]);
    // MUTATION: no bound — a pull that never ends holds upkeep for the whole session.
    await jest.advanceTimersByTimeAsync(1);
    expect(ran).toEqual(["profile"]);
  });

  it("a pull's hold ends the expected one: upkeep follows the pull, not the expectation", async () => {
    const { arrivals, ran, ask } = gate();
    arrivals.hold("expected");
    ask("profile");
    await jest.advanceTimersByTimeAsync(0);
    const endPull = arrivals.hold("pull");
    // MUTATION: the expected hold kept — upkeep waits its full bound after the pull ended.
    endPull();
    expect(ran).toEqual(["profile"]);
  });

  it("a pull that takes over from the expected hold ends at the first hold's bound, never later", async () => {
    const { arrivals, ran, ask, released } = gate();
    arrivals.hold("expected");
    ask("prekeys");
    await jest.advanceTimersByTimeAsync(10_000);
    // MUTATION: the expected hold ended before the pull's is taken — upkeep runs the moment the
    //   pull begins.
    arrivals.hold("pull");
    await jest.advanceTimersByTimeAsync(0);
    expect(ran).toEqual([]);
    expect(released()).toBe(0);
    // MUTATION: a bound for each hold — upkeep held 30 s from the pull, 40 s from the first.
    await jest.advanceTimersByTimeAsync(BOUND - 10_000);
    expect(ran).toEqual(["prekeys"]);
    expect(released()).toBe(1);
  });

  it("a closed stack drops what is queued, and nothing asked after runs", async () => {
    const { arrivals, ran, ask } = gate();
    const end = arrivals.hold("pull");
    ask("profile");
    await jest.advanceTimersByTimeAsync(0);
    arrivals.dispose();
    end();
    ask("after");
    await jest.advanceTimersByTimeAsync(BOUND);
    // MUTATION: dispose runs the queue — upkeep acts on a stack that is closing.
    expect(ran).toEqual([]);
  });
});
