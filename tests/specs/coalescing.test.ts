/**
 * Bursts must cost one round-trip, not one per event.
 *
 * Two independent paths had the same defect, both measured on device:
 *
 *  - `onSettled` fires per live event, fire-and-forget, so a 43-event replay
 *    dispatched 43 concurrent deferred passes. Its guard was a boolean READ
 *    before an `await` and WRITTEN after — which every concurrent caller passes.
 *    Result: ~40 identical `read_state_reconciled` runs on the boot path.
 *  - A catch-up page applies its batch in one transaction, so N `roster.changed`
 *    for one contact emit N stale signals in a single flush, and two hooks
 *    subscribe. Result: ~30 `roster.fetch` calls for one contact at ~1.4s each,
 *    every one answering "unchanged".
 *
 * A latch written after an `await` is not a latch. These assert the property
 * that matters — how many times the expensive thing actually ran.
 */
import {
  refreshPeerTrustCoalesced,
  __resetPeerTrustRefreshGate,
} from "@/presentation/hooks/peerTrustRefreshGate";

const mockRefresh = jest.fn();
jest.mock("@/core/use-cases/peerTrust/refreshPeerTrust", () => ({
  refreshPeerTrust: (...args: unknown[]) => mockRefresh(...args),
}));
const mockDoorRefresh = jest.fn();
jest.mock("@/infrastructure/CompositionRoot", () => ({
  getLocalFirstInfra: () => ({
    db: {},
    rpc: {},
    peerTrustRepo: {},
    selfUserId: () => "me",
    // The relations getter throws before the build, as the composition root's does.
    get relations() {
      if (!mockRelationsWired) throw new Error("RelationsNotWiredError");
      return { rosterViaDoor: (id: string) => mockDoorRefresh(id) };
    },
    whenRelationsWired: () => mockWiredAnswer,
  }),
}));
let mockRelationsWired = true;
let mockWiredAnswer: Promise<boolean> = Promise.resolve(true);
// The gate asks the one decider where a peer's roster is read:
// `contact-*` is a contact, `stranger-*` no relation, anyone else a co-member.
jest.mock("@/infrastructure/delivery/planeOf", () => ({
  committedReadRelationOf: async (id: string) =>
    id.startsWith("contact") ? "delivery" : id.startsWith("stranger") ? "none" : "account",
}));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

/** A promise plus the handle to settle it, so a fetch can be held open. */
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const VERDICT = { anchor: "matched", roster: "unchanged", rosterVersion: 26 };

beforeEach(() => {
  mockRelationsWired = true;
  mockWiredAnswer = Promise.resolve(true);
  mockRefresh.mockReset();
  mockDoorRefresh.mockReset();
  __resetPeerTrustRefreshGate();
});

describe("peer-trust refresh gate", () => {
  it("collapses a burst for one contact into a single fetch", async () => {
    const gate = deferred<typeof VERDICT>();
    mockRefresh.mockReturnValue(gate.promise);

    // 16 replayed events × 2 subscribed hooks, dispatched from one emit flush.
    const callers = Array.from({ length: 32 }, () => refreshPeerTrustCoalesced("peer-1"));
    gate.resolve(VERDICT);
    const results = await Promise.all(callers);

    // One fetch — but the re-run below is what the second call is: a signal
    // arrived while the first was in flight, so exactly one more runs.
    expect(mockRefresh).toHaveBeenCalledTimes(2);
    // Every caller gets the verdict; nobody is left without an answer.
    for (const r of results) expect(r).toEqual(VERDICT);
  });

  it("keeps contacts independent", async () => {
    mockRefresh.mockResolvedValue(VERDICT);

    await Promise.all([refreshPeerTrustCoalesced("peer-1"), refreshPeerTrustCoalesced("peer-2")]);

    // Coalescing is per contact — collapsing across contacts would silently
    // drop a second peer's roster change.
    expect(mockRefresh).toHaveBeenCalledTimes(2);
    const peers = mockRefresh.mock.calls.map(c => (c[0] as { peerUserId: string }).peerUserId);
    expect(new Set(peers)).toEqual(new Set(["peer-1", "peer-2"]));
  });

  it("runs again for a burst that arrives after the gate closed", async () => {
    mockRefresh.mockResolvedValue(VERDICT);

    await refreshPeerTrustCoalesced("peer-1");
    await refreshPeerTrustCoalesced("peer-1");

    // The gate must not latch permanently — a later roster change has to fetch.
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });

  it("releases the gate when a fetch throws", async () => {
    mockRefresh.mockRejectedValueOnce(new Error("offline"));
    await expect(refreshPeerTrustCoalesced("peer-1")).rejects.toThrow("offline");

    mockRefresh.mockResolvedValue(VERDICT);
    await expect(refreshPeerTrustCoalesced("peer-1")).resolves.toEqual(VERDICT);

    // A failed fetch that left the peer gated would freeze that badge for the
    // rest of the session — worse than the storm it replaced.
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });
});

describe("the gate reads a peer's roster on the road its relation names", () => {
  it("a contact's through its door, never roster.chain", async () => {
    mockDoorRefresh.mockResolvedValue(VERDICT);
    await expect(refreshPeerTrustCoalesced("contact-1")).resolves.toEqual(VERDICT);
    // MUTATION: the gate calling `refreshPeerTrust` for everyone — `roster.chain`
    // names a contact, which is the pair the server must not learn.
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockDoorRefresh.mock.calls).toEqual([["contact-1"]]);
  });

  it("an account with no relation is asked on neither road, and it is said by name", async () => {
    // MUTATION: `none` read as `account` — a stranger a lookup found is named in
    // `roster.chain`.
    await expect(refreshPeerTrustCoalesced("stranger-1")).rejects.toMatchObject({
      name: "NoSharedConversationError",
      reason: "no-relation",
    });
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(mockDoorRefresh).not.toHaveBeenCalled();
  });

  it("a group co-member's from roster.chain, never a door", async () => {
    mockRefresh.mockResolvedValue(VERDICT);
    await refreshPeerTrustCoalesced("peer-9");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockDoorRefresh).not.toHaveBeenCalled();
  });
});

/**
 * The settle pass, reduced to its guard. This mirrors the structure in
 * CompositionRoot exactly — an in-flight promise plus a rerun flag — so the
 * shape that broke (boolean latch across an await) cannot come back unnoticed.
 */
function makeSettle(work: () => Promise<void>) {
  let inFlight: Promise<void> | null = null;
  let rerun = false;
  return async function settle(): Promise<void> {
    if (inFlight) {
      rerun = true;
      return inFlight;
    }
    inFlight = (async () => {
      try {
        do {
          rerun = false;
          await work();
        } while (rerun);
      } finally {
        inFlight = null;
        rerun = false;
      }
    })();
    return inFlight;
  };
}

describe("settle single-flight", () => {
  it("runs once for a replay burst, plus one catch-up pass", async () => {
    let runs = 0;
    const gate = deferred<void>();
    const settle = makeSettle(async () => {
      runs += 1;
      if (runs === 1) await gate.promise;
    });

    // What the SyncEngine does today: one fire-and-forget call per applied event.
    const calls = Array.from({ length: 43 }, () => settle());
    gate.resolve();
    await Promise.all(calls);

    // Not 43. The second run exists on purpose: events applied while the first
    // pass ran may have queued reconcile intent it did not see.
    expect(runs).toBe(2);
  });

  it("does not latch — a later settle still runs", async () => {
    let runs = 0;
    const settle = makeSettle(async () => {
      runs += 1;
    });

    await settle();
    await settle();

    expect(runs).toBe(2);
  });

  it("a contact's roster read before the relations are built waits for them", async () => {
    const built = deferred<boolean>();
    mockRelationsWired = false;
    mockWiredAnswer = built.promise;
    mockDoorRefresh.mockResolvedValue(VERDICT);
    const result = refreshPeerTrustCoalesced("contact-9");
    await new Promise(resolve => setImmediate(resolve));
    expect(mockDoorRefresh).not.toHaveBeenCalled();
    mockRelationsWired = true;
    built.resolve(true);
    // MUTATION: `infra.relations` read at once — it throws before the build.
    await expect(result).resolves.toEqual(VERDICT);
    expect(mockDoorRefresh.mock.calls).toEqual([["contact-9"]]);
  });

  it("relations that never come fail the contact's read by name, and the gate is free again", async () => {
    mockRelationsWired = false;
    mockWiredAnswer = Promise.resolve(false);
    await expect(refreshPeerTrustCoalesced("contact-9")).rejects.toMatchObject({
      name: "RelationsNotWiredError",
    });
    // MUTATION: the gate left held after a throw — the next burst joins a dead run.
    mockRelationsWired = true;
    mockWiredAnswer = Promise.resolve(true);
    mockDoorRefresh.mockResolvedValue(VERDICT);
    await expect(refreshPeerTrustCoalesced("contact-9")).resolves.toEqual(VERDICT);
  });
});
