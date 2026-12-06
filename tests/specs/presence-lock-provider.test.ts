/**
 * What App Lock publishes to presence, through the REAL
 * BiometricAuthProvider, rendered with its effects.
 *
 * The suite has no DOM and no react-test-renderer, and react-dom/server never
 * runs an effect, so a provider whose whole job is effects could not be
 * rendered here. react-dom/client does run them, given a container that is not
 * a real node: the provider and the probe component below render only `null`
 * and a context provider, so React never creates, appends or measures a host
 * element, and a stub with the handful of fields React reads at the root is
 * enough (it throws at once, with a message naming the field, if a component
 * ever renders a host element). `window` is stubbed for the same reason.
 *
 * Everything the provider talks to natively is mocked: the platform check, the
 * stores, the app-state source, the PIN check and the wipe. The provider, the
 * resolver, the lock rules, the standing store and the return probe are real.
 */
import * as React from "react";
import { lockStanding, type LockStanding } from "@/shared/presenceGate";
import { PresenceLifecycle } from "@/shared/presenceLifecycle";

const mockAppStateHandlers = new Set<(next: string) => void>();
const mockSettings: { current: unknown } = { current: null };
const mockPin: { verify: jest.Mock } = { verify: jest.fn() };
const mockRunDestruct = jest.fn();

jest.mock("expo-local-authentication", () => ({
  hasHardwareAsync: async () => true,
  isEnrolledAsync: async () => true,
  getEnrolledLevelAsync: async () => 2,
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
  authenticateAsync: async () => ({ success: true }),
  cancelAuthenticate: async () => undefined,
}));
jest.mock("@/infrastructure/auth/SessionRecoveryController", () => ({
  sessionRecoveryController: { notifyUnlockSignal: () => undefined },
}));
jest.mock("@/state/stores/authStore", () => {
  let state: any = { rootId: null, userId: null };
  const listeners = new Set<any>();
  return {
    authStore: {
      getState: () => state,
      subscribe: (l: any) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      __set: (next: any) => {
        state = next;
        listeners.forEach(l => l(state));
      },
    },
  };
});
jest.mock("@/features/auth/appLock/lockAppStateSource", () => ({
  currentLockAppState: () => "active",
  subscribeLockAppState: (h: (next: string) => void) => {
    mockAppStateHandlers.add(h);
    return () => mockAppStateHandlers.delete(h);
  },
}));
jest.mock("@/features/auth/appLock/appLockSettings", () => ({
  getActiveAppLockSettings: async () => {
    const s = mockSettings.current;
    if (s instanceof Error) throw s;
    return s;
  },
}));
jest.mock("@/features/auth/appLock/clearAppLockState", () => ({
  finishPendingLockClears: async () => undefined,
}));
jest.mock("@/features/auth/appLock/pinLock", () => ({ getPinLength: async () => 4 }));
jest.mock("@/features/auth/appLock/pinUnlock", () => ({
  verifyPinOrUnreadable: (...args: unknown[]) => mockPin.verify(...args),
}));
jest.mock("@/features/auth/appLock/appLockDestruct", () => ({
  runDestruct: (...args: unknown[]) => mockRunDestruct(...args),
  forgetDeviceAccount: async () => undefined,
}));
jest.mock("@/features/auth/appLock/appLockVisibility", () => ({
  holdDuressCover: () => undefined,
}));

import { BiometricAuthProvider, useBiometricAuth } from "@/providers/BiometricAuthContext";
import { authStore } from "@/state/stores/authStore";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;
const setAuth = (authStore as unknown as { __set(s: object): void }).__set;

type Ctx = ReturnType<typeof useBiometricAuth>;
let ctx: Ctx;

function Probe(): null {
  ctx = useBiometricAuth();
  return null;
}

function fakeContainer(): unknown {
  const doc: Record<string, unknown> = {
    nodeType: 9,
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.ownerDocument = doc;
  return {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    childNodes: [],
    ownerDocument: doc,
    addEventListener() {},
    removeEventListener() {},
  };
}

const settings = (method: string, requireUnlock = "immediately") => ({
  method,
  requireUnlock,
  destruct: {},
});

let root: { render(el: React.ReactElement): void; unmount(): void };
let now = 1_000_000;
let dateNow: jest.SpyInstance;

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
}

async function mount(rootId: string | null): Promise<void> {
  setAuth({ rootId, userId: rootId ? `user-of-${rootId}` : null });
  await act(async () => {
    root.render(React.createElement(BiometricAuthProvider, null, React.createElement(Probe)));
  });
  await settle();
}

const emitAppState = async (next: "background" | "active") => {
  await act(async () => {
    for (const h of [...mockAppStateHandlers]) h(next);
  });
  await settle();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockAppStateHandlers.clear();
  mockPin.verify.mockReset();
  mockRunDestruct.mockReset();
  now = 1_000_000;
  dateNow = jest.spyOn(Date, "now").mockImplementation(() => now);
  lockStanding.setReturnProbe(null);
  lockStanding.set("resolving");
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  // Only the clock: restoreAllMocks would also take down the logger spies the
  // suite's setup installs.
  dateNow.mockRestore();
});

/** Every effective standing the store announced, in order. */
function recordStandings(): { seen: LockStanding[]; stop: () => void } {
  const seen: LockStanding[] = [];
  const stop = lockStanding.subscribe((_, next) => seen.push(next));
  return { seen, stop };
}

describe("the real provider publishes the standing", () => {
  it("a launch under a PIN lock goes resolving to locked and never through unlocked", async () => {
    mockSettings.current = settings("pin");
    const rec = recordStandings();
    await mount("root-a");
    expect(lockStanding.get()).toBe("locked");
    expect(rec.seen).not.toContain("unlocked");
    expect(rec.seen).not.toContain("no_lock");
    rec.stop();
  });

  it("App Lock off is no_lock, a PIN that checks out is unlocked, a manual lock is locked again", async () => {
    mockSettings.current = settings("off");
    await mount("root-a");
    expect(lockStanding.get()).toBe("no_lock");
    await act(async () => root.unmount());
    root = createRoot(fakeContainer());
    lockStanding.set("resolving");
    mockSettings.current = settings("pin");
    await mount("root-b");
    expect(lockStanding.get()).toBe("locked");
    mockPin.verify.mockResolvedValue({ kind: "ok" });
    await act(async () => {
      await ctx.unlockWithPin("1234");
    });
    expect(lockStanding.get()).toBe("unlocked");
    await act(async () => {
      await ctx.logout();
    });
    expect(lockStanding.get()).toBe("locked");
  });

  it("a lock that cannot be read stands: locked, never no_lock", async () => {
    mockSettings.current = new Error("store would not answer");
    await mount("root-a");
    expect(ctx.lockUnreadable).toBe("transient");
    expect(lockStanding.get()).toBe("locked");
  });

  it("a duress or destruct PIN does not unlock — the account stays shown as not online", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockRunDestruct.mockResolvedValue("done");
    for (const kind of ["duress", "destruct"] as const) {
      mockPin.verify.mockResolvedValue({
        kind,
        action: "forgetDevice",
        attempts: 1,
        remaining: null,
        retryAt: null,
        thresholdAction: null,
      });
      await act(async () => {
        await ctx.unlockWithPin("0000");
      });
      expect(lockStanding.get()).toBe("locked");
    }
    expect(mockRunDestruct).toHaveBeenCalledTimes(2);
  });

  it("an account switch and its result in one React batch leave locked, not resolving", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    expect(lockStanding.get()).toBe("locked");
    // The switch and the resolver's answer settle inside one act: the net React
    // state (resolving false, unlocked false) is the one before the switch, so
    // an effect keyed on it never runs.
    const rec = recordStandings();
    await act(async () => {
      setAuth({ rootId: "root-b", userId: "user-of-root-b" });
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });
    expect(lockStanding.get()).toBe("locked");
    expect(rec.seen[0]).toBe("resolving");
    expect(rec.seen[rec.seen.length - 1]).toBe("locked");
    rec.stop();
  });

  it("the switch to an account without a lock ends no_lock, not resolving", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockSettings.current = settings("off");
    await act(async () => {
      setAuth({ rootId: "root-b", userId: "user-of-root-b" });
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });
    expect(lockStanding.get()).toBe("no_lock");
  });
});

describe("the standing is honest at the leave, whatever order the events come in", () => {
  async function unlockedWith(requireUnlock: string): Promise<void> {
    mockSettings.current = settings("pin", requireUnlock);
    await mount("root-a");
    mockPin.verify.mockResolvedValue({ kind: "ok" });
    await act(async () => {
      await ctx.unlockWithPin("1234");
    });
    expect(lockStanding.get()).toBe("unlocked");
  }

  it("past the threshold the standing reads locked BEFORE the return is reported, and no ONLINE leaves", async () => {
    await unlockedWith("1min");
    const requests: string[] = [];
    let foreground = true;
    const lifecycle = new PresenceLifecycle({
      presence: {
        request: (status, o) =>
          requests.push(`${status}${o?.urgent ? "!" : ""}${o?.reassert ? "~" : ""}`),
      },
      standing: lockStanding,
      foreground: () => foreground,
      incognito: false,
    });
    lifecycle.start();
    expect(requests).toEqual(["ONLINE"]);

    foreground = false;
    lifecycle.backgrounded();
    await emitAppState("background");
    expect(lockStanding.get()).toBe("unlocked"); // away 0 s: nothing yet
    now += 30_000;
    expect(lockStanding.get()).toBe("unlocked"); // still inside the threshold
    now += 31_000;

    // React Native told presence the app is active; the lock's own source has
    // not reported the return yet. The decision is not made, the standing is:
    // the foreground request, the heartbeat and a reconnect all ask nothing.
    foreground = true;
    expect(lockStanding.get()).toBe("locked");
    lifecycle.foregrounded();
    lifecycle.heartbeat();
    lifecycle.reconnected();
    expect(requests).toEqual(["ONLINE", "OFFLINE!"]);

    // The lock decides, late. Read INSIDE the batch, before React renders: the
    // step has spent the lock's memory (so the probe now says "no"), and only the
    // decision's own publish keeps the standing locked until the effect runs.
    let inside: LockStanding | null = null;
    await act(async () => {
      for (const h of [...mockAppStateHandlers]) h("active");
      inside = lockStanding.get();
    });
    await settle();
    expect(inside).toBe("locked");
    expect(lockStanding.get()).toBe("locked");
    expect(ctx.isAuthenticated).toBe(false);
    // A return that locks sends an OFFLINE, never an ONLINE.
    expect(requests).toEqual(["ONLINE", "OFFLINE!", "OFFLINE!"]);
    lifecycle.stop();
  });

  it("back inside the threshold stays unlocked on both sides of the return", async () => {
    await unlockedWith("1min");
    await emitAppState("background");
    now += 20_000;
    expect(lockStanding.get()).toBe("unlocked");
    await emitAppState("active");
    expect(lockStanding.get()).toBe("unlocked");
    expect(ctx.isAuthenticated).toBe(true);
  });

  it("'immediately' reads locked at the leave", async () => {
    await unlockedWith("immediately");
    await emitAppState("background");
    expect(lockStanding.get()).toBe("locked");
  });
});
