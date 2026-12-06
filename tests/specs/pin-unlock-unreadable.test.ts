/**
 * A PIN check that cannot finish is not a wrong PIN, and it never
 * unlocks.
 *
 * `unlockWithPin` (the lock screen's PIN entry) runs `verifyPinOrUnreadable`. The
 * store behind the check can refuse a read (a Keychain that serves nothing while
 * the device is locked or just restarted) or hold a damaged record. Either way
 * the answer is `{ kind: "unreadable" }`, a PIN that did not match has already
 * cost its attempt (counted BEFORE the settings are read, so forcing a read to
 * fail hands out no free guess), and the duress PIN keeps working when the
 * settings read fine.
 */
import { randomBytes as nodeRandomBytes } from "crypto";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

interface SecureStub {
  __store: Map<string, string>;
  __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
  __failWrites: (message: string | null, onlyKeysWith?: string | null) => void;
  __hangReads: (keySubstring: string) => () => void;
}

function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let unlock!: typeof import("@/features/auth/appLock/pinUnlock");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let secure!: SecureStub;
  jest.isolateModules(() => {
    pin = require("@/features/auth/appLock/pinLock");
    unlock = require("@/features/auth/appLock/pinUnlock");
    settings = require("@/features/auth/appLock/appLockSettings");
    secure = require("expo-secure-store");
  });
  return { pin, unlock, settings, secure };
}

afterEach(() => jest.resetModules());

const ROOT = "root-pin-unlock";
const NOW = 5_000_000;
const REFUSED = "errSecInteractionNotAllowed";
const SETTINGS_KEYS = "applock.settings";
const failKey = `applock.pinfail.${ROOT}`;

async function withPin() {
  const t = setup();
  await t.pin.setPin(ROOT, "1234", 4);
  return t;
}

function attemptsCounted(t: ReturnType<typeof setup>): number {
  const raw = t.secure.__store.get(failKey);
  return raw ? (JSON.parse(raw) as { attempts: number }).attempts : 0;
}

describe("the PIN check could not finish", () => {
  it("a wrong PIN whose settings will not read is 'unreadable', not 'fail', and has been counted", async () => {
    const t = await withPin();
    t.secure.__failReads(REFUSED, SETTINGS_KEYS);

    const res = await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW);

    expect(res).toEqual({ kind: "unreadable" });
    expect(attemptsCounted(t)).toBe(1);
  });

  it("forcing the settings read to fail hands out no free guesses: five wrong PINs arm the lockout", async () => {
    const t = await withPin();
    t.secure.__failReads(REFUSED, SETTINGS_KEYS);
    for (let i = 0; i < 5; i++) {
      expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toEqual({
        kind: "unreadable",
      });
    }
    expect(attemptsCounted(t)).toBe(5);

    t.secure.__failReads(null);
    // Inside the lockout window not even the real PIN is checked.
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW + 1_000)).toMatchObject({
      kind: "lockedOut",
    });
  });

  it("the right PIN still unlocks when the settings will not read (they are not needed to say yes)", async () => {
    const t = await withPin();
    t.secure.__failReads(REFUSED, SETTINGS_KEYS);
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({ kind: "ok" });
  });

  it("a damaged PIN record is 'unreadable', never an unlock", async () => {
    const t = await withPin();
    t.secure.__store.set(`applock.pin.${ROOT}`, "{not json");
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({
      kind: "unreadable",
    });
  });

  it("a damaged settings record on a wrong PIN is 'unreadable' too", async () => {
    const t = await withPin();
    t.secure.__store.set(`applock.settings.${ROOT}`, JSON.stringify({ method: "admin" }));
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toEqual({
      kind: "unreadable",
    });
  });

  it("a store that reads normally still answers a wrong PIN as 'fail', counted once", async () => {
    const t = await withPin();
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toMatchObject({
      kind: "fail",
      attempts: 1,
      remaining: null,
    });
    expect(attemptsCounted(t)).toBe(1);
  });
});

describe("the duress PIN after the settings change", () => {
  async function withDuress() {
    const t = await withPin();
    await t.pin.setDuressPin(ROOT, "9999");
    await t.settings.updateAppLockSettings(ROOT, {
      method: "pin",
      destruct: {
        onFails: { enabled: true, after: 10, action: "vanish" },
        duress: { enabled: true, action: "forgetDevice" },
      },
    });
    return t;
  }

  it("still signals its action, counted exactly once like a wrong PIN", async () => {
    const t = await withDuress();
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "9999", NOW)).toEqual({
      kind: "duress",
      action: "forgetDevice",
      attempts: 1,
      remaining: 9,
      retryAt: null,
      thresholdAction: null,
    });
    expect(attemptsCounted(t)).toBe(1);
  });

  it("a wrong PIN with the failed-attempts trigger on shows the remaining count", async () => {
    const t = await withDuress();
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toMatchObject({
      kind: "fail",
      attempts: 1,
      remaining: 9,
    });
  });

  it("when the settings will not read the duress PIN is 'unreadable' (its action cannot be known), and counted", async () => {
    const t = await withDuress();
    t.secure.__failReads(REFUSED, SETTINGS_KEYS);
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "9999", NOW)).toEqual({
      kind: "unreadable",
    });
    expect(attemptsCounted(t)).toBe(1);
  });
});

describe("a wrong-attempt counter that cannot be read is not zero", () => {
  // `readFail` used to swallow a failed read and answer "no attempts, not locked":
  // as long as that read could be made to fail, the lockout (and the failed-attempts
  // destruct) never held, and every guess was a first guess. It also overwrote the
  // stored counter with attempts 1 on the way.
  const LOCKED_OUT = (now: number) => JSON.stringify({ attempts: 5, lockedUntil: now + 60_000 });

  it("the counter read fails: no attempt is accepted, not even the right PIN, and the counter is left as it was", async () => {
    const t = await withPin();
    t.secure.__store.set(failKey, LOCKED_OUT(NOW));
    t.secure.__failReads(REFUSED, "applock.pinfail");

    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toEqual({
      kind: "unreadable",
    });
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({
      kind: "unreadable",
    });
    expect(t.secure.__store.get(failKey)).toBe(LOCKED_OUT(NOW));

    // The read works again: the lockout the owner earned is still there.
    t.secure.__failReads(null);
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW + 1_000)).toMatchObject({
      kind: "lockedOut",
    });
  });

  const damagedCounters: Array<[string, string]> = [
    ["not JSON", "{not json"],
    ["a JSON array", "[]"],
    ["null", "null"],
    ["attempts as a string", '{"attempts":"5","lockedUntil":0}'],
    ["no attempts", '{"lockedUntil":99}'],
    ["negative attempts", '{"attempts":-1,"lockedUntil":0}'],
    ["lockedUntil as a string", '{"attempts":1,"lockedUntil":"soon"}'],
  ];

  it.each(damagedCounters)(
    "a damaged counter (%s) is 'unreadable', writes nothing, accepts no attempt",
    async (_label, raw) => {
      const t = await withPin();
      t.secure.__store.set(failKey, raw);

      expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({
        kind: "unreadable",
      });
      expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toEqual({
        kind: "unreadable",
      });
      expect(t.secure.__store.get(failKey)).toBe(raw);
    },
  );

  it("no counter stored is a counter at zero (absent is not unreadable)", async () => {
    const t = await withPin();
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({ kind: "ok" });
  });
});

describe("the attempt is persisted BEFORE the PIN is compared", () => {
  // A counter that cannot be written must not leave an oracle: if the compare
  // answered anyway, every guess against an unwritable counter would be free.
  const WRITE_REFUSED = "errSecInteractionNotAllowed";

  it("the counter write fails: nothing is compared, the right PIN is not accepted either", async () => {
    const t = await withPin();
    t.secure.__failWrites(WRITE_REFUSED, "applock.pinfail");

    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({
      kind: "unreadable",
    });
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW)).toEqual({
      kind: "unreadable",
    });
    expect(t.secure.__store.has(failKey)).toBe(false);
  });

  it("a match gives the attempt back (the counter is reset), at any count", async () => {
    const t = await withPin();
    t.secure.__store.set(failKey, JSON.stringify({ attempts: 4, lockedUntil: 0 }));
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({ kind: "ok" });
    // Not left at 5 with a lockout armed: the 5th attempt was the right one.
    expect(t.secure.__store.has(failKey)).toBe(false);
  });

  it("the attempt that reaches the lockout is persisted with it before the compare", async () => {
    const t = await withPin();
    t.secure.__store.set(failKey, JSON.stringify({ attempts: 4, lockedUntil: 0 }));
    const res = await t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW);
    expect(res).toMatchObject({ kind: "fail", attempts: 5 });
    const stored = JSON.parse(t.secure.__store.get(failKey) as string) as {
      attempts: number;
      lockedUntil: number;
    };
    expect(stored.attempts).toBe(5);
    expect(stored.lockedUntil).toBeGreaterThan(NOW);
  });
});

describe("PIN entries for one account run one after the other", () => {
  it("two entries together both count: attempts 1 and 2, not 1 and 1", async () => {
    const t = await withPin();
    const [a, b] = await Promise.all([
      t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW),
      t.unlock.verifyPinOrUnreadable(ROOT, "1111", NOW),
    ]);
    expect(a).toMatchObject({ kind: "fail", attempts: 1 });
    expect(b).toMatchObject({ kind: "fail", attempts: 2 });
    expect(attemptsCounted(t)).toBe(2);
  });

  it("ten together are counted one by one: five count, then the lockout refuses the rest", async () => {
    const t = await withPin();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        t.unlock.verifyPinOrUnreadable(ROOT, `00${i}0`.slice(0, 4), NOW),
      ),
    );
    expect(results.slice(0, 5).map(r => (r as { attempts: number }).attempts)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(results.slice(5).every(r => r.kind === "lockedOut")).toBe(true);
    expect(attemptsCounted(t)).toBe(5);
  });

  it("an entry that throws does not block the next one", async () => {
    const t = await withPin();
    t.secure.__failReads(REFUSED, "applock.pinfail");
    const both = await Promise.all([
      t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW),
      t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW),
    ]);
    expect(both).toEqual([{ kind: "unreadable" }, { kind: "unreadable" }]);
    t.secure.__failReads(null);
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW)).toEqual({ kind: "ok" });
  });

  it("different accounts do not wait on each other", async () => {
    const t = await withPin();
    await t.pin.setPin("root-other", "4321", 4);
    const [a, b] = await Promise.all([
      t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW),
      t.unlock.verifyPinOrUnreadable("root-other", "0000", NOW),
    ]);
    expect(a).toMatchObject({ attempts: 1 });
    expect(b).toMatchObject({ attempts: 1 });
  });
});

describe("a PIN check that never settles does not queue the pad for good", () => {
  // A Keychain call that never answers used to leave every later entry waiting
  // behind it: a spinner nobody can leave. The CALLER's wait is bounded; the chain
  // is not, because the next entry must never run alongside a read-count-write that
  // is still in flight (that is the lost count the chain exists to prevent).
  it("the caller gets 'unreadable' in time, for the stuck entry and for those queued behind it", async () => {
    const t = await withPin();
    const release = t.secure.__hangReads("applock.pinfail");

    const first = t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW, 30);
    const second = t.unlock.verifyPinOrUnreadable(ROOT, "1111", NOW, 30);

    expect(await first).toEqual({ kind: "unreadable" });
    expect(await second).toEqual({ kind: "unreadable" });
    // Nothing was compared or counted while the first one was stuck.
    expect(attemptsCounted(t)).toBe(0);
    release();
    // Let the chain run out before the next assertion reads the counter.
    await t.unlock.verifyPinOrUnreadable(ROOT, "2222", NOW);
  });

  it("the chain does not skip ahead: after the stuck read returns, every entry is counted once, in order", async () => {
    const t = await withPin();
    const release = t.secure.__hangReads("applock.pinfail");

    const stuck = [
      t.unlock.verifyPinOrUnreadable(ROOT, "0000", NOW, 30),
      t.unlock.verifyPinOrUnreadable(ROOT, "1111", NOW, 30),
    ];
    await Promise.all(stuck);
    release();
    const third = await t.unlock.verifyPinOrUnreadable(ROOT, "2222", NOW);

    // Three wrong entries, three counts: none lost to an entry that ran alongside.
    expect(third).toMatchObject({ kind: "fail", attempts: 3 });
    expect(attemptsCounted(t)).toBe(3);
  });

  it("a check that does finish in time is unaffected", async () => {
    const t = await withPin();
    expect(await t.unlock.verifyPinOrUnreadable(ROOT, "1234", NOW, 5_000)).toEqual({ kind: "ok" });
  });
});
