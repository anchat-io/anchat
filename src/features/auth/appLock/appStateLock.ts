/**
 * When an app-state change arms the app lock, and when it springs it.
 *
 * Pure: no React, no react-native, no I/O — the provider feeds it the refs it
 * holds and applies what comes back, like lockGate.ts and privacyShield.ts
 * next to it.
 *
 * ── ONLY `background` IS LEAVING ─────────────────────────────────────────────
 *
 * The lock armed on `active → inactive` as well, and iOS reports `inactive`
 * while the app is still on screen with something over it: the notification
 * centre, the control centre, a Face ID sheet — and CallKit. Every call that
 * ended took the app through `inactive` as CallKit put its own UI away, at a
 * moment when the call no longer counted as live; with "immediately" that
 * locked a user who had never left the app. An incoming call pushed through
 * VoIP did the same on its way in, before JS had seated it.
 *
 * A real leave always reaches `background` — locking the phone, switching
 * app, going home — so arming there loses nothing. What `inactive` exists to
 * protect, the app-switcher snapshot, is the privacy shield's job, and it still
 * rises on `inactive`.
 *
 * ── A LEAVE DURING A CALL IS KEPT, NOT SPENT ─────────────────────────────────
 *
 * While a call is live the app goes to the background and back on
 * CallKit's account as well as the user's, so nothing may LOCK then — the lock
 * would come down the moment the call ended, on a scene still turning visible.
 * The leave used to be ignored outright instead, and that was the hole: leave
 * during a call, let it end while you are away, come back hours later — the app
 * opened unlocked, because the only leave there had been was forgotten.
 *
 * Now it is recorded and settled on the RETURN, like any other leave, timed
 * from when you left. Back after the call has ended, it locks. Back while the
 * call is still live, it locks too: the call screen
 * stays on top — the gate does not draw the lock over a call that covers the
 * app — and the lock is what you meet when you minimise the call or it ends.
 * Forgiving that leave let whoever held the phone mid-call minimise the call
 * and read the chats. What the black-screen fix actually forbade was a lock ARMED by the
 * call's own flips and drawn by a native modal; the lock is in-tree now and is
 * only ever armed by a leave.
 *
 * ── A RETURN IS FROM THE BACKGROUND ──────────────────────────────────────────
 *
 * `away` is set on `background` and cleared on `active`. Only `active` after
 * `away` returns. Without it, the `inactive` blip CallKit makes when a call ends
 * with the app on screen would read as a return and spend the pending leave —
 * locking the user who is looking at the app. The same rule, stated once in
 * untrackedStep: a lock is pending only while away.
 *
 * ── A HAND-OFF IS TIMED, NOT FORGIVEN ────────────────────────────────────────
 *
 * A picker, a document viewer or the share sheet — another app the user asked
 * for — backgrounds this one, and the return from it must not ask for the PIN
 * (the viewer and share). That leave used to
 * be ignored outright, which left it unbounded: open a document, press home,
 * leave the phone — it reopened unlocked hours later; and a hand-off whose
 * promise never settled kept the lock off for the rest of the process. It is
 * recorded now, as a hand-off, and settled on the return against a longer
 * bound: back within HAND_OFF_MAX_MS (or the user's own threshold, if longer)
 * is the hand-off coming back; later than that locks like any leave.
 */

/** How long a hand-off to another app may last before its return locks. */
export const HAND_OFF_MAX_MS = 5 * 60 * 1000;

/** Mirrors react-native's `AppStateStatus` without importing it (keeps this pure). */
export type LockAppState = "active" | "background" | "inactive" | "extension" | "unknown";

export interface LockAppStateContext {
  /** A hand-off the user asked for is open (a picker, a viewer, the recorder). */
  suppressed: boolean;
  /** Our own unlock prompt is on screen; it backgrounds the app itself. */
  promptInFlight: boolean;
  /** A call is ringing or live. */
  callLive: boolean;
  /** How long away before the lock applies ("immediately" = 0). */
  thresholdMs: number;
  now: number;
}

export interface LockMemory {
  /** A genuine leave happened and has not been answered by a return yet. */
  pending: boolean;
  backgroundedAt: number;
  /** The app has been in the background since it was last active. */
  away: boolean;
  /** The pending leave was a hand-off the user asked for (a picker, a viewer). */
  handOff: boolean;
}

interface LockStep extends LockMemory {
  /** Lock now. */
  lock: boolean;
  /** What happened, for the log. */
  edge:
    | "leave"
    | "leave_ignored"
    | "leave_hand_off"
    | "leave_during_call"
    | "return"
    | "return_during_call"
    | "none";
}

/**
 * The memory after an app-state change the lock does not decide on (no
 * gateable method yet). It still has to be tracked: a stale `away` would make
 * the next real leave look like no leave at all, and a pending lock carried
 * past a return would be spent by a later return that answers nothing.
 *
 * INVARIANT, held by this and by the step: a lock is pending only while away.
 * Every change to `active` clears it.
 */
export function untrackedStep(next: LockAppState, memory: LockMemory): LockMemory {
  if (next === "background") return { ...memory, away: true };
  if (next === "active") return { ...memory, away: false, pending: false, handOff: false };
  return memory;
}

export function appStateLockStep(
  next: LockAppState,
  memory: LockMemory,
  ctx: LockAppStateContext,
): LockStep {
  if (next === "background" && !memory.away) {
    // Our own unlock prompt backgrounds the app itself: not a leave at all.
    if (ctx.promptInFlight) {
      return { ...memory, away: true, lock: false, edge: "leave_ignored" };
    }
    if (ctx.suppressed) {
      const handedOff = { pending: true, backgroundedAt: ctx.now, away: true, handOff: true };
      return { ...handedOff, lock: false, edge: "leave_hand_off" };
    }
    const left = { pending: true, backgroundedAt: ctx.now, away: true, handOff: false };
    if (ctx.callLive) return { ...left, lock: false, edge: "leave_during_call" };
    return { ...left, lock: ctx.thresholdMs === 0, edge: "leave" };
  }
  if (next === "active" && memory.away) {
    const awayFor = ctx.now - memory.backgroundedAt;
    const bound = memory.handOff ? Math.max(ctx.thresholdMs, HAND_OFF_MAX_MS) : ctx.thresholdMs;
    // A clock that went backwards while away is no measure of the absence —
    // and a way round every bound: it locks.
    const overdue = awayFor >= bound || awayFor < 0;
    if (memory.pending && ctx.callLive) {
      return {
        ...memory,
        pending: false,
        away: false,
        handOff: false,
        lock: overdue,
        edge: "return_during_call",
      };
    }
    if (memory.pending) {
      return {
        pending: false,
        backgroundedAt: memory.backgroundedAt,
        away: false,
        handOff: false,
        lock: overdue,
        edge: "return",
      };
    }
    return { ...memory, away: false, lock: false, edge: "none" };
  }
  return { ...untrackedStep(next, memory), lock: false, edge: "none" };
}
