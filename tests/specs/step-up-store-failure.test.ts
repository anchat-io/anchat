/**
 * "Every error answers no" holds for the step-up when a store read
 * throws.
 *
 * `requireStepUp` falls back to the App Lock PIN, and then to a warning, only on
 * a phone with no screen lock (level NONE). It reads the account's App Lock
 * settings to know which. While `getAppLockSettings` swallowed a failed read it
 * answered "off", and the step-up then offered "continue" past the unprotected
 * warning on a lock the owner HAD set but that could not be read. It now throws,
 * and the step-up's outer catch turns that into "no": nothing was asked, nothing
 * was passed.
 */
import { randomBytes as nodeRandomBytes } from "crypto";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

interface SecureStub {
  __store: Map<string, string>;
  __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
}

const ROOT = "root-step-up";

function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  // Platform: the PIN check asks which platform's hardware binds it (pinHardware.ts).
  jest.doMock("react-native", () => ({
    Keyboard: { dismiss: () => undefined },
    Platform: { OS: "ios" },
  }));
  jest.doMock("expo-local-authentication", () => ({
    SecurityLevel: { NONE: 0, SECRET: 1 },
    getEnrolledLevelAsync: async () => 0,
    authenticateAsync: async () => ({ success: true }),
  }));
  jest.doMock("@/state/stores/authStore", () => ({
    authStore: { getState: () => ({ rootId: ROOT, userId: "user" }) },
  }));
  let step!: typeof import("@/features/auth/stepUp/requireStepUp");
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let secure!: SecureStub;
  jest.isolateModules(() => {
    step = require("@/features/auth/stepUp/requireStepUp");
    pin = require("@/features/auth/appLock/pinLock");
    settings = require("@/features/auth/appLock/appLockSettings");
    secure = require("expo-secure-store");
  });
  const host = {
    askPin: jest.fn(async () => true),
    warnUnprotected: jest.fn(async () => "continue" as const),
    openAppLockSetup: jest.fn(),
    setBackgroundLockSuppressed: jest.fn(),
  };
  step.registerStepUpHost(host);
  return { step, pin, settings, secure, host };
}

afterEach(() => jest.resetModules());

const REFUSED = "errSecInteractionNotAllowed";

describe("requireStepUp denies when a store read throws", () => {
  it("control: a phone with no lock and no App Lock set offers the warning, and 'continue' passes", async () => {
    const t = setup();
    expect(await t.step.requireStepUp({ reason: "Send" })).toBe(true);
    expect(t.host.warnUnprotected).toHaveBeenCalledTimes(1);
  });

  it("the App Lock settings will not read: denied, no warning offered, no PIN pad", async () => {
    const t = setup();
    await t.settings.setAppLockSettings(ROOT, {
      ...t.settings.DEFAULT_APP_LOCK_SETTINGS,
      method: "pin",
    });
    t.secure.__failReads(REFUSED, "applock.settings");

    expect(await t.step.requireStepUp({ reason: "Send" })).toBe(false);
    expect(t.host.warnUnprotected).not.toHaveBeenCalled();
    expect(t.host.askPin).not.toHaveBeenCalled();
  });

  it("a damaged settings record: denied, no warning offered", async () => {
    const t = setup();
    t.secure.__store.set(`applock.settings.${ROOT}`, "{not json");
    expect(await t.step.requireStepUp({ reason: "Send" })).toBe(false);
    expect(t.host.warnUnprotected).not.toHaveBeenCalled();
  });

  it("a PIN account whose PIN record will not read: denied, no PIN pad", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "1234", 4);
    await t.settings.setAppLockSettings(ROOT, {
      ...t.settings.DEFAULT_APP_LOCK_SETTINGS,
      method: "pin",
    });
    t.secure.__failReads(REFUSED, "applock.pin.");

    expect(await t.step.requireStepUp({ reason: "Send" })).toBe(false);
    expect(t.host.askPin).not.toHaveBeenCalled();
    expect(t.host.warnUnprotected).not.toHaveBeenCalled();
  });

  it("control: the same PIN account with a readable record asks for the PIN", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "1234", 4);
    await t.settings.setAppLockSettings(ROOT, {
      ...t.settings.DEFAULT_APP_LOCK_SETTINGS,
      method: "pin",
    });
    expect(await t.step.requireStepUp({ reason: "Send" })).toBe(true);
    expect(t.host.askPin).toHaveBeenCalledTimes(1);
  });
});
