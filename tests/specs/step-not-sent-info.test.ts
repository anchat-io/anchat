/**
 * Offline is not an error. A call this device never sent
 * (`RequestNeverSentError`, `CircuitOpenError`) is a STATE: every background
 * step that meets one says `step.not_sent` at INFO with the class's own `why`,
 * never a WARN or an ERROR. A request that went out and lost its answer
 * (`NOT_CONNECTED` with `answerLost`) is a failure to retry and stays a WARN.
 *
 * Each case runs one site named by the ticket with the failing call and reads
 * which level the log got. The failing dependency is a stand-in that rejects;
 * what is under test is how the site says it.
 */
import { logger } from "@/infrastructure/logger";
import { RequestNeverSentError, RpcError } from "@/infrastructure/sync/types";
import { OneTimePrekeyKeeper } from "@/infrastructure/sync/OneTimePrekeyKeeper";
import { SignedPrekeyKeeper } from "@/infrastructure/sync/SignedPrekeyKeeper";
import { SenderTrustRefresher } from "@/infrastructure/sync/SenderTrustRefresher";
import { ProfileKeyring } from "@/infrastructure/profile/ProfileKeyring";
import { ProfileSync } from "@/infrastructure/profile/ProfileSync";
import { ProfileDistribution } from "@/infrastructure/profile/ProfileDistribution";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const offline = () =>
  new RequestNeverSentError("not sent — no connection after 20000ms", true, "offline");
const answerLost = () =>
  new RpcError({
    code: "NOT_CONNECTED",
    message: "the socket closed",
    retryable: true,
    details: { answerLost: true },
  });

async function settle(rounds = 40): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>(r => setImmediate(r));
}

let info: jest.SpyInstance;
let warn: jest.SpyInstance;
let error: jest.SpyInstance;
beforeEach(() => {
  info = jest.spyOn(logger, "info").mockImplementation(() => undefined);
  warn = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
  error = jest.spyOn(logger, "error").mockImplementation(() => undefined);
  jest.spyOn(logger, "debug").mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

/** The `step` of every `step.not_sent` line. */
const notSent = () => info.mock.calls.filter(c => c[0] === "step.not_sent").map(c => c[1]);
function expectSaidAsState(step: string, why = "offline"): void {
  expect(notSent()).toContainEqual(expect.objectContaining({ step, why }));
  expect(warn.mock.calls.filter(c => c[0] === step)).toEqual([]);
  expect(error.mock.calls.filter(c => c[0] === step)).toEqual([]);
}

/**
 * A stand-in whose every call that is not given rejects with `err`, however
 * deep the path (`deps.keys.getOwnFresh(...)`). Never a thenable: awaiting the
 * stand-in itself must not call it.
 */
function rejecting<T extends object>(err: () => unknown, given: Record<string, unknown> = {}): T {
  const fail = (): unknown =>
    new Proxy(() => undefined, {
      apply: () => Promise.reject(err()),
      get: (_t, prop) => (prop === "then" ? undefined : fail()),
    });
  return new Proxy(given, {
    get: (target, prop: string) => (prop in target ? target[prop] : fail()),
  }) as unknown as T;
}
/** `run` as the stack's jobs do it: the work, then its onFailure. */
const run = (_label: string, work: () => Promise<unknown>, onFailure: (e: unknown) => void) => {
  void work().catch(onFailure);
};

describe("prekey keepers", () => {
  it("opk.keeper_failed, from a kick and from a wake", async () => {
    const keeper = new OneTimePrekeyKeeper({
      acts: () => true,
      identity: async () => {
        throw offline();
      },
      replenish: async () => ({ server: "counted", pools: [] }),
      run,
      isRunning: () => true,
    } as never);
    keeper.kick("connect");
    await settle();
    expect(notSent()).toContainEqual(
      expect.objectContaining({ step: "opk.keeper_failed", why: "offline" }),
    );
    expect(warn.mock.calls.filter(c => c[0] === "opk.keeper_failed")).toEqual([]);
  });

  it("opk.keeper_failed, from a wake", async () => {
    const keeper = new OneTimePrekeyKeeper({
      acts: () => true,
      identity: async () => {
        throw offline();
      },
      replenish: async () => ({ server: "counted", pools: [] }),
      run,
      isRunning: () => true,
    } as never);
    keeper.wake("d1");
    await settle();
    expectSaidAsState("opk.keeper_failed");
  });

  it("spk.forced_failed and spk.purge_failed", async () => {
    const keeper = new SignedPrekeyKeeper({
      identity: async () => {
        throw offline();
      },
      isRunning: () => true,
      schedule: () => undefined,
    } as never);
    await keeper.requestForced("spk-1", "gone");
    keeper.kickPurge();
    await settle();
    expectSaidAsState("spk.forced_failed");
    expectSaidAsState("spk.purge_failed");
  });
});

describe("sender trust (SenderTrustRefresher)", () => {
  // A failed refresh arms its 30 s cooldown timer: faked, so none outlives the spec.
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("senderTrust.refresh_failed", async () => {
    const refresher = new SenderTrustRefresher({
      refresh: async () => {
        throw offline();
      },
      reopen: async () => undefined,
    });
    refresher.unknown("peer", "ios-new", "not in roster");
    await refresher.drain();
    expectSaidAsState("senderTrust.refresh_failed");
  });

  it("senderTrust.follow_up_failed", async () => {
    const refresher = new SenderTrustRefresher({
      refresh: async () => ({ readRoster: true }),
      reopen: async () => {
        throw offline();
      },
    });
    refresher.unknown("peer", "ios-new", "not in roster");
    await refresher.drain();
    expectSaidAsState("senderTrust.follow_up_failed");
  });
});

describe("profile (ProfileKeyring, ProfileSync, ProfileDistribution)", () => {
  const given = {
    selfUserId: () => "u1",
    acts: () => true,
    isRunning: () => true,
    run,
    now: () => 0,
  };

  it("profile.keyring_pull_failed", async () => {
    new ProfileKeyring(rejecting(offline, given)).request("boot");
    await settle();
    expectSaidAsState("profile.keyring_pull_failed");
  });

  it("profile.request_conversation_failed", async () => {
    new ProfileSync(rejecting(offline, given)).requestConversation("c1");
    await settle();
    expectSaidAsState("profile.request_conversation_failed");
  });

  it("profile.sync_failed", async () => {
    new ProfileSync(rejecting(offline, given)).start();
    await settle();
    expectSaidAsState("profile.sync_failed");
  });

  it("profile.distribution_failed", async () => {
    new ProfileDistribution(rejecting(offline, given)).onConversationOpened("c1");
    await settle();
    expectSaidAsState("profile.distribution_failed");
  });
});

describe("the settings alert (JoinRequestAlert)", () => {
  // A component: the site is a callback of its effect, so it is held by name.
  it("says its reconcile failure through logStepFailure", () => {
    const source = readFileSync(
      resolve(__dirname, "../../src/features/settings/components/JoinRequestAlert.tsx"),
      "utf8",
    );
    expect(source).toContain('logStepFailure("joinRequestAlert.reconcile_failed", err)');
    expect(source).not.toMatch(/logger\.(warn|error)\("joinRequestAlert\.reconcile_failed"/);
  });
});
