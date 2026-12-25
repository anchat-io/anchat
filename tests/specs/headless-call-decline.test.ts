/**
 * A Decline pressed on Android's incoming-call notification, sent from its own headless task
 * (`runHeadlessCallDecline`).
 *
 *  - the ledger's entry is the run's input: none (settled already) builds nothing;
 *  - beside the app's live stack: its socket is proven BEFORE the decline, the decline is the
 *    app's own, and the run waits for it to reach the caller within its budget;
 *  - with no app: only the stored account, and only the ring's own; built as a push wake; the
 *    rings an earlier pull kept are answered before the mailbox is read; the run lets go the
 *    moment the app asks for its stack; the outbox is drained after the start;
 *  - every way out is one named outcome, bounded by the budget.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({ tryGetLocalFirstInfra: () => null }));
const mockSettled: string[] = [];
jest.mock("anchat-ntfy", () => ({
  listNtfyCallDeclines: async () => [],
  settleNtfyCallDecline: async (callId: string) => void mockSettled.push(callId),
}));

import {
  runHeadlessCallDecline,
  HEADLESS_DECLINE_BUDGET_MS,
  type HeadlessDeclineDeps,
  type HeadlessDeclineInfra,
  type HeadlessDeclineApp,
  type HeadlessDeclineLiveStack,
} from "@/calling/delivery/runHeadlessCallDecline";
import { logger } from "@/infrastructure/logger";
import { Platform } from "react-native";
import { deliverDirectDeclineNow, noteDirectDeclineSent } from "@/calling/managers/declineDelivery";

const ROOT = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const CALL = "c-1";
const ringPayload = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    callId: CALL,
    callerUserId: "alice",
    callerDeviceId: "alice-phone",
    ringDepositId: "5e".repeat(16),
    callKind: "p2p",
    ringState: "opened",
    recipientUserId: "me",
    ...over,
  });

function world(over: { payload?: string; app?: boolean } = {}) {
  const steps: string[] = [];
  let entryHeld = true;
  let appWanted: () => void = () => undefined;
  const live: HeadlessDeclineLiveStack = {
    proveConnected: jest.fn(async () => {
      steps.push("prove");
      return true;
    }),
  };
  const app: HeadlessDeclineApp = {
    decline: jest.fn(async () => {
      steps.push("decline");
      return {
        callId: CALL,
        account: "me",
        ring: { kind: "direct" as const },
        outcome: "queued" as const,
      };
    }),
    settleWhenDelivered: jest.fn(async () => {
      steps.push("delivered");
      return "settled" as const;
    }),
  };
  const infra: HeadlessDeclineInfra = {
    standing: async () => "member",
    whenSessionBound: async () => "bound",
    appWanted: () =>
      new Promise<void>(resolve => {
        appWanted = resolve;
      }),
    answerKeptDeclines: jest.fn(async () => {
      steps.push("kept");
      return 0;
    }),
    wakePull: jest.fn(async () => {
      steps.push("pull");
      return "pulled" as const;
    }),
    whenMailboxServing: async () => true,
    pull: jest.fn(async () => undefined),
    endWakeProfile: jest.fn(async () => void steps.push("live")),
    drainOutbox: jest.fn(async () => void steps.push("drain")),
  };
  const deps: HeadlessDeclineDeps = {
    entry: async callId =>
      entryHeld && callId === CALL
        ? { callId, payload: over.payload ?? ringPayload(), at: 1, ran: true }
        : null,
    settle: jest.fn(async () => {
      steps.push("settle");
      entryHeld = false;
    }),
    appOwnsInfra: () => over.app ?? false,
    app,
    liveStack: jest.fn((): HeadlessDeclineLiveStack | { absent: string } => live),
    restoreAccount: jest.fn(async () => ({ kind: "account" as const, userId: "me" })),
    withInfra: jest.fn(async (_userId, work) => ({ ran: true as const, value: await work(infra) })),
    now: Date.now,
    budgetMs: HEADLESS_DECLINE_BUDGET_MS,
  };
  return {
    deps,
    live,
    app,
    infra,
    steps,
    answer: () => {
      entryHeld = false;
    },
    appAsks: () => appWanted(),
  };
}

describe("the headless decline", () => {
  it("builds nothing for a decline the ledger no longer holds", async () => {
    const w = world();
    const r = await runHeadlessCallDecline({ callId: "settled-call" }, w.deps);
    // MUTATION: run without the entry — a decline the app already answered is sent again.
    expect(r.outcome).toBe("settled_before");
    expect(w.deps.withInfra).not.toHaveBeenCalled();
    expect(w.deps.liveStack).not.toHaveBeenCalled();
  });

  it("settles an entry whose payload names no ring", async () => {
    const w = world({ payload: "{" });
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("unreadable");
    expect(w.deps.settle).toHaveBeenCalledWith(CALL);
  });

  it("says one named outcome, once", async () => {
    const w = world();
    (logger.info as jest.Mock).mockClear();
    await runHeadlessCallDecline({ callId: CALL }, w.deps);
    const said = (logger.info as jest.Mock).mock.calls.filter(([e]) => e === "call.decline_task");
    expect(said).toHaveLength(1);
    expect(said[0][1]).toMatchObject({ outcome: "ring_not_found", callId: CALL });
  });
});

describe("with the app in the process", () => {
  it("starts the socket proof, declines AT ONCE, then waits for the decline to reach the caller", async () => {
    const w = world({ app: true });
    const r = await runHeadlessCallDecline({ callId: CALL }, w.deps);
    // MUTATION: declined only once the socket is proven — a call seated and ringing rings on
    //   for the proof. MUTATION: not waited for — the timers stop with the task.
    expect(w.steps).toEqual(["prove", "decline", "delivered"]);
    expect(r).toEqual({ outcome: "declined_live", detail: "queued" });
    const [ledgerId, , budget] = (w.app.settleWhenDelivered as jest.Mock).mock.calls[0];
    expect(ledgerId).toBe(CALL);
    // Bounded: never past the run's budget.
    expect(budget).toBeLessThanOrEqual(HEADLESS_DECLINE_BUDGET_MS);
    expect(w.deps.withInfra).not.toHaveBeenCalled();
  });

  it("an unproven socket still declines at once; the entry stays when it was not delivered", async () => {
    const w = world({ app: true });
    (w.live.proveConnected as jest.Mock).mockResolvedValueOnce(false);
    (w.app.settleWhenDelivered as jest.Mock).mockResolvedValueOnce("kept");
    expect(await runHeadlessCallDecline({ callId: CALL }, w.deps)).toEqual({
      outcome: "live_unreachable",
      detail: "queued",
    });
    // MUTATION: nothing declined without the proof — the seated call rings on, never declined.
    expect(w.app.decline).toHaveBeenCalledTimes(1);
    expect(w.deps.settle).not.toHaveBeenCalled();
  });

  it("declines at once with the app's stack being built or another account's", async () => {
    for (const absent of ["being-built", "not-live", "other-account"]) {
      const w = world({ app: true });
      (w.deps.liveStack as jest.Mock).mockReturnValueOnce({ absent });
      (w.app.settleWhenDelivered as jest.Mock).mockResolvedValueOnce("kept");
      const r = await runHeadlessCallDecline({ callId: CALL }, w.deps);
      // MUTATION: returned before the decline — with the app's process alive, a call seated
      //   RINGING stays RINGING and nothing takes it later.
      expect(w.app.decline).toHaveBeenCalledTimes(1);
      expect(w.live.proveConnected).not.toHaveBeenCalled();
      expect(r.outcome).toBe(absent === "other-account" ? "live_not_serving" : "app_running");
    }
  });

  it("asks for the stack of the ring's own account; a final outcome settles even without a stack", async () => {
    const w = world({ app: true });
    (w.app.settleWhenDelivered as jest.Mock).mockResolvedValueOnce("kept");
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("kept_live");
    expect(w.deps.liveStack).toHaveBeenCalledWith("me");
    (w.deps.liveStack as jest.Mock).mockReturnValueOnce({ absent: "being-built" });
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("declined_live");
  });
});

describe("with no app in the process", () => {
  it("restores the stored account and refuses another than the ring's", async () => {
    const w = world();
    (w.deps.restoreAccount as jest.Mock).mockResolvedValueOnce({
      kind: "account",
      userId: "someone-else",
    });
    // MUTATION: any stored account — a decline made under one account is sent as another.
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("other_account");
    expect(w.deps.withInfra).not.toHaveBeenCalled();
    (w.deps.restoreAccount as jest.Mock).mockResolvedValueOnce({ kind: "none", why: "signed-out" });
    expect(await runHeadlessCallDecline({ callId: CALL }, w.deps)).toEqual({
      outcome: "no_stored_session",
      detail: "signed-out",
    });
  });

  it("answers the rings an earlier pull kept FIRST, and reads no mailbox once answered", async () => {
    const w = world();
    (w.infra.answerKeptDeclines as jest.Mock).mockImplementationOnce(async () => {
      w.steps.push("kept");
      w.answer();
      return 1;
    });
    const r = await runHeadlessCallDecline({ callId: CALL }, w.deps);
    // MUTATION: the kept rings not read — a ring a deposit wake kept rings again at the next open.
    expect(r.outcome).toBe("ring_settled");
    expect(w.steps).toEqual(["kept", "live", "drain"]);
  });

  it("pulls when no kept ring was it; the start and the outbox after, before the stack goes", async () => {
    const w = world();
    (w.infra.wakePull as jest.Mock).mockImplementationOnce(async () => {
      w.steps.push("pull");
      w.answer();
      return "pulled";
    });
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("ring_settled");
    // MUTATION: never drained — the account's word to its other devices waits for the next open.
    expect(w.steps).toEqual(["kept", "pull", "live", "drain"]);
  });

  it("names a ring the mailbox did not hold; the entry stays", async () => {
    const w = world();
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("ring_not_found");
    expect(w.deps.settle).not.toHaveBeenCalled();
  });

  it("lets go the moment the app asks for its stack", async () => {
    const w = world();
    w.deps.budgetMs = 200;
    (w.infra.wakePull as jest.Mock).mockImplementationOnce(() => {
      w.appAsks();
      return new Promise(() => undefined);
    });
    // MUTATION: not raced — the app's start waits behind this run for the network.
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("yielded_to_app");
    expect(w.infra.endWakeProfile).not.toHaveBeenCalled();
  });

  it("a pull that never settles ends at the budget", async () => {
    const w = world();
    w.deps.budgetMs = 30;
    (w.infra.wakePull as jest.Mock).mockImplementationOnce(() => new Promise(() => undefined));
    // MUTATION: unbounded — the task is held to Android's kill and says nothing.
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("pull_timeout");
  });

  it("leaves a group ring, and a ring this phone did not open, to the app", async () => {
    for (const payload of [
      ringPayload({ callKind: "mesh", startedAt: "seat-1" }),
      ringPayload({ ringDepositId: undefined }),
    ]) {
      const w = world({ payload });
      expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe("left_for_app");
      expect(w.deps.withInfra).not.toHaveBeenCalled();
    }
  });

  it("runs once per call at a time", async () => {
    const w = world();
    let release: () => void = () => undefined;
    (w.infra.answerKeptDeclines as jest.Mock).mockImplementationOnce(
      () => new Promise<number>(r => (release = () => r(0))),
    );
    const first = runHeadlessCallDecline({ callId: CALL }, w.deps);
    await new Promise(r => setImmediate(r));
    expect((await runHeadlessCallDecline({ callId: CALL }, w.deps)).outcome).toBe(
      "already_running",
    );
    release();
    await first;
  });
});

describe("the real parts", () => {
  const deps = read("src/calling/delivery/headlessCallDeclineDeps.ts");

  it("builds the stack as a push wake, proves the app's socket by liveness only, and never signs in", () => {
    // MUTATION: the full start — presence, sync and the rest run for a decline.
    expect(deps).toMatch(/runWithTemporaryInfra\([\s\S]*"wake",\s*\)/);
    expect(deps).toMatch(/infra\.rpc\.proveAlive\("call_decline", maxWaitMs\)/);
    expect(deps).toMatch(/restoreAccount,/);
    // No presence from the wake or the proof (Ghost Trail): nothing here says the device is online.
    const code = deps.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/presence|online|signIn|setOnline/i);
  });

  it("registers the task the native service starts, under the same name", () => {
    const service = read(
      "modules/anchat-ntfy/android/src/main/java/expo/modules/anchatntfy/AnchatCallDeclineTaskService.kt",
    );
    const name = /const val TASK_NAME = "([^"]+)"/.exec(service)?.[1];
    expect(name).toBe("AnchatCallDecline");
    const tasks = read("src/headless/registerHeadlessTasks.ts");
    expect(tasks).toMatch(new RegExp(`CALL_DECLINE_TASK = "${name}"`));
    expect(tasks).toMatch(/registerHeadlessTask\(CALL_DECLINE_TASK/);
  });
});

describe("a 1:1 decline's delivery (declineDelivery)", () => {
  beforeAll(() => {
    (Platform as { OS: string }).OS = "android";
  });
  afterAll(() => {
    (Platform as { OS: string }).OS = "ios";
  });

  it("a reject sent before its wait began is read as sent, and the ledger is settled by it", async () => {
    mockSettled.length = 0;
    noteDirectDeclineSent("early-call");
    // MUTATION: not kept — the wait holds the task for its whole budget and says "not delivered".
    expect(await deliverDirectDeclineNow("early-call", 60_000)).toBe("sent");
    await new Promise(r => setImmediate(r));
    // MUTATION: not settled — a decline the app answered is replayed at every start.
    expect(mockSettled).toEqual(["early-call"]);
  });

  it("a wait that begins first is told when the reject goes, and one that never goes is unsent", async () => {
    const waiting = deliverDirectDeclineNow("later-call", 60_000);
    noteDirectDeclineSent("later-call");
    expect(await waiting).toBe("sent");
    expect(await deliverDirectDeclineNow("never-call", 10)).toBe("unsent");
  });
});
