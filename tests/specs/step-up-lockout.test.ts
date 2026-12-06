/**
 * What a step-up PIN entry hands the pad. The lockout is an instant
 * (`retryAt`), never a sentence built once; the pad counts it down (see
 * step-up-lockout-pad.test.ts). Real pinLock over the Keychain stub.
 */
import { randomBytes as nodeRandomBytes } from "crypto";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

const T0 = 10_000_000;
const ROOT = "root-step-up-lockout";
const FAIL_KEY = `applock.pinfail.${ROOT}`;
const REFUSED = "errSecInteractionNotAllowed";

// ── Layer 1: what a PIN entry hands the pad ──────────────────────────────────

function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let step!: typeof import("@/features/auth/stepUp/stepUpPin");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let secure!: {
    __store: Map<string, string>;
    __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
  };
  jest.isolateModules(() => {
    pin = require("@/features/auth/appLock/pinLock");
    step = require("@/features/auth/stepUp/stepUpPin");
    settings = require("@/features/auth/appLock/appLockSettings");
    secure = require("expo-secure-store");
  });
  return { pin, step, settings, secure };
}

async function withPin(opts: { duress?: boolean; destructAfter?: 5 | 10 | 15 } = {}) {
  const t = setup();
  await t.pin.setPin(ROOT, "1234", 4);
  if (opts.duress) await t.pin.setDuressPin(ROOT, "9999");
  await t.settings.updateAppLockSettings(ROOT, {
    method: "pin",
    destruct: {
      onFails: opts.destructAfter
        ? { enabled: true, after: opts.destructAfter, action: "forgetDevice" }
        : { enabled: false, after: 10, action: "forgetDevice" },
      duress: { enabled: !!opts.duress, action: "forgetDevice" },
    },
  });
  return t;
}

describe("the entry's outcome carries the lockout as an instant", () => {
  let dateNow: jest.SpyInstance;
  beforeEach(() => {
    dateNow = jest.spyOn(Date, "now").mockImplementation(() => T0);
  });
  afterEach(() => {
    dateNow.mockRestore();
    jest.resetModules();
  });

  it("the 4th wrong PIN starts no lockout, the 5th carries the one it wrote (no string)", async () => {
    const t = await withPin();
    for (let i = 1; i <= 4; i++) {
      expect(await t.step.checkStepUpPin(ROOT, "0000")).toMatchObject({
        kind: "retry",
        retryAt: null,
      });
    }
    const fifth = await t.step.checkStepUpPin(ROOT, "0000");
    expect(fifth).toEqual({ kind: "retry", message: "Wrong PIN", retryAt: T0 + 30_000 });
    expect(JSON.parse(t.secure.__store.get(FAIL_KEY) as string).lockedUntil).toBe(T0 + 30_000);
    // Nothing in the outcome is a countdown sentence.
    expect(JSON.stringify(fifth)).not.toMatch(/Try again in/);
  });

  it("an entry refused by a lockout already running is not a wrong PIN: its own kind, the instant", async () => {
    const t = await withPin();
    for (let i = 1; i <= 5; i++) await t.step.checkStepUpPin(ROOT, "0000");
    // The pad is shut, but were it open the judge still refuses, even the real PIN.
    dateNow.mockImplementation(() => T0 + 1_000);
    expect(await t.step.checkStepUpPin(ROOT, "1234")).toEqual({
      kind: "lockedOut",
      retryAt: T0 + 30_000,
    });
  });

  it("a duress PIN at the 5th attempt reads exactly as a wrong PIN, lockout included", async () => {
    const wrong = await withPin({ duress: true, destructAfter: 10 });
    let wrongRes: unknown;
    for (let i = 1; i <= 5; i++) wrongRes = await wrong.step.checkStepUpPin(ROOT, "0000");
    jest.resetModules();

    const duress = await withPin({ duress: true, destructAfter: 10 });
    for (let i = 1; i <= 4; i++) await duress.step.checkStepUpPin(ROOT, "0000");
    const duressRes = await duress.step.checkStepUpPin(ROOT, "9999");
    expect(duressRes).toEqual(wrongRes);
    expect(duressRes).toMatchObject({ kind: "retry", retryAt: T0 + 30_000 });
  });

  it("a PIN that matches passes; a destruct threshold still destructs", async () => {
    const ok = await withPin();
    expect(await ok.step.checkStepUpPin(ROOT, "1234")).toEqual({ kind: "ok" });
    jest.resetModules();

    const d = await withPin({ destructAfter: 5 });
    let res: unknown;
    for (let i = 1; i <= 5; i++) res = await d.step.checkStepUpPin(ROOT, "0000");
    expect(res).toEqual({ kind: "destruct", action: "forgetDevice" });
  });

  it("a PIN check that cannot run is 'unreadable', never a wrong PIN and never a pass", async () => {
    const t = await withPin();
    t.secure.__failReads(REFUSED, FAIL_KEY);
    expect(await t.step.checkStepUpPin(ROOT, "1234")).toEqual({ kind: "unreadable" });
  });
});
