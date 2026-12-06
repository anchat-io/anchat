/**
 * The step-up prompt and the App Lock settings gate are the same PIN
 * asked outside the lock screen, and they share ONE entry (`useStepUpPinEntry`)
 * and one lockout view (`useStepUpLockout`). This file holds the entry, rendered
 * through react-dom against a fake container with a fake clock, and the wiring:
 * both screens draw from it and neither keeps a lockout sentence of its own.
 */
import * as React from "react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatUserError, pinCheckFailed } from "@/shared/errorMessages";
import {
  useStepUpPinEntry,
  type StepUpPinEntry,
  type StepUpPinEntryOptions,
} from "@/features/auth/stepUp/useStepUpPinEntry";

const mockAppStateHandlers = new Set<(next: string) => void>();
const mockReadLockout = jest.fn();
const mockCheck = jest.fn();

jest.mock("@/features/auth/appLock/pinUnlock", () => ({
  readPinLockoutOrUnreadable: (...args: unknown[]) => mockReadLockout(...args),
}));
jest.mock("@/features/auth/stepUp/stepUpPin", () => ({
  checkStepUpPin: (...args: unknown[]) => mockCheck(...args),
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
const ROOT = "root-step-up-entry";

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

let entry: StepUpPinEntry;
let opts: StepUpPinEntryOptions;
let root: { render(el: React.ReactElement): void; unmount(): void };

function Probe(): null {
  entry = useStepUpPinEntry(opts);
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
const enter = (pin = "0000") =>
  act(async () => {
    await entry.onComplete(pin);
  });
const mount = async () => {
  await act(async () => {
    root.render(React.createElement(Probe));
  });
  await settle();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  jest.useFakeTimers({ now: T0 });
  mockAppStateHandlers.clear();
  mockReadLockout.mockReset();
  mockCheck.mockReset();
  mockReadLockout.mockResolvedValue({ kind: "open" });
  opts = { rootId: ROOT, onOk: jest.fn(), onDestruct: jest.fn() };
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

describe("one entry for the step-up prompt and the settings gate", () => {
  it("five wrong PINs: the 5th shows the lockout at once, the pad shuts, the countdown moves, the pad reopens at 0", async () => {
    await mount();
    mockCheck.mockResolvedValue({ kind: "retry", message: "Wrong PIN", retryAt: null });
    for (let i = 0; i < 4; i++) await enter();
    expect(entry.lockout.padClosed).toBe(false);

    mockCheck.mockResolvedValue({ kind: "retry", message: "Wrong PIN", retryAt: T0 + 3_000 });
    await enter();
    expect(entry.line).toBe("Wrong PIN");
    expect(entry.shake).toBe(true);
    expect(entry.lockout.remainingMs).toBe(3_000);
    expect(entry.lockout.padClosed).toBe(true);

    await advance(1_000);
    expect(entry.lockout.remainingMs).toBe(2_000);
    expect(entry.lockout.padClosed).toBe(true);
    await advance(2_000);
    expect(entry.lockout.remainingMs).toBeNull();
    expect(entry.lockout.padClosed).toBe(false);
  });

  it("a lockout already running when the pad opens is shown on mount, and again on return to the foreground", async () => {
    mockReadLockout.mockResolvedValue({ kind: "locked", retryAt: T0 + 27_000 });
    await mount();
    expect(entry.lockout.remainingMs).toBe(27_000);
    expect(entry.lockout.padClosed).toBe(true);

    mockReadLockout.mockResolvedValue({ kind: "open" });
    await act(async () => {
      for (const h of [...mockAppStateHandlers]) h("active");
    });
    await settle();
    expect(entry.lockout.remainingMs).toBeNull();
    expect(entry.lockout.padClosed).toBe(false);
  });

  it("an entry refused by a running lockout is not a wrong PIN: the line keeps what it said", async () => {
    await mount();
    mockCheck.mockResolvedValue({
      kind: "retry",
      message: "Wrong PIN — 5 attempts left",
      retryAt: null,
    });
    await enter();
    mockCheck.mockResolvedValue({ kind: "lockedOut", retryAt: T0 + 30_000 });
    await enter();
    expect(entry.line).toBe("Wrong PIN — 5 attempts left");
    expect(entry.lockout.remainingMs).toBe(30_000);
    expect(entry.lockout.padClosed).toBe(true);
  });

  it("a check that could not run is the unreadable state: its own line, a shut pad, and Try Again reads again", async () => {
    await mount();
    mockCheck.mockResolvedValue({ kind: "unreadable" });
    await enter();
    expect(entry.line).toBe(formatUserError(pinCheckFailed));
    expect(entry.lockout.unreadable).toBe(true);
    expect(entry.lockout.padClosed).toBe(true);
    expect(opts.onOk).not.toHaveBeenCalled();

    await act(async () => {
      await entry.lockout.reread();
    });
    expect(entry.lockout.unreadable).toBe(false);
    expect(entry.lockout.padClosed).toBe(false);
  });

  it("an unreadable lockout read on open shuts the pad with the same line", async () => {
    mockReadLockout.mockResolvedValue({ kind: "unreadable" });
    await mount();
    expect(entry.line).toBe(formatUserError(pinCheckFailed));
    expect(entry.lockout.padClosed).toBe(true);
  });

  it("a match calls onOk; a destruct hands the caller the action", async () => {
    await mount();
    mockCheck.mockResolvedValue({ kind: "ok" });
    await enter("1234");
    expect(opts.onOk).toHaveBeenCalledTimes(1);

    mockCheck.mockResolvedValue({ kind: "destruct", action: "forgetDevice" });
    await enter();
    expect(opts.onDestruct).toHaveBeenCalledWith("forgetDevice");
  });

  it("a throw nobody named: the caller's onUnexpected, or else the unreadable state, never a pass", async () => {
    await mount();
    mockCheck.mockRejectedValue(new Error("boom"));
    await enter();
    expect(entry.lockout.unreadable).toBe(true);
    expect(opts.onOk).not.toHaveBeenCalled();
    await act(async () => root.unmount());

    const onUnexpected = jest.fn();
    opts = { ...opts, onUnexpected };
    root = createRoot(fakeContainer());
    await mount();
    await enter();
    expect(onUnexpected).toHaveBeenCalledTimes(1);
    expect(entry.lockout.unreadable).toBe(false);
  });
});

// ── Wiring: both screens draw from the shared entry ──────────────────────────

const ROOT_DIR = process.env.STEP_UP_WIRING_ROOT ?? join(__dirname, "..", "..");
const read = (path: string) => readFileSync(join(ROOT_DIR, path), "utf8");

describe("the settings gate and the step-up prompt are wired to the shared entry", () => {
  const gate = read("src/features/settings/screens/AppLockScreen.tsx");
  const host = read("src/features/auth/stepUp/StepUpHost.tsx");

  it.each([
    ["the settings gate", gate],
    ["the step-up prompt", host],
  ])(
    "%s takes its entry from useStepUpPinEntry and shuts the pad on the lockout",
    (_n, src) => {
      expect(src).toContain("useStepUpPinEntry({");
      expect(src).toContain("onComplete={entry.onComplete}");
      expect(src).toContain("disabled={lockout.padClosed}");
      expect(src).toContain("pinLockoutMessage(lockout.remainingMs)");
      expect(src).toContain("lockout.reread()");
    },
  );

  it.each([
    ["the settings gate", gate],
    ["the step-up prompt", host],
  ])("%s keeps no check of its own and no one-shot lockout sentence", (_n, src) => {
    expect(src).not.toContain("checkStepUpPin");
    expect(src).not.toMatch(/Date\.now\(\)\s*\)\s*\)/);
    expect(src).not.toContain("Try again in ");
  });
});
