/**
 * The App Lock is the LAST thing an erase removes (clearAppLockState.ts).
 *
 * The teardown (accountTeardown `clearLockWithAccount`, once, inside every erase
 * that takes the seed) calls `clearAllAppLockState` at commit, with the account
 * still on the device, and again after the erase returned. The first only RECORDS
 * the clear in the pending list and leaves the lock as the owner set it, so a
 * process killed part-way reopens the account locked; the second, and the sweep
 * `finishPendingLockClears` that runs before every lock resolve, clear for real
 * once the account is gone.
 *
 * The real teardown, end to end, is in removed-device-erase.test.ts; this file
 * holds the rule itself: what counts as "gone", what a damaged list does, what one
 * failing entry does, what an import does, and that none of it speaks in a
 * release build.
 */
import { randomBytes as nodeRandomBytes } from "crypto";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

const ROOT = "r1";
const USER = "u1";

interface SecureStub {
  __store: Map<string, string>;
  __failDeletes: (message: string | null, onlyKeysWith?: string | null) => void;
}
/** The PIN keys the native module holds (tests/stubs/anchat-device-key.js). */
interface PinKeyStub {
  __pinKeys: Map<string, unknown>;
  __failPinDeletes: (message: string | null) => void;
}

interface World {
  /** The accounts the device registry lists; null = the registry was never written. */
  registry: string[] | null;
  registryFails: boolean;
  signOut: () => void;
}

function setup() {
  const world: World = { registry: [ROOT], registryFails: false, signOut: () => undefined };
  const sink = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  jest.doMock("@/infrastructure/logger/Logger", () => ({ logger: sink }));
  jest.doMock("@/infrastructure/logger", () => ({ logger: sink }));
  jest.doMock("@/data/crypto/mnemonic/SeedStorage", () => ({
    SeedStorage: {
      readDeviceAccountsIfWritten: async () => {
        if (world.registryFails) throw new Error("registry unreadable");
        return world.registry === null ? null : world.registry.map(rootId => ({ rootId }));
      },
    },
  }));

  let lockState!: typeof import("@/features/auth/appLock/clearAppLockState");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let origin!: typeof import("@/features/auth/appLock/authOrigin");
  let secure!: SecureStub;
  let pinKeys!: PinKeyStub;
  jest.isolateModules(() => {
    pinKeys = require("anchat-device-key");
    lockState = require("@/features/auth/appLock/clearAppLockState");
    settings = require("@/features/auth/appLock/appLockSettings");
    pin = require("@/features/auth/appLock/pinLock");
    origin = require("@/features/auth/appLock/authOrigin");
    secure = require("expo-secure-store");
    const { authStore } = require("@/state/stores/authStore");
    authStore.setState({
      status: "authenticated",
      userId: USER,
      rootId: ROOT,
      walletAddress: null,
      chainType: null,
    });
    world.signOut = () =>
      authStore.setState({
        status: "unauthenticated",
        userId: null,
        rootId: null,
        walletAddress: null,
        chainType: null,
      });
  });
  return { world, sink, lockState, settings, pin, origin, secure, pinKeys };
}

type Fixture = ReturnType<typeof setup>;

const realDev = (global as { __DEV__?: boolean }).__DEV__;
afterEach(() => {
  (global as { __DEV__?: boolean }).__DEV__ = realDev;
  jest.resetModules();
});

/** An account with a PIN lock, a duress PIN and its origin recorded. */
async function lockedAccount(t: Fixture, rootId = ROOT) {
  await t.pin.setPin(rootId, "1234", 4);
  await t.pin.setDuressPin(rootId, "9999");
  await t.settings.setAppLockSettings(rootId, {
    ...t.settings.DEFAULT_APP_LOCK_SETTINGS,
    method: "pin",
  });
  await t.origin.setAuthOrigin(rootId, "mnemonic");
}

const lockStateKeys = (t: Fixture, rootId = ROOT) =>
  [...t.secure.__store.keys()].filter(
    k => k.endsWith(`.${rootId}`) && /^applock\.(settings|pin|duress|origin)\./.test(k),
  );

const PENDING = "applock.pending_clear";

describe("an erase interrupted anywhere never reopens the account unlocked", () => {
  it("the commit's clear, with the account signed in, records the debt and leaves the lock", async () => {
    const t = setup();
    await lockedAccount(t);

    await t.lockState.clearAllAppLockState(ROOT);

    expect(lockStateKeys(t).length).toBe(4);
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify([ROOT]));
  });

  it("killed there, the next resolve (sweep, then the settings read) still finds the PIN lock", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    // The process is killed; the account is still registered and its session persisted.

    await t.lockState.finishPendingLockClears();

    expect((await t.settings.getActiveAppLockSettings()).method).toBe("pin");
    expect(await t.pin.getPinLength(ROOT)).toBe(4);
  });

  it("signed out but still registered (the session cleared, the registry not yet): still locked", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    t.world.signOut();

    await t.lockState.finishPendingLockClears();

    expect(lockStateKeys(t).length).toBe(4);
  });

  it("a completed erase: the second clear, with the account gone, removes everything and the debt", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT); // at commit
    t.world.signOut();
    t.world.registry = [];

    await t.lockState.clearAllAppLockState(ROOT); // after the erase

    expect(lockStateKeys(t)).toEqual([]);
    expect(t.secure.__store.has(PENDING)).toBe(false);
  });

  it("the PIN's hardware keys go with the lock, never before it, and a key that will not go keeps the clear pending", async () => {
    const t = setup();
    await lockedAccount(t);
    const heldKeys = () =>
      [...t.pinKeys.__pinKeys.keys()].filter(a => a.split(".")[2] === ROOT).length;
    expect(heldKeys()).toBe(2); // the PIN's and the duress PIN's
    await t.lockState.clearAllAppLockState(ROOT); // at commit: the account is still here
    expect(heldKeys()).toBe(2);
    t.world.signOut();
    t.world.registry = [];

    // A Keychain that refuses the key's delete: the clear stays owed, the lock with it.
    t.pinKeys.__failPinDeletes("errSecInteractionNotAllowed");
    await t.lockState.finishPendingLockClears();
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify([ROOT]));
    expect(heldKeys()).toBeGreaterThan(0);

    t.pinKeys.__failPinDeletes(null);
    await t.lockState.finishPendingLockClears();
    expect(heldKeys()).toBe(0);
    expect(lockStateKeys(t)).toEqual([]);
    expect(t.secure.__store.has(PENDING)).toBe(false);
  });

  it("another account's pending clear does not touch this account's lock", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.settings.setAppLockSettings("r2", {
      ...t.settings.DEFAULT_APP_LOCK_SETTINGS,
      method: "biometric",
    });
    t.world.registry = [ROOT, "r2"];
    await t.lockState.clearAllAppLockState("r2");
    t.world.registry = [ROOT];

    await t.lockState.finishPendingLockClears();

    expect((await t.settings.getAppLockSettings("r2")).method).toBe("off");
    expect((await t.settings.getAppLockSettings(ROOT)).method).toBe("pin");
  });

  it("marking the same account twice records it once", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    await t.lockState.clearAllAppLockState(ROOT);
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify([ROOT]));
  });

  it("the clear a teardown made with no caller left to repeat it is finished when its session is cleared", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    expect(lockStateKeys(t).length).toBe(4);

    // The teardown removes the registry entry, THEN clears the session.
    t.world.registry = [];
    t.world.signOut();
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));

    expect(lockStateKeys(t)).toEqual([]);
    expect(t.secure.__store.has(PENDING)).toBe(false);
  });
});

describe("an unknown registry is 'still here', never 'gone'", () => {
  it("a registry that cannot be read keeps the lock", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    t.world.signOut();
    t.world.registry = [];
    t.world.registryFails = true;

    await t.lockState.finishPendingLockClears();
    expect(lockStateKeys(t).length).toBe(4);

    t.world.registryFails = false;
    await t.lockState.finishPendingLockClears();
    expect(lockStateKeys(t)).toEqual([]);
  });

  it("a registry that was never written (or was removed) lists nobody and says nothing: the lock is kept", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    t.world.signOut();
    t.world.registry = null;

    await t.lockState.finishPendingLockClears();
    expect(lockStateKeys(t).length).toBe(4);
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify([ROOT]));

    // Once the registry is written and does not list the account, it is gone.
    t.world.registry = [];
    await t.lockState.finishPendingLockClears();
    expect(lockStateKeys(t)).toEqual([]);
  });

  it("a registry that was written and is empty means the account is gone", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    t.world.signOut();
    t.world.registry = [];
    await t.lockState.finishPendingLockClears();
    expect(lockStateKeys(t)).toEqual([]);
  });
});

describe("one entry's failure does not take the others, or the resolve, down", () => {
  async function twoPending(t: Fixture) {
    await lockedAccount(t, "r-bad");
    await lockedAccount(t, "r-good");
    t.world.registry = ["r-bad", "r-good"];
    await t.lockState.clearAllAppLockState("r-bad");
    await t.lockState.clearAllAppLockState("r-good");
    t.world.signOut();
    t.world.registry = [];
  }

  it("the entry whose erase fails stays pending, the other is cleared, and the sweep resolves", async () => {
    const t = setup();
    await twoPending(t);
    t.secure.__failDeletes("errSecInteractionNotAllowed", ".r-bad");

    await expect(t.lockState.finishPendingLockClears()).resolves.toBeUndefined();

    expect(lockStateKeys(t, "r-good")).toEqual([]);
    expect(lockStateKeys(t, "r-bad").length).toBeGreaterThan(0);
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify(["r-bad"]));

    // The keychain serves again: the stuck entry is finished by the next resolve.
    t.secure.__failDeletes(null);
    await t.lockState.finishPendingLockClears();
    expect(lockStateKeys(t, "r-bad")).toEqual([]);
    expect(t.secure.__store.has(PENDING)).toBe(false);
  });

  it("the sweep inside the lock's resolve never throws, whatever the entries do", async () => {
    const t = setup();
    await twoPending(t);
    t.secure.__failDeletes("errSecInteractionNotAllowed");
    await expect(t.lockState.finishPendingLockClears()).resolves.toBeUndefined();
    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify(["r-bad", "r-good"]));
  });
});

describe("a pending list that is damaged is left exactly as it is, and every lock is kept", () => {
  it("the sweep erases nothing and rewrites nothing", async () => {
    const t = setup();
    await lockedAccount(t);
    t.secure.__store.set(PENDING, "{not a list");
    t.world.signOut();
    t.world.registry = [];

    await t.lockState.finishPendingLockClears();

    expect(lockStateKeys(t).length).toBe(4);
    expect(t.secure.__store.get(PENDING)).toBe("{not a list");
  });

  it("a clear owed while the account is present cannot be recorded, and does not overwrite the damaged list", async () => {
    const t = setup();
    await lockedAccount(t);
    t.secure.__store.set(PENDING, '["r-other", 5]');

    await t.lockState.clearAllAppLockState(ROOT);

    expect(lockStateKeys(t).length).toBe(4);
    expect(t.secure.__store.get(PENDING)).toBe('["r-other", 5]');
  });

  it("an account that IS gone is still cleared, and the damaged list is still not touched", async () => {
    const t = setup();
    await lockedAccount(t);
    t.secure.__store.set(PENDING, "{not a list");
    t.world.signOut();
    t.world.registry = [];

    await t.lockState.clearAllAppLockState(ROOT);

    expect(lockStateKeys(t)).toEqual([]);
    expect(t.secure.__store.get(PENDING)).toBe("{not a list");
  });
});

describe("an import settles a pending clear for its rootId first", () => {
  // The erased account is "r2", not the signed-in one, so no session change starts
  // the watcher: it is the import's settle, and only it, that has to do the work.
  async function erasedAccountOwingItsClear(t: Fixture) {
    await lockedAccount(t, "r2");
    t.world.registry = [ROOT, "r2"];
    await t.lockState.clearAllAppLockState("r2");
    t.world.registry = [ROOT];
  }

  it("the account was erased: the stale lock is removed now, so the re-import does not inherit the old PIN", async () => {
    const t = setup();
    await erasedAccountOwingItsClear(t);
    expect(lockStateKeys(t, "r2").length).toBe(4);

    await t.lockState.settleLockClearBeforeImport("r2");

    expect(lockStateKeys(t, "r2")).toEqual([]);
    expect(t.secure.__store.has(PENDING)).toBe(false);
  });

  it("what the import writes next survives a later sweep", async () => {
    const t = setup();
    await erasedAccountOwingItsClear(t);

    await t.lockState.settleLockClearBeforeImport("r2");
    await t.origin.setAuthOrigin("r2", "mnemonic");
    await t.lockState.finishPendingLockClears();

    expect(await t.origin.getAuthOrigin("r2")).toBe("mnemonic");
  });

  it("the account is still here (an interrupted erase, then the same account again): the lock stays, only the debt goes", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.clearAllAppLockState(ROOT);
    t.world.signOut(); // still registered

    await t.lockState.settleLockClearBeforeImport(ROOT);

    expect(lockStateKeys(t).length).toBe(4);
    expect(t.secure.__store.has(PENDING)).toBe(false);
  });

  it("nothing pending for the rootId: nothing is touched", async () => {
    const t = setup();
    await lockedAccount(t);
    await t.lockState.settleLockClearBeforeImport(ROOT);
    expect(lockStateKeys(t).length).toBe(4);
  });

  it("another account's pending clear is left alone", async () => {
    const t = setup();
    await lockedAccount(t);
    t.world.registry = [ROOT, "r2"];
    await t.lockState.clearAllAppLockState("r2");

    await t.lockState.settleLockClearBeforeImport(ROOT);

    expect(t.secure.__store.get(PENDING)).toBe(JSON.stringify(["r2"]));
  });
});

describe("the wipe path writes nothing outside a development build", () => {
  async function everyPath(t: Fixture) {
    // deferred, then finished
    await t.lockState.clearAllAppLockState(ROOT);
    t.world.registry = [ROOT, "r-bad"];
    await t.lockState.clearAllAppLockState("r-bad");
    t.world.registry = [];
    t.world.signOut();
    // presence unknown, an entry that fails, a damaged list, an import's settle
    t.world.registryFails = true;
    await t.lockState.finishPendingLockClears();
    t.world.registryFails = false;
    t.secure.__failDeletes("errSecInteractionNotAllowed", ".r-bad");
    await t.lockState.finishPendingLockClears();
    t.secure.__failDeletes(null);
    t.secure.__store.set(PENDING, "{not a list");
    await t.lockState.clearAllAppLockState("r-nobody");
    await t.lockState.finishPendingLockClears();
    t.secure.__store.delete(PENDING);
    await t.lockState.settleLockClearBeforeImport(ROOT);
  }

  it("in a release build (no __DEV__) none of it reaches a logger", async () => {
    const t = setup();
    // The setup's own lines (a PIN being set) are not the wipe path.
    await lockedAccount(t);
    await lockedAccount(t, "r-bad");
    t.sink.info.mockClear();
    (global as { __DEV__?: boolean }).__DEV__ = false;

    await everyPath(t);

    expect(t.sink.debug).not.toHaveBeenCalled();
    expect(t.sink.info).not.toHaveBeenCalled();
    expect(t.sink.warn).not.toHaveBeenCalled();
    expect(t.sink.error).not.toHaveBeenCalled();
  });

  it("the same paths do reach the logger in a development build (the check above is not vacuous)", async () => {
    const t = setup();
    await lockedAccount(t);
    await lockedAccount(t, "r-bad");
    t.sink.info.mockClear();
    (global as { __DEV__?: boolean }).__DEV__ = true;

    await everyPath(t);

    const lines = [
      ...t.sink.info.mock.calls,
      ...t.sink.warn.mock.calls,
      ...t.sink.error.mock.calls,
    ].map(c => String(c[0]));
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some(l => l.startsWith("appLock."))).toBe(true);
  });
});
