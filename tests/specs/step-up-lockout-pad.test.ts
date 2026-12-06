/**
 * The step-up pad counts the PIN lockout down from `retryAt` and the
 * clock, is shut while it runs and open at 0, shows the lockout of the attempt
 * that starts it at once and a running one on mount, and draws a failed read as
 * its own state. `useStepUpLockout` rendered through react-dom against a fake
 * container (the harness of pin-lockout-provider.test.ts) with a fake clock.
 */
import * as React from "react";
import { pinLockoutMessage } from "@/features/auth/appLock/lockCopy";
import { useStepUpLockout } from "@/features/auth/stepUp/useStepUpLockout";

const mockAppStateHandlers = new Set<(next: string) => void>();
const mockReadLockout = jest.fn();

jest.mock("@/features/auth/appLock/pinUnlock", () => ({
  readPinLockoutOrUnreadable: (...args: unknown[]) => mockReadLockout(...args),
}));
jest.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: (_type: string, h: (next: string) => void) => {
      mockAppStateHandlers.add(h);
      return { remove: () => mockAppStateHandlers.delete(h) };
    },
  },
  Platform: { OS: "ios" },
}));

const T0 = 10_000_000;
const ROOT = "root-step-up-lockout";

const { createRoot } = jest.requireActual("react-dom/client") as {
  createRoot(container: unknown): { render(el: React.ReactElement): void; unmount(): void };
};
const act = (React as unknown as { act(fn: () => Promise<void>): Promise<void> }).act;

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

type Hook = ReturnType<typeof import("@/features/auth/stepUp/useStepUpLockout").useStepUpLockout>;
let lockout: Hook;
let root: { render(el: React.ReactElement): void; unmount(): void };

describe("the step-up pad counts the lockout down and reopens at 0", () => {
  function Probe(): null {
    lockout = useStepUpLockout(ROOT);
    return null;
  }

  const settle = () =>
    act(async () => {
      for (let i = 0; i < 40; i++) await Promise.resolve();
    });
  const advance = (ms: number) =>
    act(async () => {
      jest.advanceTimersByTime(ms);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  const mount = async () => {
    await act(async () => {
      root.render(React.createElement(Probe));
    });
    await settle();
  };
  const foreground = async () => {
    await act(async () => {
      for (const h of [...mockAppStateHandlers]) h("active");
    });
    await settle();
  };

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
    jest.useFakeTimers({ now: T0 });
    mockAppStateHandlers.clear();
    mockReadLockout.mockReset();
    root = createRoot(fakeContainer());
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    jest.useRealTimers();
  });

  it("until the stored lockout is read the pad is shut, and it is read on mount", async () => {
    let answer!: (v: unknown) => void;
    mockReadLockout.mockReturnValue(new Promise(r => (answer = r)));
    await act(async () => {
      root.render(React.createElement(Probe));
    });
    expect(mockReadLockout).toHaveBeenCalledWith(ROOT);
    expect(lockout.padClosed).toBe(true);
    expect(lockout.remainingMs).toBeNull();
    await act(async () => {
      answer({ kind: "open" });
    });
    await settle();
    expect(lockout.padClosed).toBe(false);
  });

  it("a lockout already running when the pad opens is shown on mount and shuts the pad", async () => {
    mockReadLockout.mockResolvedValue({ kind: "locked", retryAt: T0 + 27_000 });
    await mount();
    expect(lockout.remainingMs).toBe(27_000);
    expect(lockout.padClosed).toBe(true);
    expect(lockout.unreadable).toBe(false);
    expect(pinLockoutMessage(lockout.remainingMs as number)).toBe(
      "Too many attempts. Try again in 0:27",
    );
  });

  it("the countdown moves with the clock, the pad stays shut, and reopens at 0", async () => {
    mockReadLockout.mockResolvedValue({ kind: "locked", retryAt: T0 + 3_000 });
    await mount();
    expect(lockout.remainingMs).toBe(3_000);

    await advance(1_000);
    expect(lockout.remainingMs).toBe(2_000);
    expect(lockout.padClosed).toBe(true);

    await advance(1_000);
    expect(lockout.remainingMs).toBe(1_000);
    expect(lockout.padClosed).toBe(true);

    await advance(1_000);
    expect(lockout.remainingMs).toBeNull();
    expect(lockout.padClosed).toBe(false);
  });

  it("the attempt that starts a lockout shows it at once, without a read", async () => {
    mockReadLockout.mockResolvedValue({ kind: "open" });
    await mount();
    expect(lockout.padClosed).toBe(false);
    mockReadLockout.mockClear();

    await act(async () => lockout.setFromEntry(T0 + 30_000));
    expect(lockout.remainingMs).toBe(30_000);
    expect(lockout.padClosed).toBe(true);
    expect(mockReadLockout).not.toHaveBeenCalled();

    await act(async () => lockout.setFromEntry(null));
    expect(lockout.remainingMs).toBeNull();
    expect(lockout.padClosed).toBe(false);
  });

  it("a read that fails is the unreadable state, not an open pad", async () => {
    mockReadLockout.mockResolvedValue({ kind: "unreadable" });
    await mount();
    expect(lockout.unreadable).toBe(true);
    expect(lockout.padClosed).toBe(true);
    expect(lockout.remainingMs).toBeNull();
  });

  it("unreadable is left by a successful read, and 'Try Again' is that read", async () => {
    mockReadLockout.mockResolvedValue({ kind: "unreadable" });
    await mount();
    mockReadLockout.mockResolvedValue({ kind: "open" });
    await act(async () => {
      await lockout.reread();
    });
    expect(lockout.unreadable).toBe(false);
    expect(lockout.padClosed).toBe(false);
  });

  it("an entry whose PIN check could not run shuts the pad", async () => {
    mockReadLockout.mockResolvedValue({ kind: "open" });
    await mount();
    await act(async () => lockout.markUnreadable());
    expect(lockout.unreadable).toBe(true);
    expect(lockout.padClosed).toBe(true);
  });

  it("a return to the foreground reads the lockout again", async () => {
    mockReadLockout.mockResolvedValue({ kind: "open" });
    await mount();
    expect(mockReadLockout).toHaveBeenCalledTimes(1);
    mockReadLockout.mockResolvedValue({ kind: "locked", retryAt: T0 + 20_000 });
    await foreground();
    expect(mockReadLockout).toHaveBeenCalledTimes(2);
    expect(lockout.remainingMs).toBe(20_000);
    expect(lockout.padClosed).toBe(true);
  });

  it("a read that comes back after the entry's own result is dropped", async () => {
    let answer!: (v: unknown) => void;
    mockReadLockout.mockReturnValue(new Promise(r => (answer = r)));
    await act(async () => {
      root.render(React.createElement(Probe));
    });
    await act(async () => lockout.setFromEntry(T0 + 30_000));
    await act(async () => {
      answer({ kind: "open" });
    });
    await settle();
    expect(lockout.remainingMs).toBe(30_000);
    expect(lockout.padClosed).toBe(true);
  });

  it("an unmounted pad is not written to by a late read", async () => {
    let answer!: (v: unknown) => void;
    mockReadLockout.mockReturnValue(new Promise(r => (answer = r)));
    await act(async () => {
      root.render(React.createElement(Probe));
    });
    await act(async () => root.unmount());
    root = createRoot(fakeContainer());
    await act(async () => {
      answer({ kind: "locked", retryAt: T0 + 5_000 });
    });
    await settle();
    expect(mockAppStateHandlers.size).toBe(0);
  });
});
