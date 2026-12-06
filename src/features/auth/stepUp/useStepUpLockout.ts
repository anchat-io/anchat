/**
 * The step-up pad's view of the PIN lockout: the same facts the lock
 * screen holds, drawn by the same pieces (`useLockoutRemaining`,
 * `padShut`, `pinLockoutMessage`), not a second countdown.
 *
 * Three states, three shapes, never two of them in one:
 *  - `reading`: the stored lockout has not been read yet (the pad just opened).
 *  - `known`: an instant (`retryAt`, epoch ms) or none. Everything the pad draws
 *    is computed from it and the clock at the moment of the render.
 *  - `unreadable`: the counter could not be read. That is never "no lockout": the
 *    pad stays shut and says the check failed, until a read succeeds.
 *
 * The pad is open only in `known` with nothing left to wait. `verifyPin` is still
 * the judge of an entry; this decides only what the pad draws and lets through.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { padShut } from "@/features/auth/appLock/lockoutCountdown";
import { readPinLockoutOrUnreadable } from "@/features/auth/appLock/pinUnlock";
import { useLockoutRemaining } from "@/features/auth/appLock/useLockoutRemaining";

type LockoutState =
  { kind: "reading" } | { kind: "known"; retryAt: number | null } | { kind: "unreadable" };

export interface StepUpLockout {
  /** Milliseconds left in the lockout, or null when none is running. */
  remainingMs: number | null;
  /** The stored lockout could not be read: not "none", and the pad is shut. */
  unreadable: boolean;
  /** The pad takes no digit: reading, unreadable, or a lockout still running. */
  padClosed: boolean;
  /** The lockout an entry found or started (null: none), shown at once. */
  setFromEntry: (retryAt: number | null) => void;
  /** An entry's PIN check failed to run: the pad shuts until a read succeeds. */
  markUnreadable: () => void;
  /** Read the stored lockout again (the pad's "Try Again"). */
  reread: () => Promise<void>;
}

export function useStepUpLockout(rootId: string): StepUpLockout {
  const [state, setState] = useState<LockoutState>({ kind: "reading" });
  // Each read, and each entry's result, takes a number. A read that comes back
  // after something newer was decided is dropped: it answers from before it.
  const generation = useRef(0);
  const alive = useRef(false);

  const reread = useCallback(async (): Promise<void> => {
    const mine = ++generation.current;
    const read = await readPinLockoutOrUnreadable(rootId);
    if (!alive.current || mine !== generation.current) return;
    setState(
      read.kind === "unreadable"
        ? { kind: "unreadable" }
        : { kind: "known", retryAt: read.kind === "locked" ? read.retryAt : null },
    );
  }, [rootId]);

  // A lockout already running when the pad opens is shown without a full PIN
  // being typed, and again on every return to the foreground.
  useEffect(() => {
    alive.current = true;
    void reread();
    const sub = AppState.addEventListener("change", next => {
      if (next === "active") void reread();
    });
    return () => {
      alive.current = false;
      sub.remove();
    };
  }, [reread]);

  const setFromEntry = useCallback((retryAt: number | null) => {
    generation.current++;
    setState({ kind: "known", retryAt });
  }, []);

  const markUnreadable = useCallback(() => {
    generation.current++;
    setState({ kind: "unreadable" });
  }, []);

  const remainingMs = useLockoutRemaining(state.kind === "known" ? state.retryAt : null);
  return {
    remainingMs,
    unreadable: state.kind === "unreadable",
    padClosed: state.kind !== "known" || padShut(remainingMs),
    setFromEntry,
    markUnreadable,
    reread,
  };
}
