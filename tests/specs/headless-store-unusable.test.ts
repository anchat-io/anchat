/**
 * A headless run over a phone store that cannot be used returns at once.
 *
 * Each Android task and the iPhone's silent-push task asks the process's verdict first
 * (`phoneStoreUsable`). A store refused, waiting (the phone not unlocked yet; an open is tried
 * once more first), or still opening past the bound (15 s, under every task's budget): the run resolves, builds no stack, restores no session, writes and deletes
 * nothing in the store, starts no push-topic pass, and says so in one line. A decline's ledger
 * entry is native and is not touched: the app declines it again at its next start. An account
 * wake (`AnchatWakePosition`) is handed back to the native composer as it came, which posts its
 * type's generic wording: the native side posts nothing of a message when the task just ends.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  BACKGROUND_RESULT,
  handleIosBackgroundWake,
  type IosWakeDeps,
} from "@/headless/iosBackgroundWake";

const ROOT = join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

/** What the runs touched: their runners, the topic pass, the session, the store's writes. */
const mockTouched: string[] = [];
const mockLines: Array<[string, Record<string, unknown> | undefined]> = [];

type Verdict = "refused" | "waits" | "opening" | "open" | "slow_open";

/** What was handed to the native composer: [native function, account, wakes]. */
const mockPosted: Array<[string, string, unknown]> = [];
/** The budget each task's work was given: [runner, budgetMs]. */
const mockBudgets: Array<[string, unknown]> = [];

/** A launch: the entry's tasks registered over a store whose open does `verdict`. */
function launch(verdict: Verdict) {
  const registered: Record<string, () => (data: unknown) => Promise<void>> = {};
  jest.isolateModules(() => {
    jest.doMock("react-native", () => ({
      AppRegistry: {
        registerHeadlessTask: (name: string, provider: () => (data: unknown) => Promise<void>) => {
          registered[name] = provider;
        },
      },
      AppState: { addEventListener: () => ({ remove: () => undefined }) },
      Platform: { OS: "android" },
    }));
    jest.doMock("@/infrastructure/logger", () => ({
      logger: {
        info: (m: string, f?: Record<string, unknown>) => void mockLines.push([m, f]),
        warn: (m: string, f?: Record<string, unknown>) => void mockLines.push([m, f]),
        error: (m: string) => void mockLines.push([m, undefined]),
        debug: () => undefined,
      },
    }));
    const touch = (name: string) => async () => void mockTouched.push(name);
    jest.doMock("@/infrastructure/phoneStore/phoneStorage", () => ({
      __esModule: true,
      default: {
        ready: () =>
          verdict === "open"
            ? Promise.resolve()
            : verdict === "slow_open"
              ? new Promise<void>(resolve => setTimeout(resolve, 3_100))
              : verdict === "opening"
                ? new Promise(() => undefined)
                : Promise.reject(
                    verdict === "refused"
                      ? Object.assign(new Error("lost"), { code: "phone_store.key_lost" })
                      : Object.assign(new Error("User interaction is not allowed."), {
                          code: "errSecInteractionNotAllowed",
                        }),
                  ),
        getItem: touch("store.get"),
        setItem: touch("store.set"),
        removeItem: touch("store.remove"),
        multiRemove: touch("store.multi_remove"),
      },
    }));
    jest.doMock("@/state/stores/authStore", () => ({
      authStore: { restoreSession: touch("restore_session"), getState: () => ({}) },
    }));
    /** A runner: touched, and the budget its deps were given recorded. */
    const runner = (name: string) => async (_target: unknown, deps?: { budgetMs?: unknown }) => {
      mockTouched.push(name);
      mockBudgets.push([name, deps?.budgetMs]);
    };
    jest.doMock("@/infrastructure/sync/runHeadlessPrekeyLook", () => ({
      runHeadlessPrekeyLook: runner("prekey_look"),
      HEADLESS_LOOK_BUDGET_MS: 45_000,
    }));
    jest.doMock("@/infrastructure/sync/headlessPrekeyLookDeps", () => ({
      headlessLookDeps: () => ({ budgetMs: 45_000 }),
      restoreAccount: async () => {
        mockTouched.push("restore_account");
        return { kind: "none" };
      },
      servingGates: touch("serving_gates"),
    }));
    jest.doMock("@/infrastructure/sync/runHeadlessArchiveWants", () => ({
      runHeadlessArchiveWants: runner("archive_wants"),
      HEADLESS_WANTS_BUDGET_MS: 45_000,
    }));
    jest.doMock("@/infrastructure/sync/headlessArchiveWantsDeps", () => ({
      headlessWantsDeps: () => ({ budgetMs: 45_000 }),
    }));
    jest.doMock("@/infrastructure/delivery/runHeadlessMailboxPull", () => ({
      runHeadlessMailboxPull: runner("mailbox_pull"),
      HEADLESS_PULL_BUDGET_MS: 45_000,
    }));
    jest.doMock("@/infrastructure/delivery/headlessMailboxPullDeps", () => ({
      headlessMailboxPullDeps: () => ({ budgetMs: 45_000 }),
    }));
    jest.doMock("@/calling/delivery/runHeadlessCallDecline", () => ({
      runHeadlessCallDecline: runner("call_decline"),
      HEADLESS_DECLINE_BUDGET_MS: 25_000,
    }));
    jest.doMock("@/calling/delivery/headlessCallDeclineDeps", () => ({
      headlessCallDeclineDeps: () => ({ budgetMs: 25_000 }),
    }));
    jest.doMock("@/infrastructure/notify/pushTopicRuntime", () => ({
      pushTopicKeeper: () => ({ refreshWithin: touch("topic_pass") }),
    }));
    // The account wake's run: the native composer recorded, the stack and the session as touches.
    jest.doMock("anchat-ntfy", () => ({
      markNtfyWake: () => undefined,
      postNtfyResolvedWake: async (userId: string, wake: unknown) =>
        void mockPosted.push(["postResolvedWake", userId, wake]),
      postNtfyFeedWakes: async (userId: string, wakes: unknown[]) => {
        mockPosted.push(["postFeedWakes", userId, wakes]);
        return { posted: wakes.length, summarized: 0, held: 0 };
      },
      feedToldThrough: async () => null,
      advanceFeedToldThrough: touch("told_advanced"),
      dropNtfyOwnLinkAlert: touch("own_link_dropped"),
    }));
    jest.doMock("@/infrastructure/infraLifecycle", () => ({
      appOwnsInfra: () => {
        mockTouched.push("app_stack");
        return false;
      },
      appInfraState: () => ({ state: "absent" }),
      runWithTemporaryInfra: touch("stack_built"),
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require("@/headless/registerHeadlessTasks");
  });
  return registered;
}

const TASKS: Array<[string, unknown]> = [
  ["AnchatPrekeysLow", { user_id: "u1", device_id: "d1" }],
  ["AnchatArchiveWants", { user_id: "u1" }],
  ["AnchatMailboxDeposit", { user_id: "u1" }],
  ["AnchatCallDecline", { call_id: "c1" }],
];

beforeEach(() => {
  mockPosted.length = 0;
  mockBudgets.length = 0;
  // The verdict of a store that waits opens again on a timer: fake, so none outlives the spec.
  jest.useFakeTimers();
  mockTouched.length = 0;
  mockLines.length = 0;
});

afterEach(() => {
  jest.useRealTimers();
  jest.resetModules();
});

describe("the Android tasks", () => {
  describe.each(["refused", "waits"] as const)("over a store that is %s", verdict => {
    it.each(TASKS)("%s returns at once, touching nothing", async (task, data) => {
      const registered = launch(verdict);
      await expect(registered[task]()(data)).resolves.toBeUndefined();
      // MUTATION: the guard dropped — a stack built, a session read, a store opened again.
      expect(mockTouched).toEqual([]);
      expect(mockLines).toContainEqual(["headless.store_unusable", { task, verdict }]);
      // Said once per run, with how long it waited (nothing: the verdict was settled).
      expect(mockLines.filter(([m]) => m === "headless.store_waited")).toEqual([
        ["headless.store_waited", { task, ms: 0, verdict }],
      ]);
    });
  });

  it("a slow healthy open is waited for, said with its wait, and the task runs", async () => {
    const registered = launch("slow_open");
    const run = registered.AnchatMailboxDeposit()({ user_id: "u1" });
    await jest.advanceTimersByTimeAsync(3_100);
    await run;
    // MUTATION: a 3 s bound — the deposit task bails on a healthy store, nothing pulled.
    expect(mockTouched).toContain("mailbox_pull");
    expect(mockLines).toContainEqual([
      "headless.store_waited",
      { task: "AnchatMailboxDeposit", ms: 3_100, verdict: "open" },
    ]);
    expect(mockLines.map(([m]) => m)).not.toContain("headless.store_unusable");
  });

  it.each(TASKS)(
    "%s: a store still opening past the bound counts as not usable",
    async (task, data) => {
      const registered = launch("opening");
      const run = registered[task]()(data);
      let settled = false;
      void run.then(() => (settled = true));
      // A slow healthy open (about 3 s on a phone, the key read alone up to 3 s) is waited for.
      // MUTATION: a 3 s bound — the task bails on a healthy store and the wake turns generic.
      await jest.advanceTimersByTimeAsync(14_999);
      expect(settled).toBe(false);
      expect(mockTouched).toEqual([]);
      await jest.advanceTimersByTimeAsync(1);
      await expect(run).resolves.toBeUndefined();
      expect(mockLines).toContainEqual([
        "headless.store_waited",
        { task, ms: 15_000, verdict: "opening" },
      ]);
      expect(mockTouched).toEqual([]);
      expect(mockLines).toContainEqual(["headless.store_unusable", { task, verdict: "opening" }]);
    },
  );

  it("each guarded task asks first, before anything of its own", () => {
    const tasks = read("src/headless/registerHeadlessTasks.ts");
    for (const name of [
      "PREKEYS_LOW_TASK",
      "ARCHIVE_WANTS_TASK",
      "MAILBOX_DEPOSIT_TASK",
      "CALL_DECLINE_TASK",
    ]) {
      const body = tasks.slice(tasks.indexOf(`registerHeadlessTask(${name},`));
      const guard = body.indexOf(
        `const store = await storeWait(${name});\n  if (!store.usable) return;`,
      );
      expect([name, guard]).toEqual([name, expect.any(Number)]);
      expect(guard).toBeGreaterThan(-1);
      // Only the wake's own timeline mark comes before it.
      expect(body.slice(0, guard).replace(/wakeMark\("js_task_entered"\);/, "")).not.toMatch(
        /await |named|import\(/,
      );
    }
  });

  it("the decline's guard leaves the native ledger to the app's replay", () => {
    const tasks = read("src/headless/registerHeadlessTasks.ts");
    const decline = tasks.slice(tasks.indexOf("registerHeadlessTask(CALL_DECLINE_TASK,"));
    // The ledger is settled only by the decline's own run: nothing of it before the guard.
    expect(decline.slice(0, decline.indexOf("storeWait("))).not.toMatch(/settle|Ledger/);
  });

  it.each([
    ["AnchatCallDecline", { call_id: "c1" }, "call_decline", 25_000],
    ["AnchatMailboxDeposit", { user_id: "u1" }, "mailbox_pull", 45_000],
    ["AnchatPrekeysLow", { user_id: "u1", device_id: "d1" }, "prekey_look", 45_000],
    ["AnchatArchiveWants", { user_id: "u1" }, "archive_wants", 45_000],
  ])(
    "%s: the store's wait is taken from the task's budget, never added to it",
    async (task, data, runnerName, budget) => {
      const registered = launch("slow_open");
      const run = registered[task]()(data);
      await jest.advanceTimersByTimeAsync(3_100);
      await run;
      // MUTATION: the whole budget again — the wait and the work together pass the native
      //   timeout (the decline's 30 s: 15 s of wait and 25 s of work).
      expect(mockBudgets).toEqual([[runnerName, budget - 3_100]]);
    },
  );

  it("the store's bound is under every task's budget", () => {
    // Read from its source: a module loaded here would be the one the tasks' own imports find.
    const bound = /PHONE_STORE_USABLE_BOUND_MS = (\d+)_(\d+);/.exec(
      read("src/infrastructure/phoneStore/phoneStoreVerdict.ts"),
    );
    // MUTATION: a bound past the decline's budget — the wait alone outlives the native timeout.
    expect(Number(`${bound![1]}${bound![2]}`)).toBeLessThan(25_000);
  });
});

describe("an account wake (AnchatWakePosition)", () => {
  const wakeOf = (type: string) => JSON.stringify({ type, p: 42, t: "tag", v: 1 });

  describe.each(["refused", "waits", "opening"] as const)("over a store that is %s", verdict => {
    it.each(["message.pinned", "group_invitation", "space_started"])(
      "%s: handed back to the composer as it came, nothing read",
      async type => {
        const registered = launch(verdict);
        const run = registered.AnchatWakePosition()({ user_id: "u1", wake: wakeOf(type) });
        await jest.advanceTimersByTimeAsync(15_000);
        await expect(run).resolves.toBeUndefined();
        // MUTATION: returned with nothing posted — the native side tells nothing of the message.
        expect(mockPosted).toEqual([["postResolvedWake", "u1", JSON.parse(wakeOf(type))]]);
        // MUTATION: the guard dropped — the app's stack and a stored session asked for.
        expect(mockTouched).toEqual([]);
        expect(mockLines).toContainEqual([
          "headless.store_unusable",
          { task: "AnchatWakePosition", verdict },
        ]);
        expect(mockLines).toContainEqual([
          "wake.position",
          { outcome: "no_stack", type, detail: "store_unusable" },
        ]);
      },
    );

    it("message.new: handed back keyed by its position, the told position not moved", async () => {
      const registered = launch(verdict);
      const run = registered.AnchatWakePosition()({ user_id: "u1", wake: wakeOf("message.new") });
      await jest.advanceTimersByTimeAsync(15_000);
      await expect(run).resolves.toBeUndefined();
      expect(mockPosted).toEqual([["postFeedWakes", "u1", [JSON.parse(wakeOf("message.new"))]]]);
      expect(mockTouched).toEqual([]);
    });
  });

  it("an open store: the wake's item is read as before", async () => {
    const registered = launch("open");
    await registered.AnchatWakePosition()({ user_id: "u1", wake: wakeOf("group_invitation") });
    // The control: the stack and the session are what the guard keeps off a refused store.
    expect(mockTouched).toEqual(expect.arrayContaining(["app_stack", "restore_account"]));
    expect(mockLines).not.toContainEqual(expect.arrayContaining(["headless.store_unusable"]));
  });
});

describe("the iPhone's silent push", () => {
  function deps(verdict: Awaited<ReturnType<IosWakeDeps["storeVerdict"]>>): IosWakeDeps {
    const touch = (name: string) => async () => {
      mockTouched.push(name);
      return "x" as never;
    };
    return {
      platform: "ios",
      storeVerdict: async () => verdict,
      settleApp: touch("settle_app"),
      dismissChat: touch("dismiss"),
      readPosition: touch("read_position"),
      recountBadge: touch("recount"),
      pullMailbox: touch("pull"),
      accountForTag: touch("account_for_tag"),
      lookAtPrekeys: touch("look"),
      answerArchiveWants: touch("wants"),
      endRing: touch("end_ring"),
      refreshPushTopics: touch("topic_pass"),
      now: () => 0,
      budgetMs: 20_000,
      deadlineMs: 25_000,
    };
  }
  const wake = {
    data: { data: { v: 1, t: "tag", type: "deposit", background: true }, aps: {} },
    error: null,
  };

  it.each(["refused", "waits", "opening"] as const)(
    "a store %s: no data, nothing read, waited for or registered",
    async verdict => {
      const report = await handleIosBackgroundWake(wake, deps(verdict));
      // MUTATION: not asked — the run waits its budget for a session that never comes.
      expect(report).toEqual({
        outcome: "store_unusable",
        type: "deposit",
        detail: verdict,
        result: BACKGROUND_RESULT.noData,
      });
      expect(mockTouched).toEqual([]);
    },
  );

  it("an open store: the wake goes on", async () => {
    await handleIosBackgroundWake(wake, deps("open"));
    expect(mockTouched).toContain("account_for_tag");
  });

  it("the real deps answer from the process's verdict, held to its bound", () => {
    const source = read("src/headless/iosBackgroundWakeDeps.ts");
    const verdict = source.slice(source.indexOf("storeVerdict: async () => {"));
    expect(verdict).toMatch(
      /^storeVerdict: async \(\) => \{\s*const startedAt = Date\.now\(\);\s*const usable = await phoneStoreUsable\(\);/,
    );
    expect(verdict).toMatch(
      /"headless\.store_waited"[\s\S]{0,200}return usable \? "open" : verdict;/,
    );
  });
});
