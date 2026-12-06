/**
 * What the lock screen is told about the PIN lockout, through the REAL
 * BiometricAuthProvider (same harness as presence-lock-provider.test.ts).
 *
 * The screen draws the lockout from `pinLockoutUntil` (an instant or null), never
 * from a string. It is set by the entry that started it, also when that entry is
 * a duress PIN drawn as a wrong PIN, and by `refreshPinLockout` on mount and on
 * return to the foreground. A read that fails is the "couldn't check your PIN"
 * error, not "no lockout".
 */
import * as React from "react";
import { lockStanding } from "@/shared/presenceGate";
import { formatUserError, pinCheckFailed } from "@/shared/errorMessages";

const mockAppStateHandlers = new Set<(next: string) => void>();
const mockSettings: { current: unknown } = { current: null };
const mockPin: { verify: jest.Mock; readLockout: jest.Mock } = {
  verify: jest.fn(),
  readLockout: jest.fn(),
};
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
  readPinLockoutOrUnreadable: (...args: unknown[]) => mockPin.readLockout(...args),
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
  mockPin.readLockout.mockReset();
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

const T_END = 1_000_000 + 30_000;

describe("the provider hands the lock screen the lockout", () => {
  async function pinLocked(): Promise<void> {
    mockSettings.current = settings("pin");
    await mount("root-a");
    expect(lockStanding.get()).toBe("locked");
  }

  it("the 5th wrong PIN sets the lockout at once and keeps the remaining-attempts line", async () => {
    await pinLocked();
    expect(ctx.pinLockoutUntil).toBeNull();
    mockPin.verify.mockResolvedValue({
      kind: "fail",
      attempts: 5,
      remaining: 5,
      retryAt: T_END,
    });
    await act(async () => {
      await ctx.unlockWithPin("0000");
    });
    expect(ctx.pinLockoutUntil).toBe(T_END);
    expect(ctx.error).toBe("Wrong PIN — 5 attempts left");
    expect(ctx.isAuthenticated).toBe(false);
  });

  it("the 4th wrong PIN starts no lockout", async () => {
    await pinLocked();
    mockPin.verify.mockResolvedValue({ kind: "fail", attempts: 4, remaining: 6, retryAt: null });
    await act(async () => {
      await ctx.unlockWithPin("0000");
    });
    expect(ctx.pinLockoutUntil).toBeNull();
  });

  it("a duress PIN drawn as a wrong PIN at the 5th attempt shows the same lockout", async () => {
    await pinLocked();
    mockRunDestruct.mockResolvedValue("refused");
    mockPin.verify.mockResolvedValue({
      kind: "duress",
      action: "vanish",
      attempts: 5,
      remaining: 5,
      retryAt: T_END,
      thresholdAction: null,
    });
    let returned: unknown;
    await act(async () => {
      returned = await ctx.unlockWithPin("9999");
    });
    expect(ctx.pinLockoutUntil).toBe(T_END);
    expect(ctx.error).toBe("Wrong PIN — 5 attempts left");
    expect(returned).toEqual({ kind: "fail", attempts: 5, remaining: 5, retryAt: T_END });
  });

  it("a duress PIN held under the cover (vanish still on its way) still reports the lockout it started", async () => {
    await pinLocked();
    mockRunDestruct.mockResolvedValue("pending");
    mockPin.verify.mockResolvedValue({
      kind: "duress",
      action: "vanish",
      attempts: 5,
      remaining: 0,
      retryAt: T_END,
      thresholdAction: "forgetDevice",
    });
    let returned: unknown;
    await act(async () => {
      returned = await ctx.unlockWithPin("9999");
    });
    expect(returned).toEqual({ kind: "fail", attempts: 5, remaining: 0, retryAt: T_END });
    expect(ctx.pinLockoutUntil).toBe(T_END);
  });

  it("an entry that finds a lockout running (lockedOut) sets it and does not claim a wrong PIN", async () => {
    await pinLocked();
    mockPin.verify.mockResolvedValue({ kind: "lockedOut", retryAt: T_END });
    await act(async () => {
      await ctx.unlockWithPin("1234");
    });
    expect(ctx.pinLockoutUntil).toBe(T_END);
    expect(ctx.error).toBeNull();
    expect(ctx.isAuthenticated).toBe(false);
  });

  it("a PIN that matches clears the lockout and unlocks", async () => {
    await pinLocked();
    mockPin.readLockout.mockResolvedValue({ kind: "locked", retryAt: T_END });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    expect(ctx.pinLockoutUntil).toBe(T_END);
    mockPin.verify.mockResolvedValue({ kind: "ok" });
    await act(async () => {
      await ctx.unlockWithPin("1234");
    });
    expect(ctx.pinLockoutUntil).toBeNull();
    expect(ctx.isAuthenticated).toBe(true);
  });
});

describe("the lock screen reads a lockout that is already running", () => {
  it("mount with a running lockout shows it without a PIN being typed", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockPin.readLockout.mockResolvedValue({ kind: "locked", retryAt: T_END });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    expect(ctx.pinLockoutUntil).toBe(T_END);
    expect(mockPin.verify).not.toHaveBeenCalled();
    expect(ctx.error).toBeNull();
  });

  it("a read that fails is the 'couldn't check your PIN' state: no lockout assumed, nothing unlocked", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockPin.readLockout.mockResolvedValue({ kind: "unreadable" });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    expect(ctx.error).toBe(formatUserError(pinCheckFailed));
    expect(ctx.pinLockoutUntil).toBeNull();
    expect(ctx.isAuthenticated).toBe(false);
    expect(lockStanding.get()).toBe("locked");
  });

  it("the unreadable message goes away when a later read succeeds, and a lockout is then shown", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockPin.readLockout.mockResolvedValueOnce({ kind: "unreadable" });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    mockPin.readLockout.mockResolvedValueOnce({ kind: "locked", retryAt: T_END });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    expect(ctx.error).toBeNull();
    expect(ctx.pinLockoutUntil).toBe(T_END);
  });

  it("a lockout that ended is read as none", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockPin.readLockout.mockResolvedValueOnce({ kind: "locked", retryAt: T_END });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    mockPin.readLockout.mockResolvedValueOnce({ kind: "open" });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    expect(ctx.pinLockoutUntil).toBeNull();
  });

  it("a read that answers after the account changed says nothing on the new account's screen", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    let answer!: (v: unknown) => void;
    mockPin.readLockout.mockReturnValue(new Promise(resolve => (answer = resolve)));
    let pending!: Promise<void>;
    await act(async () => {
      pending = ctx.refreshPinLockout();
    });
    await act(async () => {
      setAuth({ rootId: "root-b", userId: "user-of-root-b" });
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });
    await act(async () => {
      answer({ kind: "unreadable" });
      await pending;
    });
    expect(ctx.error).toBeNull();
    expect(ctx.pinLockoutUntil).toBeNull();
  });

  it("another account's lockout is never drawn on this account's lock screen", async () => {
    mockSettings.current = settings("pin");
    await mount("root-a");
    mockPin.readLockout.mockResolvedValue({ kind: "locked", retryAt: T_END });
    await act(async () => {
      await ctx.refreshPinLockout();
    });
    expect(ctx.pinLockoutUntil).toBe(T_END);
    await act(async () => {
      setAuth({ rootId: "root-b", userId: "user-of-root-b" });
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });
    expect(ctx.pinLockoutUntil).toBeNull();
  });
});
