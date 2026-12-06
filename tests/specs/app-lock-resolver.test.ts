/**
 * An account's biometric App Lock was switched off at startup.
 *
 * The device (iPhone): `appLock.demoted_to_off {"from":"biometric"}` at the
 * start of a fresh bundle, Settings then showing App Lock Off, on a phone whose
 * Face ID is enrolled and had gated the same account hours earlier.
 *
 * The mechanism, proven here: at launch the provider mounts and starts the
 * availability read; the auth store hydrates a moment later, its rootId changes
 * from null to the account, and that "account switch" resolved the stored method
 * AT ONCE against the availability field, which still held its initial `false`
 * ("a read not yet made" and "no biometrics on this device" were one value). A
 * biometric lock "that cannot gate" was written down as "off".
 *
 * The rule these specs hold (lockMethodResolver.ts): a lock the owner set is never
 * removed because a check was not ready, failed, or raced, and an error never
 * unlocks. The resolver waits for the read before it decides; it has no write at
 * all; "the read threw" and "the platform said none" are different values with
 * different log events; a stored lock that cannot be READ is its own state, with
 * the app covered, never "off".
 */
import * as SecureStore from "expo-secure-store";
import { logger } from "@/infrastructure/logger";
import {
  getAppLockSettings,
  setAppLockSettings,
  updateAppLockSettings,
  DEFAULT_APP_LOCK_SETTINGS,
} from "@/features/auth/appLock/appLockSettings";
import {
  AppLockSettingsReadError,
  AppLockStoreCorruptError,
} from "@/features/auth/appLock/appLockErrors";
import {
  RECHECK_MIN_INTERVAL_MS,
  AppLockResolver,
  type AppliedLock,
  type BiometricProbe,
  type UnreadableStep,
} from "@/features/auth/appLock/lockMethodResolver";
import {
  AVAILABILITY_UNREAD,
  lockBody,
  ownerCannotAuthenticate,
  type BiometricAvailability,
  type LockUnreadable,
} from "@/features/auth/appLock/lockGate";
import type { AppLockSettings, PinLength } from "@/features/auth/appLock/types";

const secure = SecureStore as unknown as {
  __store: Map<string, string>;
  __failReads: (message: string | null) => void;
};
const store = secure.__store;

const ROOT = "root-i13";
const SETTINGS_KEY = `applock.settings.${ROOT}`;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every already-resolved promise run its continuation. */
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

const biometricSettings: AppLockSettings = {
  ...DEFAULT_APP_LOCK_SETTINGS,
  method: "biometric",
  requireUnlock: "1min",
};

interface Harness {
  resolver: AppLockResolver;
  applied: AppliedLock[];
  unreadable: UnreadableStep[];
  /** The kind of each unreadable report, in order. */
  unreadableKinds: LockUnreadable[];
  /** How many times the app was told to cover and lock for a changed account. */
  switching: { count: number };
  clock: { now: number };
  availabilities: BiometricAvailability[];
  /** The active account, as the auth store would say it. */
  setRoot: (rootId: string | null) => void;
  probe: { hasHardware: jest.Mock; isEnrolled: jest.Mock; hasDeviceCredential: jest.Mock };
  readPinLength: jest.Mock;
  writes: jest.SpyInstance;
  /** The phone's lock state as the resolver asks it: locked until `unlock()`. */
  phone: { locked: boolean; unlock(): void };
}

function harness(
  probe?: Partial<BiometricProbe>,
  readSettings?: (root: string | null) => Promise<AppLockSettings>,
): Harness {
  let root: string | null = null;
  const applied: AppliedLock[] = [];
  const unreadable: UnreadableStep[] = [];
  const unreadableKinds: LockUnreadable[] = [];
  const switching = { count: 0 };
  const clock = { now: 1_000_000 };
  const availabilities: BiometricAvailability[] = [];
  const fullProbe = {
    hasHardware: jest.fn(probe?.hasHardware ?? (async () => true)),
    isEnrolled: jest.fn(probe?.isEnrolled ?? (async () => true)),
    hasDeviceCredential: jest.fn(probe?.hasDeviceCredential ?? (async () => true)),
  };
  const readPinLength = jest.fn(async (): Promise<PinLength | null> => 6);
  const unlockWaiters: Array<() => void> = [];
  const phone = {
    locked: false,
    unlock() {
      phone.locked = false;
      for (const w of unlockWaiters.splice(0)) w();
    },
  };
  const resolver = new AppLockResolver({
    probe: fullProbe,
    getRootId: () => root,
    readSettings: () =>
      readSettings
        ? readSettings(root)
        : root
          ? getAppLockSettings(root)
          : Promise.resolve({ ...DEFAULT_APP_LOCK_SETTINGS }),
    readPinLength,
    protectedDataAvailable: async () => !phone.locked,
    whenProtectedDataAvailable: () =>
      phone.locked ? new Promise<void>(r => unlockWaiters.push(r)) : Promise.resolve(),
    onAvailability: a => availabilities.push(a),
    onApplied: a => applied.push(a),
    onSwitching: () => {
      switching.count++;
    },
    onUnreadable: (kind, step) => {
      unreadableKinds.push(kind);
      unreadable.push(step);
    },
    now: () => clock.now,
  });
  return {
    resolver,
    applied,
    unreadable,
    unreadableKinds,
    switching,
    clock,
    availabilities,
    setRoot: r => {
      root = r;
    },
    probe: fullProbe,
    readPinLength,
    writes: jest.spyOn(store, "set"),
    phone,
  };
}

function loggedEvents(level: "info" | "warn" | "error"): string[] {
  return (logger[level] as unknown as jest.Mock).mock.calls.map(c => String(c[0]));
}

beforeEach(() => {
  store.clear();
  secure.__failReads(null);
});
afterEach(() => {
  secure.__failReads(null);
});

describe("the account switch that lands before the availability read returns", () => {
  it("mount, then the auth store hydrates before the read returns: no decision, no write, then the lock applies", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const stored = store.get(SETTINGS_KEY);
    const h = harness();
    // The read is in flight and has not answered.
    const hardware = deferred<boolean>();
    h.probe.hasHardware.mockImplementation(() => hardware.promise);
    h.writes.mockClear();

    // Mount: nobody is signed in yet (the store has not hydrated).
    const mount = h.resolver.apply(true);
    // The store hydrates: rootId null -> account. This is the "account switch".
    h.setRoot(ROOT);
    const swtch = h.resolver.onRootId(ROOT);
    await flush();

    // Nothing was decided against a read that has not returned.
    expect(h.applied).toEqual([]);
    expect(h.probe.hasHardware).toHaveBeenCalledTimes(1);
    expect(loggedEvents("warn")).not.toContain("appLock.cannot_gate");
    // The account change covered the app at once, before anything was read.
    expect(h.switching.count).toBe(1);

    // The platform answers: Face ID is there and enrolled.
    hardware.resolve(true);
    await Promise.all([mount, swtch]);

    // Exactly ONE report, for the account that is active: the mount's own resolve
    // (made for "nobody signed in") was superseded and says nothing, so it cannot
    // open the app a moment before the real lock arrives.
    expect(h.applied).toHaveLength(1);
    const last = h.applied[0];
    expect(last).toMatchObject({
      method: "biometric",
      requireUnlock: "1min",
      verdict: "gates",
      held: true,
      lockNow: true,
    });
    // Nothing the resolver did touched the stored lock.
    expect(h.writes).not.toHaveBeenCalled();
    expect(store.get(SETTINGS_KEY)).toBe(stored);
    expect((await getAppLockSettings(ROOT)).method).toBe("biometric");
    expect(loggedEvents("info")).not.toContain("appLock.demoted_to_off");
  });

  it("every apply that runs before the read returns resolves against the read's answer, not against the empty field", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    const enrolled = deferred<boolean>();
    h.probe.isEnrolled.mockImplementation(() => enrolled.promise);
    h.setRoot(ROOT);

    const runs = [h.resolver.apply(true), h.resolver.apply(true), h.resolver.apply(false)];
    await flush();
    expect(h.applied).toEqual([]);
    enrolled.resolve(true);
    await Promise.all(runs);

    // Only the latest of the three reports; the lock the earlier two asked for is
    // owed by it, so the session is still locked.
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ verdict: "gates", held: true, lockNow: true });
    // One question to the platform, shared by all three callers.
    expect(h.probe.hasHardware).toHaveBeenCalledTimes(1);
    expect(h.probe.isEnrolled).toHaveBeenCalledTimes(1);
  });

  it("a read that has returned is not repeated by later applies", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    await h.resolver.apply(true);
    expect(h.probe.hasHardware).toHaveBeenCalledTimes(1);
  });

  it("an explicit availability read asks again once the first has settled", async () => {
    const h = harness();
    await h.resolver.readAvailability();
    await h.resolver.readAvailability();
    expect(h.probe.hasHardware).toHaveBeenCalledTimes(2);
  });
});

describe("the availability read throws", () => {
  it("no demotion, no write; the lock keeps standing; logged as its own event", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const stored = store.get(SETTINGS_KEY);
    const h = harness({
      hasHardware: async () => {
        throw new Error("LocalAuthentication unavailable");
      },
    });
    h.setRoot(ROOT);
    h.writes.mockClear();

    await h.resolver.apply(true);

    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({
      method: "biometric",
      verdict: "unknown",
      held: true,
      lockNow: true,
    });
    expect(h.writes).not.toHaveBeenCalled();
    expect(store.get(SETTINGS_KEY)).toBe(stored);

    // Its own events: the failed read, and a lock held WITHOUT knowing. Neither
    // is the event for "the platform said none".
    expect(loggedEvents("error")).toEqual(
      expect.arrayContaining([
        "appLock.availability_check_failed",
        "appLock.lock_held_availability_unknown",
      ]),
    );
    expect(loggedEvents("warn")).not.toContain("appLock.cannot_gate");
    expect(loggedEvents("info")).not.toContain("appLock.demoted_to_off");
  });

  it("a failed read is a different value from a read that found nothing", async () => {
    const failed = harness({
      isEnrolled: async () => {
        throw new Error("boom");
      },
    });
    const none = harness({ isEnrolled: async () => false, hasDeviceCredential: async () => false });

    const f = await failed.resolver.readAvailability();
    const n = await none.resolver.readAvailability();

    expect(f).toEqual({ status: "failed" });
    expect(n).toEqual({ status: "read", hardware: true, enrolled: false, deviceCredential: false });
    expect(ownerCannotAuthenticate(f)).toBe(false);
    expect(ownerCannotAuthenticate(n)).toBe(true);
    // The provider is told the same thing the resolver holds.
    expect(failed.availabilities).toEqual([{ status: "failed" }]);
  });

  it("a read that threw is retried by an explicit read, and the lock then applies", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    let healthy = false;
    const h = harness({
      hasHardware: async () => {
        if (!healthy) throw new Error("not ready");
        return true;
      },
    });
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.resolver.availability).toEqual({ status: "failed" });
    expect(h.resolver.holdsLock).toBe(true);

    healthy = true;
    await h.resolver.readAvailability();
    await h.resolver.apply(false);

    expect(h.resolver.availability).toEqual({
      status: "read",
      hardware: true,
      enrolled: true,
      deviceCredential: true,
    });
    expect(h.applied[h.applied.length - 1]).toMatchObject({ verdict: "gates", held: true });
  });

  it("a PIN lock is not touched by a failed biometric read", async () => {
    await setAppLockSettings(ROOT, { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" });
    const h = harness({
      hasHardware: async () => {
        throw new Error("boom");
      },
    });
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.applied[0]).toMatchObject({
      method: "pin",
      verdict: "gates",
      held: true,
      pinLength: 6,
    });
    expect(loggedEvents("error")).not.toContain("appLock.lock_held_availability_unknown");
  });
});

describe("Face ID / fingerprint gone, device passcode kept", () => {
  // The decision: the lock the owner set is never written off AND
  // the app never opens unprotected because a biometric went away. The unlock
  // prompt accepts the device passcode, so the lock still holds, through it.
  it("not enrolled but a passcode is set: the lock holds, nothing is written, logged as its own fact", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const stored = store.get(SETTINGS_KEY);
    const h = harness({ isEnrolled: async () => false });
    h.setRoot(ROOT);
    h.writes.mockClear();

    await h.resolver.apply(true);

    expect(h.applied[0]).toMatchObject({
      method: "biometric",
      verdict: "gates",
      held: true,
      lockNow: true,
    });
    expect(h.resolver.holdsLock).toBe(true);
    expect(h.writes).not.toHaveBeenCalled();
    expect(store.get(SETTINGS_KEY)).toBe(stored);
    expect(loggedEvents("info")).toContain("appLock.gates_via_device_passcode");
    expect(loggedEvents("warn")).not.toContain("appLock.cannot_gate");
  });

  it("a phone with no sensor and a passcode holds the lock through the passcode too", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness({ hasHardware: async () => false, isEnrolled: async () => false });
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.applied[0]).toMatchObject({ verdict: "gates", held: true });
  });

  it("a working biometric is not logged as passcode gating", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(loggedEvents("info")).not.toContain("appLock.gates_via_device_passcode");
  });
});

describe("the device can authenticate its owner by no means at all", () => {
  // No biometric AND no device passcode (getEnrolledLevelAsync() == NONE). Only
  // here does the lock not hold: nothing could satisfy it. The stored method is
  // NOT rewritten, the app does not pretend to be locked, and it holds again on
  // a run that can honour it.
  const noMeans = { isEnrolled: async () => false, hasDeviceCredential: async () => false };

  it("the lock does not hold, the stored method is untouched, logged as cannot_gate", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const stored = store.get(SETTINGS_KEY);
    const h = harness(noMeans);
    h.setRoot(ROOT);
    h.writes.mockClear();

    await h.resolver.apply(true);

    expect(h.applied[0]).toMatchObject({
      method: "biometric",
      verdict: "cannot_gate",
      held: false,
    });
    expect(h.resolver.holdsLock).toBe(false);
    expect(h.writes).not.toHaveBeenCalled();
    expect(store.get(SETTINGS_KEY)).toBe(stored);
    const warns = (logger.warn as unknown as jest.Mock).mock.calls;
    expect(warns).toContainEqual([
      "appLock.cannot_gate",
      { method: "biometric", reason: "no_device_credential", hardware: true, enrolled: false },
    ]);
    expect(loggedEvents("error")).not.toContain("appLock.lock_held_availability_unknown");
  });

  it("the lock holds again on the next run that can honour it, with no action by the owner", async () => {
    await setAppLockSettings(ROOT, biometricSettings);

    const without = harness(noMeans);
    without.setRoot(ROOT);
    await without.resolver.apply(true);
    expect(without.applied[0].held).toBe(false);

    // A later launch: the owner has set a passcode.
    const withIt = harness({ isEnrolled: async () => false });
    withIt.setRoot(ROOT);
    await withIt.resolver.apply(true);
    expect(withIt.applied[0]).toMatchObject({ method: "biometric", verdict: "gates", held: true });
  });

  it("an account with no lock is never reported as 'cannot gate'", async () => {
    const h = harness(noMeans);
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.applied[0]).toMatchObject({ method: "off", verdict: "off", held: false });
    expect(loggedEvents("warn")).not.toContain("appLock.cannot_gate");
  });

  it("a PIN lock holds on a device with no biometric and no passcode", async () => {
    await setAppLockSettings(ROOT, { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" });
    const h = harness(noMeans);
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.applied[0]).toMatchObject({ method: "pin", verdict: "gates", held: true });
  });
});

describe("the account switch itself", () => {
  it("switching to another account resolves that account's lock and re-locks", async () => {
    await setAppLockSettings("root-a", biometricSettings);
    await setAppLockSettings("root-b", { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" });
    const h = harness();
    h.setRoot("root-a");
    await h.resolver.apply(true);
    h.setRoot("root-b");
    await h.resolver.onRootId("root-b");

    expect(h.applied.map(a => a.method)).toEqual(["biometric", "pin"]);
    expect(h.applied[1]).toMatchObject({ held: true, lockNow: true });
  });

  it("the same account reported twice resolves once", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    await h.resolver.onRootId(ROOT);
    expect(h.applied).toHaveLength(1);
  });
});

describe("a stored lock that cannot be READ is its own state, never 'off'", () => {
  // SecureStore is WHEN_UNLOCKED_THIS_DEVICE_ONLY: a read right after boot, or
  // while the device is locked, can fail on a healthy phone.
  const READ_REFUSED = "errSecInteractionNotAllowed";

  it("getAppLockSettings throws on a failed read instead of returning the default off", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    secure.__failReads(READ_REFUSED);
    await expect(getAppLockSettings(ROOT)).rejects.toBeInstanceOf(AppLockSettingsReadError);
    secure.__failReads(null);
    expect((await getAppLockSettings(ROOT)).method).toBe("biometric");
  });

  it("a store that would not answer is the transient error, not the corrupt one", async () => {
    secure.__failReads(READ_REFUSED);
    const err = await getAppLockSettings(ROOT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppLockSettingsReadError);
    expect(err).not.toBeInstanceOf(AppLockStoreCorruptError);
  });

  it("an account with nothing stored still reads as off (absent is not unreadable)", async () => {
    expect((await getAppLockSettings(ROOT)).method).toBe("off");
  });

  it("updating one field after a failed read does not overwrite the owner's settings with the defaults", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const stored = store.get(SETTINGS_KEY);
    secure.__failReads(READ_REFUSED);
    await expect(updateAppLockSettings(ROOT, { requireUnlock: "5min" })).rejects.toBeInstanceOf(
      AppLockSettingsReadError,
    );
    secure.__failReads(null);
    expect(store.get(SETTINGS_KEY)).toBe(stored);
  });

  it("a read that throws at mount leaves the app locked (not off), then a good read resolves normally", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const stored = store.get(SETTINGS_KEY);
    const h = harness();
    h.setRoot(ROOT);

    secure.__failReads(READ_REFUSED);
    await h.resolver.apply(true);

    // Nothing was resolved as a lock state, in particular not as off.
    expect(h.applied).toEqual([]);
    expect(h.unreadable).toEqual(["settings"]);
    expect(h.resolver.unreadable).toBe("transient");
    expect(h.resolver.holdsLock).toBe(true);
    expect(loggedEvents("error")).toContain("appLock.resolve_failed");

    // The phone is unlocked; the read is made again and resolves normally.
    secure.__failReads(null);
    await h.resolver.apply(true);

    expect(h.unreadable).toEqual(["settings"]);
    expect(h.resolver.unreadable).toBeNull();
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({
      method: "biometric",
      verdict: "gates",
      held: true,
      lockNow: true,
    });
    expect(store.get(SETTINGS_KEY)).toBe(stored);
  });

  it("a PIN account whose PIN length cannot be read stays locked, then resolves with the length", async () => {
    await setAppLockSettings(ROOT, { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" });
    const h = harness();
    h.setRoot(ROOT);
    h.readPinLength.mockRejectedValueOnce(new Error("keychain refused"));

    await h.resolver.apply(true);

    expect(h.applied).toEqual([]);
    expect(h.unreadable).toEqual(["pin_length"]);
    expect(h.resolver.holdsLock).toBe(true);

    await h.resolver.apply(true);

    expect(h.resolver.unreadable).toBeNull();
    expect(h.applied[0]).toMatchObject({ method: "pin", held: true, pinLength: 6 });
  });

  it("a settings refresh on a live session that cannot read rejects to its caller and unlocks nothing", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    h.applied.length = 0;

    secure.__failReads(READ_REFUSED);
    await expect(h.resolver.apply(false)).rejects.toBeInstanceOf(AppLockSettingsReadError);

    expect(h.applied).toEqual([]);
    expect(h.unreadable).toEqual([]);
    expect(h.resolver.method).toBe("biometric");
  });

  it("an account switch into an unreadable lock covers the app instead of opening it", async () => {
    await setAppLockSettings("root-a", { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" });
    const h = harness();
    h.setRoot("root-a");
    await h.resolver.apply(true);

    h.setRoot("root-b");
    secure.__failReads(READ_REFUSED);
    await h.resolver.onRootId("root-b");

    expect(h.unreadable).toEqual(["settings"]);
    expect(h.resolver.holdsLock).toBe(true);
  });
});

describe("only the latest resolve reports, and only for the active account", () => {
  const pinSettings: AppLockSettings = { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" };
  const offSettings: AppLockSettings = { ...DEFAULT_APP_LOCK_SETTINGS, method: "off" };

  /** Settings by account, each answer released by the test. */
  function slowByAccount() {
    const gates: Record<string, Deferred<AppLockSettings>> = {
      "root-a": deferred<AppLockSettings>(),
      "root-b": deferred<AppLockSettings>(),
    };
    return {
      gates,
      read: (root: string | null) => (root ? gates[root].promise : Promise.resolve(offSettings)),
    };
  }

  it("account A's late 'off' cannot open account B, which is locked", async () => {
    const slow = slowByAccount();
    const h = harness(undefined, slow.read);
    h.setRoot("root-a");
    const a = h.resolver.apply(true);
    await flush();

    // B becomes active and its (PIN) lock is read first.
    h.setRoot("root-b");
    const b = h.resolver.onRootId("root-b");
    slow.gates["root-b"].resolve(pinSettings);
    await b;
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ method: "pin", held: true, lockNow: true });

    // A's slow answer ("off", which would open the app) arrives last.
    slow.gates["root-a"].resolve(offSettings);
    await a;

    expect(h.applied).toHaveLength(1);
    expect(h.resolver.method).toBe("pin");
    expect(h.resolver.holdsLock).toBe(true);
  });

  it("account A's late PIN result cannot lock B behind A's pad", async () => {
    const slow = slowByAccount();
    const h = harness(undefined, slow.read);
    h.setRoot("root-a");
    const a = h.resolver.apply(true);
    await flush();

    h.setRoot("root-b");
    const b = h.resolver.onRootId("root-b");
    slow.gates["root-b"].resolve(offSettings);
    await b;
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ method: "off", held: false });

    slow.gates["root-a"].resolve(pinSettings);
    await a;

    expect(h.applied).toHaveLength(1);
    expect(h.resolver.method).toBe("off");
    expect(h.resolver.holdsLock).toBe(false);
  });

  it("a failure that belongs to the account that is no longer active says nothing", async () => {
    const slow = slowByAccount();
    const h = harness(undefined, slow.read);
    h.setRoot("root-a");
    const a = h.resolver.apply(true);
    await flush();
    h.setRoot("root-b");
    const b = h.resolver.onRootId("root-b");
    slow.gates["root-b"].resolve(pinSettings);
    await b;

    slow.gates["root-a"].reject(new AppLockSettingsReadError("root-a", "late"));
    await a;

    expect(h.unreadable).toEqual([]);
    expect(h.resolver.unreadable).toBeNull();
  });

  it("if the account moves under a resolve with no newer one started, it resolves again for the new account", async () => {
    const slow = slowByAccount();
    const h = harness(undefined, slow.read);
    h.setRoot("root-a");
    const a = h.resolver.apply(true);
    await flush();

    // The active account changes, and nothing calls onRootId.
    h.setRoot("root-b");
    slow.gates["root-a"].resolve(offSettings);
    await flush();
    expect(h.applied).toEqual([]);
    slow.gates["root-b"].resolve(pinSettings);
    await a;

    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ method: "pin", held: true, lockNow: true });
  });

  it("a superseded resolve that asked to lock passes that on to the one that reports", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    h.setRoot(ROOT);
    const first = h.resolver.apply(true);
    const second = h.resolver.apply(false);
    await Promise.all([first, second]);
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0].lockNow).toBe(true);

    // And that debt is paid once: a later plain refresh does not re-lock.
    await h.resolver.apply(false);
    expect(h.applied[1].lockNow).toBe(false);
  });
});

describe("changing account covers and locks synchronously", () => {
  it("onSwitching has fired, and the lock holds, before the first store read returns", async () => {
    const gate = deferred<AppLockSettings>();
    const h = harness(undefined, () => gate.promise);
    h.setRoot("root-a");

    h.setRoot("root-b");
    const switching = h.resolver.onRootId("root-b");
    // No await since the call: the cover and the lock are already ordered.
    expect(h.switching.count).toBe(1);
    expect(h.resolver.holdsLock).toBe(true);
    expect(h.applied).toEqual([]);

    gate.resolve({ ...DEFAULT_APP_LOCK_SETTINGS, method: "off" });
    await switching;
    expect(h.applied[h.applied.length - 1]).toMatchObject({ method: "off", held: false });
    expect(h.resolver.holdsLock).toBe(false);
  });

  it("the same account reported again does not cover the app", async () => {
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    await h.resolver.onRootId(ROOT);
    expect(h.switching.count).toBe(0);
  });
});

describe("a device that could not authenticate its owner is asked again on a return", () => {
  const noMeans = { isEnrolled: async () => false, hasDeviceCredential: async () => false };

  it("the passcode the owner set while away arms the lock on the next genuine return", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    let credential = false;
    const h = harness({
      isEnrolled: async () => false,
      hasDeviceCredential: async () => credential,
    });
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.resolver.cannotGate).toBe(true);
    expect(h.applied[0].held).toBe(false);

    credential = true;
    h.clock.now += RECHECK_MIN_INTERVAL_MS + 1;
    await h.resolver.recheckIfCannotGate();

    expect(h.resolver.cannotGate).toBe(false);
    expect(h.applied[1]).toMatchObject({ verdict: "gates", held: true, lockNow: true });
  });

  it("it is bounded: a flip within the minimum interval asks nothing", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness(noMeans);
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    const reads = h.probe.hasHardware.mock.calls.length;

    h.clock.now += RECHECK_MIN_INTERVAL_MS - 1;
    await h.resolver.recheckIfCannotGate();
    await h.resolver.recheckIfCannotGate();

    expect(h.probe.hasHardware.mock.calls.length).toBe(reads);
  });

  it("still no means after the interval: one more read, no change, no spam", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness(noMeans);
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    const reads = h.probe.hasHardware.mock.calls.length;

    h.clock.now += RECHECK_MIN_INTERVAL_MS + 1;
    await h.resolver.recheckIfCannotGate();
    await h.resolver.recheckIfCannotGate();

    expect(h.probe.hasHardware.mock.calls.length).toBe(reads + 1);
    expect(h.resolver.cannotGate).toBe(true);
    expect(h.applied).toHaveLength(1);
  });

  it("a lock that holds is never re-read this way", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    const reads = h.probe.hasHardware.mock.calls.length;
    h.clock.now += RECHECK_MIN_INTERVAL_MS * 10;
    await h.resolver.recheckIfCannotGate();
    expect(h.probe.hasHardware.mock.calls.length).toBe(reads);
  });
});

describe("a damaged record is not a record that would not read", () => {
  const damaged: Array<[string, string]> = [
    ["not JSON", "{not json"],
    ["a JSON string", JSON.stringify("off")],
    ["a JSON number", "42"],
    ["a JSON array", "[]"],
    ["a method that does not exist", JSON.stringify({ method: "admin" })],
    ["no method at all", JSON.stringify({ requireUnlock: "1min" })],
    ["an unknown requireUnlock", JSON.stringify({ method: "pin", requireUnlock: "never" })],
    ["a destruct that is not an object", JSON.stringify({ method: "pin", destruct: "x" })],
  ];

  it.each(damaged)("%s throws the corrupt error and never opens", async (_label, raw) => {
    store.set(SETTINGS_KEY, raw);
    const err = await getAppLockSettings(ROOT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppLockStoreCorruptError);
    expect(err).not.toBeInstanceOf(AppLockSettingsReadError);
  });

  it("a valid record of every method still reads", async () => {
    for (const method of ["off", "pin", "biometric"] as const) {
      await setAppLockSettings(ROOT, { ...DEFAULT_APP_LOCK_SETTINGS, method });
      expect((await getAppLockSettings(ROOT)).method).toBe(method);
    }
  });

  it("the resolver reports a damaged record as 'corrupt' and a store that would not answer as 'transient'", async () => {
    store.set(SETTINGS_KEY, "{not json");
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.unreadableKinds).toEqual(["corrupt"]);
    expect(h.resolver.unreadable).toBe("corrupt");
    expect(h.resolver.holdsLock).toBe(true);
    expect(h.applied).toEqual([]);

    secure.__failReads("errSecInteractionNotAllowed");
    await h.resolver.apply(true);
    expect(h.unreadableKinds).toEqual(["corrupt", "transient"]);
    expect(h.resolver.unreadable).toBe("transient");
  });

  it("a damaged PIN record is 'corrupt' too, from the pin_length step", async () => {
    await setAppLockSettings(ROOT, { ...DEFAULT_APP_LOCK_SETTINGS, method: "pin" });
    const h = harness();
    h.setRoot(ROOT);
    h.readPinLength.mockRejectedValueOnce(new AppLockStoreCorruptError("pin", ROOT, "not JSON"));
    await h.resolver.apply(true);
    expect(h.unreadable).toEqual(["pin_length"]);
    expect(h.unreadableKinds).toEqual(["corrupt"]);
  });

  it("a damaged record is not cleared by reading it again (the way out is removing the account)", async () => {
    store.set(SETTINGS_KEY, "{not json");
    const h = harness();
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    await h.resolver.apply(true);
    expect(h.unreadableKinds).toEqual(["corrupt", "corrupt"]);
    expect(h.applied).toEqual([]);
  });
});

describe("a lock unread because the phone was locked is read again on the return", () => {
  const LOCKED_PHONE = "User interaction is not allowed.";

  async function lockedAtLaunch(readSettings?: (root: string | null) => Promise<AppLockSettings>) {
    await setAppLockSettings(ROOT, biometricSettings);
    const h = harness(undefined, readSettings);
    h.setRoot(ROOT);
    secure.__failReads(LOCKED_PHONE);
    await h.resolver.apply(true);
    expect(h.resolver.unreadable).toBe("transient");
    return h;
  }

  it("transient at the call's wake, then a genuine return: resolved without a tap", async () => {
    const h = await lockedAtLaunch();
    secure.__failReads(null); // the owner unlocked the phone

    await h.resolver.retryTransientOnReturn(false);

    expect(h.resolver.unreadable).toBeNull();
    expect(h.applied).toHaveLength(1);
    expect(h.applied[0]).toMatchObject({ method: "biometric", held: true, lockNow: true });
  });

  it("a corrupt record is never retried this way", async () => {
    store.set(SETTINGS_KEY, "{not json");
    const readSettings = jest.fn((root: string | null) => getAppLockSettings(root as string));
    const h = harness(undefined, readSettings);
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    expect(h.resolver.unreadable).toBe("corrupt");
    readSettings.mockClear();

    await h.resolver.retryTransientOnReturn(false);

    expect(readSettings).not.toHaveBeenCalled();
    expect(h.unreadableKinds).toEqual(["corrupt"]);
  });

  it("a lock that was read fine is not read again by a return", async () => {
    await setAppLockSettings(ROOT, biometricSettings);
    const readSettings = jest.fn((root: string | null) => getAppLockSettings(root as string));
    const h = harness(undefined, readSettings);
    h.setRoot(ROOT);
    await h.resolver.apply(true);
    readSettings.mockClear();

    await h.resolver.retryTransientOnReturn(false);

    expect(readSettings).not.toHaveBeenCalled();
  });

  it("two edges while the first resolve is in flight run one resolve", async () => {
    const gate = deferred<void>();
    let gated = false;
    const readSettings = jest.fn(async (root: string | null) => {
      if (gated) await gate.promise;
      return getAppLockSettings(root as string);
    });
    const h = await lockedAtLaunch(readSettings);
    secure.__failReads(null);
    readSettings.mockClear();
    gated = true;

    const first = h.resolver.retryTransientOnReturn(false);
    await flush();
    const second = h.resolver.retryTransientOnReturn(false);
    gate.resolve();
    await Promise.all([first, second]);

    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(h.resolver.unreadable).toBeNull();
  });

  it("a call owning the foreground reads nothing until the call releases it", async () => {
    const readSettings = jest.fn((root: string | null) => getAppLockSettings(root as string));
    const h = await lockedAtLaunch(readSettings);
    secure.__failReads(null);
    readSettings.mockClear();

    await h.resolver.retryTransientOnReturn(true);
    expect(readSettings).not.toHaveBeenCalled();
    expect(h.resolver.unreadable).toBe("transient");

    await h.resolver.retryTransientOnReturn(false);
    expect(readSettings).toHaveBeenCalledTimes(1);
    expect(h.resolver.unreadable).toBeNull();
  });

  it("still locked when the return read fails again: stays transient, tries again on the next return", async () => {
    const h = await lockedAtLaunch();

    await h.resolver.retryTransientOnReturn(false);
    expect(h.resolver.unreadable).toBe("transient");

    secure.__failReads(null);
    await h.resolver.retryTransientOnReturn(false);
    expect(h.resolver.unreadable).toBeNull();
  });
});

describe("a lock read refused because the phone is locked is no failure", () => {
  it("covers without an error, logs no failure, and reads the lock at the unlock", async () => {
    let refuse = true;
    const h = harness(undefined, async root => {
      if (refuse)
        throw new AppLockSettingsReadError(
          root ?? "",
          new Error("User interaction is not allowed."),
        );
      return { ...DEFAULT_APP_LOCK_SETTINGS, method: "biometric" };
    });
    h.setRoot("acct-locked");
    h.phone.locked = true;
    await h.resolver.apply(true);
    // MUTATION: the refusal reported as "transient" — the screen draws "Couldn't read your App Lock settings".
    expect(h.unreadableKinds).toEqual(["awaiting_unlock"]);
    expect(loggedEvents("error")).not.toContain("appLock.resolve_failed");
    expect(lockBody("biometric", AVAILABILITY_UNREAD, "awaiting_unlock")).toBe("cover");

    refuse = false;
    h.phone.unlock();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(h.applied.at(-1)).toMatchObject({ method: "biometric", lockNow: true });
  });

  it("the same refusal on an UNLOCKED phone is the transient failure, said as one", async () => {
    const h = harness(undefined, async root => {
      throw new AppLockSettingsReadError(root ?? "", new Error("store failed"));
    });
    h.setRoot("acct-open");
    await h.resolver.apply(true);
    expect(h.unreadableKinds).toEqual(["transient"]);
    expect(loggedEvents("error")).toContain("appLock.resolve_failed");
  });
});
