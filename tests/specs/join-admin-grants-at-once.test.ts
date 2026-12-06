/**
 * The people a join request asked are granted a few at a time, never more, and a failure ends
 * the turn-taking cleanly.
 *
 * `inTurnsOf` runs the grants `JOIN_ADMIN_GRANTS_AT_ONCE` at a time. A failure in one lane stops
 * every lane from taking another item, and the call settles only once the items already started
 * have, before it throws the first failure: a pass that has failed queues nothing more behind it.
 */
jest.mock("@/infrastructure/logger", () => ({
  ...jest.requireActual("@/infrastructure/logger"),
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import { logger } from "@/infrastructure/logger";
import { JOIN_ADMIN_GRANTS_AT_ONCE, inTurnsOf } from "@/infrastructure/profile/ProfileDistribution";
import { settleJoinRequestAdmins } from "@/infrastructure/profile/joinRequestAdmins";
import {
  SELF,
  conversation,
  makeHarness,
  member,
  type Harness,
} from "../helpers/profileDistributionHarness";

beforeAll(() => {
  runRngHealthCheck();
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
});

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 1));

describe("inTurnsOf", () => {
  it("runs at most `limit` at once and every item once", async () => {
    let inFlight = 0;
    let most = 0;
    const done: number[] = [];
    await inTurnsOf(3, [1, 2, 3, 4, 5, 6, 7], async n => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await tick();
      inFlight -= 1;
      done.push(n);
    });
    expect(most).toBe(3);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("on a failure takes nothing more, waits for what started, then throws the first failure", async () => {
    const started: number[] = [];
    const finished: number[] = [];
    const run = inTurnsOf(2, [1, 2, 3, 4, 5, 6], async n => {
      started.push(n);
      if (n === 1) throw new Error("first");
      if (n === 3) throw new Error("second");
      // The other lane is still working when the first failure is thrown.
      await tick();
      await tick();
      finished.push(n);
    });
    let settledAt: number[] | null = null;
    await run.catch((err: Error) => {
      settledAt = [...finished];
      expect(err.message).toBe("first");
    });
    // MUTATION: `Promise.all` — it settles before item 2 has finished.
    expect(settledAt).toEqual([2]);
    // MUTATION: the lanes keep taking items — 3..6 are started after the failure.
    expect(started).toEqual([1, 2]);
  });

  it("nothing to do settles at once", async () => {
    await expect(inTurnsOf(4, [], async () => undefined)).resolves.toBeUndefined();
  });
});

describe("the people a join request asked, granted at once", () => {
  const ADMINS = ["a1", "a2", "a3", "a4", "a5", "a6"];
  let h: Harness;
  let inFlight = 0;
  let most = 0;
  let failing: string | null = null;

  beforeEach(async () => {
    inFlight = 0;
    most = 0;
    failing = null;
    (logger.info as jest.Mock).mockClear();
    h = await makeHarness({
      devicesGate: async userId => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await tick();
        inFlight -= 1;
        // A roster that cannot be read now: the holder is unresolved, the pass is run again.
        if (userId === failing) throw new Error("the network is down");
      },
    });
    // Not the primary: only the request grants anyone.
    h.primary.value = false;
    await h.giveRoot(1);
    conversation(h, "pub", "GROUP", "a1", { isPublic: true });
    member(h, "pub", SELF, "PENDING");
    h.db.raw
      .prepare(
        `UPDATE conversation_participants SET requested_by = user_id WHERE conversation_id = 'pub'`,
      )
      .run();
    for (const a of ADMINS) h.setDevices(a, [`${a}-phone`]);
    await h.db.runInTransaction(tx =>
      settleJoinRequestAdmins(
        h.keys,
        { row: { outbox_id: "ob", conversation_id: "pub" }, ack: { admin_user_ids: ADMINS } },
        tx,
      ),
    );
  });
  afterEach(() => h.db.close());

  const tally = () =>
    (logger.info as jest.Mock).mock.calls
      .filter(c => c[0] === "profile.join_admins_granted")
      .map(c => c[1]);

  it(`never more than ${JOIN_ADMIN_GRANTS_AT_ONCE} rosters are asked for at once`, async () => {
    expect(JOIN_ADMIN_GRANTS_AT_ONCE).toBe(4);
    await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }]);
    // MUTATION: a limit of 1 (in turn) or none (all six together).
    expect(most).toBe(JOIN_ADMIN_GRANTS_AT_ONCE);
    expect(
      h
        .mail()
        .map(m => m.recipientUserId)
        .sort(),
    ).toEqual(ADMINS);
    expect(tally()).toEqual([{ requests: 1, admins: 6, granted: 6 }]);
  });

  it("each outcome is counted by name", async () => {
    failing = "a4";
    await h.dist.reconcile([{ automatic: false, joinRequestOf: "pub" }]);
    expect(tally()).toEqual([{ requests: 1, admins: 6, granted: 5, unresolved: 1 }]);
    expect(h.mail().map(m => m.recipientUserId)).not.toContain("a4");
  });
});
