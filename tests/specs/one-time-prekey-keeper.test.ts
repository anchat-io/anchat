/**
 * The one-time prekey keeper looks at the pool when something can have changed it: a connect, the foreground, a handshake that used a key. Never on a
 * timer; one look at a time; a look that cannot run is said.
 */
import { OneTimePrekeyKeeper } from "@/infrastructure/sync/OneTimePrekeyKeeper";
import { logger } from "@/infrastructure/logger";

afterEach(() => jest.restoreAllMocks());

const ME = { userId: "u1", deviceId: "d1" };
const RESULT = { server: "counted" as const, pools: [] };

function keeper(over: Partial<ConstructorParameters<typeof OneTimePrekeyKeeper>[0]> = {}) {
  const replenished: string[] = [];
  const jobs: Array<Promise<unknown>> = [];
  const deps = {
    acts: () => true,
    identity: async () => ME as { userId: string; deviceId: string } | null,
    replenish: async (id: { deviceId: string }) => {
      replenished.push(id.deviceId);
      return RESULT;
    },
    run: (_label: string, work: () => Promise<unknown>, onFailure: (e: unknown) => void) => {
      jobs.push(work().catch(onFailure));
    },
    isRunning: () => true,
    ...over,
  };
  const k = new OneTimePrekeyKeeper(deps as never);
  const settle = async () => {
    // A look may start the next one: wait until none is left.
    while (jobs.length) await jobs.shift();
  };
  return { k, replenished, settle };
}

it("looks once per kick, for each reason", async () => {
  const { k, replenished, settle } = keeper();
  for (const why of ["connect", "foreground", "consumed", "admitted", "woken"] as const) {
    k.kick(why);
    await settle();
  }
  expect(replenished).toHaveLength(5);
});

it("answers a kick made during a look with one look after it, however many arrive", async () => {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  let calls = 0;
  const { k, settle } = keeper({
    replenish: async () => {
      calls += 1;
      if (calls === 1) await gate;
      return RESULT;
    },
  });
  k.kick("connect");
  k.kick("consumed");
  k.kick("consumed");
  k.kick("foreground");
  release();
  await settle();
  // MUTATION: dropping the rerun loses the key a handshake used up mid-look;
  // MUTATION: queueing every kick would make four looks of it.
  expect(calls).toBe(2);
});

it("does not look when the device does not act for its account, and says so", async () => {
  const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
  const { k, replenished, settle } = keeper({ acts: () => false });
  k.kick("connect");
  await settle();
  expect(replenished).toEqual([]);
  expect(info.mock.calls.map(c => c[0])).toContain("opk.keeper_skipped");
});

it("does not look without an identity, and says so", async () => {
  const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
  const { k, replenished, settle } = keeper({ identity: async () => null });
  k.kick("connect");
  await settle();
  expect(replenished).toEqual([]);
  expect(info.mock.calls.map(c => c[0])).toContain("opk.keeper_skipped");
});

it("reports a look that threw, and looks again at the next event", async () => {
  const error = jest.spyOn(logger, "error").mockImplementation((() => undefined) as never);
  let calls = 0;
  const { k, settle } = keeper({
    replenish: async () => {
      calls += 1;
      if (calls === 1) throw new Error("db closed");
      return RESULT;
    },
  });
  k.kick("connect");
  await settle();
  expect(error.mock.calls.map(c => c[0])).toContain("opk.keeper_failed");
  k.kick("foreground");
  await settle();
  expect(calls).toBe(2);
});

it("starts nothing once the stack has closed", async () => {
  const { k, replenished, settle } = keeper({ isRunning: () => false });
  k.kick("connect");
  await settle();
  expect(replenished).toEqual([]);
});

describe("the server's wake for a low pool", () => {
  it("looks when the wake names this device", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const { k, replenished, settle } = keeper();
    k.wake("d1");
    await settle();
    expect(replenished).toEqual(["d1"]);
    // Said, with the reason: whoever tests on a phone reads why a look was made.
    expect(
      info.mock.calls.some(
        c => c[0] === "opk.keeper_look" && (c[1] as { why: string }).why === "woken",
      ),
    ).toBe(true);
  });

  it("does not look when the wake names another device of the account, and says so", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const { k, replenished, settle } = keeper();
    // MUTATION: no comparison — every device of the account counts its pool
    // for a wake meant for one.
    k.wake("another-device");
    await settle();
    expect(replenished).toEqual([]);
    expect(info.mock.calls.map(c => c[0])).toContain("opk.keeper_skipped");
  });

  it("does not let a wake that is not ours take the place of a look waiting behind one", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let calls = 0;
    const { k, settle } = keeper({
      replenish: async () => {
        calls += 1;
        if (calls === 1) await gate;
        return RESULT;
      },
    });
    k.kick("connect");
    k.kick("consumed"); // waits behind the look in progress
    k.wake("another-device");
    await Promise.resolve();
    await Promise.resolve();
    release();
    await settle();
    // MUTATION: the foreign wake queued as a look (`kick("woken")` before the
    // device is compared) — it would replace the consumed key's, which only
    // the second look's REASON shows.
    expect(
      info.mock.calls
        .filter(c => c[0] === "opk.keeper_look")
        .map(c => (c[1] as { why: string }).why),
    ).toEqual(["connect", "consumed"]);
  });

  it("looks for a wake that arrives during a look, once more after it", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    let calls = 0;
    const { k, settle } = keeper({
      replenish: async () => {
        calls += 1;
        if (calls === 1) await gate;
        return RESULT;
      },
    });
    k.kick("connect");
    k.wake("d1");
    await Promise.resolve();
    await Promise.resolve();
    release();
    await settle();
    expect(calls).toBe(2);
  });

  it("does not look without an identity, or once the stack has closed", async () => {
    const none = keeper({ identity: async () => null });
    none.k.wake("d1");
    await none.settle();
    expect(none.replenished).toEqual([]);

    const closed = keeper({ isRunning: () => false });
    closed.k.wake("d1");
    await closed.settle();
    expect(closed.replenished).toEqual([]);
  });

  it("reports a wake whose identity could not be read, and looks at the next event", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation((() => undefined) as never);
    let reads = 0;
    const { k, replenished, settle } = keeper({
      identity: async () => {
        reads += 1;
        if (reads === 1) throw new Error("db closed");
        return ME;
      },
    });
    k.wake("d1");
    await settle();
    expect(error.mock.calls.map(c => c[0])).toContain("opk.keeper_failed");
    k.wake("d1");
    await settle();
    expect(replenished).toEqual(["d1"]);
  });
});

describe("the Android push handed to a RUNNING app", () => {
  it("one look when the push names this account and this device", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const { k, replenished, settle } = keeper();
    k.pushed({ userId: "u1", deviceId: "d1" });
    await settle();
    // MUTATION: the push not wired to a look — the wake reaches JS and nothing counts.
    expect(replenished).toEqual(["d1"]);
    expect(
      info.mock.calls.filter(
        c => c[0] === "opk.keeper_look" && (c[1] as { why: string }).why === "woken",
      ),
    ).toHaveLength(1);
  });

  it("no look for another account on this phone, and it says so", async () => {
    const info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
    const { k, replenished, settle } = keeper();
    // MUTATION: only the device compared — a push for one account makes another
    // account's stack count its pool.
    k.pushed({ userId: "someone-else", deviceId: "d1" });
    await settle();
    expect(replenished).toEqual([]);
    expect(info.mock.calls.map(c => c[0])).toContain("opk.keeper_skipped");
  });

  it("no look for another device of this account", async () => {
    const { k, replenished, settle } = keeper();
    k.pushed({ userId: "u1", deviceId: "another-device" });
    await settle();
    expect(replenished).toEqual([]);
  });
});

describe("one look and its answer, for the headless task", () => {
  it("answers with what the look came to", async () => {
    const { k, replenished } = keeper();
    const outcome = await k.lookNow("woken");
    expect(outcome).toEqual({ kind: "looked", result: RESULT });
    expect(replenished).toEqual(["d1"]);
  });

  it("answers 'skipped' with the reason when the device does not act, and when it has no identity", async () => {
    const notActing = keeper({ acts: () => false });
    expect(await notActing.k.lookNow("woken")).toEqual({ kind: "skipped", reason: "not_acting" });
    const noIdentity = keeper({ identity: async () => null });
    expect(await noIdentity.k.lookNow("woken")).toEqual({ kind: "skipped", reason: "no_identity" });
  });

  it("answers 'stopped' once the stack has closed, and looks at nothing", async () => {
    const { k, replenished } = keeper({ isRunning: () => false });
    expect(await k.lookNow("woken")).toEqual({ kind: "stopped" });
    expect(replenished).toEqual([]);
  });

  it("rejects a look that threw, to the one waiting for it", async () => {
    const { k } = keeper({
      replenish: async () => {
        throw new Error("db closed");
      },
    });
    await expect(k.lookNow("woken")).rejects.toThrow("db closed");
  });

  it("takes its turn behind a look in progress, and the kicks that arrive meanwhile get theirs after", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const order: string[] = [];
    let calls = 0;
    const { k, settle } = keeper({
      replenish: async () => {
        calls += 1;
        const n = calls;
        order.push(`start${n}`);
        if (n === 1) await gate;
        order.push(`end${n}`);
        return RESULT;
      },
    });
    k.kick("connect");
    const answered = k.lookNow("woken");
    k.kick("foreground");
    await Promise.resolve();
    await Promise.resolve();
    // Not started yet: the connect look holds the turn.
    expect(order).toEqual(["start1"]);
    release();
    await answered;
    await settle();
    // MUTATION: lookNow ignoring the look in progress — two replenish passes
    // overlap and both read the same count; MUTATION: the kick during it dropped.
    expect(order).toEqual(["start1", "end1", "start2", "end2", "start3", "end3"]);
  });

  it("leaves the keeper usable: a kick after it looks again", async () => {
    const { k, replenished, settle } = keeper();
    await k.lookNow("woken");
    k.kick("foreground");
    await settle();
    expect(replenished).toHaveLength(2);
  });
});
