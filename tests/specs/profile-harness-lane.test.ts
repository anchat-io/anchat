/**
 * The profile specs run on the REAL, laned LocalDb.
 *
 * `tests/helpers/sqlite.ts` answers a call on the database at once, from inside a transaction
 * too; on a device that call waits for the transaction it is inside and holds the write lane for
 * `LANE_TURN_BOUND_MS` (isIncognito). Every profile spec that drove such a
 * path passed. The harness (tests/helpers/profileDistributionHarness.ts) is built on
 * `makeLanedTestDb` now, and this spec proves the hang is there to be found: a fresh read
 * issued inside a transaction does not answer, and the lane fails it at its bound.
 */
import { LANE_TURN_BOUND_MS, LocalDbStalledError } from "@/infrastructure/db/stall";
import { makeHarness, type Harness } from "../helpers/profileDistributionHarness";

let h: Harness;
beforeEach(async () => {
  h = await makeHarness();
});
afterEach(async () => {
  jest.useRealTimers();
  await h.db.close();
});

describe("the profile harness is laned", () => {
  it("a read on the database from inside one of its transactions does not answer, and fails at the lane's bound", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate", "nextTick", "queueMicrotask"] });
    let answered = false;
    const inside = h.db.runInTransaction(async () => {
      await h.db.getFresh(`SELECT 1 AS one`);
      answered = true;
    });
    const settled = inside.then(
      () => "resolved",
      (err: unknown) => err,
    );
    // Long enough for an unlaned helper to have answered many times over.
    for (let i = 0; i < 50; i++) await new Promise(r => setImmediate(r));
    // MUTATION: the harness back on `makeTestDb` (tests/helpers/sqlite.ts) — the read answers
    // at once and the transaction commits.
    expect(answered).toBe(false);
    jest.advanceTimersByTime(LANE_TURN_BOUND_MS + 1);
    const outcome = await settled;
    expect(outcome).toBeInstanceOf(LocalDbStalledError);
    expect(answered).toBe(false);
    // The bare statement went on the database while the transaction was open — named.
    expect(h.dbCallsInsideTx).toEqual([`SELECT 1 AS one`]);
  });

  it("the same read through `tx` answers", async () => {
    const one = await h.db.runInTransaction(tx => tx.get<{ one: number }>(`SELECT 1 AS one`));
    expect(one).toEqual({ one: 1 });
  });
});
