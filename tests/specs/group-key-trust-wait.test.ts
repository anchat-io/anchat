/**
 * A private group's key-trust ask waits for the group log before it chooses a road: the first send after a boot committed before the log was
 * attached, its ask took the relation road for a co-member it does not serve (a contact door,
 * closed), and `key_trust_ask_failed` was logged on every boot while the group's own road was
 * never tried.
 */
import { groupKeyTrustWanted } from "@/infrastructure/grouplog/keyTrust";
import { logger } from "@/infrastructure/logger";

function harness(runtime: () => Promise<{ trustThroughLog: jest.Mock } | null>) {
  const jobs: Array<() => Promise<void>> = [];
  const relationRoad = jest.fn(async () => undefined);
  const want = groupKeyTrustWanted({
    afterCommit: ((_tx: unknown, work: () => Promise<void>) => void jobs.push(work)) as never,
    runtime: runtime as never,
    relationRoad,
    run: (_label, work, onError) => void work().catch(onError),
  });
  const commit = async () => {
    for (const job of jobs.splice(0)) await job();
    await new Promise(r => setImmediate(r));
  };
  return { want, relationRoad, commit };
}

describe("the key-trust ask waits for the group log", () => {
  afterEach(() => jest.restoreAllMocks());

  it("an ask made before the log is wired goes to the group once it is, never to the relation road first", async () => {
    let wire!: (rt: { trustThroughLog: jest.Mock } | null) => void;
    const wired = new Promise<{ trustThroughLog: jest.Mock } | null>(r => (wire = r));
    const trustThroughLog = jest.fn(async () => [] as string[]);
    const { want, relationRoad, commit } = harness(() => wired);
    want("g1", ["co-member"], {} as never);
    const done = commit();
    // MUTATION: the relation road taken while unwired — the co-member's contact door is asked.
    expect(relationRoad).not.toHaveBeenCalled();
    wire({ trustThroughLog });
    await done;
    expect(trustThroughLog).toHaveBeenCalledWith("g1", ["co-member"]);
    expect(relationRoad).not.toHaveBeenCalled();
  });

  it("what the group leaves goes by the relation road", async () => {
    const trustThroughLog = jest.fn(async () => ["contact"]);
    const { want, relationRoad, commit } = harness(async () => ({ trustThroughLog }));
    want("g1", ["co-member", "contact"], {} as never);
    await commit();
    expect(relationRoad).toHaveBeenCalledTimes(1);
    expect(relationRoad).toHaveBeenCalledWith("contact");
  });

  it("a log that never wires (start failed, stack closing) asks nobody and says so", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
    const { want, relationRoad, commit } = harness(async () => null);
    want("g1", ["co-member"], {} as never);
    await commit();
    expect(relationRoad).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith("groupCrypto.key_trust_reach_unwired", {
      conversationId: "g1",
    });
  });
});
