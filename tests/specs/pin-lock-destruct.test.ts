/**
 * The PIN keeps its lockout when a destruct cannot erase anything yet, and a
 * duress PIN counts exactly like a wrong one.
 *
 * A Vanish with no connection wipes nothing; past the failed-attempts
 * threshold `verifyPin` used to stop arming the lockout on the assumption that
 * the wipe had happened — unlimited guesses on the phone that asked to be
 * wiped. And the screen shows an unrun duress as a wrong PIN, so the count it
 * shows must be the one a wrong PIN would have left.
 */
import { randomBytes as nodeRandomBytes } from "crypto";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  jest.isolateModules(() => {
    pin = require("@/features/auth/appLock/pinLock");
    settings = require("@/features/auth/appLock/appLockSettings");
  });
  return { pin, settings };
}

afterEach(() => jest.resetModules());

const ROOT = "root-pin";

async function configured(after: 5 | 10 | 15) {
  const t = setup();
  await t.pin.setPin(ROOT, "1234", 4);
  await t.pin.setDuressPin(ROOT, "9999");
  await t.settings.updateAppLockSettings(ROOT, {
    destruct: {
      onFails: { enabled: true, after, action: "vanish" },
      duress: { enabled: true, action: "vanish" },
    },
  });
  return t;
}

it("keeps arming the lockout past the destruct threshold", async () => {
  const t = await configured(5);
  const now = 1_000_000;
  const results = [];
  for (let i = 0; i < 5; i++) results.push(await t.pin.verifyPin(ROOT, "0000", now));
  // The 5th wrong PIN reaches the threshold AND the first lockout.
  expect(results[4].kind).toBe("destruct");
  // Within the lockout, even the real PIN is not checked.
  expect(await t.pin.verifyPin(ROOT, "1234", now + 1_000)).toMatchObject({ kind: "lockedOut" });
});

it("counts a duress PIN as a wrong attempt, with the count a wrong PIN leaves", async () => {
  const t = await configured(10);
  const now = 2_000_000;
  await t.pin.verifyPin(ROOT, "0000", now);
  expect(await t.pin.verifyPin(ROOT, "9999", now)).toEqual({
    kind: "duress",
    action: "vanish",
    attempts: 2,
    remaining: 8,
    retryAt: null,
    thresholdAction: null,
  });
  // And the next wrong PIN continues from there.
  expect(await t.pin.verifyPin(ROOT, "0000", now)).toMatchObject({ kind: "fail", attempts: 3 });
});

it("still unlocks with the real PIN and resets the count", async () => {
  const t = await configured(10);
  const now = 3_000_000;
  await t.pin.verifyPin(ROOT, "9999", now);
  expect(await t.pin.verifyPin(ROOT, "1234", now)).toEqual({ kind: "ok" });
  expect(await t.pin.verifyPin(ROOT, "0000", now)).toMatchObject({ attempts: 1 });
});

it("carries the threshold's action when a duress PIN is the attempt that reaches it", async () => {
  // A wrong PIN there runs the failed-attempts action; a duress PIN must never
  // do less.
  const t = setup();
  await t.pin.setPin(ROOT, "1234", 4);
  await t.pin.setDuressPin(ROOT, "9999");
  await t.settings.updateAppLockSettings(ROOT, {
    destruct: {
      onFails: { enabled: true, after: 5, action: "forgetDevice" },
      duress: { enabled: true, action: "vanish" },
    },
  });
  const now = 4_000_000;
  for (let i = 0; i < 4; i++) await t.pin.verifyPin(ROOT, "0000", now);
  expect(await t.pin.verifyPin(ROOT, "9999", now)).toMatchObject({
    kind: "duress",
    action: "vanish",
    attempts: 5,
    thresholdAction: "forgetDevice",
  });
});
