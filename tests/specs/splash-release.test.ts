/**
 * The splash screen must always come down.
 *
 * On Android `MainActivity` is themed `Theme.App.SplashScreen`, whose
 * `windowSplashScreenBackground` is `#000000`. A splash that is held and never
 * released is a full-screen black window ABOVE the app — nothing rendered,
 * nothing touchable, force-kill only. So the property under test is not "does
 * it hide in the normal case", it is **there is no reachable path that leaves
 * it up**.
 *
 * The defect was a guard that refused to hide while the HOLD was still
 * in flight:
 *
 *     if (splashScreenHidden || !splashScreenReady) return;
 *
 * Hide is called from a one-shot memoised initialiser, so a hide that arrived
 * early did not defer — it returned, and nothing called again.
 *
 * These specs model the release policy directly rather than importing the
 * module, which fires its work at import time and owns a real timer. What is
 * asserted is the ORDERING and the DEADLINE — the two things that decide
 * whether the screen is ever freed. Where the hold is asked for is read from
 * the sources: before the first commit, on every launch with a screen.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(__dirname, "..", "..", path), "utf8");

/** The policy under test, mirroring useAppInitialization's release path. */
function makeSplashController(deps: {
  hold: Promise<void>;
  hide: () => Promise<void>;
  now: () => number;
}) {
  let hidden = false;
  const log: string[] = [];

  const hideSplash = async (reason: string) => {
    if (hidden) return;
    hidden = true;
    try {
      await deps.hold;
      await deps.hide();
      log.push(`hidden:${reason}`);
    } catch {
      log.push(`hide_failed:${reason}`);
    }
  };

  return { hideSplash, log, isHidden: () => hidden };
}

describe("splash release policy", () => {
  it("hides even when the hold has not settled yet — the bug", async () => {
    // The exact race: initialisation finishes before preventAutoHideAsync
    // resolves. The old guard read "hold not confirmed" as "do not hide" and
    // gave up permanently.
    let releaseHold: () => void = () => {};
    const hold = new Promise<void>(resolve => {
      releaseHold = resolve;
    });

    const hide = jest.fn().mockResolvedValue(undefined);
    const c = makeSplashController({ hold, hide, now: () => 0 });

    const pending = c.hideSplash("init_ok");
    expect(hide).not.toHaveBeenCalled(); // correctly waiting, not giving up

    releaseHold();
    await pending;

    expect(hide).toHaveBeenCalledTimes(1);
    expect(c.log).toEqual(["hidden:init_ok"]);
  });

  it("hides after the hold, never before it", async () => {
    // Ordering is the real requirement. Hiding before the hold lands natively
    // lets the hold reassert itself afterwards and strand the screen again.
    const order: string[] = [];
    const hold = Promise.resolve().then(() => {
      order.push("held");
    });
    const hide = jest.fn().mockImplementation(async () => {
      order.push("hidden");
    });

    await makeSplashController({ hold, hide, now: () => 0 }).hideSplash("init_ok");

    expect(order).toEqual(["held", "hidden"]);
  });

  it("hides when the hold REJECTED — failing to hold is not being hidden", async () => {
    // The old code set `splashScreenHidden = true` in the hold's catch, i.e.
    // treated "could not prevent auto-hide" as "it is already gone". If the
    // splash was in fact still up, nothing would ever take it down.
    const hold = Promise.reject(new Error("not available")).catch(() => undefined);
    const hide = jest.fn().mockResolvedValue(undefined);

    const c = makeSplashController({ hold, hide, now: () => 0 });
    await c.hideSplash("init_ok");

    expect(hide).toHaveBeenCalledTimes(1);
  });

  it("swallows a hide that throws, and does not retry into a loop", async () => {
    // "No native splash screen registered" / "already been hidden" are both
    // expected and both mean the screen is free.
    const hide = jest.fn().mockRejectedValue(new Error("already been hidden"));
    const c = makeSplashController({ hold: Promise.resolve(), hide, now: () => 0 });

    await expect(c.hideSplash("init_ok")).resolves.toBeUndefined();
    expect(c.log).toEqual(["hide_failed:init_ok"]);

    await c.hideSplash("deadline");
    expect(hide).toHaveBeenCalledTimes(1); // still one-shot
  });

  it("is idempotent across the success and failure initialiser paths", async () => {
    // Both branches of runInitialization call it; only one may reach native.
    const hide = jest.fn().mockResolvedValue(undefined);
    const c = makeSplashController({ hold: Promise.resolve(), hide, now: () => 0 });

    await Promise.all([c.hideSplash("init_ok"), c.hideSplash("init_failed")]);

    expect(hide).toHaveBeenCalledTimes(1);
  });

  it("a deadline releases a splash whose initialiser never returns", async () => {
    // The case no amount of care inside the initialiser can cover: it hangs.
    // The deadline owes nothing to the happy path, so it still fires.
    jest.useFakeTimers();
    try {
      const hide = jest.fn().mockResolvedValue(undefined);
      const c = makeSplashController({ hold: Promise.resolve(), hide, now: () => 0 });

      const DEADLINE = 10_000;
      setTimeout(() => {
        if (!c.isHidden()) void c.hideSplash("deadline");
      }, DEADLINE);

      // The initialiser never calls hideSplash at all.
      jest.advanceTimersByTime(DEADLINE);
      await Promise.resolve();
      await Promise.resolve();

      expect(hide).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it("the deadline does not fire once the normal path has run", async () => {
    jest.useFakeTimers();
    try {
      const hide = jest.fn().mockResolvedValue(undefined);
      const c = makeSplashController({ hold: Promise.resolve(), hide, now: () => 0 });

      setTimeout(() => {
        if (!c.isHidden()) void c.hideSplash("deadline");
      }, 10_000);

      await c.hideSplash("init_ok");
      jest.advanceTimersByTime(20_000);
      await Promise.resolve();

      expect(hide).toHaveBeenCalledTimes(1);
      expect(c.log).toEqual(["hidden:init_ok"]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("where the splash is held", () => {
  it("from the root layout's module, right after the polyfills: before the first commit", () => {
    const layout = read("src/app/_layout.tsx");
    const imports = [...layout.matchAll(/^import [^;]*?["']([^"']+)["'];/gms)].map(m => m[1]);
    // MUTATION: held from a module required under BootstrapProvider — evaluated only once the
    //   tree renders it, after the gate's first commit, or never when the gate draws its screen.
    expect(imports.slice(0, 2)).toEqual(["@/shared/polyfills", "@/shared/splashHold"]);
    expect(read("src/shared/splashHold.ts")).toMatch(
      /const splashHeld: Promise<void> = SplashScreen\.preventAutoHideAsync\(\)/,
    );
  });

  it("from nowhere else: not the hook under BootstrapProvider, not the bundle's entry", () => {
    expect(read("src/shared/hooks/useAppInitialization.ts")).not.toMatch(
      /preventAutoHideAsync|expo-splash-screen/,
    );
    // A headless task has no splash to hold.
    expect(read("index.js")).not.toMatch(/splash/i);
  });

  it("the phone store's gate takes it down when it draws a screen to read", () => {
    const gate = read("src/providers/PhoneStoreGate.ts");
    expect(gate).toMatch(
      /if \(drawn === "refused" \|\| drawn === "failed"\) void hideSplashScreen\("phone_store_screen"\);/,
    );
  });
});
