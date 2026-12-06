/**
 * A PIN record of the old shape, set again from the recovery phrase (`outdatedPinReset.ts`, `pinLock.resetOutdatedPin`).
 *
 * The PBKDF2 record a phone upgraded from an older build holds can never be
 * checked (`pin.record_outdated`), and the only way off its lock was removing
 * the account. Now the 12 words are checked against the seed this phone stores
 * (`SeedStorage.seedMatchesStored`) and a new PIN goes into the v2 record:
 *   - the right phrase: the v2 record is written, the counter reset, the new PIN
 *     unlocks, and an old-shape duress record (which could stop every later
 *     entry) is removed;
 *   - another account's phrase: refused by name, the old record untouched, and
 *     COUNTED AS A WRONG PIN IS — the same counter, the lockout every fifth, the
 *     running lockout enforced first, the failed-attempts destruct at its
 *     threshold;
 *   - words that are no phrase: refused by name and not counted (nothing secret
 *     is compared, as a pad does not count a PIN of the wrong length);
 *   - a record that is not of the old shape: nothing is reset;
 *   - an account with no seed on the phone (imported from a key): no words.
 * The real pinLock over the secure-store and device-key stubs, the real core's
 * PBKDF2 for the seed; Argon2id is the cheap stand-in (attempt logic, not the KDF).
 */
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

import * as SecureStoreStub from "expo-secure-store";
import { MnemonicManager, SeedStorage } from "@/data/crypto";
import { runRngHealthCheck } from "@/data/crypto/rng/healthCheck";
import * as pin from "@/features/auth/appLock/pinLock";
import { secureEnclaveBinding } from "@/features/auth/appLock/pinHardware";
import { updateAppLockSettings } from "@/features/auth/appLock/appLockSettings";
import {
  accountHasRecoveryPhrase,
  setPinFromRecoveryPhrase,
} from "@/features/auth/appLock/outdatedPinReset";

const ROOT = "root-outdated";
const PIN_KEY = `applock.pin.${ROOT}`;
const DURESS_KEY = `applock.duress.${ROOT}`;
const FAIL_KEY = `applock.pinfail.${ROOT}`;
const OLD_RECORD = `{"saltHex":"00112233445566778899aabbccddeeff","hashHex":"${"ab".repeat(32)}","length":4,"iterations":5000}`;
const store = (SecureStoreStub as unknown as { __store: Map<string, string> }).__store;

let words: string[];
let otherWords: string[];

beforeAll(() => runRngHealthCheck());
beforeEach(async () => {
  for (const m of ["log", "warn", "error"] as const) {
    jest.spyOn(console, m).mockImplementation(() => undefined);
  }
  store.clear();
  pin.__setPinHardwareForTests(secureEnclaveBinding);
  const phrase = MnemonicManager.generateMnemonic(12);
  words = phrase.split(" ");
  otherWords = MnemonicManager.generateMnemonic(12).split(" ");
  await SeedStorage.saveSeed(ROOT, await MnemonicManager.mnemonicToSeed(phrase));
  store.set(PIN_KEY, OLD_RECORD);
});
afterEach(() => jest.restoreAllMocks());

const fails = () => JSON.parse(store.get(FAIL_KEY) ?? "null") as { attempts: number } | null;

describe("the right phrase", () => {
  // MUTATION (proveOwner's answer ignored, or the seed compared against
  // nothing): the other account's phrase sets a PIN in the next block, or the
  // right one does not here.
  it("sets the new PIN in the v2 record, and the lock opens with it", async () => {
    expect(await setPinFromRecoveryPhrase(ROOT, words, "246810", 6, 1)).toEqual({ kind: "set" });
    expect(JSON.parse(store.get(PIN_KEY)!)).toMatchObject({ v: 2, kdf: "argon2id", length: 6 });
    expect(await pin.verifyPin(ROOT, "246810", 2)).toEqual({ kind: "ok" });
    expect(await pin.getPinLength(ROOT)).toBe(6);
    expect(store.has(FAIL_KEY)).toBe(false);
  });

  // MUTATION (the old duress record left): the wrong PIN after the reset is
  // pin.record_outdated, the check that cannot run, and never a wrong PIN.
  it("removes a duress PIN of the old shape, so a later wrong PIN is a wrong PIN", async () => {
    store.set(DURESS_KEY, OLD_RECORD);
    await updateAppLockSettings(ROOT, {
      destruct: {
        onFails: { enabled: false, after: 10, action: "forgetDevice" },
        duress: { enabled: true, action: "forgetDevice" },
      },
    });
    expect(await setPinFromRecoveryPhrase(ROOT, words, "1357", 4, 1)).toEqual({ kind: "set" });
    expect(store.has(DURESS_KEY)).toBe(false);
    expect(await pin.verifyPin(ROOT, "0000", 2)).toMatchObject({ kind: "fail", attempts: 1 });
  });
});

describe("another account's phrase", () => {
  // MUTATION (the attempt not counted, or counted after the proof): attempts stay 0.
  it("is refused by name, the old record untouched, and counted as a wrong PIN", async () => {
    expect(await setPinFromRecoveryPhrase(ROOT, otherWords, "1357", 4, 1)).toEqual({
      kind: "wrong_phrase",
      attempts: 1,
      remaining: null,
      retryAt: null,
    });
    expect(store.get(PIN_KEY)).toBe(OLD_RECORD);
    expect(fails()?.attempts).toBe(1);
  });

  // MUTATION (the running lockout not enforced first): the sixth entry inside
  // the window is compared, and the right phrase sets a PIN in it.
  it("starts the lockout at the fifth, as a wrong PIN does, and the lockout holds the right phrase too", async () => {
    for (let i = 1; i <= 4; i++) {
      expect(await setPinFromRecoveryPhrase(ROOT, otherWords, "1357", 4, 10)).toMatchObject({
        kind: "wrong_phrase",
        retryAt: null,
      });
    }
    const fifth = await setPinFromRecoveryPhrase(ROOT, otherWords, "1357", 4, 10);
    expect(fifth).toEqual({ kind: "wrong_phrase", attempts: 5, remaining: null, retryAt: 30_010 });
    expect(await setPinFromRecoveryPhrase(ROOT, words, "1357", 4, 20)).toEqual({
      kind: "lockedOut",
      retryAt: 30_010,
    });
    expect(store.get(PIN_KEY)).toBe(OLD_RECORD);
    // Past the window the right phrase sets it.
    expect(await setPinFromRecoveryPhrase(ROOT, words, "1357", 4, 30_011)).toEqual({ kind: "set" });
  });

  it("signals the failed-attempts destruct at its threshold, as a wrong PIN there does", async () => {
    await updateAppLockSettings(ROOT, {
      destruct: {
        onFails: { enabled: true, after: 5, action: "forgetDevice" },
        duress: { enabled: false, action: "forgetDevice" },
      },
    });
    let last: unknown = null;
    for (let i = 0; i < 5; i++) {
      last = await setPinFromRecoveryPhrase(ROOT, otherWords, "1357", 4, 100);
    }
    expect(last).toMatchObject({ kind: "destruct", action: "forgetDevice", attempts: 5 });
  });
});

describe("what is not a reset", () => {
  // MUTATION (the phrase check removed): a typo costs an attempt.
  it("words that are no recovery phrase are refused by name and not counted", async () => {
    const typo = [...words.slice(0, 11), "notaword"];
    expect(await setPinFromRecoveryPhrase(ROOT, typo, "1357", 4, 1)).toEqual({
      kind: "not_a_phrase",
    });
    expect(store.has(FAIL_KEY)).toBe(false);
    expect(store.get(PIN_KEY)).toBe(OLD_RECORD);
  });

  // MUTATION (the outdated check removed): the phrase replaces a working PIN.
  it("a v2 record is not replaced from the phrase", async () => {
    await pin.setPin(ROOT, "1111", 4);
    expect(await setPinFromRecoveryPhrase(ROOT, words, "2222", 4, 1)).toEqual({
      kind: "not_outdated",
    });
    expect(await pin.verifyPin(ROOT, "1111", 2)).toEqual({ kind: "ok" });
  });

  it("an account with no seed on this phone (imported from a key) has no words to offer", async () => {
    expect(await accountHasRecoveryPhrase(ROOT)).toBe(true);
    expect(await accountHasRecoveryPhrase("root-from-a-key")).toBe(false);
  });
});
