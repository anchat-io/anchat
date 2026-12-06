/**
 * The incoming-calls subscription of a CallSignaling follows its manager's
 * life.
 *
 * - A cleaned-up CallSignaling subscribes to nothing, ever again: the 500 ms
 *   retry timer of an infra that was not ready used to outlive cleanup() and
 *   subscribe a manager that was gone beside the new manager's.
 * - Moving the subscription to the stack standing now does not stay on the old
 *   stack when the old stack's unsubscribe throws.
 *
 * The subscription is two topics: the incoming-calls topic
 * and the call-signal inbox every call's frames arrive on. They are taken,
 * moved and released together.
 */
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => {
    throw new Error("the test hands CallSignaling its infra");
  },
}));

import { CallSignaling, type CallSignalingInfra } from "@/calling/managers/CallSignaling";

interface FakeStack {
  subscribe: jest.Mock;
  disposers: jest.Mock[];
}

/** A signaling stack whose unsubscribes can be made to throw. */
function stackWith(disposeThrows = false): FakeStack {
  const disposers: jest.Mock[] = [];
  const subscribe = jest.fn(() => {
    const dispose = jest.fn(() => {
      if (disposeThrows) throw new Error("the stack is dead");
    });
    disposers.push(dispose);
    return dispose;
  });
  return { subscribe, disposers };
}

/**
 * The account's subscription: the call-signal inbox (a Space's frames). A 1:1 call's frames come
 * through doors to the account's `CallInbox`, never a calls topic.
 */
const BOTH = ["user/me/call-signal"];
const topicsOf = (stack: FakeStack) => stack.subscribe.mock.calls.map(c => (c as unknown[])[0]);

/** A CallSignaling over whichever stack `current.stack` names (null: no infra yet). */
const made: CallSignaling[] = [];
function signalingOver(current: { stack: FakeStack | null }) {
  const infra = () => {
    if (!current.stack) throw new Error("infra not initialized");
    return {
      signaling: current.stack,
      callInbox: { attach: () => () => undefined },
    } as unknown as CallSignalingInfra;
  };
  const sig = new CallSignaling("me", infra);
  made.push(sig);
  return sig;
}

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  // A failing test must not leave the dedup sweep interval running.
  for (const sig of made.splice(0)) sig.cleanup();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("a cleaned-up CallSignaling subscribes to nothing", () => {
  it("the infra-not-ready retry timer does not subscribe after cleanup()", async () => {
    jest.useFakeTimers();
    const current: { stack: FakeStack | null } = { stack: null };
    const sig = signalingOver(current);
    await sig.subscribeToIncomingCalls();
    expect(sig.incomingCallsStack()).toBeNull();

    sig.cleanup();
    // No retry waits any more (the dedup sweep went with cleanup() too).
    expect(jest.getTimerCount()).toBe(0);
    // The infra arrives after the manager was cleaned up: the next account's.
    current.stack = stackWith();
    await jest.advanceTimersByTimeAsync(2_000);

    expect(current.stack.subscribe).not.toHaveBeenCalled();
    expect(sig.incomingCallsStack()).toBeNull();
  });

  it("a subscribe asked for after cleanup() is a no-op", async () => {
    const current = { stack: stackWith() };
    const sig = signalingOver(current);
    sig.cleanup();

    await sig.subscribeToIncomingCalls();

    expect(current.stack.subscribe).not.toHaveBeenCalled();
    expect(sig.incomingCallsStack()).toBeNull();
  });

  it("before cleanup() the retry still subscribes once the infra is there", async () => {
    jest.useFakeTimers();
    const current: { stack: FakeStack | null } = { stack: null };
    const sig = signalingOver(current);
    await sig.subscribeToIncomingCalls();
    current.stack = stackWith();

    await jest.advanceTimersByTimeAsync(1_000);

    expect(topicsOf(current.stack)).toEqual(BOTH);
    expect(sig.incomingCallsStack()).toBe(current.stack);
    sig.cleanup();
  });
});

describe("moving the subscription to the current stack", () => {
  it("an old stack whose unsubscribe throws does not keep the entry", async () => {
    const dead = stackWith(true);
    const current = { stack: dead };
    const sig = signalingOver(current);
    await sig.subscribeToIncomingCalls();
    expect(sig.incomingCallsStack()).toBe(dead);

    const live = stackWith();
    (current as { stack: FakeStack }).stack = live;
    await expect(sig.resubscribeIncomingCalls()).resolves.toBeUndefined();

    for (const dispose of dead.disposers) expect(dispose).toHaveBeenCalledTimes(1);
    expect(topicsOf(live)).toEqual(BOTH);
    expect(sig.incomingCallsStack()).toBe(live);
    // Said, not swallowed — each topic's.
    for (const topic of BOTH) {
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining(`old ${topic} subscription threw`),
        expect.any(Error),
      );
    }
    sig.cleanup();
  });

  it("a healthy old stack is unsubscribed once and the new one subscribed once", async () => {
    const old = stackWith();
    const current = { stack: old };
    const sig = signalingOver(current);
    await sig.subscribeToIncomingCalls();

    const next = stackWith();
    (current as { stack: FakeStack }).stack = next;
    await sig.resubscribeIncomingCalls();

    // MUTATION: the inbox left on the old stack — every frame of every call
    // heard twice, or on a dead socket only.
    expect(old.disposers).toHaveLength(BOTH.length);
    for (const dispose of old.disposers) expect(dispose).toHaveBeenCalledTimes(1);
    expect(topicsOf(next)).toEqual(BOTH);
    expect(sig.incomingCallsStack()).toBe(next);
    sig.cleanup();
  });
});
