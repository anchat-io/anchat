/**
 * A push topic pass that met the phone's lock runs again at the unlock, not a minute later.
 *
 * A pass reads the accounts on the phone, whose names are sealed under the history key. A read
 * refused in the moment the Keystore lags the unlock failed the pass, and it waited out the
 * backoff (`RETRY_BACKOFF_MS[0]`, a minute) with the phone already unlocked. The unlock (the
 * history key becoming readable, `onHistoryVaultUnlocked`) now runs it too, whichever comes
 * first, once; and a pass that met the lock is a wait, said at info.
 */
import { RETRY_BACKOFF_MS } from "@/infrastructure/notify/PushTopicKeeper";
import { KeychainLockedError } from "@/shared/keychain/keychainLock";
import { logger } from "@/infrastructure/logger";
import { MAILBOX_A, harness, serve } from "../helpers/pushTopicHarness";

jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const flush = () => new Promise(r => setImmediate(r));

/** A harness whose accounts read meets the lock `times` times, and whose unlock is in hand. */
function lockedHarness(times: number) {
  const h = harness();
  let refusals = times;
  h.deps.accountsOnPhone = async () => {
    if (refusals > 0) {
      refusals -= 1;
      throw new KeychainLockedError();
    }
    return ["acct-a"];
  };
  const unlock = { listeners: new Set<() => void>() };
  h.deps.onUnlock = run => {
    unlock.listeners.add(run);
    return () => unlock.listeners.delete(run);
  };
  const fireUnlock = () => {
    for (const run of [...unlock.listeners]) run();
  };
  return { h, unlock, fireUnlock };
}

beforeEach(() => {
  jest.mocked(logger.info).mockClear();
  jest.mocked(logger.warn).mockClear();
});

describe("a pass that met the lock", () => {
  it("runs again at the unlock, before the backoff, and the backoff is cancelled", async () => {
    const { h, unlock, fireUnlock } = lockedHarness(1);
    await serve(h, h.account("acct-a", MAILBOX_A));
    expect(h.steps.filter(s => s.startsWith("register"))).toEqual([]);
    expect(h.timers.map(t => t.ms)).toEqual([RETRY_BACKOFF_MS[0]]);
    expect(unlock.listeners.size).toBe(1);

    fireUnlock();
    await flush();
    // MUTATION: the unlock not listened to — the phone waits a minute, unlocked, for its topics.
    expect(h.steps.filter(s => s.startsWith("register"))).toEqual(["register:01:fcm:tok-1"]);
    expect(h.timers[0].cancelled).toBe(true);
    expect(unlock.listeners.size).toBe(0);
    expect(h.state().accounts["acct-a"].named).not.toBeNull();
  });

  it("is a wait said at info, never `push.topic_pass_failed`", async () => {
    const { h } = lockedHarness(1);
    await serve(h, h.account("acct-a", MAILBOX_A));
    // MUTATION: the lock said as a failure — a WARN on every unlock of the phone.
    expect(logger.warn).not.toHaveBeenCalledWith("push.topic_pass_failed", expect.anything());
    expect(logger.info).toHaveBeenCalledWith("push.topic_pass_waits_unlock", { reason: "serve" });
  });

  it("the backoff firing first runs it once, and the unlock after it runs nothing more", async () => {
    const { h, unlock, fireUnlock } = lockedHarness(1);
    await serve(h, h.account("acct-a", MAILBOX_A));
    h.timers[0].run();
    await flush();
    expect(unlock.listeners.size).toBe(0);
    fireUnlock();
    await flush();
    expect(h.steps.filter(s => s.startsWith("register"))).toEqual(["register:01:fcm:tok-1"]);
  });

  it("5.10 two signals for one unlock: one pass", async () => {
    const { h, fireUnlock } = lockedHarness(1);
    await serve(h, h.account("acct-a", MAILBOX_A));
    fireUnlock();
    fireUnlock();
    await flush();
    expect(h.steps.filter(s => s.startsWith("register"))).toEqual(["register:01:fcm:tok-1"]);
  });

  it("4.4 the account leaving mid-retry: its unlock listener and timer go, nothing runs", async () => {
    const { h, unlock, fireUnlock } = lockedHarness(1);
    const attached = await serve(h, h.account("acct-a", MAILBOX_A));
    attached.detach();
    // MUTATION: the listener kept — the gone account's pass runs at the next unlock.
    expect(unlock.listeners.size).toBe(0);
    expect(h.timers[0].cancelled).toBe(true);
    fireUnlock();
    await flush();
    expect(h.steps.filter(s => s.startsWith("register"))).toEqual([]);
  });

  it("a failure that is not the lock keeps its WARN", async () => {
    const h = harness({ failRegister: { times: 1 } });
    await serve(h, h.account("acct-a", MAILBOX_A));
    expect(logger.warn).toHaveBeenCalledWith("push.topic_pass_failed", {
      reason: "serve",
      error: "gateway unreachable",
    });
  });
});
