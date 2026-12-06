/**
 * "The chain moved" is kept until a fetch of the chain has answered (device
 * test). A member re-invited opened the group before their
 * acceptance landed; the fetch was refused as "not a participant", the mark was
 * already spent, and every send after it bound its key to the head from before
 * they left — which the others could not open.
 */
jest.mock("@/core/use-cases/groupState/refreshGroupState", () => ({
  ...jest.requireActual("@/core/use-cases/groupState/refreshGroupState"),
  refreshGroupState: jest.fn(),
}));

import { refreshGroupState } from "@/core/use-cases/groupState/refreshGroupState";
import { GroupMessageCryptoAdapter } from "@/infrastructure/crypto/GroupMessageCryptoAdapter";

const mockRefresh = refreshGroupState as jest.Mock;

function harness() {
  const crypto = new GroupMessageCryptoAdapter(async () => ({}) as never);
  const local = { kind: "verified", head: "local" };
  (crypto as unknown as { verifyLocalChain: () => Promise<unknown> }).verifyLocalChain = async () =>
    local;
  const config = {
    rooms: { getParentGroupId: async () => null },
    selfUserId: "me",
    selfAccountPublicKey: new Uint8Array(32),
  };
  const chainFor = (id: string, opts?: { refresh?: boolean }) =>
    (
      crypto as unknown as {
        chainFor: (id: string, c: unknown, o?: unknown) => Promise<{ kind: string }>;
      }
    ).chainFor(id, config, opts);
  return { crypto, chainFor };
}

beforeEach(() => mockRefresh.mockReset());

/** Until the fetch a read began has actually started. */
async function fetchesStarted(n: number) {
  for (let i = 0; i < 50 && mockRefresh.mock.calls.length < n; i++) {
    await new Promise(r => setTimeout(r, 0));
  }
  expect(mockRefresh).toHaveBeenCalledTimes(n);
}

describe("chainFor and the chain-moved mark", () => {
  it("keeps the mark when the fetch fails, and fetches again next time", async () => {
    const h = harness();
    h.crypto.markChainStale("g-1");
    mockRefresh.mockRejectedValueOnce(new Error("caller is not a participant"));
    await expect(h.chainFor("g-1")).rejects.toThrow("not a participant");

    mockRefresh.mockResolvedValueOnce({
      verdict: { kind: "verified" },
      links: [],
      servedMembers: [],
    });
    await h.chainFor("g-1");
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });

  it("spends the mark once a fetch answered", async () => {
    const h = harness();
    h.crypto.markChainStale("g-1");
    mockRefresh.mockResolvedValueOnce({
      verdict: { kind: "verified" },
      links: [],
      servedMembers: [],
    });
    await h.chainFor("g-1");
    await h.chainFor("g-1");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not let a chain it cannot verify freeze the group: the local copy stands", async () => {
    // Any member can publish a link that will not verify; refusing every send on
    // it would hand one member the whole group's voice.
    const h = harness();
    h.crypto.markChainStale("g-1");
    mockRefresh.mockResolvedValue({
      verdict: { kind: "bad-signature", atSeq: 3 },
      links: [],
      servedMembers: [],
    });
    expect((await h.chainFor("g-1")).kind).toBe("verified");
    // The server answered: the mark is spent.
    await h.chainFor("g-1");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("shares one fetch between two reads of the same chain at once", async () => {
    // A group's hand-over and its room's, released by one link, each fetched,
    // verified and stored the whole chain at once.
    const h = harness();
    h.crypto.markChainStale("g-1");
    let answer: (v: unknown) => void = () => {};
    mockRefresh.mockReturnValueOnce(new Promise(r => (answer = r)));
    const first = h.chainFor("g-1");
    const second = h.chainFor("g-1");
    answer({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await Promise.all([first, second]);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it("does not join a fetch that began before the chain was marked stale", async () => {
    // That fetch cannot be trusted to hold what the mark is about.
    const h = harness();
    h.crypto.markChainStale("g-1");
    let answer: (v: unknown) => void = () => {};
    mockRefresh.mockReturnValueOnce(new Promise(r => (answer = r)));
    mockRefresh.mockResolvedValue({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    const first = h.chainFor("g-1");
    await fetchesStarted(1);
    // The same instant: order, not a clock, decides what began after what.
    h.crypto.markChainStale("g-1");
    const second = h.chainFor("g-1");
    // The second read started a fetch of its own instead of joining the first.
    await fetchesStarted(2);
    answer({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await Promise.all([first, second]);
  });
  it("holds a fork: answered without fetching again, until the conversation is erased", async () => {
    // Two histories for one group: nothing is signed or
    // sealed on either, and asking the same gateway again proves nothing.
    const h = harness();
    h.crypto.markChainStale("g-1");
    mockRefresh.mockResolvedValueOnce({
      verdict: { kind: "forked", atSeq: 4 },
      links: [],
      servedMembers: [],
    });
    expect(await h.chainFor("g-1")).toEqual({ kind: "forked", atSeq: 4 });
    expect(await h.chainFor("g-1")).toEqual({ kind: "forked", atSeq: 4 });
    expect(mockRefresh).toHaveBeenCalledTimes(1);

    // Erased and rejoined in the same session: the chain is read afresh.
    h.crypto.forgetChain("g-1");
    expect((await h.chainFor("g-1")).kind).toBe("verified");
  });

  it("keeps a mark set while a fetch was running — that fetch never saw the change", async () => {
    // A removal landing mid-read, its mark spent by the
    // read that began before it, and a send binding its key to the head from
    // before the removal.
    const h = harness();
    h.crypto.markChainStale("g-1");
    let answer: (v: unknown) => void = () => {};
    mockRefresh.mockReturnValueOnce(new Promise(r => (answer = r)));
    mockRefresh.mockResolvedValue({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    const first = h.chainFor("g-1");
    await fetchesStarted(1);
    h.crypto.markChainStale("g-1");
    answer({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await first;
    // The call the mark overtook read once more itself, before it answered —
    // it may be the send about to bind a key.
    expect(mockRefresh).toHaveBeenCalledTimes(2);

    // That read began after the mark, and spent it.
    await h.chainFor("g-1");
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });
  it("does not answer a forced refresh from a fetch that began before it asked", async () => {
    const h = harness();
    h.crypto.markChainStale("g-1");
    let answer: (v: unknown) => void = () => {};
    mockRefresh.mockReturnValueOnce(new Promise(r => (answer = r)));
    const first = h.chainFor("g-1");
    mockRefresh.mockResolvedValueOnce({
      verdict: { kind: "verified" },
      links: [],
      servedMembers: [],
    });
    const forced = h.chainFor("g-1", { refresh: true });
    answer({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await Promise.all([first, forced]);
    expect(mockRefresh).toHaveBeenCalledTimes(2);
  });

  it("does not let a read after an erase join a fetch from before it", async () => {
    const h = harness();
    h.crypto.markChainStale("g-1");
    let answer: (v: unknown) => void = () => {};
    mockRefresh.mockReturnValueOnce(new Promise(r => (answer = r)));
    mockRefresh.mockResolvedValue({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    const before = h.chainFor("g-1");
    await fetchesStarted(1);
    h.crypto.forgetChain("g-1");
    // Erased: no rows left, so the next read fetches with no mark of its own.
    (h.crypto as unknown as { verifyLocalChain: () => Promise<unknown> }).verifyLocalChain =
      async () => ({ kind: "empty" });
    const after = h.chainFor("g-1");
    // A fetch of its own, not the one from before the erase.
    await fetchesStarted(2);
    answer({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await Promise.all([before, after]);
  });

  it("keeps the newest mark when even the read once more is overtaken — reading once, not forever", async () => {
    const h = harness();
    h.crypto.markChainStale("g-1");
    let answerFirst: (v: unknown) => void = () => {};
    let answerAgain: (v: unknown) => void = () => {};
    mockRefresh.mockReturnValueOnce(new Promise(r => (answerFirst = r)));
    mockRefresh.mockReturnValueOnce(new Promise(r => (answerAgain = r)));
    mockRefresh.mockResolvedValue({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    const call = h.chainFor("g-1");
    await fetchesStarted(1);
    h.crypto.markChainStale("g-1");
    answerFirst({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await fetchesStarted(2);
    h.crypto.markChainStale("g-1");
    answerAgain({ verdict: { kind: "verified" }, links: [], servedMembers: [] });
    await call;
    expect(mockRefresh).toHaveBeenCalledTimes(2);

    // The mark the second read never saw still stands: the next read fetches.
    await h.chainFor("g-1");
    expect(mockRefresh).toHaveBeenCalledTimes(3);
  });
});
