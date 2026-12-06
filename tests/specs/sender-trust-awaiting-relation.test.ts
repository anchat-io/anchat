/**
 * The senders whose refresh found no relation, and how they are asked again.
 *
 * A join requester's mail can be judged on an admin's device before its request is applied
 * there: the refresh then finds no relation (`no-relation`, nothing asked) and the account is
 * remembered. It is asked again when a participant row moves (`relationsMayHaveChanged`), once
 * per drain however many rows moved, and when the request itself is applied
 * (`relationArrived`). The set is bounded, and a stopped refresher neither keeps nor asks it.
 */
import {
  AWAITING_RELATION_MAX,
  SenderTrustRefresher,
} from "@/infrastructure/sync/SenderTrustRefresher";
import { NoSharedConversationError } from "@/core/use-cases/peerTrust/noSharedConversation";

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function harness() {
  const related = new Set<string>();
  const calls: string[] = [];
  const reopened: string[] = [];
  let now = 0;
  const refresher = new SenderTrustRefresher({
    refresh: async userId => {
      calls.push(userId);
      if (!related.has(userId)) throw new NoSharedConversationError(userId, "no-relation");
      return { readRoster: true };
    },
    reopen: async userId => {
      reopened.push(userId);
    },
    now: () => now,
  });
  const settle = async () => {
    await jest.runOnlyPendingTimersAsync();
    await refresher.drain();
    await jest.runOnlyPendingTimersAsync();
    await refresher.drain();
  };
  return {
    refresher,
    related,
    calls,
    reopened,
    settle,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** Each of `ids` sends mail this device cannot place, and its refresh finds no relation. */
async function unrelatedSenders(h: ReturnType<typeof harness>, ids: string[]) {
  for (const id of ids) h.refresher.unknown(id, `${id}-phone`, "not in roster");
  await h.settle();
}

describe("asked again on a participant change, once per drain", () => {
  it("a burst of participant writes is one re-ask", async () => {
    const h = harness();
    await unrelatedSenders(h, ["rq"]);
    expect(h.calls).toEqual(["rq"]);
    expect(h.refresher.awaitingRelationCount).toBe(1);
    h.advance(1_000);
    // A catch-up page writes many participant rows; the account is still unrelated.
    for (let i = 0; i < 5; i += 1) h.refresher.relationsMayHaveChanged();
    await h.settle();
    // MUTATION: asked at every call — five more refreshes (and five loops of the same answer).
    expect(h.calls).toEqual(["rq", "rq"]);
    // Still unrelated: waiting again, for the next change.
    expect(h.refresher.awaitingRelationCount).toBe(1);
  });

  it("the relation having come, the re-ask reads the roster and reopens what waited", async () => {
    const h = harness();
    await unrelatedSenders(h, ["rq"]);
    h.advance(1_000);
    h.related.add("rq");
    h.refresher.relationsMayHaveChanged();
    await h.settle();
    expect(h.calls).toEqual(["rq", "rq"]);
    expect(h.reopened).toEqual(["rq"]);
    expect(h.refresher.awaitingRelationCount).toBe(0);
  });
});

describe("bounded", () => {
  it(`keeps at most ${AWAITING_RELATION_MAX}, the oldest dropped first`, async () => {
    const h = harness();
    const ids = Array.from({ length: AWAITING_RELATION_MAX + 10 }, (_, i) => `rq-${i}`);
    await unrelatedSenders(h, ids);
    // MUTATION: no cap — every unrelated sender of the process's life is kept.
    expect(h.refresher.awaitingRelationCount).toBe(AWAITING_RELATION_MAX);
    h.calls.length = 0;
    h.advance(1_000);
    h.refresher.relationsMayHaveChanged();
    await h.settle();
    // The ten oldest are not asked again; the newest are.
    expect(h.calls).not.toContain("rq-0");
    expect(h.calls).not.toContain("rq-9");
    expect(h.calls).toContain("rq-10");
    expect(h.calls).toContain(`rq-${AWAITING_RELATION_MAX + 9}`);
  });
});

describe("a stopped refresher", () => {
  it("stop clears the set", async () => {
    const h = harness();
    await unrelatedSenders(h, ["rq-a", "rq-b"]);
    expect(h.refresher.awaitingRelationCount).toBe(2);
    await h.refresher.stop();
    // MUTATION: not cleared at stop — the set outlives the stack it belonged to.
    expect(h.refresher.awaitingRelationCount).toBe(0);
  });

  it("relationArrived and relationsMayHaveChanged ask nothing once halted", async () => {
    const h = harness();
    await unrelatedSenders(h, ["rq"]);
    h.calls.length = 0;
    await h.refresher.stop();
    h.related.add("rq");
    h.refresher.relationArrived("rq");
    h.refresher.relationsMayHaveChanged();
    await h.settle();
    expect(h.calls).toEqual([]);
    expect(h.reopened).toEqual([]);
  });
});
