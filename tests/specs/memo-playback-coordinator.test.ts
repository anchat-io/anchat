/**
 * Voice-memo playback coordinator.
 *
 * The whole point of the module is a constraint the device imposes and the code
 * did not: ONE memo plays at a time. Every assertion here traces to that, to the
 * hand-over the coordinator was built to also serve, or to a stated reason in
 * the source — not to whatever the implementation happens to do.
 */
import {
  __resetCoordinatorForTests,
  advanceFrom,
  cycleRate,
  getRate,
  registerMemo,
  releaseSlot,
  subscribeRate,
  takeSlot,
} from "@/features/chats/audio/memoPlaybackCoordinator";

interface Spy {
  played: number;
  paused: number;
  rates: number[];
  /** Every call, in order — so a test can assert what was NOT asked for. */
  calls: string[];
}

function mount(id: string, sentAt: number) {
  const spy: Spy = { played: 0, paused: 0, rates: [], calls: [] };
  const off = registerMemo(id, {
    sentAt,
    play: () => {
      spy.played++;
      spy.calls.push("play");
    },
    pause: () => {
      spy.paused++;
      spy.calls.push("pause");
    },
    setRate: r => {
      spy.rates.push(r);
      spy.calls.push("setRate");
    },
  });
  return { spy, off };
}

beforeEach(() => __resetCoordinatorForTests());

describe("exclusive playback", () => {
  it("pauses the incumbent when another memo takes the slot", () => {
    const a = mount("a", 1);
    const b = mount("b", 2);

    takeSlot("a");
    expect(a.spy.paused).toBe(0);

    takeSlot("b");
    // The whole defect: two speech streams at once, with no way to stop the
    // first except finding its bubble.
    expect(a.spy.paused).toBe(1);
    expect(b.spy.paused).toBe(0);
  });

  it("does not pause a memo re-taking its own slot", () => {
    const a = mount("a", 1);
    takeSlot("a");
    takeSlot("a");
    expect(a.spy.paused).toBe(0);
  });

  it("asks the interrupted memo for NOTHING but a pause", () => {
    // Stated in the source: an interrupted memo keeps its position, so coming
    // back to it resumes rather than restarts. Asserting the exact call
    // sequence is what makes that testable — anything the coordinator gains
    // later that touches the outgoing memo shows up here as an extra entry.
    const a = mount("a", 1);
    takeSlot("a"); // setRate on taking
    a.spy.calls.length = 0;
    takeSlot("b");
    expect(a.spy.calls).toEqual(["pause"]);
  });

  it("survives an incumbent whose player is already gone", () => {
    registerMemo("a", {
      sentAt: 1,
      play: () => {},
      pause: () => {
        throw new Error("released");
      },
      setRate: () => {},
    });
    takeSlot("a");
    // A released native player cannot be paused and does not need to be; the
    // hand-over must still happen.
    expect(() => takeSlot("b")).not.toThrow();
  });
});

describe("auto-advance", () => {
  it("starts the next memo down the chat and pauses nothing else", () => {
    const a = mount("a", 100);
    const b = mount("b", 200);
    const c = mount("c", 300);

    takeSlot("a");
    expect(advanceFrom("a")).toBe(true);
    expect(b.spy.played).toBe(1);
    expect(c.spy.played).toBe(0);
    expect(a.spy.paused).toBe(0); // it already finished; nothing to pause
  });

  it("picks the NEAREST later memo, not the last one", () => {
    const b = mount("b", 200);
    const c = mount("c", 300);
    mount("a", 100);

    expect(advanceFrom("a")).toBe(true);
    expect(b.spy.played).toBe(1);
    expect(c.spy.played).toBe(0);
  });

  it("never advances backwards", () => {
    const a = mount("a", 100);
    mount("b", 200);
    expect(advanceFrom("b")).toBe(false);
    expect(a.spy.played).toBe(0);
  });

  it("stops at the end of the chain", () => {
    mount("a", 100);
    expect(advanceFrom("a")).toBe(false);
  });

  it("only advances to a memo that is actually mounted", () => {
    // A virtualised list may have the next memo off-screen with no player to
    // start. Stopping is the honest answer; the alternative is moving the user
    // somewhere they did not ask to go.
    const a = mount("a", 100);
    const b = mount("b", 200);
    b.off();
    expect(advanceFrom("a")).toBe(false);
  });

  it("cannot hand over to an unregistered memo after unmount", () => {
    const a = mount("a", 100);
    a.off();
    expect(advanceFrom("a")).toBe(false);
  });
});

describe("playback rate", () => {
  it("cycles 1x -> 1.5x -> 2x -> 1x", () => {
    expect(getRate()).toBe(1);
    expect(cycleRate()).toBe(1.5);
    expect(cycleRate()).toBe(2);
    expect(cycleRate()).toBe(1);
  });

  it("applies immediately to the memo that is playing", () => {
    const a = mount("a", 1);
    takeSlot("a");
    cycleRate();
    expect(a.spy.rates).toContain(1.5);
  });

  it("carries to the next memo — the rate is about listening, not one bubble", () => {
    const a = mount("a", 100);
    const b = mount("b", 200);
    takeSlot("a");
    cycleRate(); // 1.5x
    advanceFrom("a");
    expect(b.spy.rates).toContain(1.5);
  });

  it("tells every bubble, so one control does not disagree with another", () => {
    const seen: number[] = [];
    const off = subscribeRate(r => seen.push(r));
    cycleRate();
    cycleRate();
    off();
    cycleRate();
    expect(seen).toEqual([1.5, 2]);
  });
});

describe("slot bookkeeping", () => {
  it("releasing frees the slot so the next take pauses nobody", () => {
    const a = mount("a", 1);
    takeSlot("a");
    releaseSlot("a");
    takeSlot("b");
    expect(a.spy.paused).toBe(0);
  });

  it("unmounting the holder frees the slot", () => {
    const a = mount("a", 1);
    takeSlot("a");
    a.off();

    // Re-mount under the SAME id. If unmounting had left the slot pointing at
    // "a", this fresh registration would be paused by the next take — a bubble
    // that never played being stopped because its predecessor was mid-playback
    // when the list recycled it. Merely asserting takeSlot does not throw
    // proves nothing: the lookup short-circuits on a missing entry either way.
    const again = mount("a", 1);
    takeSlot("b");
    expect(again.spy.calls).toEqual([]);
  });
});
