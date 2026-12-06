/**
 * The duress / N-wrong-PINs Vanish with no connection:
 * kept and run later, the app lock left exactly as it was — never
 * turned into a local wipe, never leaving the phone unlocked — and, with no
 * connection at all, kept at once with no blank cover.
 */
type Outcome = "sent" | "not-sent" | "refused" | "unconfirmed";

function setup(
  outcome: Outcome,
  connected = true,
  signedIn = true,
  pending: { rootId: string; userId: string } | null = null,
) {
  const calls = {
    armed: [] as string[],
    disarmed: [] as string[],
    lockCleared: 0,
    vanishCalls: 0,
    forgets: 0,
  };

  // The auth store as the destruct module sees it (loaded inside the isolated
  // registry below), so the mocked erase can clear the session the way the real
  // one does: the lock state goes only once the account is gone.
  const holder: { authStore?: { setState: (s: object) => void } } = {};
  const signOut = () =>
    holder.authStore?.setState({
      status: "unauthenticated",
      userId: null,
      rootId: null,
      walletAddress: null,
      chainType: null,
    });

  class VanishNotSentError extends Error {}
  class VanishRefusedError extends Error {}
  jest.doMock("expo-router", () => ({ router: { replace: () => undefined } }));
  jest.doMock("@/infrastructure/auth/SessionRecoveryController", () => ({
    sessionRecoveryController: { lockWallet: () => true },
  }));
  jest.doMock("@/infrastructure/CompositionRoot", () => ({
    tryGetLocalFirstInfra: () => ({
      rpc: { getConnectionState: () => (connected ? "connected" : "reconnecting") },
    }),
  }));
  jest.doMock("@/features/auth/appLock/pinLock", () => ({
    clearPin: async () => void calls.lockCleared++,
  }));
  jest.doMock("@/features/auth/appLock/appLockSettings", () => ({
    clearAppLockSettings: async () => undefined,
  }));
  jest.doMock("@/features/auth/appLock/authOrigin", () => ({
    clearAuthOrigin: async () => undefined,
  }));
  jest.doMock("@/shared/pendingVanish", () => ({
    armPendingVanish: async (v: { rootId: string }) => void calls.armed.push(v.rootId),
    disarmPendingVanish: async (rootId: string) => void calls.disarmed.push(rootId),
    readPendingVanish: async () => (pending ? { ...pending, armedAt: 1 } : null),
  }));
  jest.doMock("@/features/settings/services/accountTeardown", () => ({
    VanishNotSentError,
    VanishRefusedError,
    logoutAndForget: async () => void calls.forgets++,
    eraseVanishedAccountHere: async () => undefined,
    vanishAccountEverywhere: async (opts: { beforeErase?: () => Promise<void> }) => {
      calls.vanishCalls++;
      if (outcome === "not-sent") throw new VanishNotSentError("timeout");
      if (outcome === "refused") throw new VanishRefusedError("not a member");
      if (outcome === "unconfirmed") throw new Error("Vanish didn't confirm");
      await opts.beforeErase?.();
      signOut();
    },
  }));

  let destruct!: typeof import("@/features/auth/appLock/appLockDestruct");
  let visibility!: typeof import("@/features/auth/appLock/appLockVisibility");
  jest.isolateModules(() => {
    destruct = require("@/features/auth/appLock/appLockDestruct");
    visibility = require("@/features/auth/appLock/appLockVisibility");
    const { authStore } = require("@/state/stores/authStore");
    holder.authStore = authStore;
    if (signedIn) {
      authStore.setState({
        status: "authenticated",
        userId: "u1",
        rootId: "r1",
        walletAddress: null,
        chainType: null,
      });
    }
  });
  return { calls, destruct, visibility };
}

afterEach(() => jest.resetModules());

it("keeps a vanish at once, with no attempt, and holds the blank until it can run", async () => {
  // A duress Vanish with no
  // connection goes blank and stays blank, like one with a connection — never
  // a PIN pad again — and runs by itself once the phone is online.
  const t = setup("sent", false);
  expect(await t.destruct.runDestruct("vanish", "r1", "u1")).toBe("pending");
  expect(t.calls.vanishCalls).toBe(0);
  expect(t.calls.armed).toEqual(["r1"]);
  expect(t.calls.lockCleared).toBe(0);
  expect(t.visibility.isDuressHeld()).toBe(true);
});

it("holds no blank for a vanish this device can never send", async () => {
  const t = setup("refused");
  expect(await t.destruct.runDestruct("vanish", "r1", "u1")).toBe("refused");
  expect(t.visibility.isDuressHeld()).toBe(false);
});

it("keeps a vanish that could not be sent, and leaves the app lock untouched", async () => {
  const t = setup("not-sent");
  expect(await t.destruct.runDestruct("vanish", "r1", "u1")).toBe("pending");
  expect(t.calls.armed).toEqual(["r1"]);
  expect(t.calls.lockCleared).toBe(0);
});

it("never keeps a vanish this device can never send — not retried forever", async () => {
  const t = setup("refused");
  expect(await t.destruct.runDestruct("vanish", "r1", "u1")).toBe("refused");
  expect(t.calls.armed).toEqual([]);
  expect(t.calls.disarmed).toEqual(["r1"]);
});

it("forgets the intent once the vanish is sent and erased — the lock is the teardown's to clear", async () => {
  const t = setup("sent");
  expect(await t.destruct.runDestruct("vanish", "r1", "u1")).toBe("done");
  expect(t.calls.armed).toEqual([]);
  expect(t.calls.disarmed).toEqual(["r1"]);
  // The clear of the lock goes with the account inside the teardown
  // (accountTeardown, here mocked), so this caller does none of its own.
  expect(t.calls.lockCleared).toBe(0);
});

it("keeps the intent of a vanish sent but not known to have landed — a dead row is not the end", async () => {
  // A roster published after signing fails the row for good
  // (`roster_version_not_head`); the next try signs again.
  const t = setup("unconfirmed");
  await expect(t.destruct.runDestruct("vanish", "r1", "u1")).rejects.toThrow(/didn't confirm/);
  expect(t.calls.armed).toEqual(["r1"]);
  expect(t.calls.disarmed).toEqual([]);
  expect(t.calls.lockCleared).toBe(0);
});

it("writes no intent for an account whose erase already ran and cleared the session", async () => {
  // The erase failed after removing the account's storage: the purge ledger
  // finishes it, and a pending vanish written now would be a record of a
  // destruction for an account that no longer exists.
  const t = setup("unconfirmed", true, false);
  await expect(t.destruct.runDestruct("vanish", "r1", "u1")).rejects.toThrow(/didn't confirm/);
  expect(t.calls.armed).toEqual([]);
});

describe("a Forget while a vanish of the account is still on its way", () => {
  // A wrong PIN past the threshold, or "Forgot PIN", after an offline duress
  // vanish: a Forget would erase the device and the pending vanish with it,
  // and the account would survive on the server.
  it("runs the vanish instead, and holds the blank while it cannot finish", async () => {
    const t = setup("sent", false, true, { rootId: "r1", userId: "u1" });
    await t.destruct.forgetDeviceAccount("r1", "u1");
    expect(t.calls.forgets).toBe(0);
    expect(t.calls.armed).toEqual(["r1"]);
    expect(t.visibility.isDuressHeld()).toBe(true);
  });

  it("lets the Forget go ahead when the vanish can never be sent", async () => {
    const t = setup("refused", true, true, { rootId: "r1", userId: "u1" });
    await t.destruct.forgetDeviceAccount("r1", "u1");
    expect(t.calls.forgets).toBe(1);
  });

  it("is an ordinary Forget with no vanish pending, or one for another account", async () => {
    const none = setup("sent");
    await none.destruct.forgetDeviceAccount("r1", "u1");
    expect(none.calls.forgets).toBe(1);

    const other = setup("sent", false, true, { rootId: "r9", userId: "u9" });
    await other.destruct.forgetDeviceAccount("r1", "u1");
    expect(other.calls.forgets).toBe(1);
  });
});
