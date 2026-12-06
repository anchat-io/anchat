/**
 * The lock that could not be read because the phone was locked when a
 * call woke the process is read again when the call releases the foreground,
 * with the app in front, without a tap on Try Again. The real
 * BiometricAuthProvider and call store (harness as presence-lock-provider.test.ts).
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

import { useCallStore } from "@/calling/state/callStore";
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

const setCall = (callState: "IDLE" | "CONNECTED") => {
  useCallStore.setState({ callState } as never);
};

afterEach(() => setCall("IDLE"));

describe("the call releasing the foreground reads the unread lock again", () => {
  it("transient, call live, the call ends while active: resolved without a tap", async () => {
    mockSettings.current = new Error("User interaction is not allowed.");
    setCall("CONNECTED");
    await mount("root-a");
    expect(ctx.lockUnreadable).toBe("transient");

    // The owner unlocked the phone; the call is still live.
    mockSettings.current = settings("pin");
    await settle();
    expect(ctx.lockUnreadable).toBe("transient");

    await act(async () => setCall("IDLE"));
    await settle();

    expect(ctx.lockUnreadable).toBeNull();
    expect(ctx.method).toBe("pin");
  });

  it("a call ending with the app in the background reads nothing", async () => {
    mockSettings.current = new Error("User interaction is not allowed.");
    setCall("CONNECTED");
    await mount("root-a");
    mockSettings.current = settings("pin");
    await emitAppState("background");

    await act(async () => setCall("IDLE"));
    await settle();

    expect(ctx.lockUnreadable).toBe("transient");
  });
});
