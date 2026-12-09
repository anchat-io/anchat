/**
 * CircuitBreaker + ResilientRpcClient invariants.
 *
 * The breaker exists because the rpc-router is a single-threaded TinyGo reactor:
 * one wedged invoke (a ~15s cold-WASM fetch) head-of-line-blocks
 * EVERY other RPC on the connection. Without backpressure the outbox retrying
 * that op is a self-DoS — interactive reads then time out at 30s.
 *
 * Two things are worth pinning here, and they are different:
 *   1. the breaker's own state machine (pure, clock-injectable)
 *   2. the CONTRACT it hands the outbox — `details.circuitOpen`. The outbox side
 *      of that contract is asserted in outbox-flusher.test.ts ("DEFERS on an open
 *      circuit"). Pinning only one end lets the two drift apart silently.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source. Never to inferred behaviour.
 */
import { CircuitBreaker } from "@/infrastructure/sync/CircuitBreaker";
import { ResilientRpcClient } from "@/infrastructure/sync/ResilientRpcClient";
import { CircuitOpenError, RpcError } from "@/infrastructure/sync/types";
import { logger } from "@/infrastructure/logger";

/** Manual clock — the breaker takes `now` precisely so cooldown needs no timers. */
function makeClock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => void (t += ms) };
}

const OP = "message.create";

describe("state machine", () => {
  it("opens only at the third consecutive transient failure", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });

    cb.recordFailure(OP, "INVOKE_FAILED");
    cb.recordFailure(OP, "INVOKE_FAILED");
    // Two is a blip — a gateway hiccup must not cost the user 30s of fail-fast.
    expect(cb.isOpen(OP)).toBe(false);

    cb.recordFailure(OP, "INVOKE_FAILED");
    expect(cb.isOpen(OP)).toBe(true);
  });

  it("half-opens once the cooldown elapses, not before", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now, cooldownMs: 30_000 });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "TIMEOUT");

    clock.advance(29_999);
    expect(cb.isOpen(OP)).toBe(true);
    expect(cb.retryAfterMs(OP)).toBe(1);

    clock.advance(1);
    // Half-open: one probe is allowed through to test whether the gateway
    // recovered. Nothing else changes — the failure count is still at threshold.
    expect(cb.isOpen(OP)).toBe(false);
  });

  it("re-opens immediately when the half-open probe fails", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now, cooldownMs: 30_000 });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "SERVER_ERROR");
    clock.advance(30_000);
    expect(cb.isOpen(OP)).toBe(false);

    // The streak is NOT reset by half-opening (only recordSuccess clears it), so
    // a failed probe trips at once instead of granting another two free calls
    // against a gateway that just proved it is still down.
    cb.recordFailure(OP, "SERVER_ERROR");
    expect(cb.isOpen(OP)).toBe(true);
    expect(cb.retryAfterMs(OP)).toBe(30_000);
  });

  it("closes on success", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "STORAGE_ERROR");
    expect(cb.isOpen(OP)).toBe(true);

    cb.recordSuccess(OP);
    expect(cb.isOpen(OP)).toBe(false);
    expect(cb.retryAfterMs(OP)).toBe(0);
  });

  it("keeps state per-op: one wedged op does not gate the others", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    for (let i = 0; i < 3; i++) cb.recordFailure("join-request.create", "INVOKE_FAILED");

    // The whole point of per-op state: a cold rarely-invoked write must not
    // fail-fast the reads the user is waiting on. A global breaker would.
    expect(cb.isOpen("join-request.create")).toBe(true);
    expect(cb.isOpen("discovery.search-groups")).toBe(false);
  });
});

describe("business rejections", () => {
  it("never trip the breaker, however many arrive", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    for (let i = 0; i < 10; i++) cb.recordFailure(OP, "VALIDATION_FAILED");
    for (let i = 0; i < 10; i++) cb.recordFailure(OP, "TIER_GATE");

    // A user on a free tier hitting a paid feature must never be locked out of
    // an op for 30s — the server answered correctly and fast.
    expect(cb.isOpen(OP)).toBe(false);
  });

  it("reset an in-flight failure streak", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    cb.recordFailure(OP, "INVOKE_FAILED");
    cb.recordFailure(OP, "INVOKE_FAILED");
    // A business answer proves the pipe is healthy: the gateway received, ran
    // and rejected. Carrying the streak past it would trip on the NEXT infra
    // blip, conflating "server is wedged" with "server said no".
    cb.recordFailure(OP, "VALIDATION_FAILED");
    cb.recordFailure(OP, "INVOKE_FAILED");

    expect(cb.isOpen(OP)).toBe(false);
  });
});

describe("ResilientRpcClient contract", () => {
  function build(cb: CircuitBreaker, invoke: () => Promise<unknown>) {
    const calls: string[] = [];
    const inner = {
      invoke: async (op: string) => {
        calls.push(op);
        return invoke();
      },
      subscribe: () => () => {},
      onStateChange: () => () => {},
      getConnectionState: () => "connected",
      start: async () => {},
      stop: async () => {},
    };
    return { calls, client: new ResilientRpcClient(inner as never, cb) };
  }

  it("fails fast without touching the wire, flagged circuitOpen + retryable", async () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "INVOKE_FAILED");
    const { calls, client } = build(cb, async () => ({ ok: true }));

    const err = await client.invoke(OP, {}).then(
      () => null,
      (e: unknown) => e as RpcError,
    );

    // Not reaching the wire IS the feature — the pipe stays free for reads.
    expect(calls).toHaveLength(0);
    expect(err).toBeInstanceOf(RpcError);
    expect(err!.code).toBe("SERVICE_UNAVAILABLE");
    // retryable → the outbox schedules rather than fails the write…
    expect(err!.retryable).toBe(true);
    // …and circuitOpen → it DEFERS without consuming an attempt. The matching
    // assertion lives in outbox-flusher.test.ts; this is the producing end.
    expect((err!.details as { circuitOpen?: boolean }).circuitOpen).toBe(true);
  });

  it("lets an explicit user retry through with bypassCircuit", async () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "INVOKE_FAILED");
    const { calls, client } = build(cb, async () => ({ ok: true }));

    // The Retry button in PublicGroupsModal — a person choosing to wait is not
    // the retry storm the breaker exists to stop.
    await expect(client.invoke(OP, {}, { bypassCircuit: true })).resolves.toEqual({ ok: true });
    expect(calls).toEqual([OP]);
  });

  it("records failures through the decorator, so a real op can trip it", async () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now });
    const { calls, client } = build(cb, async () => {
      throw new RpcError({ code: "INVOKE_FAILED", message: "cold wasm", retryable: true });
    });

    for (let i = 0; i < 3; i++) await client.invoke(OP, {}).catch(() => {});

    // Three real attempts reached the wire; the fourth must not.
    expect(calls).toHaveLength(3);
    expect(cb.isOpen(OP)).toBe(true);
  });
});

describe("half-open lets ONE probe through", () => {
  const BOUND = 50_000;
  /** The probe bound's timers, fired by the test as the clock reaches them. */
  let timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const fakeTimers = {
    set: (fn: () => void, ms: number) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clear: (t: unknown) => void ((t as { cleared: boolean }).cleared = true),
  };
  /** Fire the live timers: the JS thread ran them, on time or late. */
  const fire = () => {
    for (const t of timers.splice(0)) if (!t.cleared) t.fn();
  };
  beforeEach(() => {
    timers = [];
  });
  const opened = (clock: ReturnType<typeof makeClock>) => {
    const cb = new CircuitBreaker({ now: clock.now, cooldownMs: 30_000, timers: fakeTimers });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "TIMEOUT");
    clock.advance(30_000);
    return cb;
  };

  it("refuses a second caller while the probe is in the air; the probe's success closes it", () => {
    const clock = makeClock();
    const cb = opened(clock);
    const probe = cb.admit(OP, BOUND);
    expect(probe?.probe).not.toBeNull();
    // MUTATION: every caller let through once the cooldown passed — a hung op gets a probe
    // per caller, each for the whole round trip.
    expect(cb.admit(OP, BOUND)).toBeNull();
    cb.recordSuccess(OP);
    cb.release(probe!);
    expect(cb.admit(OP, BOUND)).toEqual({ op: OP, probe: null });
  });

  it("a trip code opens it again; the next probe waits for the next cooldown", () => {
    const clock = makeClock();
    const cb = opened(clock);
    const probe = cb.admit(OP, BOUND)!;
    cb.recordFailure(OP, "TIMEOUT");
    cb.release(probe);
    expect(cb.admit(OP, BOUND)).toBeNull();
    clock.advance(30_000);
    expect(cb.admit(OP, BOUND)?.probe).not.toBeNull();
  });

  it("NOT_CONNECTED and an interruption free the slot and leave the circuit half-open", () => {
    for (const code of ["NOT_CONNECTED", "INTERRUPTED"]) {
      const clock = makeClock();
      const cb = opened(clock);
      const probe = cb.admit(OP, BOUND)!;
      cb.recordFailure(OP, code);
      cb.release(probe);
      // MUTATION: NOT_CONNECTED read as a business code — the half-open circuit closes on a
      // socket that said nothing of the server, and every caller is let through again.
      const next = cb.admit(OP, BOUND);
      expect([code, next?.probe ?? null]).toEqual([code, expect.any(Number)]);
      expect(cb.admit(OP, BOUND)).toBeNull();
    }
  });

  it("a probe that outlives its bound stops counting, said as an error", () => {
    const errors = jest.spyOn(logger, "error").mockImplementation(() => {});
    const clock = makeClock();
    const cb = opened(clock);
    cb.admit(OP, BOUND);
    clock.advance(BOUND - 1);
    expect(cb.admit(OP, BOUND)).toBeNull();
    // The bound's timer fires on time, the app running.
    clock.advance(1);
    fire();
    // MUTATION: no bound — a lost settle shuts the op until the app restarts.
    expect(cb.admit(OP, BOUND)?.probe).not.toBeNull();
    expect(errors.mock.calls.map(c => c[0])).toEqual(["rpc.circuit_probe_outlived"]);
    errors.mockRestore();
  });

  it("time spent suspended does not count against the probe's bound", () => {
    const errors = jest.spyOn(logger, "error").mockImplementation(() => {});
    const clock = makeClock();
    const cb = opened(clock);
    cb.admit(OP, BOUND);
    // The app is suspended for ten minutes with the probe in the air; at the wake its bound's
    // timer fires long past its due time.
    clock.advance(10 * 60_000);
    fire();
    // MUTATION: a late fire read as outlived — an ERROR at every wake, and a second probe.
    expect(errors).not.toHaveBeenCalled();
    expect(cb.admit(OP, BOUND)).toBeNull();
    // Counted again from the wake: outlived only after a bound of time the app ran.
    clock.advance(BOUND);
    fire();
    expect(cb.admit(OP, BOUND)?.probe).not.toBeNull();
    expect(errors.mock.calls.map(c => c[0])).toEqual(["rpc.circuit_probe_outlived"]);
    errors.mockRestore();
  });

  it("a call that is not the probe frees no probe slot when it fails with a trip code", () => {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now, cooldownMs: 30_000, timers: fakeTimers });
    // Admitted while closed: a slow call that will fail after the circuit opens.
    const early = cb.admit(OP, BOUND)!;
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "TIMEOUT");
    clock.advance(30_000);
    const probe = cb.admit(OP, BOUND)!;
    expect(probe.probe).not.toBeNull();
    // The early call fails now: the circuit opens again, the probe keeps its slot.
    cb.recordFailure(OP, "TIMEOUT", early);
    cb.release(early);
    clock.advance(30_000);
    // MUTATION: freed whoever failed — a second probe goes beside the one in the air.
    expect(cb.admit(OP, BOUND)).toBeNull();
    cb.release(probe);
    expect(cb.admit(OP, BOUND)?.probe).not.toBeNull();
  });
});

describe("one probe through the client every caller shares", () => {
  function opened() {
    const clock = makeClock();
    const cb = new CircuitBreaker({ now: clock.now, cooldownMs: 30_000 });
    for (let i = 0; i < 3; i++) cb.recordFailure(OP, "TIMEOUT");
    clock.advance(30_000);
    return cb;
  }
  function client(cb: CircuitBreaker, invoke: () => Promise<unknown>) {
    const calls: string[] = [];
    const inner = {
      invoke: async (op: string) => {
        calls.push(op);
        return invoke();
      },
      subscribe: () => () => {},
      onStateChange: () => () => {},
      getConnectionState: () => "connected",
      start: async () => {},
      stop: async () => {},
    };
    return { calls, client: new ResilientRpcClient(inner as never, cb) };
  }

  it("an interactive call made while the probe hangs fails fast, without the wire", async () => {
    let answer: (v: unknown) => void = () => {};
    const cb = opened();
    let n = 0;
    const { calls, client: c } = client(cb, () =>
      ++n === 1 ? new Promise(r => (answer = r)) : Promise.resolve({ ok: true }),
    );
    const probe = c.invoke(OP, {});
    const second = await c.invoke(OP, {}).then(
      () => null,
      (e: unknown) => e,
    );
    expect(second).toBeInstanceOf(CircuitOpenError);
    expect(calls).toEqual([OP]);
    answer({ ok: true });
    await probe;
    // Closed by the probe's answer.
    await c.invoke(OP, {});
    expect(calls).toEqual([OP, OP]);
  });

  it("a throw that is no RPC answer frees the slot in finally and changes nothing", async () => {
    const cb = opened();
    let n = 0;
    const { calls, client: c } = client(cb, async () => {
      n++;
      if (n === 1) throw new Error("not an answer");
      return { ok: true };
    });
    await expect(c.invoke(OP, {})).rejects.toThrow("not an answer");
    // MUTATION: the slot not given back in finally — every later call fails fast for ever.
    await expect(c.invoke(OP, {})).resolves.toEqual({ ok: true });
    expect(calls).toEqual([OP, OP]);
  });
});
