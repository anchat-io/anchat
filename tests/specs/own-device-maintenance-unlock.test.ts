/**
 * Device maintenance across the phone's unlock (`OwnDeviceMaintenance.tsx`), rendered with its
 * effects (react-dom/client over a stub container, as presence-lock-provider.test.ts does).
 *
 * A pass reads the seed, which opens only unlocked. A pass that met the lock is a wait, said at
 * info, and runs again at the unlock (the history key becoming readable, `onHistoryVaultUnlocked`),
 * exactly once; an unlock heard while a failing pass is still running is remembered, and the pass
 * runs again as soon as that one ends, not a minute later.
 *
 * The REAL component and the REAL signal; the stores, the lock state and the pass's own steps
 * are mocked.
 */
import * as React from "react";

const mockLoadSeed = jest.fn();
const mockMaintain = jest.fn(async () => ({ kind: "not-current", roster: "refused" }));

jest.mock("@/providers/BiometricAuthContext", () => ({
  useBiometricAuth: () => ({ isAuthenticated: true, isResolving: false, canGate: false }),
}));
jest.mock("@/shared/hooks/useAuthUser", () => ({ useAuthUser: () => ({ isAuthenticated: true }) }));
jest.mock("@/features/auth/appLock/appLockVisibility", () => ({
  isAppCovered: () => false,
  useAppLockActive: () => false,
}));
jest.mock("@/features/auth/appLock/lockAppStateSource", () => ({
  currentLockAppState: () => "active",
  subscribeLockAppState: () => () => undefined,
}));
jest.mock("@/calling/state/callStore", () => ({
  useCallStore: () => false,
  selectCallSurfaceCoversApp: () => false,
}));
jest.mock("@/state/stores/authStore", () => ({
  authStore: { getState: () => ({ userId: "u1", rootId: "r1" }) },
}));
jest.mock("@/shared/alert", () => ({ showAlert: () => undefined }));
jest.mock("@/infrastructure/logger", () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock("@/infrastructure/CompositionRoot", () => ({
  tryGetLocalFirstInfra: () => ({
    emitter: { on: () => () => undefined },
    serverClock: { nowMs: () => 0 },
  }),
}));
jest.mock("@/presentation/hooks/useInfraReactivity", () => ({ useInfraTick: () => 0 }));
jest.mock("@/data/crypto/mnemonic/SeedStorage", () => ({
  SeedStorage: { loadSeed: (rootId: string) => mockLoadSeed(rootId) },
}));
jest.mock("@/data/crypto/v2/deviceInstallId", () => ({ readDeviceInstallId: async () => "dev-1" }));
jest.mock("@/data/crypto/v2/secretStore", () => ({
  getWrapKey: async () => new Uint8Array(32),
  keychainDeliveryKeyStore: () => ({}),
}));
jest.mock("@/core/use-cases/deviceIdentity/maintainOwnDevice", () => ({
  maintainOwnDevice: () => mockMaintain(),
}));
jest.mock("@/features/settings/services/lapseWarnings", () => ({
  scheduleLapseWarnings: async () => 0,
  cancelLapseWarnings: async () => undefined,
}));
jest.mock("@/core/use-cases/deviceIdentity/reviewOwnRoster", () => ({
  OWN_PRIMARY_MOVED: "own_primary_moved",
  OWN_CREDENTIAL_RENEWED: "own_credential_renewed",
}));
jest.mock("@/features/settings/services/ownDeviceText", () => ({
  describePrimaryMove: () => ({}),
}));
jest.mock("@/core/use-cases/deviceIdentity/ownDeviceFacts", () => ({
  recordedPrimaryDeviceId: async () => null,
  presentedCredentialExpiry: async () => null,
}));

import { OwnDeviceMaintenance } from "@/providers/OwnDeviceMaintenance";
import { emitHistoryVaultUnlocked } from "@/data/crypto/v2/historyUnlockSignal";
import { KeychainLockedError } from "@/shared/keychain/keychainLock";
import { logger } from "@/infrastructure/logger";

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

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 60; i++) await Promise.resolve();
  });
}

let root: { render(el: React.ReactElement): void; unmount(): void };
let now = 1_000_000;
let dateNow: jest.SpyInstance;

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as { window?: unknown }).window = { event: undefined, HTMLIFrameElement: class {} };
  // Each spec an hour after the last: the ten-minute interval never carries over.
  now += 60 * 60 * 1000;
  dateNow = jest.spyOn(Date, "now").mockImplementation(() => now);
  mockLoadSeed.mockReset();
  mockMaintain.mockClear();
  jest.mocked(logger.info).mockClear();
  jest.mocked(logger.warn).mockClear();
  root = createRoot(fakeContainer());
});

afterEach(async () => {
  await act(async () => root.unmount());
  dateNow.mockRestore();
});

async function mount(): Promise<void> {
  await act(async () => {
    root.render(React.createElement(OwnDeviceMaintenance));
  });
  await settle();
}

async function unlockSignal(): Promise<void> {
  await act(async () => {
    emitHistoryVaultUnlocked("r1");
  });
  await settle();
}

describe("5. callers: device maintenance", () => {
  it("5.7 a pass that met the lock is a wait at info, and runs again at the unlock, once", async () => {
    mockLoadSeed.mockRejectedValueOnce(new KeychainLockedError());
    mockLoadSeed.mockResolvedValue(new Uint8Array(64));
    await mount();
    expect(mockLoadSeed).toHaveBeenCalledTimes(1);
    // MUTATION: the lock said as a failure — a WARN on every locked foreground.
    expect(logger.warn).not.toHaveBeenCalledWith("ownDevice.maintenance_failed", expect.anything());
    expect(logger.info).toHaveBeenCalledWith("ownDevice.maintenance_waits_unlock", {
      userId: "u1",
    });
    await unlockSignal();
    // MUTATION: the signal not heard — the pass waits a minute for the present tick.
    expect(mockLoadSeed).toHaveBeenCalledTimes(2);
    expect(mockMaintain).toHaveBeenCalledTimes(1);
    // A second signal for the same unlock runs nothing: the pass went through.
    await unlockSignal();
    expect(mockLoadSeed).toHaveBeenCalledTimes(2);
  });

  it("5.8 the unlock heard while a failing pass runs: the pass runs again as it ends", async () => {
    let fail!: (err: unknown) => void;
    mockLoadSeed.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    mockLoadSeed.mockResolvedValue(new Uint8Array(64));
    await mount();
    expect(mockLoadSeed).toHaveBeenCalledTimes(1);
    await unlockSignal();
    // The pass is still running: the signal's own run is dropped by it.
    expect(mockLoadSeed).toHaveBeenCalledTimes(1);
    await act(async () => fail(new KeychainLockedError()));
    await settle();
    // MUTATION: the bump not remembered — the rerun waits for the minute's tick.
    expect(mockLoadSeed).toHaveBeenCalledTimes(2);
    expect(mockMaintain).toHaveBeenCalledTimes(1);
  });

  it("5.9 a real failure keeps its WARN", async () => {
    mockLoadSeed.mockRejectedValueOnce(new Error("the keychain item is damaged"));
    await mount();
    expect(logger.warn).toHaveBeenCalledWith("ownDevice.maintenance_failed", {
      userId: "u1",
      error: "the keychain item is damaged",
    });
  });
});
