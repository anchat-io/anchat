/**
 * The one-time prekey look with no app in the process (Android).
 *
 * The decisions are the run's (`runHeadlessPrekeyLook`); the stack, the session
 * and the gates it uses are fakes here, so every way out can be reached: each is
 * a named outcome, logged once as `opk.headless_look`, and none is silent.
 */
import { logger } from "@/infrastructure/logger";
import {
  HEADLESS_LOOK_BUDGET_MS,
  runHeadlessPrekeyLook,
  type HeadlessLookDeps,
  type HeadlessLookInfra,
} from "@/infrastructure/sync/runHeadlessPrekeyLook";
import type { OneTimePrekeyLookOutcome } from "@/infrastructure/sync/OneTimePrekeyKeeper";

const TARGET = { userId: "u1", deviceId: "d1" };

const looked = (
  pools: Array<{ inFlight?: number; batches?: number[] }> = [],
  server: "counted" | "unknown" = "counted",
): OneTimePrekeyLookOutcome => ({
  kind: "looked",
  result: {
    server,
    ...(server === "unknown" ? { detail: "prekeys.count failed: NOT_CONNECTED" } : {}),
    pools: pools.map((p, i) => ({
      pool: i === 0 ? "msg" : "call",
      server: 5,
      inFlight: p.inFlight ?? 0,
      local: 100,
      batches: p.batches ?? [],
    })),
  } as never,
});

interface Fixture {
  deps: HeadlessLookDeps;
  calls: string[];
  /** What `infra` answers, changed per test. */
  infra: HeadlessLookInfra;
}

function fixture(
  over: {
    appOwnsInfra?: boolean;
    account?: Awaited<ReturnType<HeadlessLookDeps["restoreAccount"]>>;
    appOwnsAfterRestore?: boolean;
    infra?: Partial<HeadlessLookInfra>;
    withInfra?: HeadlessLookDeps["withInfra"];
  } = {},
): Fixture {
  const calls: string[] = [];
  const infra: HeadlessLookInfra = {
    deviceId: async () => "d1",
    standing: async () => "member",
    whenSessionBound: async () => "bound",
    look: async () => {
      calls.push("look");
      return looked([{ batches: [100] }, { batches: [30] }]);
    },
    drain: async () => {
      calls.push("drain");
    },
    unsettledKeys: async () => ({ msg: 0, call: 0 }),
    ...over.infra,
  };
  const deps: HeadlessLookDeps = {
    appOwnsInfra: () => over.appOwnsInfra ?? false,
    // The app's stack is not live yet: the live-stack run is headless-prekey-task's.
    liveStack: () => ({ absent: "being-built" }),
    restoreAccount: async () => {
      calls.push("restore");
      return over.account ?? { kind: "account", userId: "u1" };
    },
    withInfra:
      over.withInfra ??
      (async (userId, work) => {
        calls.push(`infra:${userId}`);
        const value = await work(infra);
        calls.push("infra.down");
        return { ran: true, value };
      }),
    now: Date.now,
    budgetMs: HEADLESS_LOOK_BUDGET_MS,
  };
  return { deps, calls, infra };
}

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info").mockImplementation((() => undefined) as never);
  warn = jest.spyOn(logger, "warn").mockImplementation((() => undefined) as never);
});
afterEach(() => jest.restoreAllMocks());

/** The `opk.headless_look` lines the run left, whatever their level. */
const lines = () =>
  [...info.mock.calls, ...warn.mock.calls]
    .filter(c => c[0] === "opk.headless_look")
    .map(c => c[1] as { outcome: string; published: number | null; detail: string | null });

describe("every way out is a named outcome, logged once", () => {
  it("published: keys drawn, sent, and acknowledged — the pool is refilled", async () => {
    const f = fixture();
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({ outcome: "published", published: 130, detail: null });
    // The stack is up for the look and the wait for the server, and down after.
    // MUTATION: the drain removed — the keys are queued and the stack is torn down
    // before the outbox sent them: the pool stays low and the log says published.
    expect(f.calls).toEqual(["restore", "infra:u1", "look", "drain", "infra.down"]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ outcome: "published", published: 130, userId: "u1" });
  });

  it("queued: drawn but not acknowledged is NOT published", async () => {
    const f = fixture({ infra: { unsettledKeys: async () => ({ msg: 100, call: 0 }) } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    // MUTATION: `published` reported on the draw — a refill that never reached the
    // server reads as done, and nothing looks again until the next launch.
    expect(r.outcome).toBe("queued");
    expect(r.published).toBeNull();
    expect(r.detail).toContain("100");
  });

  it("counts keys already queued by an earlier look as the refill, once they land", async () => {
    // The stack's own connect look drew first; this look finds the batch in flight.
    const f = fixture({
      infra: { look: async () => looked([{ inFlight: 100 }, { inFlight: 30 }]) },
    });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({ outcome: "published", published: 130, detail: null });
    expect(f.calls).toContain("drain");
  });

  it("pool_ok: the server's count needed nothing and nothing waits — no drain, no published", async () => {
    const f = fixture({ infra: { look: async () => looked([{}, {}]) } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({ outcome: "pool_ok", published: null, detail: null });
    expect(f.calls).not.toContain("drain");
  });

  it("count_unknown: a server that could not be asked is not a full pool", async () => {
    const f = fixture({ infra: { look: async () => looked([], "unknown") } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    // MUTATION: unknown read as pool_ok — a drained pool declared fine.
    expect(r.outcome).toBe("count_unknown");
    expect(r.detail).toContain("NOT_CONNECTED");
    expect(r.published).toBeNull();
  });

  it("skipped: the keeper did not look, and says why", async () => {
    const f = fixture({
      infra: { look: async () => ({ kind: "skipped", reason: "not_acting" }) },
    });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({ outcome: "skipped", published: null, detail: "not_acting" });
  });

  it("failed: a look that throws, with the stack still taken down by its owner", async () => {
    const f = fixture({
      infra: {
        look: async () => {
          throw new Error("db closed");
        },
      },
    });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({ outcome: "failed", published: null, detail: "db closed" });
    // A failure is a warning, the rest are information.
    expect(warn.mock.calls.map(c => c[0])).toContain("opk.headless_look");
  });

  it("failed: a look that finds the stack closing is a failure, not a quiet pool", async () => {
    const f = fixture({ infra: { look: async () => ({ kind: "stopped" }) } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r.outcome).toBe("failed");
  });

  it("failed: a stack that cannot be built", async () => {
    const f = fixture({
      withInfra: async () => {
        throw new Error("the database is half-erased");
      },
    });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({
      outcome: "failed",
      published: null,
      detail: "the database is half-erased",
    });
  });
});

describe("it never runs where it should not", () => {
  it("app_running: the process has the app's infra — the live path looks, this builds nothing", async () => {
    const f = fixture({ appOwnsInfra: true });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    // MUTATION: no check — two stacks for one account in one process.
    expect(r.outcome).toBe("app_running");
    expect(f.calls).toEqual([]);
  });

  it("app_running: the app got there while this waited for its turn", async () => {
    const f = fixture({ withInfra: async () => ({ ran: false, why: "app_running" }) });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r.outcome).toBe("app_running");
  });

  it("no_stored_session: nobody to look for, and it signs nobody in", async () => {
    const f = fixture({ account: { kind: "none", why: "no refresh token is stored" } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r).toEqual({
      outcome: "no_stored_session",
      published: null,
      detail: "no refresh token is stored",
    });
    expect(f.calls).toEqual(["restore"]);
  });

  it("other_account: the phone's session is not the account the wake names", async () => {
    const f = fixture({ account: { kind: "account", userId: "someone-else" } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    // MUTATION: the comparison dropped — a push for one account makes this phone
    // build and look for whichever account is signed in.
    expect(r.outcome).toBe("other_account");
    expect(f.calls).toEqual(["restore"]);
  });

  it("other_device: the wake names another device of the account", async () => {
    const f = fixture({ infra: { deviceId: async () => "another-device" } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    // MUTATION: no comparison — every Android device of the account counts its
    // pool for a wake meant for one.
    expect(r.outcome).toBe("other_device");
    expect(f.calls).not.toContain("look");
  });

  it("no_device_identity: an install with no keys has no pool to look at", async () => {
    const f = fixture({ infra: { deviceId: async () => null } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r.outcome).toBe("no_device_identity");
  });

  it("not_serving: a device that is not a member of its roster does nothing, with its standing named", async () => {
    for (const standing of ["removed", "displaced", "lapsed", "pending"]) {
      const f = fixture({ infra: { standing: async () => standing } });
      const r = await runHeadlessPrekeyLook(TARGET, f.deps);
      // MUTATION: the gate removed — a removed device refills a pool nobody serves.
      expect(r).toEqual({ outcome: "not_serving", published: null, detail: standing });
      expect(f.calls).not.toContain("look");
    }
  });

  it("session_unbound: a member whose session the server never bound within the budget", async () => {
    const waited: number[] = [];
    const f = fixture({
      infra: {
        whenSessionBound: async budget => {
          waited.push(budget);
          return "deadline";
        },
      },
    });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r.outcome).toBe("session_unbound");
    expect(f.calls).not.toContain("look");
    // The wait is bounded by what is left of the budget, a fact — and not by more.
    expect(waited[0]).toBeLessThanOrEqual(HEADLESS_LOOK_BUDGET_MS);
    expect(waited[0]).toBeGreaterThan(0);
  });

  it("yielded_to_app: the app asked for its infra while this waited — it lets go", async () => {
    const f = fixture({ infra: { whenSessionBound: async () => "app_wanted" } });
    const r = await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(r.outcome).toBe("yielded_to_app");
    expect(f.calls).not.toContain("look");
  });

  it("already_running: a second wake in the process is covered by the run in hand", async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => (release = r));
    const f = fixture({
      infra: {
        look: async () => {
          await gate;
          return looked([{}, {}]);
        },
      },
    });
    const first = runHeadlessPrekeyLook(TARGET, f.deps);
    await new Promise(r => setTimeout(r, 0));
    const second = await runHeadlessPrekeyLook(TARGET, f.deps);
    // MUTATION: no guard — two stacks and two looks for one low pool.
    expect(second.outcome).toBe("already_running");
    release();
    expect((await first).outcome).toBe("pool_ok");
    // And the guard lets go: the next wake runs.
    expect((await runHeadlessPrekeyLook(TARGET, fixture().deps)).outcome).toBe("published");
  });
});

describe("the budget", () => {
  it("is what is left of Android's 60 s after the stack's own 10 s shutdown and the JS start", () => {
    // MUTATION: a budget at 60 s — Android cuts the process while the stack is
    // still closing its database.
    expect(HEADLESS_LOOK_BUDGET_MS).toBe(45_000);
    expect(HEADLESS_LOOK_BUDGET_MS + 10_000).toBeLessThan(60_000);
  });

  it("shrinks as the run goes on, so a later wait gets less", async () => {
    let t = 1_000;
    const budgets: number[] = [];
    const f = fixture({
      infra: {
        whenSessionBound: async budget => {
          budgets.push(budget);
          t += 20_000;
          return "bound";
        },
        drain: async budget => {
          budgets.push(budget);
        },
      },
    });
    f.deps.now = () => t;
    await runHeadlessPrekeyLook(TARGET, f.deps);
    expect(budgets[0]).toBe(HEADLESS_LOOK_BUDGET_MS);
    // MUTATION: the full budget handed on — the drain could overrun Android's end.
    expect(budgets[1]).toBe(HEADLESS_LOOK_BUDGET_MS - 20_000);
  });
});

it("logs exactly one opk.headless_look for each of the ways out above", async () => {
  await runHeadlessPrekeyLook(TARGET, fixture().deps);
  await runHeadlessPrekeyLook(TARGET, fixture({ appOwnsInfra: true }).deps);
  await runHeadlessPrekeyLook(
    TARGET,
    fixture({ account: { kind: "none", why: "no session" } }).deps,
  );
  expect(lines().map(l => l.outcome)).toEqual(["published", "app_running", "no_stored_session"]);
});
