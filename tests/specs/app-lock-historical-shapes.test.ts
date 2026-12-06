/**
 * An upgrade must never lock an existing user out.
 *
 * The reader now refuses a settings record that is not one this app wrote
 * (appLockSettings.ts), so every record any build of this repository EVER wrote
 * has to read correctly. Found by reading the history of appLockSettings.ts,
 * pinLock.ts and types.ts (from the first build to the one
 * that deleted the legacy migration):
 *
 *   1. SETTINGS record (SecureStore `applock.settings.<rootId>`). Written only by
 *      `setAppLockSettings` as the WHOLE `AppLockSettings` object, from the first build
 *      to today. The shape never changed: `method` in off|biometric|pin,
 *      `requireUnlock` in immediately|1min|5min, `destruct.onFails` {enabled,
 *      after in 5|10|15, action}, `destruct.duress` {enabled, action}, action in
 *      forgetDevice|vanish. No build wrote a record without `method`.
 *   2. The LEGACY MIGRATION (the first build until its removal) wrote `{ ...DEFAULTS, method }`
 *      with method "off" or "biometric": the same whole shape.
 *   3. BEFORE App Lock, and for any account the migration never reached, there is
 *      NO settings record: the device-global `@biometric_enabled` flag lived in
 *      AsyncStorage, not in this key. Absent reads as the defaults (off), never as
 *      damage.
 *   4. PIN record `applock.pin.<rootId>`: `{ saltHex, hashHex, length 4|6,
 *      iterations }` (PBKDF2), from the first build until the hardware-bound PIN check.
 *      The duress record has no length. This one is the exception to "every
 *      shape reads": it can never be checked again, so it is refused BY NAME
 *      (`pin.record_outdated`), never read as damage and never as a wrong PIN;
 *      the PIN is set again (devnet was reset for the change, nothing migrates).
 *   5. FAIL COUNTER `applock.pinfail.<rootId>`: `{ attempts, lockedUntil }`, both
 *      numbers; the failed-attempts threshold wrote `lockedUntil: 0`.
 *
 * Each literal below is such a record, as the code at that commit would have
 * serialised it.
 */
import { randomBytes as nodeRandomBytes } from "crypto";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

interface SecureStub {
  __store: Map<string, string>;
}

function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let secure!: SecureStub;
  jest.isolateModules(() => {
    settings = require("@/features/auth/appLock/appLockSettings");
    pin = require("@/features/auth/appLock/pinLock");
    secure = require("expo-secure-store");
  });
  return { settings, pin, secure };
}

afterEach(() => jest.resetModules());

const ROOT = "root-historical";
const SETTINGS_KEY = `applock.settings.${ROOT}`;
const PIN_KEY = `applock.pin.${ROOT}`;
const FAIL_KEY = `applock.pinfail.${ROOT}`;

const OFF_DEFAULTS =
  '{"method":"off","requireUnlock":"immediately","destruct":{"onFails":{"enabled":false,"after":10,"action":"forgetDevice"},"duress":{"enabled":false,"action":"forgetDevice"}}}';

describe("every settings record an earlier build wrote reads correctly", () => {
  it("shape 1, the first build's default: method off with the default destruct config", async () => {
    const t = setup();
    t.secure.__store.set(SETTINGS_KEY, OFF_DEFAULTS);
    expect(await t.settings.getAppLockSettings(ROOT)).toEqual(t.settings.DEFAULT_APP_LOCK_SETTINGS);
  });

  it("shape 1, a biometric lock with each require-unlock timing", async () => {
    const t = setup();
    for (const requireUnlock of ["immediately", "1min", "5min"]) {
      t.secure.__store.set(
        SETTINGS_KEY,
        `{"method":"biometric","requireUnlock":"${requireUnlock}","destruct":{"onFails":{"enabled":false,"after":10,"action":"forgetDevice"},"duress":{"enabled":false,"action":"forgetDevice"}}}`,
      );
      expect(await t.settings.getAppLockSettings(ROOT)).toMatchObject({
        method: "biometric",
        requireUnlock,
      });
    }
  });

  it("shape 1, a PIN lock with both destruct triggers on, every threshold and both actions", async () => {
    const t = setup();
    for (const after of [5, 10, 15]) {
      for (const action of ["forgetDevice", "vanish"]) {
        t.secure.__store.set(
          SETTINGS_KEY,
          `{"method":"pin","requireUnlock":"5min","destruct":{"onFails":{"enabled":true,"after":${after},"action":"${action}"},"duress":{"enabled":true,"action":"${action}"}}}`,
        );
        expect(await t.settings.getAppLockSettings(ROOT)).toEqual({
          method: "pin",
          requireUnlock: "5min",
          destruct: {
            onFails: { enabled: true, after, action },
            duress: { enabled: true, action },
          },
        });
      }
    }
  });

  it("shape 2, the legacy biometric migration's record ({...DEFAULTS, method}) for both outcomes", async () => {
    const t = setup();
    for (const method of ["off", "biometric"]) {
      t.secure.__store.set(
        SETTINGS_KEY,
        `{"method":"${method}","requireUnlock":"immediately","destruct":{"onFails":{"enabled":false,"after":10,"action":"forgetDevice"},"duress":{"enabled":false,"action":"forgetDevice"}}}`,
      );
      expect((await t.settings.getAppLockSettings(ROOT)).method).toBe(method);
    }
  });

  it("shape 3, no record at all (before App Lock, or never migrated) reads as the defaults, not as damage", async () => {
    const t = setup();
    expect(await t.settings.getAppLockSettings(ROOT)).toEqual(t.settings.DEFAULT_APP_LOCK_SETTINGS);
  });

  it("a record with an extra field (a newer build's) still reads, the extra ignored", async () => {
    const t = setup();
    t.secure.__store.set(
      SETTINGS_KEY,
      '{"method":"pin","requireUnlock":"1min","somethingNew":true,"destruct":{"onFails":{"enabled":false,"after":10,"action":"forgetDevice"},"duress":{"enabled":false,"action":"forgetDevice"}}}',
    );
    expect((await t.settings.getAppLockSettings(ROOT)).method).toBe("pin");
  });

  it("a record missing requireUnlock or destruct (never written, but harmless) reads with the defaults", async () => {
    const t = setup();
    t.secure.__store.set(SETTINGS_KEY, '{"method":"pin"}');
    expect(await t.settings.getAppLockSettings(ROOT)).toEqual({
      ...t.settings.DEFAULT_APP_LOCK_SETTINGS,
      method: "pin",
    });
  });
});

describe("the PIN record and the fail counter an earlier build wrote", () => {
  const pinRecord = (length: 4 | 6) =>
    `{"saltHex":"00112233445566778899aabbccddeeff","hashHex":"${"ab".repeat(32)}","length":${length},"iterations":5000}`;

  it("shape 4, a 4-digit and a 6-digit PBKDF2 PIN record, is refused by name (pin.record_outdated)", async () => {
    const t = setup();
    for (const length of [4, 6] as const) {
      t.secure.__store.set(PIN_KEY, pinRecord(length));
      const err = await t.pin.getPinLength(ROOT).catch((e: unknown) => e);
      expect(err).toMatchObject({ name: "PinRecordOutdatedError", code: "pin.record_outdated" });
      // Not counted, not compared: the entry is refused before an attempt is spent.
      await expect(t.pin.verifyPin(ROOT, "1234", 1)).rejects.toMatchObject({
        code: "pin.record_outdated",
      });
      expect(t.secure.__store.has(FAIL_KEY)).toBe(false);
    }
  });

  it("shape 4's duress record is refused by name when a duress check reaches it", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "1234", 4);
    await t.settings.updateAppLockSettings(ROOT, {
      destruct: {
        onFails: { enabled: false, after: 10, action: "forgetDevice" },
        duress: { enabled: true, action: "forgetDevice" },
      },
    });
    t.secure.__store.set(
      `applock.duress.${ROOT}`,
      `{"saltHex":"00112233445566778899aabbccddeeff","hashHex":"${"ab".repeat(32)}","iterations":5000}`,
    );
    await expect(t.pin.verifyPin(ROOT, "0000", 1)).rejects.toMatchObject({
      code: "pin.record_outdated",
    });
    // The wrong PIN was counted before the duress record was read.
    expect(JSON.parse(t.secure.__store.get(FAIL_KEY) ?? "{}")).toMatchObject({ attempts: 1 });
  });

  it("shape 5, the fail counter as the first build wrote it: running, locked out, and the threshold write", async () => {
    const t = setup();
    const NOW = 1_800_000_000_000;
    // Nothing stored: a PIN that was never failed.
    await t.pin.setPin(ROOT, "1234", 4);
    expect(await t.pin.verifyPin(ROOT, "0000", NOW)).toMatchObject({ kind: "fail", attempts: 1 });

    t.secure.__store.set(FAIL_KEY, '{"attempts":2,"lockedUntil":0}');
    expect(await t.pin.verifyPin(ROOT, "0000", NOW)).toMatchObject({ kind: "fail", attempts: 3 });

    t.secure.__store.set(FAIL_KEY, `{"attempts":5,"lockedUntil":${NOW + 30_000}}`);
    expect(await t.pin.verifyPin(ROOT, "1234", NOW)).toEqual({
      kind: "lockedOut",
      retryAt: NOW + 30_000,
    });

    // The destruct threshold's own write: attempts at the limit, lockedUntil 0.
    t.secure.__store.set(FAIL_KEY, '{"attempts":10,"lockedUntil":0}');
    expect(await t.pin.verifyPin(ROOT, "1234", NOW)).toEqual({ kind: "ok" });
  });

  it("a fail counter without lockedUntil reads as 'not locked' (what the original reader did)", async () => {
    const t = setup();
    await t.pin.setPin(ROOT, "1234", 4);
    t.secure.__store.set(FAIL_KEY, '{"attempts":2}');
    expect(await t.pin.verifyPin(ROOT, "1234", 1)).toEqual({ kind: "ok" });
  });
});
