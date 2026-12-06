/**
 * The app lock arms on a real leave, and only on one.
 *
 * It armed on `active → inactive` too, and iOS goes `inactive` with the app
 * still on screen whenever something sits over it — CallKit included. Every
 * call that ended passed through `inactive` as CallKit put its UI away, after
 * the call had stopped counting as live, so with "immediately" a user who never
 * left the app was asked for their PIN (iOS and
 * Android).
 *
 * And a leave during a call armed nothing at all, so a call that ended while
 * the user was away left the app to reopen unlocked, hours later. Such a leave
 * is now kept and settled on the return.
 *
 * RULE FOR THIS FILE: every assertion traces to a shipped bug or to an invariant
 * stated in the source.
 */
import {
  appStateLockStep,
  HAND_OFF_MAX_MS,
  untrackedStep,
  type LockAppState,
  type LockAppStateContext,
  type LockMemory,
} from "@/features/auth/appLock/appStateLock";

const IDLE: LockMemory = { pending: false, backgroundedAt: 0, away: false, handOff: false };

/** The memory a step leaves. */
function keep(s: LockMemory): LockMemory {
  return {
    pending: s.pending,
    backgroundedAt: s.backgroundedAt,
    away: s.away,
    handOff: s.handOff,
  };
}

function ctx(over: Partial<LockAppStateContext> = {}): LockAppStateContext {
  return {
    suppressed: false,
    promptInFlight: false,
    callLive: false,
    thresholdMs: 0,
    now: 1_000,
    ...over,
  };
}

/**
 * Run a sequence of app states and say whether it ever locked. `states[0]` is
 * where it starts: only the changes after it are fed in.
 */
function run(states: LockAppState[], c: LockAppStateContext = ctx(), start = IDLE) {
  let memory = start;
  let locked = false;
  for (let i = 1; i < states.length; i++) {
    const step = appStateLockStep(states[i], memory, c);
    memory = keep(step);
    locked ||= step.lock;
  }
  return { locked, memory };
}

/** One step, keeping the memory it leaves. */
function step(next: LockAppState, memory: LockMemory, c: LockAppStateContext) {
  const s = appStateLockStep(next, memory, c);
  return { ...s, memory: keep(s) };
}

describe("something over the app is not leaving it", () => {
  it("does not lock on the inactive blip CallKit makes when a call ends", () => {
    expect(run(["active", "inactive", "active"]).locked).toBe(false);
  });

  it("does not lock for the notification or control centre, however long", () => {
    const { locked, memory } = run(["active", "inactive", "active"], ctx({ now: 10 * 60_000 }));
    expect(locked).toBe(false);
    expect(memory.pending).toBe(false);
  });
});

describe("a real leave still locks", () => {
  it("locks at once on 'immediately' when the app goes to the background", () => {
    // iOS reaches background through inactive; Android goes straight there.
    expect(run(["active", "inactive", "background"]).locked).toBe(true);
    expect(run(["active", "background"]).locked).toBe(true);
  });

  it("locks on return only after the chosen time away", () => {
    const leave = appStateLockStep("background", IDLE, ctx({ thresholdMs: 60_000 }));
    expect(leave.lock).toBe(false);
    expect(leave.pending).toBe(true);

    const soon = appStateLockStep(
      "active",
      leave,
      ctx({ thresholdMs: 60_000, now: 1_000 + 59_999 }),
    );
    expect(soon.lock).toBe(false);

    const late = appStateLockStep(
      "active",
      leave,
      ctx({ thresholdMs: 60_000, now: 1_000 + 60_000 }),
    );
    expect(late.lock).toBe(true);
  });
});

describe("a leave during a call", () => {
  it("does not lock on the call's way out", () => {
    const left = appStateLockStep("background", IDLE, ctx({ callLive: true }));
    expect(left.lock).toBe(false);
    expect(left.edge).toBe("leave_during_call");
  });

  it("locks on the way back, even with the call still live", () => {
    // Whoever holds the phone mid-call must not be
    // able to minimise the call and read the chats. The gate keeps the lock
    // under the call screen until the call is minimised or ends.
    const left = appStateLockStep("background", IDLE, ctx({ callLive: true }));
    const back = appStateLockStep("active", left, ctx({ callLive: true }));
    expect(back.lock).toBe(true);
    expect(back.edge).toBe("return_during_call");
  });

  it("gives a return during a call the chosen time away too", () => {
    const left = step("background", IDLE, ctx({ callLive: true, thresholdMs: 60_000 }));
    const soon = step(
      "active",
      left.memory,
      ctx({ callLive: true, thresholdMs: 60_000, now: 1_000 + 59_999 }),
    );
    expect(soon.lock).toBe(false);
  });

  it("locks on return when the call ended while you were away", () => {
    // The hole: the leave was forgotten, and the app opened unlocked hours later.
    const left = step("background", IDLE, ctx({ callLive: true, now: 1_000 }));
    const back = step(
      "active",
      left.memory,
      ctx({ callLive: false, thresholdMs: 60_000, now: 1_000 + 3 * 3_600_000 }),
    );
    expect(back.lock).toBe(true);
    expect(back.edge).toBe("return");
  });

  it("does not lock again on the blip CallKit makes when the call then ends", () => {
    // Left and came back during the call (locked once, then); then CallKit's
    // end blip with the app on screen — not a second leave.
    const left = step("background", IDLE, ctx({ callLive: true }));
    const back = step("active", left.memory, ctx({ callLive: true }));
    const blip = step("inactive", back.memory, ctx({ callLive: false }));
    const after = step("active", blip.memory, ctx({ callLive: false }));
    expect(after.lock).toBe(false);
  });
});

describe("a leave that is not the user leaving", () => {
  it("does not lock on the way back from them either", () => {
    expect(run(["active", "background", "active"], ctx({ suppressed: true })).locked).toBe(false);
    expect(run(["active", "background", "active"], ctx({ promptInFlight: true })).locked).toBe(
      false,
    );
  });

  it("arms nothing for our own unlock prompt, or the recorder and picker", () => {
    expect(appStateLockStep("background", IDLE, ctx({ promptInFlight: true })).lock).toBe(false);
    expect(appStateLockStep("background", IDLE, ctx({ suppressed: true })).lock).toBe(false);
  });
});

describe("where it is tracked", () => {
  it("keeps track of being away even while no lock can gate yet", () => {
    // A call wakes the process in the background; it comes to the front before
    // the lock method has resolved, so the lock step never ran for it. A stale
    // `away` would have hidden the next real leave.
    expect(untrackedStep("background", IDLE).away).toBe(true);
    const back = untrackedStep("active", { ...IDLE, away: true });
    expect(back.away).toBe(false);

    const left = appStateLockStep("background", back, ctx());
    expect(left.edge).toBe("leave");
    expect(left.lock).toBe(true);
  });

  it("never carries a pending lock past a return, for a later one to spend", () => {
    // Left and came back during a call; the call ended with the user in the
    // app; then a picker (suppressed) took the app to the background and back.
    const left = step("background", IDLE, ctx({ callLive: true, now: 1_000 }));
    const back = step("active", left.memory, ctx({ callLive: true }));
    // The picker came back within its hand-off: the call's answered leave is
    // not spent again on it.
    const picker = step("background", back.memory, ctx({ suppressed: true, now: 2_000 }));
    const home = step("active", picker.memory, ctx({ now: 2_000 + 60_000 }));
    expect(home.lock).toBe(false);

    // And through the path where no lock can gate yet.
    const skipped = untrackedStep("active", {
      pending: true,
      backgroundedAt: 1_000,
      away: true,
      handOff: false,
    });
    expect(skipped.pending).toBe(false);
  });
});

describe("a hand-off to another app is timed, not forgiven", () => {
  // A document viewer or the share sheet backgrounds the app, and the return
  // from it must not ask for the PIN — but opening one, pressing home and
  // leaving the phone reopened it unlocked hours later.
  const away = (forMs: number, threshold = 0) => {
    const left = step(
      "background",
      IDLE,
      ctx({ suppressed: true, now: 1_000, thresholdMs: threshold }),
    );
    return step("active", left.memory, ctx({ now: 1_000 + forMs, thresholdMs: threshold }));
  };

  it("comes back from the viewer without a PIN", () => {
    expect(away(30_000).lock).toBe(false);
    expect(away(HAND_OFF_MAX_MS - 1).lock).toBe(false);
  });

  it("locks when the hand-off outlasted its bound", () => {
    expect(away(HAND_OFF_MAX_MS).lock).toBe(true);
    expect(away(3_600_000).lock).toBe(true);
  });

  it("honours a longer threshold the user chose", () => {
    expect(away(HAND_OFF_MAX_MS + 1, 15 * 60_000).lock).toBe(false);
    expect(away(15 * 60_000, 15 * 60_000).lock).toBe(true);
  });

  it("still locks a long absence when the hold was left on by mistake", () => {
    // A hand-off whose promise never settled keeps `suppressed` true; every
    // later leave is still timed.
    const c = (now: number) => ctx({ suppressed: true, now });
    const left = step("background", IDLE, c(1_000));
    const back = step("active", left.memory, c(2_000));
    const later = step("background", back.memory, c(10_000));
    expect(step("active", later.memory, c(10_000 + 2 * 3_600_000)).lock).toBe(true);
  });
});

it("locks when the clock went backwards while away", () => {
  const left = step("background", IDLE, ctx({ suppressed: true, now: 100_000 }));
  expect(step("active", left.memory, ctx({ now: 40_000 })).lock).toBe(true);
  const plain = step("background", IDLE, ctx({ now: 100_000, thresholdMs: 60_000 }));
  expect(step("active", plain.memory, ctx({ now: 40_000, thresholdMs: 60_000 })).lock).toBe(true);
});
