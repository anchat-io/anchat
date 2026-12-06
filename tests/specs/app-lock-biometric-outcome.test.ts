/**
 * A failed Face ID showed as a red ERROR in development (i13c):
 * iOS answers `"unknown: <code>, <description>"` for every LAError code
 * expo-local-authentication does not map, the unlock compared `"unknown"`
 * exactly, and every such code (and every declared code it did not list) was
 * thrown and logged as an ERROR with the library's raw string on screen.
 *
 * The classifier (`biometricOutcome.ts`) names each answer; the provider's
 * `authenticate` logs it at its level, shows its text and, where the device may
 * no longer authenticate its owner, reads the lock again — never unlocking and
 * never writing the method. Harness as app-lock-call-release.test.ts.
 */
import * as React from "react";
import type { LocalAuthenticationResult } from "expo-local-authentication";
import { lockStanding } from "@/shared/presenceGate";

const mockAuth: { result: unknown; level: () => Promise<number> } = {
  result: { success: true },
  level: async () => 2,
};
const mockSettingsRead = jest.fn();
const mockSettingsWrite = jest.fn();
const mockPlatform = { OS: "ios" as string };

jest.mock("react-native", () => {
  const actual = jest.requireActual("react-native");
  return {
    ...actual,
    get Platform() {
      return { ...actual.Platform, OS: mockPlatform.OS };
    },
  };
});
jest.mock("expo-local-authentication", () => ({
  hasHardwareAsync: async () => true,
  isEnrolledAsync: async () => true,
  getEnrolledLevelAsync: () => mockAuth.level(),
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
  authenticateAsync: async () => mockAuth.result,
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
  subscribeLockAppState: () => () => undefined,
}));
jest.mock("@/features/auth/appLock/appLockSettings", () => ({
  getActiveAppLockSettings: (...a: unknown[]) => mockSettingsRead(...a),
  setAppLockSettings: (...a: unknown[]) => mockSettingsWrite(...a),
  updateAppLockSettings: (...a: unknown[]) => mockSettingsWrite(...a),
  clearAppLockSettings: (...a: unknown[]) => mockSettingsWrite(...a),
}));
jest.mock("@/features/auth/appLock/clearAppLockState", () => ({
  finishPendingLockClears: async () => undefined,
}));
jest.mock("@/features/auth/appLock/pinLock", () => ({ getPinLength: async () => 4 }));
jest.mock("@/features/auth/appLock/pinUnlock", () => ({
  verifyPinOrUnreadable: async () => ({ kind: "fail" }),
}));
jest.mock("@/features/auth/appLock/appLockDestruct", () => ({
  runDestruct: async () => undefined,
  forgetDeviceAccount: async () => undefined,
}));
jest.mock("@/features/auth/appLock/appLockVisibility", () => ({
  holdDuressCover: () => undefined,
}));

import { logger } from "@/infrastructure/logger";
import {
  BIOMETRIC_CANCELLED_TEXT,
  BIOMETRIC_FAILED_TEXT,
  BIOMETRIC_LOCKOUT_TEXT,
  BIOMETRIC_UNVERIFIED_TEXT,
  classifyBiometricResult,
  type BiometricOutcome,
} from "@/features/auth/appLock/biometricOutcome";
import { BiometricAuthProvider, useBiometricAuth } from "@/providers/BiometricAuthContext";
import { authStore } from "@/state/stores/authStore";

const fail = (error: string, warning?: string): LocalAuthenticationResult =>
  ({ success: false, error, ...(warning === undefined ? {} : { warning }) }) as never;

type Row = [
  label: string,
  result: LocalAuthenticationResult,
  platform: "ios" | "android",
  expected: Omit<BiometricOutcome, "fields">,
];

const ev = (kind: string) => `appLock.biometric_${kind}`;
const silent = (kind: BiometricOutcome["kind"]) => ({
  kind,
  level: "info" as const,
  event: ev(kind),
  text: null,
  retryLockCheck: false,
});

const ROWS: Row[] = [
  [
    "user_cancel",
    fail("user_cancel"),
    "ios",
    {
      kind: "user_cancel",
      level: "info",
      event: ev("user_cancel"),
      text: BIOMETRIC_CANCELLED_TEXT,
      retryLockCheck: false,
    },
  ],
  [
    "user_fallback",
    fail("user_fallback"),
    "ios",
    {
      kind: "user_fallback",
      level: "info",
      event: ev("user_fallback"),
      text: BIOMETRIC_CANCELLED_TEXT,
      retryLockCheck: false,
    },
  ],
  [
    "lockout",
    fail("lockout"),
    "android",
    {
      kind: "lockout",
      level: "info",
      event: ev("lockout"),
      text: BIOMETRIC_LOCKOUT_TEXT,
      retryLockCheck: false,
    },
  ],
  ["app_cancel", fail("app_cancel"), "ios", silent("app_cancel")],
  ["system_cancel", fail("system_cancel"), "ios", silent("system_cancel")],
  [
    "iOS unknown: -1004",
    fail("unknown: -1004, User interaction is required."),
    "ios",
    silent("not_interactive"),
  ],
  [
    "iOS passcode_not_set",
    fail("passcode_not_set"),
    "ios",
    {
      kind: "no_device_credential",
      level: "warn",
      event: ev("no_device_credential"),
      text: null,
      retryLockCheck: true,
    },
  ],
  [
    "Android not_enrolled",
    fail("not_enrolled", "KeyguardManager#isDeviceSecure() returned false"),
    "android",
    {
      kind: "no_device_credential",
      level: "warn",
      event: ev("no_device_credential"),
      text: null,
      retryLockCheck: true,
    },
  ],
  [
    "iOS not_enrolled",
    fail("not_enrolled"),
    "ios",
    {
      kind: "biometric_unavailable",
      level: "warn",
      event: ev("biometric_unavailable"),
      text: BIOMETRIC_UNVERIFIED_TEXT,
      retryLockCheck: true,
    },
  ],
  [
    "not_available",
    fail("not_available"),
    "android",
    {
      kind: "biometric_unavailable",
      level: "warn",
      event: ev("biometric_unavailable"),
      text: BIOMETRIC_UNVERIFIED_TEXT,
      retryLockCheck: true,
    },
  ],
  [
    "authentication_failed",
    fail("authentication_failed"),
    "ios",
    {
      kind: "authentication_failed",
      level: "info",
      event: ev("authentication_failed"),
      text: BIOMETRIC_FAILED_TEXT,
      retryLockCheck: false,
    },
  ],
  ...(["timeout", "unable_to_process", "no_space", "invalid_context"] as const).map((code): Row => [
    code,
    fail(code),
    "android",
    {
      kind: "platform_refused",
      level: "warn",
      event: ev("platform_refused"),
      text: BIOMETRIC_UNVERIFIED_TEXT,
      retryLockCheck: false,
    },
  ]),
  [
    "Android bare unknown",
    fail("unknown", "Fingerprint operation canceled."),
    "android",
    {
      kind: "platform_refused",
      level: "warn",
      event: ev("platform_refused"),
      text: BIOMETRIC_UNVERIFIED_TEXT,
      retryLockCheck: false,
    },
  ],
  [
    "iOS unknown: -1000",
    fail("unknown: -1000, Authentication failure."),
    "ios",
    {
      kind: "unmapped",
      level: "warn",
      event: "appLock.biometric_unmapped",
      text: BIOMETRIC_UNVERIFIED_TEXT,
      retryLockCheck: false,
    },
  ],
  [
    "a value outside the union",
    fail("something_new"),
    "ios",
    {
      kind: "unrecognised",
      level: "warn",
      event: ev("unrecognised"),
      text: BIOMETRIC_UNVERIFIED_TEXT,
      retryLockCheck: false,
    },
  ],
];

describe("classifyBiometricResult", () => {
  it.each(ROWS)("%s", (_label, result, platform, expected) => {
    const { fields: _fields, ...named } = classifyBiometricResult(result, platform);
    expect(named).toEqual(expected);
  });

  it("success is its own outcome", () => {
    expect(classifyBiometricResult({ success: true }, "ios").kind).toBe("success");
  });

  it("every outcome that is not a cancel by the app or system sets a text", () => {
    for (const [, result, platform, expected] of ROWS) {
      const o = classifyBiometricResult(result, platform);
      const quiet = ["app_cancel", "system_cancel", "not_interactive", "no_device_credential"];
      if (!quiet.includes(expected.kind)) expect(o.text).not.toBeNull();
    }
  });

  it("no library string is ever the text", () => {
    for (const [, result, platform] of ROWS) {
      const o = classifyBiometricResult(result, platform);
      if (result.success || o.text === null) continue;
      expect(o.text).not.toContain(result.error);
      if (result.warning) expect(o.text).not.toContain(result.warning);
    }
  });

  it("the iOS unmapped code is parsed into code and description", () => {
    expect(
      classifyBiometricResult(fail("unknown: -1000, Authentication failure."), "ios").fields,
    ).toEqual({
      code: -1000,
      description: "Authentication failure.",
    });
  });

  it("Android's bare unknown logs its warning (errString)", () => {
    expect(
      classifyBiometricResult(fail("unknown", "Fingerprint operation canceled."), "android").fields,
    ).toEqual({ code: "unknown", warning: "Fingerprint operation canceled." });
  });

  it("a value outside the union is logged raw", () => {
    expect(classifyBiometricResult(fail("something_new"), "ios").fields).toEqual({
      raw: "something_new",
    });
  });
});

// ── The provider's authenticate ───────────────────────────────────────────────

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

let root: { render(el: React.ReactElement): void; unmount(): void };

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  });
}

async function mountLocked(): Promise<void> {
  setAuth({ rootId: "root-a", userId: "user-a" });
  await act(async () => {
    root.render(React.createElement(BiometricAuthProvider, null, React.createElement(Probe)));
  });
  await settle();
  expect(ctx.method).toBe("biometric");
  expect(ctx.isAuthenticated).toBe(false);
}

async function authenticate(): Promise<boolean> {
  let ok = false;
  await act(async () => {
    ok = await ctx.authenticate();
  });
  await settle();
  return ok;
}

// Read at use: the suite's setup installs the logger spies in a beforeAll.
const log = {
  get info() {
    return logger.info as unknown as jest.Mock;
  },
  get warn() {
    return logger.warn as unknown as jest.Mock;
  },
  get error() {
    return logger.error as unknown as jest.Mock;
  },
};
const events = (level: keyof typeof log) => log[level].mock.calls.map(c => c[0]);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  mockPlatform.OS = "ios";
  mockAuth.level = async () => 2;
  mockAuth.result = { success: true };
  mockSettingsRead.mockReset();
  mockSettingsRead.mockResolvedValue({
    method: "biometric",
    requireUnlock: "immediately",
    destruct: {},
  });
  mockSettingsWrite.mockReset();
  log.info.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
  lockStanding.setReturnProbe(null);
  lockStanding.set("resolving");
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
});

describe("authenticate: each outcome at its level, with its text", () => {
  it("iOS unknown: -1000 is warn biometric_unmapped, never error, with the neutral text", async () => {
    await mountLocked();
    mockAuth.result = fail("unknown: -1000, Authentication failure.");
    expect(await authenticate()).toBe(false);
    expect(log.warn).toHaveBeenCalledWith("appLock.biometric_unmapped", {
      code: -1000,
      description: "Authentication failure.",
    });
    expect(log.error).not.toHaveBeenCalled();
    expect(ctx.error).toBe(BIOMETRIC_UNVERIFIED_TEXT);
    expect(ctx.isAuthenticated).toBe(false);
  });

  it("iOS unknown: -1004 is silent", async () => {
    await mountLocked();
    mockAuth.result = fail("unknown: -1004, User interaction is required.");
    expect(await authenticate()).toBe(false);
    expect(events("info")).toContain("appLock.biometric_not_interactive");
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
    expect(ctx.error).toBeNull();
  });

  it("Android's bare unknown is warn with its warning", async () => {
    mockPlatform.OS = "android";
    await mountLocked();
    mockAuth.result = fail("unknown", "Fingerprint operation canceled.");
    expect(await authenticate()).toBe(false);
    expect(log.warn).toHaveBeenCalledWith("appLock.biometric_platform_refused", {
      code: "unknown",
      warning: "Fingerprint operation canceled.",
    });
    expect(log.error).not.toHaveBeenCalled();
    expect(ctx.error).toBe(BIOMETRIC_UNVERIFIED_TEXT);
  });

  it("authentication_failed is info with the method-neutral text", async () => {
    await mountLocked();
    mockAuth.result = fail("authentication_failed");
    await authenticate();
    expect(events("info")).toContain("appLock.biometric_authentication_failed");
    expect(log.error).not.toHaveBeenCalled();
    expect(ctx.error).toBe(BIOMETRIC_FAILED_TEXT);
  });

  it("no outcome puts a library string on screen", async () => {
    await mountLocked();
    for (const [, result, platform] of ROWS) {
      if (result.success) continue;
      mockPlatform.OS = platform;
      mockAuth.result = result;
      await authenticate();
      const shown = ctx.error;
      const allowed = [
        null,
        BIOMETRIC_CANCELLED_TEXT,
        BIOMETRIC_LOCKOUT_TEXT,
        BIOMETRIC_FAILED_TEXT,
        BIOMETRIC_UNVERIFIED_TEXT,
      ];
      expect(allowed).toContain(shown);
    }
    expect(log.error).not.toHaveBeenCalled();
  });
});

describe("authenticate: no device credential reads the lock again, and only reads", () => {
  it.each([
    ["iOS passcode_not_set", "ios", fail("passcode_not_set")],
    [
      "Android not_enrolled",
      "android",
      fail("not_enrolled", "KeyguardManager#isDeviceSecure() returned false"),
    ],
  ] as const)("%s", async (_label, os, result) => {
    mockPlatform.OS = os;
    await mountLocked();
    const readsBefore = mockSettingsRead.mock.calls.length;
    mockAuth.result = result;

    expect(await authenticate()).toBe(false);

    expect(log.warn).toHaveBeenCalledWith(
      "appLock.biometric_no_device_credential",
      expect.objectContaining({ code: result.success ? "" : result.error }),
    );
    // The lock was read again (retryLockCheck → apply), and nothing else.
    expect(mockSettingsRead.mock.calls.length).toBeGreaterThan(readsBefore);
    expect(mockSettingsWrite).not.toHaveBeenCalled();
    // The prompt's word alone neither unlocks nor changes the method: the level
    // still answers a passcode, so the lock stands.
    expect(ctx.isAuthenticated).toBe(false);
    expect(ctx.method).toBe("biometric");
    expect(ctx.error).toBeNull();
  });
});

describe("authenticate: a thrown call is a defect, shown neutrally", () => {
  it("is logged error, and the screen gets the neutral text, never the raw message", async () => {
    await mountLocked();
    mockAuth.level = async () => {
      throw new Error("Canceled authentication due to an internal error");
    };
    expect(await authenticate()).toBe(false);
    expect(log.error).toHaveBeenCalledWith("appLock.biometric_error", {
      err: "Canceled authentication due to an internal error",
    });
    expect(ctx.error).toBe(BIOMETRIC_UNVERIFIED_TEXT);
  });

  it("a thrown 'User interaction required' stays quiet", async () => {
    await mountLocked();
    mockAuth.level = async () => {
      throw new Error("User interaction required");
    };
    expect(await authenticate()).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
    expect(events("info")).toContain("appLock.biometric_threw_not_interactive");
    expect(ctx.error).toBeNull();
  });
});
