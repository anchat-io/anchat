/**
 * The PIN lockout is a fact the lock screen holds (an instant or none),
 * counts down from the clock, and is shown from the attempt that starts it.
 *
 * Three layers: the pure countdown (remaining / format / pad / next tick), the
 * ticker that drives it, and pinLock's results (the 5th wrong PIN carries the
 * lockout it just wrote; a lockout already running is read once without a PIN).
 */
import { randomBytes as nodeRandomBytes } from "crypto";
import {
  formatLockoutCountdown,
  lockoutAfterEntry,
  lockoutRemainingMs,
  nextLockoutTickMs,
  padShut,
} from "@/features/auth/appLock/lockoutCountdown";
import { startLockoutTicker, type LockoutClock } from "@/features/auth/appLock/lockoutTicker";
import { pinLockoutMessage } from "@/features/auth/appLock/lockCopy";

// The attempt logic, not the KDF: a cheap deterministic stand-in for the PIN's
// 64 MiB Argon2id (tests/helpers/cheapPinKdf.ts). The real one is pin-hardware-binding's.
jest.mock("@/data/crypto/core", () => require("../helpers/cheapPinKdf").coreWithCheapArgon2());

const T0 = 10_000_000;

describe("the countdown is computed from retryAt and the clock", () => {
  it("remaining is null with no lockout, before it ends a positive number, and null at and after the end", () => {
    expect(lockoutRemainingMs(null, T0)).toBeNull();
    expect(lockoutRemainingMs(T0 + 27_000, T0)).toBe(27_000);
    expect(lockoutRemainingMs(T0 + 27_000, T0 + 26_999)).toBe(1);
    expect(lockoutRemainingMs(T0 + 27_000, T0 + 27_000)).toBeNull();
    expect(lockoutRemainingMs(T0 + 27_000, T0 + 90_000)).toBeNull();
  });

  it("it does not drift: the same retryAt read later is simply smaller", () => {
    const retryAt = T0 + 30_000;
    // A background of 12 s with no ticks in between.
    expect(lockoutRemainingMs(retryAt, T0 + 12_000)).toBe(18_000);
  });

  it("one format, m:ss, rounded up: second, minute boundary, 30 minutes", () => {
    expect(formatLockoutCountdown(1)).toBe("0:01");
    expect(formatLockoutCountdown(27_000)).toBe("0:27");
    expect(formatLockoutCountdown(26_001)).toBe("0:27");
    expect(formatLockoutCountdown(59_999)).toBe("1:00");
    expect(formatLockoutCountdown(60_000)).toBe("1:00");
    expect(formatLockoutCountdown(60_001)).toBe("1:01");
    expect(formatLockoutCountdown(120_000)).toBe("2:00");
    expect(formatLockoutCountdown(1_800_000)).toBe("30:00");
  });

  it("the line reads 'Too many attempts. Try again in 0:27'", () => {
    expect(pinLockoutMessage(27_000)).toBe("Too many attempts. Try again in 0:27");
  });

  it("the pad is shut while time is left and open when none is", () => {
    expect(padShut(null)).toBe(false);
    expect(padShut(0)).toBe(false);
    expect(padShut(1)).toBe(true);
    expect(padShut(lockoutRemainingMs(T0 + 5_000, T0))).toBe(true);
    expect(padShut(lockoutRemainingMs(T0 + 5_000, T0 + 5_000))).toBe(false);
  });

  it("the next tick lands on the next change of the shown second", () => {
    expect(nextLockoutTickMs(null, T0)).toBeNull();
    expect(nextLockoutTickMs(T0 + 27_000, T0)).toBe(1_000); // 0:27 until 26 s are left
    expect(nextLockoutTickMs(T0 + 26_400, T0)).toBe(400); // 0:27 until 26 s are left
    expect(nextLockoutTickMs(T0 + 400, T0)).toBe(400); // the end itself
    expect(nextLockoutTickMs(T0 + 400, T0 + 400)).toBeNull();
  });
});

describe("the ticker re-renders each second and stops at the end", () => {
  function fakeClock() {
    let now = T0;
    let seq = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const clock: LockoutClock = {
      now: () => now,
      setTimer: (fn, ms) => {
        const id = ++seq;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimer: h => void timers.delete(h as number),
    };
    const advance = (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= end)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    };
    // The thread was busy: the clock is already at `ms` when the due timers run.
    const jump = (ms: number) => {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.at <= now) {
          timers.delete(id);
          t.fn();
        }
      }
    };
    return { clock, advance, jump, pending: () => timers.size };
  }

  it("ticks once at start, once per shown second, and leaves no timer at the end", () => {
    const f = fakeClock();
    const seen: Array<number | null> = [];
    const retryAt = T0 + 3_000;
    startLockoutTicker(retryAt, f.clock, () =>
      seen.push(lockoutRemainingMs(retryAt, f.clock.now())),
    );
    f.advance(3_000);
    expect(seen).toEqual([3_000, 2_000, 1_000, null]);
    expect(f.pending()).toBe(0);
  });

  it("a late timer (JS thread busy for 5.5 s) reads the clock: right second now, next wait aimed from it", () => {
    const f = fakeClock();
    const seen: Array<number | null> = [];
    const retryAt = T0 + 30_000;
    startLockoutTicker(retryAt, f.clock, () =>
      seen.push(lockoutRemainingMs(retryAt, f.clock.now())),
    );
    f.jump(5_500);
    expect(seen[seen.length - 1]).toBe(24_500);
    f.advance(499);
    expect(seen[seen.length - 1]).toBe(24_500);
    f.advance(1);
    expect(seen[seen.length - 1]).toBe(24_000);
  });

  it("stop() leaves nothing scheduled", () => {
    const f = fakeClock();
    const t = startLockoutTicker(T0 + 30_000, f.clock, () => undefined);
    expect(f.pending()).toBe(1);
    t.stop();
    expect(f.pending()).toBe(0);
  });
});

function setup() {
  jest.doMock("@/data/crypto", () => ({
    randomBytes: (n: number) => new Uint8Array(nodeRandomBytes(n)),
  }));
  let pin!: typeof import("@/features/auth/appLock/pinLock");
  let unlock!: typeof import("@/features/auth/appLock/pinUnlock");
  let settings!: typeof import("@/features/auth/appLock/appLockSettings");
  let secure!: {
    __store: Map<string, string>;
    __failReads: (message: string | null, onlyKeysWith?: string | null) => void;
  };
  jest.isolateModules(() => {
    pin = require("@/features/auth/appLock/pinLock");
    unlock = require("@/features/auth/appLock/pinUnlock");
    settings = require("@/features/auth/appLock/appLockSettings");
    secure = require("expo-secure-store");
  });
  return { pin, unlock, settings, secure };
}

afterEach(() => jest.resetModules());

const ROOT = "root-lockout";
const FAIL_KEY = `applock.pinfail.${ROOT}`;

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

describe("the attempt that starts a lockout says so at once", () => {
  it("the 4th wrong PIN carries no lockout, the 5th carries the one it wrote", async () => {
    const t = await withPin();
    for (let i = 1; i <= 4; i++) {
      expect(await t.pin.verifyPin(ROOT, "0000", T0)).toMatchObject({
        kind: "fail",
        attempts: i,
        retryAt: null,
      });
    }
    const fifth = await t.pin.verifyPin(ROOT, "0000", T0);
    expect(fifth).toMatchObject({ kind: "fail", attempts: 5, retryAt: T0 + 30_000 });
    // It is the very instant that was stored, not a second read.
    expect(JSON.parse(t.secure.__store.get(FAIL_KEY) as string).lockedUntil).toBe(T0 + 30_000);
  });

  it("the 10th wrong PIN carries the second delay", async () => {
    const t = await withPin();
    let now = T0;
    let last: unknown;
    for (let i = 1; i <= 10; i++) {
      last = await t.pin.verifyPin(ROOT, "0000", now);
      if (i === 5) now += 30_000; // the first lockout has run out
    }
    expect(last).toMatchObject({ kind: "fail", attempts: 10, retryAt: now + 120_000 });
  });

  it("the remaining count is not lost when the lockout starts (destruct trigger on)", async () => {
    const t = await withPin({ destructAfter: 10 });
    let res: unknown;
    for (let i = 1; i <= 5; i++) res = await t.pin.verifyPin(ROOT, "0000", T0);
    expect(res).toMatchObject({ kind: "fail", attempts: 5, remaining: 5, retryAt: T0 + 30_000 });
  });

  it("a duress entry at the 5th attempt carries the same lockout a wrong PIN does", async () => {
    const wrong = await withPin({ duress: true, destructAfter: 10 });
    let wrongRes: unknown;
    for (let i = 1; i <= 5; i++) wrongRes = await wrong.pin.verifyPin(ROOT, "0000", T0);
    jest.resetModules();

    const duress = await withPin({ duress: true, destructAfter: 10 });
    for (let i = 1; i <= 4; i++) await duress.pin.verifyPin(ROOT, "0000", T0);
    const duressRes = await duress.pin.verifyPin(ROOT, "9999", T0);

    expect(duressRes).toMatchObject({ kind: "duress", attempts: 5, remaining: 5 });
    const w = wrongRes as { retryAt: number; attempts: number; remaining: number };
    const d = duressRes as { retryAt: number; attempts: number; remaining: number };
    expect(d.retryAt).toBe(T0 + 30_000);
    expect([d.retryAt, d.attempts, d.remaining]).toEqual([w.retryAt, w.attempts, w.remaining]);
  });

  it("a destruct that reaches its threshold on the 5th attempt still carries the lockout", async () => {
    const t = await withPin({ destructAfter: 5 });
    let res: unknown;
    for (let i = 1; i <= 5; i++) res = await t.pin.verifyPin(ROOT, "0000", T0);
    expect(res).toMatchObject({ kind: "destruct", attempts: 5, retryAt: T0 + 30_000 });
  });

  it("a match leaves no lockout and verifyPin still refuses an entry inside the window", async () => {
    const t = await withPin();
    for (let i = 1; i <= 5; i++) await t.pin.verifyPin(ROOT, "0000", T0);
    // The pad may be enabled by a bug; the judge still refuses, even the real PIN.
    expect(await t.pin.verifyPin(ROOT, "1234", T0 + 1_000)).toEqual({
      kind: "lockedOut",
      retryAt: T0 + 30_000,
    });
    expect(lockoutAfterEntry({ kind: "ok" })).toBeNull();
    expect(await t.pin.verifyPin(ROOT, "1234", T0 + 30_000)).toEqual({ kind: "ok" });
  });
});

describe("a lockout already running is read once, without a PIN", () => {
  it("mount with a running lockout shows it", async () => {
    const t = await withPin();
    for (let i = 1; i <= 5; i++) await t.pin.verifyPin(ROOT, "0000", T0);
    expect(await t.unlock.readPinLockoutOrUnreadable(ROOT, T0 + 10_000)).toEqual({
      kind: "locked",
      retryAt: T0 + 30_000,
    });
  });

  it("after it ends, or with no counter, the answer is 'open' (and costs no attempt)", async () => {
    const t = await withPin();
    expect(await t.unlock.readPinLockoutOrUnreadable(ROOT, T0)).toEqual({ kind: "open" });
    for (let i = 1; i <= 5; i++) await t.pin.verifyPin(ROOT, "0000", T0);
    expect(await t.unlock.readPinLockoutOrUnreadable(ROOT, T0 + 30_000)).toEqual({ kind: "open" });
    expect(JSON.parse(t.secure.__store.get(FAIL_KEY) as string).attempts).toBe(5);
  });

  it("a fail-state read that throws is 'unreadable', never an open pad", async () => {
    const t = await withPin();
    for (let i = 1; i <= 5; i++) await t.pin.verifyPin(ROOT, "0000", T0);
    t.secure.__failReads("errSecInteractionNotAllowed", FAIL_KEY);
    expect(await t.unlock.readPinLockoutOrUnreadable(ROOT, T0 + 10_000)).toEqual({
      kind: "unreadable",
    });
  });

  it("a damaged fail record is 'unreadable' too", async () => {
    const t = await withPin();
    t.secure.__store.set(FAIL_KEY, "{not json");
    expect(await t.unlock.readPinLockoutOrUnreadable(ROOT, T0)).toEqual({ kind: "unreadable" });
  });

  it("the read waits behind an entry still being counted (it never answers from before it)", async () => {
    const t = await withPin();
    for (let i = 1; i <= 4; i++) await t.pin.verifyPin(ROOT, "0000", T0);
    const fifth = t.pin.verifyPin(ROOT, "0000", T0);
    const read = t.unlock.readPinLockoutOrUnreadable(ROOT, T0);
    await fifth;
    expect(await read).toEqual({ kind: "locked", retryAt: T0 + 30_000 });
  });
});
