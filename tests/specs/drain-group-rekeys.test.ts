/**
 * A revocation's re-keys are paid until they are paid, in order,
 * and landed.
 *
 * Owed in the revocation's own transaction and drained after every settle. A
 * group's debt is paid only when a link of OURS is on its chain — proposed
 * after the revocation landed, and not merely queued — or when there is
 * nothing left to retire there.
 */
jest.mock("@/core/use-cases/groupState/rekeyGroupsAfterRevocation", () => ({
  rekeyGroupsAfterRevocation: jest.fn(),
}));
jest.mock("@/core/use-cases/groupState/refreshGroupState", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/refreshGroupState"),
  refreshGroupState: jest.fn(),
}));
import { drainGroupRekeys } from "@/core/use-cases/groupState/drainGroupRekeys";
import { rekeyGroupsAfterRevocation } from "@/core/use-cases/groupState/rekeyGroupsAfterRevocation";
import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import type { OwedRekey } from "@/data/repositories/GroupRekeyOwedRepository";

const mockRekey = rekeyGroupsAfterRevocation as jest.MockedFunction<
  typeof rekeyGroupsAfterRevocation
>;
const mockRefresh = refreshGroupState as jest.MockedFunction<typeof refreshGroupState>;

const ME = "me";

interface Harness {
  owed: OwedRekey[];
  active?: string[];
  /** Outbox status by `op|key`; absent = no row. */
  outbox?: Record<string, string>;
  /**
   * Status of the latest `device.revoke` row carrying each roster version.
   * Found by the version in its payload: the row's key is the link's hash, which a debt recorded before the link was built cannot know.
   */
  revocations?: Record<number, string>;
  served?: number | null;
}

function harness(h: Harness) {
  const cleared: string[] = [];
  const proposed: Array<[string, number]> = [];
  let servedAsked = 0;
  return {
    cleared,
    proposed,
    servedAsked: () => servedAsked,
    deps: {
      db: { runInTransaction: async <T>(fn: (tx: never) => Promise<T>) => fn({} as never) },
      owed: {
        list: async () => h.owed,
        clear: async (id: string) => {
          cleared.push(id);
        },
        markProposed: async (id: string, seq: number) => {
          proposed.push([id, seq]);
        },
      },
      outbox: {
        findByOpAndKey: async (op: string, key: string) => {
          const status = h.outbox?.[`${op}|${key}`];
          return status ? { status } : null;
        },
        findLatestRosterOp: async (op: string, rosterVersion: number) => {
          const status = op === "device.revoke" ? h.revocations?.[rosterVersion] : undefined;
          return status ? { status } : null;
        },
      },
      activeGroupIds: async () => h.active ?? h.owed.map(o => o.conversationId),
      servedOwnRosterVersion: async () => {
        servedAsked += 1;
        return h.served ?? null;
      },
    } as never,
  };
}

const input = {
  selfUserId: ME,
  selfAccountPublicKey: new Uint8Array(32),
  nowIso: "2026-09-24T12:00:00.000Z",
};

const owed = (
  conversationId: string,
  afterRosterVersion = 5,
  pendingSeq: number | null = null,
) => ({
  conversationId,
  afterRosterVersion,
  pendingSeq,
});

/** A verified chain whose link at each position was written by `authors[i]`. */
function chain(authors: string[]) {
  return {
    verdict: { kind: "verified" },
    links: authors.map((authorUserId, seq) => ({ seq, authorUserId })),
  } as never;
}

beforeEach(() => {
  mockRekey.mockReset();
  mockRefresh.mockReset();
});

describe("drainGroupRekeys", () => {
  it("does not propose a re-key while the revocation it answers is still queued", async () => {
    // Members answer a re-key by re-reading our roster; before the revocation
    // lands, that roster still lists the device — and they would hand it the
    // new keys.
    const h = harness({
      owed: [owed("g-1")],
      revocations: { 5: "PENDING" },
    });
    const result = await drainGroupRekeys(input, h.deps);
    expect(mockRekey).not.toHaveBeenCalled();
    expect(result.waiting).toEqual([{ conversationId: "g-1", outcome: "revocation-in-flight" }]);
    expect(h.cleared).toEqual([]);
    expect(h.servedAsked()).toBe(0);
  });

  it("proposes once the revocation synced, and records the position without clearing the debt", async () => {
    mockRekey.mockResolvedValue({ extended: [{ conversationId: "g-1", seq: 3 }], notExtended: [] });
    const h = harness({
      owed: [owed("g-1")],
      revocations: { 5: "SYNCED" },
    });
    await drainGroupRekeys(input, h.deps);
    expect(mockRekey.mock.calls[0][0].groupIds).toEqual(["g-1"]);
    expect(h.proposed).toEqual([["g-1", 3]]);
    // Queued is not landed: another member may win the position.
    expect(h.cleared).toEqual([]);
  });

  it("asks the server when the revocation's outbox row is gone, once per pass", async () => {
    mockRekey.mockResolvedValue({ extended: [], notExtended: [] });
    const behind = harness({ owed: [owed("g-1"), owed("g-2")], served: 4 });
    const result = await drainGroupRekeys(input, behind.deps);
    expect(result.waiting.map(w => w.outcome)).toEqual([
      "revocation-not-served",
      "revocation-not-served",
    ]);
    expect(behind.servedAsked()).toBe(1);

    const caughtUp = harness({ owed: [owed("g-1")], served: 5 });
    mockRekey.mockResolvedValue({ extended: [{ conversationId: "g-1", seq: 2 }], notExtended: [] });
    await drainGroupRekeys(input, caughtUp.deps);
    expect(caughtUp.proposed).toEqual([["g-1", 2]]);
  });

  it("reports a revocation the server refused instead of re-keying around it", async () => {
    const h = harness({
      owed: [owed("g-1")],
      revocations: { 5: "FAILED" },
    });
    const result = await drainGroupRekeys(input, h.deps);
    expect(result.waiting).toEqual([{ conversationId: "g-1", outcome: "revocation-failed" }]);
    expect(mockRekey).not.toHaveBeenCalled();
  });

  it("waits, without a round trip, while our proposed link is still queued", async () => {
    const h = harness({
      owed: [owed("g-1", 0, 3)],
      outbox: { "group-state.publish|g-1:group-state:3": "INFLIGHT" },
    });
    const result = await drainGroupRekeys(input, h.deps);
    expect(result.waiting).toEqual([{ conversationId: "g-1", outcome: "proposal-in-flight" }]);
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it("clears the debt once the chain holds our link at the proposed position", async () => {
    mockRefresh.mockResolvedValue(chain(["bob", "me", "bob", ME]));
    const h = harness({
      owed: [owed("g-1", 0, 3)],
      outbox: { "group-state.publish|g-1:group-state:3": "SYNCED" },
    });
    const result = await drainGroupRekeys(input, h.deps);
    expect(result.paid).toEqual([{ conversationId: "g-1", by: "landed" }]);
    expect(h.cleared).toEqual(["g-1"]);
    expect(mockRekey).not.toHaveBeenCalled();
  });

  it("proposes again on top when another member's link won the position", async () => {
    // Their link moves the head, but members then re-read THEIR roster, not
    // ours — a member holding a stale copy of ours would still hand the revoked
    // device its new key.
    mockRefresh.mockResolvedValue(chain(["bob", "me", "bob", "bob"]));
    mockRekey.mockResolvedValue({ extended: [{ conversationId: "g-1", seq: 4 }], notExtended: [] });
    const h = harness({
      owed: [owed("g-1", 0, 3)],
      outbox: { "group-state.publish|g-1:group-state:3": "FAILED" },
    });
    await drainGroupRekeys(input, h.deps);
    expect(mockRekey.mock.calls[0][0].groupIds).toEqual(["g-1"]);
    expect(h.proposed).toEqual([["g-1", 4]]);
    expect(h.cleared).toEqual([]);
  });

  it("reports a refused proposal that lost no position rather than re-offering it", async () => {
    mockRefresh.mockResolvedValue(chain(["bob", "me", "bob"]));
    const h = harness({
      owed: [owed("g-1", 0, 3)],
      outbox: { "group-state.publish|g-1:group-state:3": "FAILED" },
    });
    const result = await drainGroupRekeys(input, h.deps);
    expect(result.waiting).toEqual([{ conversationId: "g-1", outcome: "proposal-failed" }]);
    expect(mockRekey).not.toHaveBeenCalled();
  });

  it("clears a group with no chain — nothing was ever keyed to one", async () => {
    mockRekey.mockResolvedValue({
      extended: [],
      notExtended: [{ conversationId: "g-3", outcome: "no-chain" }],
    });
    const h = harness({ owed: [owed("g-3", 0)] });
    await drainGroupRekeys(input, h.deps);
    expect(h.cleared).toEqual(["g-3"]);
  });

  it("keeps a group that could not be extended yet", async () => {
    mockRekey.mockResolvedValue({
      extended: [],
      notExtended: [{ conversationId: "g-2", outcome: "unverifiable: served-chain-key-mismatch" }],
    });
    const h = harness({ owed: [owed("g-2", 0)] });
    const result = await drainGroupRekeys(input, h.deps);
    expect(h.cleared).toEqual([]);
    expect(result.waiting).toEqual([
      { conversationId: "g-2", outcome: "unverifiable: served-chain-key-mismatch" },
    ]);
  });

  it("clears a group this account has left, without trying to re-key it", async () => {
    const h = harness({ owed: [owed("g-gone")], active: [] });
    await drainGroupRekeys(input, h.deps);
    expect(mockRekey).not.toHaveBeenCalled();
    expect(h.cleared).toEqual(["g-gone"]);
  });
});
