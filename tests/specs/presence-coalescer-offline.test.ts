/**
 * OFFLINE is the privacy guarantee, so the
 * coalescer must never be the reason a backgrounded or ghosted device still
 * looks online.
 *
 *   1. OFFLINE is never deduped: `delivered` is what the coalescer saw land, not
 *      proof of what peers hold.
 *   2. `cancelPending` (the lifecycle effect re-keying) never drops a request
 *      that is already DUE — an urgent OFFLINE queued behind a flight.
 *   3. An urgent OFFLINE does not wait behind a delivery in the air: it leaves
 *      at once, and again when that delivery lands, so the last thing peers
 *      were told is OFFLINE.
 */
import { PresenceCoalescer, type PresenceStatus } from "@/shared/presenceCoalescer";

const SETTLE_MS = 1500;

class ManualTimers {
  private now = 0;
  private next = 1;
  private pending = new Map<number, { at: number; fn: () => void }>();
  set = (fn: () => void, ms: number) => {
    const id = this.next++;
    this.pending.set(id, { at: this.now + ms, fn });
    return id;
  };
  clear = (handle: unknown) => {
    this.pending.delete(handle as number);
  };
  advance(ms: number) {
    this.now += ms;
    for (const [id, t] of [...this.pending]) {
      if (t.at <= this.now) {
        this.pending.delete(id);
        t.fn();
      }
    }
  }
}

/**
 * A deliverer whose Nth call (0-based) can be held in the air, and which logs
 * the order deliveries START (`sent`) and LAND (`landed`) — peers hear the
 * landing order, not the sending order.
 */
function harness(
  options: {
    hold?: number[];
    /** Calls (0-based) that throw once released instead of answering. */
    throwAt?: number[];
    ok?: (status: PresenceStatus) => boolean;
  } = {},
) {
  const timers = new ManualTimers();
  const sent: PresenceStatus[] = [];
  const landed: PresenceStatus[] = [];
  const holds = new Map<number, () => void>();
  const deliver = async (status: PresenceStatus) => {
    const index = sent.length;
    sent.push(status);
    if (options.hold?.includes(index)) {
      await new Promise<void>(resolve => holds.set(index, resolve));
    }
    if (options.throwAt?.includes(index)) throw new Error("rpc exploded");
    landed.push(status);
    return options.ok ? options.ok(status) : true;
  };
  const coalescer = new PresenceCoalescer(deliver, SETTLE_MS, timers);
  return {
    coalescer,
    timers,
    sent,
    landed,
    release: (index: number) => holds.get(index)?.(),
    async settle() {
      timers.advance(SETTLE_MS);
      await coalescer.idle();
    },
  };
}

describe("OFFLINE is never deduped", () => {
  it("an OFFLINE asked while the last delivered was OFFLINE is still sent", async () => {
    const h = harness();
    h.coalescer.request("OFFLINE", { urgent: true });
    await h.coalescer.idle();
    h.coalescer.request("OFFLINE", { urgent: true });
    await h.coalescer.idle();
    expect(h.sent).toEqual(["OFFLINE", "OFFLINE"]);
  });

  it("Ghost on, off again, then background inside the window: the OFFLINE goes out", async () => {
    // The ONLINE the Ghost toggle sent reached the server but its answer was
    // lost, so the coalescer still believes OFFLINE is what peers hold.
    const h = harness({ ok: status => status !== "ONLINE" });
    h.coalescer.request("OFFLINE", { urgent: true }); // Ghost on
    await h.coalescer.idle();
    h.coalescer.request("ONLINE", { urgent: true, reassert: true }); // Ghost off
    await h.coalescer.idle();
    h.coalescer.request("ONLINE"); // the re-keyed effect, waiting out its window
    h.coalescer.request("OFFLINE", { urgent: true }); // backgrounded inside it
    await h.coalescer.idle();
    expect(h.sent).toEqual(["OFFLINE", "ONLINE", "OFFLINE"]);
  });

  it("ONLINE is still deduped — the guarantee is only for OFFLINE", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    await h.settle();
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE"]);
  });
});

describe("a due request survives the effect re-keying", () => {
  it("cancelPending() keeps an urgent OFFLINE queued behind a flight", async () => {
    const h = harness({ hold: [0] });
    h.coalescer.request("ONLINE", { urgent: true }); // in the air
    h.coalescer.request("OFFLINE", { urgent: true }); // sent ahead, and queued
    h.coalescer.cancelPending(); // the effect re-keys
    h.release(0);
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE", "OFFLINE"]);
    expect(h.landed[h.landed.length - 1]).toBe("OFFLINE");
  });

  it("cancelPending() still drops a request that is only waiting out its window", async () => {
    const h = harness();
    h.coalescer.request("ONLINE");
    h.coalescer.cancelPending();
    await h.settle();
    expect(h.sent).toEqual([]);
  });

  it("forget() clears everything, a due request included", async () => {
    const h = harness({ hold: [0] });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.request("OFFLINE", { urgent: true });
    h.coalescer.forget();
    h.release(0);
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE"]); // the re-send is gone
  });
});

describe("an urgent OFFLINE does not wait behind a flight", () => {
  it("it leaves while the ONLINE is still in the air, and again when that lands", async () => {
    const h = harness({ hold: [0] });
    h.coalescer.request("ONLINE", { urgent: true });
    expect(h.sent).toEqual(["ONLINE"]);

    h.coalescer.request("OFFLINE", { urgent: true });
    expect(h.sent).toEqual(["ONLINE", "OFFLINE"]); // at once, past the flight
    expect(h.landed).toEqual(["OFFLINE"]);

    h.release(0);
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE", "OFFLINE"]);
    // The ONLINE landed after the first OFFLINE; the re-send is what peers hear last.
    expect(h.landed).toEqual(["OFFLINE", "ONLINE", "OFFLINE"]);
  });

  it("the re-send waits for the OFFLINE sent ahead, so it is the last to land", async () => {
    const h = harness({ hold: [0, 1] });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.request("OFFLINE", { urgent: true }); // sent ahead, slow too
    h.release(0); // the ONLINE lands first
    await Promise.resolve();
    await Promise.resolve();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE"]); // the re-send has not started
    h.release(1);
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE", "OFFLINE"]);
    expect(h.landed[h.landed.length - 1]).toBe("OFFLINE");
  });

  it("an ONLINE asked after the OFFLINE is not sent before it, and is the user's later word", async () => {
    const h = harness({ hold: [0] });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.request("OFFLINE", { urgent: true });
    h.coalescer.request("ONLINE"); // foreground again, inside the window
    h.release(0);
    await h.settle();
    // Nothing ONLINE leaves while the OFFLINE is unsettled; the foreground
    // request replaced the queued re-send, and the ONLINE that landed already
    // is what it asked for.
    expect(h.sent).toEqual(["ONLINE", "OFFLINE"]);
    expect(h.landed).toEqual(["OFFLINE", "ONLINE"]);
  });

  it("with nothing in the air an urgent OFFLINE is one ordinary delivery", async () => {
    const h = harness();
    h.coalescer.request("OFFLINE", { urgent: true });
    await h.coalescer.idle();
    expect(h.sent).toEqual(["OFFLINE"]);
  });
});

/** What the coalescer believes peers hold. Private by design; the spec asks it directly. */
const deliveredOf = (c: PresenceCoalescer) => (c as unknown as { delivered: unknown }).delivered;

describe("a delivery begun for the account before forget() records nothing", () => {
  it("forget() during a held flight leaves delivered null when it lands", async () => {
    const h = harness({ hold: [0] });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.forget(); // the account switched or went away
    h.release(0);
    await h.coalescer.idle();
    expect(h.landed).toEqual(["ONLINE"]); // it did land...
    expect(deliveredOf(h.coalescer)).toBeNull(); // ...and is not remembered
  });

  it("so the same status asked afterwards is sent, not skipped as already held", async () => {
    const h = harness({ hold: [0] });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.forget();
    h.release(0);
    await h.coalescer.idle();
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "ONLINE"]);
  });

  it("the same holds for an OFFLINE sent ahead of a flight", async () => {
    const h = harness({ hold: [0, 1] });
    h.coalescer.request("ONLINE", { urgent: true });
    h.coalescer.request("OFFLINE", { urgent: true }); // sent ahead
    h.coalescer.forget();
    h.release(0);
    h.release(1);
    await h.coalescer.idle();
    expect(deliveredOf(h.coalescer)).toBeNull();
  });

  it("a delivery begun after forget() is remembered as usual", async () => {
    const h = harness();
    h.coalescer.forget();
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(deliveredOf(h.coalescer)).toBe("ONLINE");
  });
});

describe("a delivery that throws does not end the drain", () => {
  it("the first delivery throws and a queued due OFFLINE still goes out", async () => {
    const h = harness({ hold: [0], throwAt: [0] });
    h.coalescer.request("ONLINE", { urgent: true }); // in the air, will throw
    h.coalescer.request("OFFLINE", { urgent: true }); // sent ahead, and queued
    h.release(0);
    await h.coalescer.idle();
    expect(h.sent).toEqual(["ONLINE", "OFFLINE", "OFFLINE"]);
    expect(h.landed).toEqual(["OFFLINE", "OFFLINE"]);
  });

  it("a delivery that threw is not remembered as delivered", async () => {
    const h = harness({ throwAt: [0] });
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(deliveredOf(h.coalescer)).toBeNull();
    h.coalescer.request("ONLINE");
    await h.settle();
    expect(h.sent).toEqual(["ONLINE", "ONLINE"]);
  });
});
